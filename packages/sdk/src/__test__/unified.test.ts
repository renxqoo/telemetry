import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserTelemetry, telemetry } from '../browser.js';
import { detectBrowser, detectDeviceType, detectOS } from '../browser-env.js';
import { createTelemetry } from '../server.js';
import {
  initNextTelemetry,
  TelemetryErrorBoundary,
  TelemetryProvider,
  useTelemetry,
} from '../next/client.js';

function ackTransport() {
  const requests: { url: string; body: Record<string, any>; headers: Headers }[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      any
    >;
    const headers = new Headers(init?.headers);
    requests.push({ url, body, headers });
    if (url.endsWith('/v1/traces')) {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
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
    const pageViews = sent.filter((e) => e.name === 'page_view');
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
      viewport: '1440x900',
    });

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
    const chromeMac =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
    expect(detectDeviceType(chromeMac)).toBe('desktop');
    expect(detectOS(chromeMac)).toBe('macOS 10.15');
    expect(detectBrowser(chromeMac)).toBe('Chrome 134');

    const edgeWin =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36 Edg/133.0.0.0';
    expect(detectOS(edgeWin)).toBe('Windows 10');
    expect(detectBrowser(edgeWin)).toBe('Edge 133');

    const ipadDesktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    expect(detectDeviceType(ipadDesktopUa, false, 5)).toBe('tablet');
    expect(detectOS(ipadDesktopUa, 5)).toBe('iPadOS');
    expect(detectBrowser(ipadDesktopUa)).toBe('Safari 18');

    const androidFirefox = 'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0';
    expect(detectDeviceType(androidFirefox)).toBe('mobile');
    expect(detectOS(androidFirefox)).toBe('Android 15');
    expect(detectBrowser(androidFirefox)).toBe('Firefox 136');

    expect(detectDeviceType('Googlebot/2.1')).toBe('bot');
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
});
