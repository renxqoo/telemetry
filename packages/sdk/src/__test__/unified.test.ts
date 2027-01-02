import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserTelemetry, telemetry } from '../browser.js';
import { readStaticBrowserContext } from '../browser-env.js';
import { createTelemetry, deterministicEventId, readJourneyContext } from '../server.js';
import {
  initNextTelemetry,
  TelemetryErrorBoundary,
  TelemetryProvider,
  useTelemetry,
} from '../next/client.js';
import { sampleCases, arb, forAllAsync } from '../../../../tests/support/property.js';
import { decodeWireBody } from '../../../../tests/support/wire.js';

function ackTransport() {
  const requests: { url: string; body: Record<string, any>; headers: Headers }[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body ? decodeWireBody(init) : '{}';
    const body = JSON.parse(raw) as Record<string, any>;
    const headers = new Headers(init?.headers);
    requests.push({ url, body, headers });
    if (url.endsWith('/v1/traces')) {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/v1/profiles/')) {
      return new Response(
        JSON.stringify({ request_id: '00000000-0000-4000-8000-000000000002', profile: body }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    if (url.includes('dry_run=true')) {
      return new Response(
        JSON.stringify({
          dry_run: true,
          valid: true,
          request_id: '00000000-0000-4000-8000-000000000001',
          project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
          environment: body.environment,
          source: url.includes('/browser') ? 'browser' : 'server',
          service: body.service,
          accepted_count: (body.events as unknown[])?.length ?? 0,
          rejected_count: 0,
          projected_events: body.events,
          errors: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const now = new Date().toISOString();
    const retain = new Date(Date.now() + 86400000).toISOString();
    return new Response(
      JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000001',
        project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
        environment: body.environment,
        source: url.includes('/browser') ? 'browser' : 'server',
        service: body.service,
        acknowledged: (body.events as { id: string }[]).map((e) => ({
          id: e.id,
          status: 'stored',
          received_at: now,
          retain_until: retain,
        })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { requests, transport };
}

describe('unified ergonomic SDKs', () => {
  it('supports single DSN init, automatic PII redaction, sanitized frontend stack frames, and runtime consent toggle', async () => {
    const { requests, transport } = ackTransport();
    const client = createBrowserTelemetry({
      dsn: 'https://pub_web_123@telemetry.example.com/production/web',
      transport,
    });

    const id1 = client.track('checkout_clicked', {
      plan: 'pro',
      password: 'secret-value',
      email: 'alice@example.com',
    });
    expect(id1).toBeTruthy();

    const err = new TypeError('Failed for bob@example.com with sk-1234567890abcdef');
    err.stack = [
      'TypeError: Failed',
      '    at submitOrder (https://app.example.com/assets/app.js?token=abc:15:8)',
    ].join('\n');
    const id2 = client.captureError(err);
    expect(id2).toBeTruthy();

    const flushed = await client.flush({ timeoutMs: 2000 });
    expect(flushed.acknowledgedIds).toContain(id1);
    expect(flushed.acknowledgedIds).toContain(id2);
    expect(requests[0]?.url).toBe('https://telemetry.example.com/v1/ingest/browser');
    const sentEvents = requests.flatMap((r) => r.body.events as Record<string, any>[]);
    const tracked = sentEvents.find((e) => e.id === id1)!;
    expect(tracked.properties).toEqual({
      plan: 'pro',
      password: '[REDACTED]',
      email: '[REDACTED_EMAIL]',
    });
    const captured = sentEvents.find((e) => e.id === id2)!;
    expect(captured.error.safe_message).toBe('Failed for [REDACTED_EMAIL] with [REDACTED_KEY]');
    expect(captured.error.frames).toEqual([
      { file: '/assets/app.js', function: 'submitOrder', line: 15, column: 7 },
    ]);

    client.setEnabled(false);
    expect(client.isEnabled()).toBe(false);
    expect(client.track('ignored_while_disabled')).toBeNull();
    client.setEnabled(true);
    expect(client.isEnabled()).toBe(true);
    expect(client.track('resumed_event')).toBeTruthy();

    await client.close({ timeoutMs: 2000 });
  });

  it('unifies server events, errors, and tracing with automatic AsyncLocalStorage trace correlation', async () => {
    const { requests, transport } = ackTransport();
    const telemetry = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
      transport,
    });

    let capturedSpanId = '';
    let capturedTraceId = '';
    let trackedId: string | null = null;
    await telemetry.withSpan({ name: 'orders.create', kind: 2 }, async (span) => {
      capturedTraceId = span.context.traceId;
      capturedSpanId = span.context.spanId;
      trackedId = telemetry.track('order.created', {
        tier: 'pro',
        api_key: 'sk-1234567890abcdef',
      });
    });

    const res = await telemetry.flush({ timeoutMs: 2000 });
    expect(res.events.acknowledgedIds).toContain(trackedId);
    expect(res.traces?.confirmedSpans).toBe(1);

    const eventReq = requests.find((r) => r.url.endsWith('/v1/ingest/server'))!;
    const traceReq = requests.find((r) => r.url.endsWith('/v1/traces'))!;
    expect(eventReq.headers.get('authorization')).toBe(
      'Bearer writer.0123456789abcdef0123456789abcdef',
    );
    expect(traceReq.headers.get('x-oneaster-environment')).toBe('production');
    const ev = (eventReq.body.events as Record<string, any>[])[0]!;
    expect(ev.context.trace_id).toBe(capturedTraceId);
    expect(ev.context.span_id).toBe(capturedSpanId);
    expect(ev.properties.api_key).toBe('[REDACTED]');

    await telemetry.close({ timeoutMs: 2000 });
  });

  it('initializes Next client telemetry with single DSN', async () => {
    const { transport } = ackTransport();
    const client = initNextTelemetry({
      dsn: 'https://pub_next@telemetry.example.com/production/web',
      transport,
    });
    expect(client.track('page_viewed', { path: '/pricing' })).toBeTruthy();
    await client.close({ timeoutMs: 2000 });
  });

  afterEach(async () => {
    await telemetry.close({ timeoutMs: 1000 });
    vi.unstubAllGlobals();
  });

  it('persists device_id and session_id, separates identify/reset from device rotation, and strips undefined properties', async () => {
    const localData = new Map<string, string>();
    const sessionData = new Map<string, string>();
    const makeStorage = (store: Map<string, string>) => ({
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let currentPath = '/pricing';
    const origPush = (_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === 'string') currentPath = new URL(url, 'https://app.example.com').pathname;
    };
    const origReplace = (_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === 'string') currentPath = new URL(url, 'https://app.example.com').pathname;
    };
    const historyMock = {
      pushState: origPush,
      replaceState: origReplace,
    };
    vi.stubGlobal('window', {
      localStorage: makeStorage(localData),
      sessionStorage: makeStorage(sessionData),
      location: {
        origin: 'https://app.example.com',
        get pathname() {
          return currentPath;
        },
      },
      innerWidth: 1440,
      innerHeight: 900,
      history: historyMock,
      addEventListener(name: string, fn: (...args: unknown[]) => void) {
        const set = listeners.get(name) ?? new Set();
        set.add(fn);
        listeners.set(name, set);
      },
      removeEventListener(name: string, fn: (...args: unknown[]) => void) {
        listeners.get(name)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      referrer: 'https://Search.Example.com/query?secret=abc',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      language: 'zh-CN',
      maxTouchPoints: 5,
    });

    const firstAck = ackTransport();
    const first = initNextTelemetry({
      dsn: 'https://pub_dx@telemetry.example.com/production/web',
      release: '2.0.0',
      transport: firstAck.transport,
    });
    const sameInstance = initNextTelemetry({
      dsn: 'https://pub_dx@telemetry.example.com/production/web',
      transport: firstAck.transport,
    });
    expect(sameInstance).toBe(first);

    const idBefore = first.getIdentity();
    expect(idBefore.deviceId).toBeTruthy();
    expect(idBefore.sessionId).toBeTruthy();
    expect(idBefore.userId).toBeUndefined();

    telemetry.identify('user-777');
    expect(telemetry.getIdentity().userId).toBe('user-777');

    const evId = telemetry.track('checkout_submit', {
      plan: 'pro',
      coupon: undefined,
    });
    expect(evId).toBeTruthy();

    const errId = telemetry.captureError(new Error('pay failed'), {
      handled: false,
      operation: 'charge',
    });
    expect(errId).toBeTruthy();

    historyMock.pushState({}, '', '/checkout?token=secret');
    historyMock.pushState({}, '', '/checkout?other=1');

    telemetry.reset();
    const afterSoftReset = telemetry.getIdentity();
    expect(afterSoftReset.userId).toBeUndefined();
    expect(afterSoftReset.deviceId).toBe(idBefore.deviceId);
    expect(afterSoftReset.sessionId).not.toBe(idBefore.sessionId);

    await telemetry.flush({ timeoutMs: 2000 });
    const sent = firstAck.requests.flatMap((r) => r.body.events as Record<string, any>[]);
    const pageViews = sent.filter((e) => e.name === 'page_viewed');
    expect(pageViews.map((e) => e.context.route)).toEqual(['/pricing', '/checkout']);
    expect(pageViews[1]?.properties).toEqual({ from_route: '/pricing' });

    const checkout = sent.find((e) => e.id === evId)!;
    expect(checkout.properties).toEqual({ plan: 'pro' });
    expect(checkout.context).toMatchObject({
      user_id: 'user-777',
      device_id: idBefore.deviceId,
      session_id: idBefore.sessionId,
      route: '/pricing',
      platform: 'mobile_web',
      device_type: 'mobile',
      os: 'iOS 18',
      browser: 'Safari 18',
      referrer_host: 'search.example.com',
      locale: 'zh-CN',
    });
    expect(checkout.context).not.toHaveProperty('viewport');

    const errEv = sent.find((e) => e.id === errId)!;
    expect(errEv.error.handled).toBe(false);

    await telemetry.close({ timeoutMs: 2000 });
    expect(Reflect.get(historyMock, 'pushState')).toBe(origPush);

    const secondAck = ackTransport();
    const reloaded = createBrowserTelemetry({
      dsn: 'https://pub_dx@telemetry.example.com/production/web',
      transport: secondAck.transport,
    });
    expect(reloaded.getIdentity().deviceId).toBe(idBefore.deviceId);
    expect(reloaded.getIdentity().sessionId).toBe(afterSoftReset.sessionId);

    reloaded.reset({ resetDevice: true });
    expect(reloaded.getIdentity().deviceId).not.toBe(idBefore.deviceId);
    await reloaded.close({ timeoutMs: 2000 });
  });

  it('detects common desktop, tablet, mobile, and bot browsers and OS cleanly', () => {
    function context(userAgent: string, maxTouchPoints = 0) {
      vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
      return readStaticBrowserContext();
    }
    const chromeMac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
    expect(context(chromeMac).deviceType).toBe('desktop');
    expect(context(chromeMac).os).toBe('macOS 10.15');
    expect(context(chromeMac).browser).toBe('Chrome 134');

    const edgeWin =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0';
    expect(context(edgeWin).os).toBe('Windows 10');
    expect(context(edgeWin).browser).toBe('Edge 133');

    const ipadDesktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    expect(context(ipadDesktopUa, 5).deviceType).toBe('tablet');
    expect(context(ipadDesktopUa, 5).os).toBe('iPadOS');
    expect(context(ipadDesktopUa).browser).toBe('Safari 18');

    const androidFirefox = 'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0';
    expect(context(androidFirefox).deviceType).toBe('mobile');
    expect(context(androidFirefox).os).toBe('Android 15');
    expect(context(androidFirefox).browser).toBe('Firefox 136');

    expect(context('Googlebot/2.1').deviceType).toBe('bot');
  });

  it('supports pre-init identify buffering, SSR safe no-ops, and TelemetryProvider/useTelemetry', async () => {
    expect(telemetry.track('noop_before_init')).toBeNull();
    telemetry.identify('early-user');
    const { transport } = ackTransport();
    const client = telemetry.init({
      dsn: 'https://pub_provider@telemetry.example.com/production/web',
      transport,
    });
    expect(client.getIdentity().userId).toBe('early-user');

    function Probe() {
      const active = useTelemetry();
      return createElement('span', null, active ? active.getIdentity().userId : 'none');
    }
    const html = renderToStaticMarkup(
      createElement(
        TelemetryProvider,
        {
          client,
          fallback: createElement('div', null, 'fallback'),
        },
        createElement(Probe),
      ),
    );
    expect(html).toContain('early-user');

    const boundaryHtml = renderToStaticMarkup(
      createElement(
        TelemetryErrorBoundary,
        { fallback: createElement('div', null, 'err') },
        createElement('span', null, 'ok'),
      ),
    );
    expect(boundaryHtml).toContain('ok');
    expect(client.getDiagnostics().state).toBe('active');
    await telemetry.close({ timeoutMs: 2000 });
  });

  it('supports super properties, event timers, UTM extraction, offline queue persistence, page_leave, profile mutations, and dry_run debug mode', async () => {
    const localData = new Map<string, string>();
    const sessionData = new Map<string, string>();
    const makeStorage = (store: Map<string, string>) => ({
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    let currentPath = '/landing';
    let currentSearch =
      '?utm_source=google&utm_medium=cpc&utm_campaign=launch&token=secret_do_not_capture';
    const origPush = (_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === 'string') {
        const parsed = new URL(url, 'https://app.example.com');
        currentPath = parsed.pathname;
        currentSearch = parsed.search;
      }
    };
    const origReplace = origPush;
    const historyMock = { pushState: origPush, replaceState: origReplace };
    const winListeners = new Map<string, Set<() => void>>();
    vi.stubGlobal('window', {
      localStorage: makeStorage(localData),
      sessionStorage: makeStorage(sessionData),
      location: {
        origin: 'https://app.example.com',
        get pathname() {
          return currentPath;
        },
        get search() {
          return currentSearch;
        },
      },
      innerWidth: 1280,
      innerHeight: 720,
      history: historyMock,
      addEventListener(name: string, fn: () => void) {
        const set = winListeners.get(name) ?? new Set();
        set.add(fn);
        winListeners.set(name, set);
      },
      removeEventListener(name: string, fn: () => void) {
        winListeners.get(name)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      referrer: 'https://news.ycombinator.com/item?id=1',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    });

    let dynamicCounter = 1;
    const { requests, transport } = ackTransport();
    const client = initNextTelemetry({
      dsn: 'https://pub_p0@telemetry.example.com/production/web',
      transport,
      limits: { flushIntervalMs: 60000 },
    });

    client.registerProperties({
      tenant: 'acme',
      seq: () => dynamicCounter++,
      override_me: 'base',
    });
    expect(client.getRegisteredProperties()).toMatchObject({ tenant: 'acme', override_me: 'base' });

    client.identify('u-p0-1');
    client.trackTimerStart('ai_generate');
    await new Promise((r) => setTimeout(r, 15));
    client.trackTimerPause('ai_generate');
    client.trackTimerResume('ai_generate');
    const timedId = client.trackTimerEnd('ai_generate', { override_me: 'custom' });
    expect(timedId).toBeTruthy();

    client.unregisterProperty('override_me');

    historyMock.pushState({}, '', '/dashboard');

    await client.flush({ timeoutMs: 2000 });
    const sentEvents = requests
      .filter((r) => r.url.includes('/v1/ingest/browser'))
      .flatMap((r) => r.body.events as Record<string, any>[]);
    const timedEv = sentEvents.find((e) => e.id === timedId)!;
    expect(timedEv.properties.tenant).toBe('acme');
    expect(timedEv.properties.override_me).toBe('custom');
    expect(timedEv.properties.event_duration_ms).toBeGreaterThanOrEqual(5);
    expect(timedEv.context.utm_source).toBe('google');
    expect(timedEv.context.utm_medium).toBe('cpc');
    expect(timedEv.context.utm_campaign).toBe('launch');
    expect(JSON.stringify(timedEv)).not.toContain('secret_do_not_capture');

    const boundary = sentEvents.find(
      (e) => e.name === 'page_leave' && e.properties.leave_reason === 'identity_change',
    );
    expect(boundary).toBeDefined();
    expect(boundary?.context?.user_id).toBeUndefined();
    const leaveEv = sentEvents.find(
      (e) => e.name === 'page_leave' && e.properties.leave_reason === 'route_change',
    );
    expect(leaveEv).toBeDefined();
    expect(leaveEv?.properties.next_route).toBe('/dashboard');
    expect(leaveEv?.properties.duration_ms).toBeGreaterThan(0);

    expect(timedEv.context.user_id).toBe('u-p0-1');
    expect(requests.every((request) => request.url.endsWith('/v1/ingest/browser'))).toBe(true);

    await client.close({ timeoutMs: 2000 });

    const offlineClient = createBrowserTelemetry({
      dsn: 'https://pub_offline@telemetry.example.com/production/web',
      offlineQueue: true,
      limits: { flushIntervalMs: 60000 },
      transport: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    const offlineEventId = offlineClient.track('queued_while_offline', { step: 1 });
    expect(offlineEventId).toBeTruthy();

    const onlineAck = ackTransport();
    const restoredClient = createBrowserTelemetry({
      dsn: 'https://pub_offline@telemetry.example.com/production/web',
      offlineQueue: true,
      transport: onlineAck.transport,
    });
    await restoredClient.flush({ timeoutMs: 2000 });
    const restoredEvents = onlineAck.requests.flatMap(
      (r) => r.body.events as Record<string, any>[],
    );
    expect(restoredEvents.some((e) => e.id === offlineEventId)).toBe(true);
    await offlineClient.close({ timeoutMs: 50 });
    await restoredClient.close({ timeoutMs: 2000 });

    const dryAck = ackTransport();
    const dryClient = createBrowserTelemetry({
      dsn: 'https://pub_dry@telemetry.example.com/production/web',
      debug: 'dry_run',
      offlineQueue: false,
      transport: dryAck.transport,
    });
    const dryId = dryClient.track('dry_check', { ok: true });
    const dryFlush = await dryClient.flush({ timeoutMs: 2000 });
    expect(dryFlush.acknowledgedIds).toContain(dryId);
    expect(dryAck.requests[0]?.url).toContain('?dry_run=true');
    await dryClient.close({ timeoutMs: 2000 });

    const srvAck = ackTransport();
    const srv = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
      transport: srvAck.transport,
    });
    srv.registerProperties({ region: 'us-east' });
    srv.trackTimerStart('db_job');
    const srvEvId = srv.trackTimerEnd(
      'db_job',
      { rows: 12 },
      { country: 'cn', region: 'GD', city: 'Shenzhen' },
    );
    expect(srvEvId).toBeTruthy();
    expect(srv.track('bad_geo', {}, { country: 'CHINA' })).toBeNull();
    expect(await srv.profileSet('u-srv-1', { role: 'admin' })).toBe(true);
    expect(await srv.profileIncrement('u-srv-1', { jobs: 1 })).toBe(true);
    await srv.flush({ timeoutMs: 2000 });
    const srvIngest = srvAck.requests.find((r) => r.url.endsWith('/v1/ingest/server'));
    const srvBody = srvIngest?.body as { events?: Array<{ context?: Record<string, string> }> };
    expect(srvBody.events?.[0]?.context).toMatchObject({
      country: 'CN',
      region: 'GD',
      city: 'Shenzhen',
    });
    expect(srvAck.requests.some((r) => r.url.endsWith('/v1/profiles/server'))).toBe(true);
    await srv.close({ timeoutMs: 2000 });

    const det1 = deterministicEventId('recharge_credited:r-100');
    const det2 = deterministicEventId('recharge_credited:r-100');
    expect(det1).toBe('23425d80-0f8d-49a2-a942-3699a7b3feab');
    expect(det1).toBe(det2);

    const reqAck = ackTransport();
    const reqSrv = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/billing',
      transport: reqAck.transport,
      events: {
        recharge_credited: {
          recharge_id: { type: 'string', required: true },
          api_key_id: { type: 'string' },
          input_tokens: { type: 'number', minimum: 0 },
        },
      },
    });
    expect(reqSrv.track('recharge_credited', {})).toBeNull();
    expect(
      reqSrv.track('recharge_credited', { recharge_id: 'r-100' }, { eventId: 'not-a-uuid' }),
    ).toBeNull();
    expect(
      reqSrv.track('recharge_credited', { recharge_id: 'r-100' }, { occurredAt: 'not-a-date' }),
    ).toBeNull();
    const customId = reqSrv.track(
      'recharge_credited',
      { recharge_id: 'r-100', api_key_id: 'kid_01', input_tokens: 512 },
      { eventId: det1.toUpperCase(), occurredAt: '2026-12-09T05:00:00Z' },
    );
    expect(customId).toBe(det1);
    await reqSrv.flush({ timeoutMs: 2000 });
    const reqSent = reqAck.requests.find((r) => r.url.endsWith('/v1/ingest/server'));
    const reqEv = (
      reqSent?.body as
        | {
            events?: Array<{
              id: string;
              occurred_at: string;
              properties: Record<string, unknown>;
            }>;
          }
        | undefined
    )?.events?.[0];
    expect(reqEv?.id).toBe(det1);
    expect(reqEv?.occurred_at).toBe('2026-12-09T05:00:00.000Z');
    expect(reqEv?.properties).toEqual({
      recharge_id: 'r-100',
      api_key_id: 'kid_01',
      input_tokens: 512,
    });
    await reqSrv.close({ timeoutMs: 2000 });
  });
});
describe('structured logs across adapters', () => {
  it('correlates redacted log properties to the enclosing server span without creating exceptions', async () => {
    const { requests, transport } = ackTransport();
    const sdk = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
      logLevel: 'DEBUG',
      transport,
    });
    try {
      sdk.registerProperties({ model: 'small' });
      const ctx = await sdk.withSpan({ name: 'gateway.upstream' }, async (span) => {
        await Promise.resolve();
        expect(sdk.trace('verbose')).toBeNull();
        const id = sdk.debug(
          'provider.result',
          { api_key: 'private', input_tokens: 23 },
          { requestId: 'req-1' },
        );
        const error = sdk.error('provider.timeout');
        return { id, error, ...span.context };
      });
      const done = await sdk.flush();
      expect(done.events.acknowledgedIds).toEqual([ctx.id, ctx.error]);
      expect(done.traces?.confirmedSpans).toBe(1);
      const body = requests.find((r) => r.url.endsWith('/v1/ingest/server'))!.body;
      expect(body.events).toMatchObject([
        {
          id: ctx.id,
          name: 'provider.result',
          kind: 'log',
          level: 'DEBUG',
          properties: { model: 'small', api_key: '[REDACTED]', input_tokens: 23 },
          context: { trace_id: ctx.traceId, span_id: ctx.spanId, request_id: 'req-1' },
        },
        {
          id: ctx.error,
          kind: 'log',
          level: 'ERROR',
          context: { trace_id: ctx.traceId, span_id: ctx.spanId },
        },
      ]);
      expect(JSON.stringify(body)).not.toContain('private');
    } finally {
      await sdk.close();
    }
  });

  function installOfflineStorage() {
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
  }

  it.each(['flush', 'close', 'disable'] as const)(
    'property: a peer %s cannot erase unconfirmed offline events from other clients',
    async (action) => {
      await forAllAsync(
        (rng) => rng.shuffle([0, 1, 0, 1, 0, 1]),
        async (order) => {
          installOfflineStorage();
          const { transport } = ackTransport();
          const create = () =>
            createBrowserTelemetry({
              dsn: 'https://pub_shared@telemetry.example.com/production/web',
              limits: { flushIntervalMs: 60000 },
              transport,
            });
          const clients = [create(), create()];
          try {
            const remaining: string[] = [];
            for (const index of order) {
              const id = clients[index]!.track('pending');
              expect(id).toBeTruthy();
              if (index === 1) remaining.push(id!);
            }
            const first = clients[0]!;
            if (action === 'disable') first.setEnabled(false);
            else expect((await first[action]()).acknowledgedIds).toHaveLength(3);
            const restored = create();
            clients.push(restored);
            expect((await restored.flush()).acknowledgedIds).toEqual(remaining);
            const latest = clients[1]!.track('latest');
            const next = create();
            clients.push(next);
            expect((await next.flush()).acknowledgedIds).toEqual([latest]);
          } finally {
            for (const client of clients) await client.close();
          }
        },
        { seed: 1202, runs: 5 },
      );
    },
  );

  it.each(sampleCases(7033, 7, arb.int(2, 19), 1, 5, 20))(
    'property: %i logs temporarily displaced from the snapshot return when event confirmations free space',
    async (count) => {
      installOfflineStorage();
      const { transport } = ackTransport();
      const options = { dsn: 'https://pub_burst@telemetry.example.com/production/web', transport };
      let restored: ReturnType<typeof createBrowserTelemetry> | undefined;
      const client = createBrowserTelemetry({
        ...options,
        transport: async (input, init) => {
          const { events } = JSON.parse(decodeWireBody(init)) as { events: { kind: string }[] };
          if (events[0]!.kind === 'log') restored ??= createBrowserTelemetry(options);
          return transport(input, init);
        },
      });
      try {
        const logs = Array.from({ length: count }, () => client.info('queued'));
        for (let i = 0; i < 100; i++) expect(client.track('priority')).toBeTruthy();
        expect((await client.flush()).acknowledgedIds).toHaveLength(100 + count);
        expect((await restored?.flush())?.acknowledgedIds).toEqual(logs);
      } finally {
        await client.close();
        await restored?.close();
        vi.unstubAllGlobals();
      }
    },
  );
  it('restores separate offline browser batches with original identity and clears disabled logs', async () => {
    installOfflineStorage();
    const { requests, transport } = ackTransport();
    const options = {
      dsn: 'https://pub_logs@telemetry.example.com/production/web',
      autoPageView: false,
      autoPageLeave: false,
      autoContext: false,
      transport,
    };
    expect(telemetry.info('before.init')).toBeNull();
    const first = initNextTelemetry({ ...options, trafficType: 'internal' });
    const clients = [first];
    try {
      telemetry.identify('u-1');
      const log = telemetry.warn('upstream.retry', { attempt: 2 });
      const event = telemetry.track('submitted');
      first.reset();
      const restored = createBrowserTelemetry({ ...options, trafficType: 'test' });
      clients.push(restored);
      const current = restored.track('submitted');
      const result = await restored.flush();
      expect(new Set(result.acknowledgedIds)).toEqual(new Set([log, event, current]));
      expect(requests).toHaveLength(2);
      const sent = requests.flatMap((r) => r.body.events);
      expect(sent.find((e) => e.id === event)?.properties).toEqual({ traffic_type: 'internal' });
      expect(sent.find((e) => e.id === current)?.properties).toEqual({ traffic_type: 'test' });
      expect(sent.find((e) => e.id === log)?.properties).toEqual({ attempt: 2 });
      expect(sent.find((e) => e.id === log)).toMatchObject({
        kind: 'log',
        level: 'WARN',
        properties: { attempt: 2 },
        context: { user_id: 'u-1' },
      });
      telemetry.info('pending');
      telemetry.setEnabled(false);
      expect(telemetry.fatal('ignored')).toBeNull();
      const empty = createBrowserTelemetry(options);
      clients.push(empty);
      expect(empty.getDiagnostics().queuedEvents).toBe(0);
    } finally {
      await Promise.all(clients.map((client) => client.close({ timeoutMs: 0 })));
      vi.unstubAllGlobals();
    }
  });

  it.each([1, 7])(
    'an offline log burst preserves events and exceptions at a property count of %i',
    async (fields) => {
      installOfflineStorage();
      const { requests, transport } = ackTransport();
      const options = {
        dsn: 'https://pub_offline@telemetry.example.com/production/web',
        autoContext: false,
        transport,
      };
      const client = createBrowserTelemetry(options);
      const clients = [client];
      try {
        const event = client.track('settled');
        const error = client.captureError(new Error('failure'));
        const props = Object.fromEntries(
          Array.from({ length: fields }, (_, i) => ['field_' + i, 'a'.repeat(220)]),
        );
        const logs = Array.from({ length: 101 }, () => client.info('provider.chunk', props));
        const restored = createBrowserTelemetry(options);
        clients.push(restored);
        client.setEnabled(false);
        const result = await restored.flush();
        expect(result.acknowledgedIds).toContain(event);
        expect(result.acknowledgedIds).toContain(error);
        const retained = requests
          .flatMap((r) => r.body.events)
          .filter((e) => e.kind === 'log')
          .map((e) => e.id);
        expect(retained.length).toBeGreaterThan(0);
        if (fields === 1) expect(retained).toHaveLength(98);
        else expect(retained.length).toBeLessThan(98);
        expect(retained).toEqual(logs.slice(-retained.length));
      } finally {
        await Promise.all(clients.map((item) => item.close({ timeoutMs: 0 })));
        vi.unstubAllGlobals();
      }
    },
  );
});

it('binds and unlinks a device through authenticated profile mutations without attaching user properties', async () => {
  const ack = ackTransport();
  const srv = createTelemetry({
    dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
    transport: ack.transport,
  });
  expect(await srv.bindDevice('buyer', 'first')).toBe(true);
  expect(await srv.unlinkDevice('buyer', 'first')).toBe(true);
  expect(await srv.bindDevice('buyer', '')).toBe(false);
  expect(ack.requests.map((r) => r.body)).toEqual(
    [{}, { unlink: true }].map((patch) => ({
      schema_version: '1',
      environment: 'production',
      service: 'core-api',
      user_id: 'buyer',
      device_id: 'first',
      ...patch,
    })),
  );
  await srv.close();
});

it('ignores partial and forged identities in journey request headers', () => {
  const sessionId = crypto.randomUUID(),
    pageViewId = crypto.randomUUID(),
    requestId = crypto.randomUUID();
  const h = new Headers({
    'x-telemetry-session': sessionId,
    'x-telemetry-page': pageViewId,
    'x-telemetry-user': 'forged',
    'x-telemetry-device': 'untrusted',
  });
  expect(readJourneyContext(h)).toEqual({});
  h.set('x-telemetry-request', requestId);
  expect(readJourneyContext(h)).toEqual({ sessionId, pageViewId, requestId });
  h.append('x-telemetry-request', requestId);
  expect(readJourneyContext(h)).toEqual({});
});

it('property: reusing browser context cannot drop errors or contaminate a server batch', async () => {
  for (const userId of [undefined, 'signed']) {
    const { requests, transport } = ackTransport();
    const client = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
      transport,
    });
    const context = {
      userId,
      browserInfo: { user_agent: 'Agent/1.2', browser_fingerprint: 'a'.repeat(64) },
    };
    try {
      client.track('view', {}, context);
      client.track('checkout');
      client.captureError(new Error('failed'), context);
    } finally {
      await client.close();
    }
    const events = requests.flatMap((r) => r.body.events);
    expect(events.map((e) => String(e.kind)).sort((a, b) => a.localeCompare(b))).toEqual([
      'error',
      'event',
      'event',
    ]);
    expect(JSON.stringify(events)).not.toMatch(/browser_fingerprint|user_agent/);
  }
});
