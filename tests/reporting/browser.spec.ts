import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, serverSdk } from './runtime.js';
import { range, reconcile } from './reconcile.js';
import { setConnection } from '../support/browser-connectivity.js';
import type {
  AnalyticsFunnelResponse,
  IngestResponse,
  StoredEvent,
  UserTimelineResponse,
} from '../../packages/protocol/src/types.js';

test('Chromium anonymous visit, login, profile link and server checkout keep the right actor', async ({
  stack,
  page,
}) => {
  const { origin, collector, fixture, api } = stack;
  await page.goto(origin);
  const visit = await page.evaluate(async (endpoint) => {
    const url = '/browser.js';
    const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(url);
    const browser = sdk.createBrowserClient({
      endpoint,
      projectKey: 'pub_smoke',
      environment: 'test',
      service: 'web',
      release: 'shop-1',
      buildId: 'web-1',
      persistence: 'localStorage',
      events: { smoke_event: { action: { type: 'string' } } },
    });
    const identity = browser.getIdentity();
    const view = browser.track('smoke_event', { action: '商品页 🌏' });
    browser.identify('buyer');
    const cart = browser.track('smoke_event', { action: 'cart' });
    const ack = await browser.close({ timeoutMs: 5000 });
    return { identity, view, cart, ack };
  }, collector);
  const { deviceId, sessionId } = visit.identity;
  expect(deviceId).toBeTruthy();
  expect(visit.ack).toEqual({
    acknowledgedIds: [visit.view, visit.cart],
    pendingIds: [],
    timedOut: false,
    droppedCount: 0,
  });
  const sdk = await serverSdk();
  const server = sdk.createServerClient({
    endpoint: collector,
    writeToken: fixture.writeToken,
    projectId: fixture.projectId,
    environment: 'test',
    service: 'api',
    release: 'shop-1',
    buildId: 'api-1',
    compression: 'gzip',
    events: { order_paid: { cents: { type: 'number' }, returning: { type: 'boolean' } } },
  });
  const order = randomUUID();
  try {
    expect(
      server.track(
        'order_paid',
        { cents: 1299, returning: false },
        { eventId: order, userId: 'buyer', requestId: 'checkout' },
      ),
    ).toBe(order);
    expect((await server.flush({ timeoutMs: 5000 })).acknowledgedIds).toEqual([order]);
    expect(await server.profileSet('buyer', { tier: 'gold', cart: 'open' })).toBe(true);
    expect(await server.profileSetOnce('buyer', { tier: 'trial', origin: 'shop' })).toBe(true);
    expect(await server.profileUnset('buyer', ['cart'])).toBe(true);
    expect(
      await Promise.all([1, 2, 3].map((n) => server.profileIncrement('buyer', { points: n }))),
    ).toEqual([true, true, true]);
  } finally {
    await server.close();
  }
  const timeline = () =>
    api<UserTimelineResponse>(
      '/v1/users/buyer/timeline?environment=test&' + new URLSearchParams(range()),
    );
  const ids = (items: StoredEvent[]) => items.map((item) => item.id).sort();
  expect(ids((await timeline()).events)).toEqual([visit.cart!, order].sort());
  const link = (user_id: string) =>
    api('/v1/profiles/server', {
      write: true,
      body: {
        schema_version: '1',
        environment: 'test',
        service: 'web',
        device_id: deviceId,
        user_id,
        set: { active: true },
      },
    });
  await link('buyer');
  const linked = await timeline();
  expect(ids(linked.events)).toEqual([visit.view!, visit.cart!, order].sort());
  expect(linked.profile?.properties).toEqual({
    tier: 'gold',
    origin: 'shop',
    points: 6,
    active: true,
  });
  expect(linked.linked_device_ids).toEqual([deviceId]);
  const funnel = async () =>
    (
      await api<AnalyticsFunnelResponse>('/v1/analytics/funnel', {
        body: {
          environment: 'test',
          ...range(),
          window_seconds: 300,
          steps: [
            { name: 'smoke_event', service: 'web' },
            { name: 'order_paid', service: 'api' },
          ],
        },
      })
    ).steps.map((step) => step.users);
  const automated = linked.events.filter((row) => row.source === 'browser');
  expect(automated).toHaveLength(2);
  expect(automated.every((row) => row.context?.device_type === 'bot')).toBe(true);
  expect(await funnel()).toEqual([0, 0]);
  const control = randomUUID();
  const response = await fetch(collector + '/v1/ingest/browser', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      schema_version: '1',
      environment: 'test',
      service: 'web',
      project_key: 'pub_smoke',
      release: 'shop-1',
      build_id: 'web-1',
      events: [
        {
          id: control,
          kind: 'event',
          name: 'smoke_event',
          occurred_at: automated.find((row) => row.id === visit.view)!.occurred_at,
          context: { device_id: deviceId, session_id: sessionId },
          properties: { action: 'control' },
        },
      ],
    }),
  });
  expect(await response.json()).toMatchObject({
    acknowledged: [{ id: control, status: 'stored' }],
  });
  expect(await funnel()).toEqual([1, 1]);
  await link('second');
  expect(ids((await timeline()).events)).toEqual([visit.view!, visit.cart!, order, control].sort());
  const second = await api<UserTimelineResponse>(
    '/v1/users/second/timeline?environment=test&' + new URLSearchParams(range()),
  );
  expect(second.linked_device_ids).toEqual([deviceId]);
  expect(ids(second.events)).toEqual([]);
  const events = await reconcile(stack, 4);
  expect(events.get(visit.view!)).toMatchObject({
    source: 'browser',
    service: 'web',
    properties: { action: '商品页 🌏' },
    context: { device_id: deviceId, session_id: sessionId },
  });
  expect(events.get(visit.view!)?.context?.user_id).toBeUndefined();
  expect(events.get(visit.cart!)).toMatchObject({
    properties: { action: 'cart' },
    context: { user_id: 'buyer' },
  });
  expect(events.get(order)).toMatchObject({
    source: 'server',
    service: 'api',
    properties: { cents: 1299, returning: false },
    context: { user_id: 'buyer', request_id: 'checkout' },
  });
});

