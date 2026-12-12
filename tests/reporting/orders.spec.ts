import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, serverSdk } from './runtime.js';
import { range, reconcile } from './reconcile.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AnalyticsFunnelResponse,
  AnalyticsPathResponse,
  AnalyticsRetentionResponse,
  AnalyticsQueryResponse,
  AnalyticsTimeseriesResponse,
  IngestRejectionsResponse,
} from '../../packages/protocol/src/types.js';

test('multi-page CLI imports, duplicate races and rejected batches conserve orders and revenue', async ({
  stack,
}) => {
  const { api, cli, sql, directory } = stack;
  const file = join(directory, 'orders.ndjson');
  const occurred_at = new Date(Date.now() - 3600000).toISOString();
  const orders = Array.from({ length: 523 }, (_, i) => ({
    id: randomUUID(),
    kind: 'event',
    name: 'order_paid',
    occurred_at,
    context: { user_id: 'buyer-' + (i % 17), request_id: 'payment-' + i },
    properties: { cents: i, returning: i % 2 === 0, label: i % 3 ? '支付 #' + i + ' 🧾' : null },
  }));
  await writeFile(file, orders.map((order) => JSON.stringify(order)).join('\n'));
  async function upload(writer: typeof cli, dry = false) {
    const result = await writer(
      'import',
      '--file',
      file,
      '--service',
      'api',
      '--release',
      'sales',
      '--build_id',
      'api-2',
      '--dry_run',
      String(dry),
    );
    return JSON.parse(result.stdout) as { accepted: number; duplicate: number; rejected: number };
  }
  expect(await upload(cli, true)).toMatchObject({
    dry_run: true,
    accepted: 523,
    duplicate: 0,
    rejected: 0,
    batches: 27,
  });
  const counts = async () =>
    (
      await sql.query(
        'SELECT (SELECT count(*)::int FROM telemetry.telemetry_events) AS events,(SELECT count(*)::int FROM telemetry.ingest_receipts) AS receipts',
      )
    ).rows[0];
  expect(await counts()).toEqual({ events: 0, receipts: 0 });
  const second = await stack.secondWriter();
  const results = await Promise.all([upload(cli), upload(second)]);
  for (const result of results) {
    expect(result.rejected).toBe(0);
    expect(result.accepted + result.duplicate).toBe(523);
  }
  expect(results[0].accepted + results[1].accepted).toBe(523);
  expect(results[0].duplicate + results[1].duplicate).toBe(523);
  expect(await counts()).toEqual({ events: 523, receipts: 523 });
  const first = orders[0];
  const send = (events: unknown[], status: number) =>
    api('/v1/ingest/server', {
      write: true,
      status,
      body: {
        schema_version: '1',
        environment: 'test',
        service: 'api',
        release: 'sales',
        build_id: 'api-2',
        events,
      },
    });
  const fresh = { ...first, id: randomUUID() };
  await send([fresh, { ...first, properties: { cents: 1 } }], 409);
  await send([fresh, { ...first, id: randomUUID(), properties: { cents: -1 } }], 422);
  const events = await reconcile(stack, 523);
  for (const order of orders) {
    expect(events.get(order.id)).toMatchObject(order);
  }
  const period = range();
  const metric = (metric: 'sum' | 'p95', group_by?: string[]) =>
    api<AnalyticsQueryResponse>('/v1/analytics/query', {
      body: {
        environment: 'test',
        ...period,
        kind: 'event',
        event_name: 'order_paid',
        metric,
        metric_property: 'prop.cents',
        group_by,
      },
    });
  const sum = await metric('sum');
  expect(sum.rows).toEqual([{ group: {}, value: 136503, event_count: 523, unique_users: 17 }]);
  const percentile = await metric('p95');
  expect(percentile.rows).toEqual([
    { group: {}, value: 495.9, event_count: 523, unique_users: 17 },
  ]);
  const segments = await metric('sum', ['prop.returning']);
  expect(segments.rows).toHaveLength(2);
  expect(segments.rows).toEqual(
    expect.arrayContaining([
      { group: { 'prop.returning': 'true' }, value: 68382, event_count: 262, unique_users: 17 },
      { group: { 'prop.returning': 'false' }, value: 68121, event_count: 261, unique_users: 17 },
    ]),
  );
  const query = new URLSearchParams({ environment: 'test', ...period });
  const top = await api<{ items: unknown[] }>('/v1/analytics/top?' + query);
  expect(top.items).toMatchObject([{ key: 'order_paid', service: 'api', count: 523 }]);
  const series = await api<AnalyticsTimeseriesResponse>('/v1/analytics/timeseries?' + query);
  expect(series.points.reduce((total, p) => total + p.event_count, 0)).toBe(523);
  const audits = await sql.query(
    "SELECT sum(row_count)::int AS total FROM telemetry.query_audit WHERE query_kind='events'",
  );
  expect(audits.rows[0].total).toBe(1046);
  console.log('Orders: 523 stored, 523 duplicates, 17 buyers, 136503 cents, 0 partial writes');
});

