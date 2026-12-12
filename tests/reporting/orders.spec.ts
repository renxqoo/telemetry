import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, serverSdk } from './runtime.js';
import { range, reconcile } from './reconcile.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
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
  const sum = await api<AnalyticsQueryResponse>('/v1/analytics/query', {
    body: {
      environment: 'test',
      ...period,
      kind: 'event',
      event_name: 'order_paid',
      metric: 'sum',
      metric_property: 'prop.cents',
    },
  });
  expect(sum.rows).toEqual([{ group: {}, value: 136503, event_count: 523, unique_users: 17 }]);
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