test('Chromium survives offline tab loss and a lost committed response without a duplicate', async ({
  stack,
  context,
  page,
}) => {
  const options = {
    endpoint: stack.collector,
    environment: 'test',
    service: 'web',
    projectKey: 'pub_smoke',
    release: 'offline',
    buildId: 'offline-1',
    offlineQueue: true,
    persistence: 'localStorage' as const,
    events: { smoke_event: { action: { type: 'string' as const } } },
    limits: { retryBaseMs: 100 },
  };
  const target = stack.collector + '/v1/ingest/browser';
  await page.goto(stack.origin);
  const client = await page.evaluateHandle(async (config) => {
    const url = '/browser.js';
    const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(url);
    return sdk.createBrowserClient(config);
  }, options);
  await context.setOffline(true);
  const offline = await client.evaluate(async (browser) => {
    browser.identify('buyer');
    const id = browser.track('smoke_event', { action: 'offline' });
    const identity = browser.getIdentity();
    const result = await browser.flush({ timeoutMs: 250 });
    return { id, identity, result };
  });
  expect(offline.result).toMatchObject({
    pendingIds: [offline.id],
    acknowledgedIds: [],
    timedOut: true,
  });
  await page.close();
  expect((await stack.sql.query('SELECT event_id FROM telemetry.telemetry_events')).rows).toEqual(
    [],
  );
  await context.setOffline(false);
  const next = await context.newPage();
  await next.goto(stack.origin);
  await setConnection(next, true);
  let lost: IngestResponse | undefined;
  await next.route(
    target,
    async (route) => {
      const response = await route.fetch({ timeout: 5000 });
      lost = (await response.json()) as IngestResponse;
      await route.abort('failed');
    },
    { times: 1 },
  );
  const [retry, restored] = await Promise.all([
    next.waitForResponse((res) => res.url() === target && res.request().method() === 'POST', {
      timeout: 10000,
    }),
    next.evaluate(async (config) => {
      const url = '/browser.js';
      const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(url);
      const browser = sdk.createBrowserClient(config);
      return browser.close({ timeoutMs: 5000 });
    }, options),
  ]);
  expect(lost?.acknowledged).toMatchObject([{ id: offline.id, status: 'stored' }]);
  expect(((await retry.json()) as IngestResponse).acknowledged).toEqual([
    { ...lost!.acknowledged[0], status: 'already_present' },
  ]);
  expect(restored).toEqual({
    acknowledgedIds: [offline.id],
    pendingIds: [],
    timedOut: false,
    droppedCount: 0,
  });
  const events = await reconcile(stack, 1);
  const ack = lost!.acknowledged[0];
  expect(events.get(offline.id!)).toMatchObject({
    source: 'browser',
    properties: { action: 'offline' },
    context: {
      user_id: 'buyer',
      device_id: offline.identity.deviceId,
      session_id: offline.identity.sessionId,
    },
    received_at: ack.received_at,
    retain_until: ack.retain_until,
  });
});

test.describe('one event per second', () => {
  test.use({ limitedBrowser: true });
  test('Chromium recovers from a real 429 with both events acknowledged once', async ({
    stack,
    page,
  }) => {
    await page.goto(stack.origin);
    const statuses: number[] = [];
    page.on('response', (res) => {
      if (res.url() === stack.collector + '/v1/ingest/browser' && res.request().method() === 'POST')
        statuses.push(res.status());
    });
    const { first, second, warm, recovered } = await page.evaluate(async (endpoint) => {
      const url = '/browser.js';
      const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(url);
      const browser = sdk.createBrowserClient({
        endpoint,
        environment: 'test',
        service: 'web',
        projectKey: 'pub_smoke',
        events: { smoke_event: { action: { type: 'string' } } },
        limits: { retryBaseMs: 50 },
      });
      const first = browser.track('smoke_event', { action: 'view' });
      const warm = await browser.flush({ timeoutMs: 5000 });
      const second = browser.track('smoke_event', { action: 'purchase' });
      const recovered = await browser.close({ timeoutMs: 5000 });
      return { first, second, warm, recovered };
    }, stack.collector);
    expect(statuses).toEqual([200, 429, 200]);
    expect(warm.acknowledgedIds).toEqual([first]);
    expect(recovered).toEqual({
      acknowledgedIds: [second],
      pendingIds: [],
      timedOut: false,
      droppedCount: 0,
    });
    const events = await reconcile(stack, 2);
    expect(events.get(first!)?.properties).toEqual({ action: 'view' });
    expect(events.get(second!)?.properties).toEqual({ action: 'purchase' });
  });
});