test('server SDK salvages valid neighbors of rejected and conflicting events with their original IDs', async ({
  stack,
}) => {
  const sdk = await serverSdk();
  const client = sdk.createServerClient({
    endpoint: stack.collector,
    projectId: stack.fixture.projectId,
    environment: 'test',
    service: 'api',
    writeToken: stack.fixture.writeToken,
    compression: 'gzip',
    events: { order_paid: { cents: { type: 'number' } } },
    limits: { retryBaseMs: 100 },
  });
  const expected = new Map<string, number>();
  try {
    const original = randomUUID();
    for (const [i, bad] of ['missing', 'conflict'].entries()) {
      const left = i === 0 ? original : randomUUID();
      const right = randomUUID();
      const rejected = i === 0 ? randomUUID() : original;
      expect(client.track('order_paid', { cents: 10 + i }, { eventId: left })).toBe(left);
      expect(
        client.track('order_paid', bad === 'missing' ? {} : { cents: 999 }, { eventId: rejected }),
      ).toBe(rejected);
      expect(client.track('order_paid', { cents: 20 + i }, { eventId: right })).toBe(right);
      const result = await client.flush({ timeoutMs: 5000 });
      expect(result.acknowledgedIds.sort()).toEqual([left, right].sort());
      expect(result).toMatchObject({ pendingIds: [], timedOut: false, droppedCount: 1 });
      expected.set(left, 10 + i);
      expected.set(right, 20 + i);
    }
    expect(client.getDiagnostics().dropped).toEqual({ invalid_event: 1, event_conflict: 1 });
  } finally {
    await client.close();
  }
  const events = await reconcile(stack, 4);
  for (const [id, cents] of expected) expect(events.get(id)?.properties).toEqual({ cents });
  const rejects = await stack.api<IngestRejectionsResponse>(
    '/v1/diagnostics/rejections?environment=test&' + new URLSearchParams(range()),
  );
  expect(rejects.items).toMatchObject([
    { event_name: 'order_paid', reason: 'missing_required_property', source: 'server' },
  ]);
});

test('out-of-order checkout separates funnel conversion, path counts, UV and same-day retention', async ({
  stack,
}) => {
  const { createServerClient } = await serverSdk();
  const sdk = createServerClient({
    endpoint: stack.collector,
    environment: 'test',
    service: 'api',
    projectId: stack.fixture.projectId,
    writeToken: stack.fixture.writeToken,
    events: {
      smoke_event: { action: { type: 'string' } },
      cart_added: {},
      order_paid: { cents: { type: 'number' } },
    },
  });
  const base = Date.now() - 180000;
  const view = 'smoke_event',
    cart = 'cart_added',
    paid = 'order_paid';
  function send(userId: string, step: string, second: number) {
    const props = step === view ? { action: 'visit' } : step === paid ? { cents: 250 } : {};
    const id = sdk.track(step, props, { userId, occurredAt: new Date(base + second * 1000) });
    expect(id).toBeTruthy();
    return id!;
  }
  const ids: string[] = [];
  try {
    ids.push(send('ordered', paid, 40), send('ordered', cart, 10), send('ordered', view, 0));
    ids.push(send('direct', view, 0), send('direct', paid, 20));
    ids.push(send('abandoned', cart, 10), send('abandoned', view, 0));
    ids.push(send('late', view, 0), send('late', cart, 15), send('late', paid, 61));
    ids.push(send('other', paid, 5));
    expect((await sdk.flush()).acknowledgedIds.sort()).toEqual(ids.sort());
  } finally {
    await sdk.close();
  }
  const period = range();
  const events = await reconcile(stack, 11, period);
  const days = new Set([...events.values()].map((event) => event.received_at.slice(0, 10)));
  expect(days.size).toBe(1);
  const scope = { environment: 'test', ...period };
  const funnel = await stack.api<AnalyticsFunnelResponse>('/v1/analytics/funnel', {
    body: { ...scope, window_seconds: 60, steps: [view, cart, paid].map((name) => ({ name })) },
  });
  expect(funnel.steps.map((step) => step.users)).toEqual([4, 3, 1]);
  expect(funnel.steps[2].conversion_from_start).toBe(0.25);
  const path = await stack.api<AnalyticsPathResponse>('/v1/analytics/path', {
    body: { ...scope, anchor_event: view, max_steps: 3, session_gap_seconds: 300 },
  });
  expect(path.total_actors).toBe(4);
  expect(path.top_paths).toHaveLength(3);
  expect(path.top_paths).toEqual(
    expect.arrayContaining([
      { path: [view, cart, paid], count: 2, unique_users: 2 },
      { path: [view, paid], count: 1, unique_users: 1 },
      { path: [view, cart], count: 1, unique_users: 1 },
    ]),
  );
  const series = await stack.api<AnalyticsTimeseriesResponse>(
    '/v1/analytics/timeseries?' + new URLSearchParams({ ...scope, granularity: 'day' }),
  );
  expect(series.points).toMatchObject([{ event_count: 11, unique_users: 5 }]);
  const retention = await stack.api<AnalyticsRetentionResponse>(
    '/v1/analytics/retention?' +
      new URLSearchParams({ ...scope, cohort_event: view, return_event: paid, periods: '1' }),
  );
  expect(retention.cohorts).toEqual([
    { cohort_day: [...days][0], cohort_size: 4, retained: [3, 0], rates: [0.75, 0] },
  ]);
});
