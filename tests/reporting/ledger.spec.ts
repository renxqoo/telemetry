import { test, serverSdk } from './runtime.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { reconcile, reconcileSpans } from './reconcile.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { StoredEvent, EventPage } from '../../packages/protocol/src/types.js';
import type { StoredSpan, SpanPage } from '../../packages/protocol/src/traces/types.js';

const count = 30_000;
test('checkout ledger matches real SDK calls, receipts, API, CLI and span linkage', async ({
  stack,
}) => {
  test.setTimeout(180000);
  const { sql, api, collector, fixture } = stack;
  await using cleanup = new AsyncDisposableStack();
  const { createTelemetry } = await serverSdk();
  const sdk = createTelemetry({
    endpoint: collector,
    projectId: fixture.projectId,
    environment: 'test',
    service: 'api',
    release: 'flow-2026',
    buildId: 'sdk-check',
    writeToken: fixture.writeToken,
    captureStackFrames: false,
    compression: 'gzip',
    traceSampleRate: 1,
  });
  cleanup.defer(async () => {
    await sdk.close({ timeoutMs: 10000 });
  });
  const from = new Date(Date.now() - 60000).toISOString();
  const orders = new Map<
    string,
    {
      occurredAt: string;
      requestId: string;
      userId: string;
      seq: number;
      failed: boolean;
      cents: number;
      traceId: string;
      spanId: string;
    }
  >();
  const traces = new Map<string, string>();
  const online = { events: 0, spans: 0, requests: 0 };
  const service = createServer(async (req, res) => {
    try {
      const index = Number(req.url!.slice(1));
      const success = index % 20 !== 0;
      const tag = 'order-' + index;
      const accepted = await sdk.withSpan({ name: 'ts.gateway.call', kind: 2 }, async (span) => {
        span.setAttribute('order.tag', { type: 'string', value: tag });
        await delay(index % 3);
        span.setStatus(success ? 1 : 2);
        const options = {
          requestId: String(req.headers['x-call']),
          eventId: String(req.headers['x-eid']),
          userId: 'user-' + (index % 137),
          occurredAt: String(req.headers['x-time']),
        };
        const id = success
          ? sdk.track(
              'order_paid',
              { label: tag, cents: index, returning: index % 2 === 0 },
              options,
            )
          : sdk.captureError(new TypeError('Discard-this-text'), options);
        return { id, traceId: span.context.traceId, spanId: span.context.spanId };
      });
      res
        .writeHead(success ? 200 : 409, { 'content-type': 'application/json' })
        .end(JSON.stringify(accepted));
    } catch {
      res.writeHead(500).end();
    }
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  cleanup.defer(async () => {
    const closed = once(service, 'close');
    service.close();
    service.closeAllConnections();
    await closed;
  });
  const address = service.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const pg = (await sql.query('show server_version')).rows[0].server_version;
  function checkEvent(e: StoredEvent) {
    const expected = orders.get(e.id);
    assert.ok(expected, 'unexpected event ID');
    assert.equal(e.project_id, fixture.projectId);
    assert.equal(e.environment, 'test');
    assert.equal(e.source, 'server');
    assert.equal(e.service, 'api');
    assert.equal(e.release, 'flow-2026');
    assert.equal(e.build_id, 'sdk-check');
    assert.equal(e.occurred_at, expected.occurredAt);
    assert.equal(e.kind, expected.failed ? 'error' : 'event');
    assert.equal(e.name, expected.failed ? 'runtime.error' : 'order_paid');
    assert.deepEqual(e.context, {
      user_id: expected.userId,
      request_id: expected.requestId,
      trace_id: expected.traceId,
      span_id: expected.spanId,
    });
    assert.deepEqual(
      e.properties,
      expected.failed
        ? {}
        : {
            label: 'order-' + expected.seq,
            cents: expected.cents,
            returning: expected.seq % 2 === 0,
          },
    );
    if (expected.failed) {
      assert.equal(e.error?.type, 'TypeError');
      assert.equal(e.error?.handled, true);
      assert.ok(!JSON.stringify(e).includes('Discard-this-text'));
    } else assert.equal(e.error, undefined);
  }
  function checkSpan(s: StoredSpan) {
    const id = traces.get(s.trace_id);
    assert.ok(id, 'unexpected trace ID');
    const expected = orders.get(id)!;
    assert.equal(s.project_id, fixture.projectId);
    assert.equal(s.environment, 'test');
    assert.equal(s.service, 'api');
    assert.equal(s.span_id, expected.spanId);
    assert.equal(s.name, 'ts.gateway.call');
    assert.equal(s.parent_span_id, null);
    assert.equal(s.status.code, expected.failed ? 2 : 1);
    assert.deepEqual(s.attributes, [
      { key: 'order.tag', value: { type: 'string', value: 'order-' + expected.seq } },
    ]);
    assert.equal(
      BigInt(s.end_time_unix_nano) - BigInt(s.start_time_unix_nano),
      BigInt(s.duration_ns),
    );
  }
  const endpoint = 'http://127.0.0.1:' + address.port + '/';
  for (let start = 0; start < count; start += 100) {
    const t = Date.now();
    const batch = new Set<string>();
    for (let offset = 0; offset < 100; offset += 20) {
      await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const seq = start + offset + i;
          const requestId = randomUUID(),
            id = randomUUID(),
            occurredAt = new Date(Date.now() - 12345 - seq).toISOString();
          const r = await fetch(endpoint + seq, {
            headers: { 'x-eid': id, 'x-call': requestId, 'x-time': occurredAt },
            signal: AbortSignal.timeout(5000),
          });
          const failed = seq % 20 === 0;
          assert.equal(r.status, failed ? 409 : 200);
          const receipt = (await r.json()) as { id: string; traceId: string; spanId: string };
          assert.equal(receipt.id, id);
          assert.ok(!traces.has(receipt.traceId));
          traces.set(receipt.traceId, id);
          batch.add(id);
          orders.set(id, {
            requestId,
            userId: 'user-' + (seq % 137),
            seq,
            failed,
            occurredAt,
            cents: seq,
            traceId: receipt.traceId,
            spanId: receipt.spanId,
          });
        }),
      );
    }
    const done = await sdk.flush({ timeoutMs: 10000 });
    assert.equal(done.events.timedOut, false);
    assert.equal(done.events.pendingIds.length, 0);
    assert.equal(done.events.droppedCount, 0);
    assert.equal(done.traces?.timedOut, false);
    assert.equal(done.traces?.pendingSpans, 0);
    assert.equal(done.traces?.unconfirmedSpans, 0);
    assert.equal(done.traces?.droppedSpans, 0);
    assert.equal(done.traces?.rejectedSpans, 0);
    const params = new URLSearchParams({
      environment: 'test',
      limit: '100',
      from,
      to: new Date(Date.now() + 60_000).toISOString(),
    });
    const ep = await api<EventPage>('/v1/events?' + params);
    const sp = await api<SpanPage>('/v1/spans?' + params);
    assert.equal(ep.items.length, 100);
    assert.equal(sp.items.length, 100);
    assert.deepEqual(new Set(ep.items.map((e) => e.id)), batch);
    assert.deepEqual(new Set(sp.items.map((s) => traces.get(s.trace_id))), batch);
    ep.items.forEach(checkEvent);
    sp.items.forEach(checkSpan);
    online.events += ep.items.length;
    online.spans += sp.items.length;
    online.requests += 2;
    if ((start + 100) % 5000 === 0) console.log('Sent', start + 100);
    await delay(Math.max(0, 110 - (Date.now() - t)));
  }
  const diagnostics = sdk.getDiagnostics();
  assert.deepEqual(diagnostics.events.dropped, {});
  assert.equal(diagnostics.traces?.counts.confirmed, count);
  assert.equal(diagnostics.traces?.activeSpans, 0);
  assert.equal(diagnostics.traces?.queuedBytes, 0);
  const to = new Date(Date.now() + 60000).toISOString();

  const events = await reconcile(stack, count, { from, to });
  const spans = await reconcileSpans(stack, count, { from, to });
  events.forEach(checkEvent);
  spans.forEach(checkSpan);
  assert.equal(new Set(spans.map((s) => s.trace_id)).size, count);
  const paid = Array.from(orders.values()).filter((x) => !x.failed);
  const expected = {
    event_count: paid.length,
    unique_users: new Set(paid.map((x) => x.userId)).size,
    value: paid.reduce((sum, x) => sum + x.cents, 0),
  };
  const sum = await api<{ rows: unknown[] }>('/v1/analytics/query', {
    body: {
      environment: 'test',
      from,
      to,
      kind: 'event',
      event_name: 'order_paid',
      metric: 'sum',
      metric_property: 'prop.cents',
    },
  });
  assert.deepEqual(sum.rows, [{ group: {}, ...expected }]);
  const failures = count - paid.length;
  const rollups = (
    await sql.query(`
    SELECT
      (SELECT sum(event_count)::int FROM telemetry.event_rollups_hourly WHERE kind='event') AS paid,
      (SELECT sum(event_count)::int FROM telemetry.event_rollups_hourly WHERE kind='error') AS errors,
      (SELECT sum(event_count)::int FROM telemetry.issue_shards) AS issue_occurrences,
      (SELECT sum(span_count)::int FROM telemetry.trace_rollups_hourly) AS spans,
      (SELECT sum(error_count)::int FROM telemetry.trace_rollups_hourly) AS failed_spans,
      (SELECT sum(duration_sum_ns)::text FROM telemetry.trace_rollups_hourly) AS duration_ns,
      (SELECT sum(n)::int FROM telemetry.trace_rollups_hourly, unnest(hist_buckets) AS n) AS histogram_samples,
      (SELECT sum(row_count)::int FROM telemetry.query_audit WHERE query_kind='events') AS event_rows_read,
      (SELECT sum(row_count)::int FROM telemetry.trace_query_audit WHERE query_kind='spans') AS span_rows_read
  `)
  ).rows[0];
  assert.deepEqual(rollups, {
    paid: paid.length,
    errors: failures,
    issue_occurrences: failures,
    spans: count,
    failed_spans: failures,
    duration_ns: spans.reduce((total, span) => total + BigInt(span.duration_ns), 0n).toString(),
    histogram_samples: count,
    event_rows_read: online.events + events.size * 2,
    span_rows_read: online.spans + spans.length,
  });
  const report = {
    postgres: pg,
    input: count,
    successfulOrders: paid.length,
    controlledFailures: failures,
    rollups,
    matchedEvents: events.size,
    matchedSpans: spans.length,
    duringIngestion: online,
    aggregate: expected,
  };
  console.log(JSON.stringify(report));
  await test.info().attach('checkout.json', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });
});
