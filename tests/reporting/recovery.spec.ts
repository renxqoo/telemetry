import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, serverSdk } from './runtime.js';
import { range, reconcile, reconcileSpans } from './reconcile.js';
import type {
  AnalyticsTimeseriesResponse,
  IngestResponse,
} from '../../packages/protocol/src/types.js';

async function storageMetrics(service: string) {
  const response = await fetch(service + '/metrics', { signal: AbortSignal.timeout(2000) });
  expect(response.ok).toBe(true);
  const text = await response.text();
  return {
    pending: Number(text.match(/^telemetry_storage_pending_cleanup\{node="local"\} (\d+)$/m)?.[1]),
    incidents: Number(
      text.match(
        /^telemetry_storage_incidents_total\{code="backend_cleanup_failed",node="local"\} (\d+)$/m,
      )?.[1],
    ),
  };
}

for (const target of ['collector', 'postgres', 'receipt lock'] as const) {
  test(`pending events and spans survive a temporary ${target} outage without duplicate delivery`, async ({
    stack,
  }) => {
    const { createTelemetry } = await serverSdk();
    const retry = { retryBaseMs: 500 };
    const failures = new Map<string, unknown>();
    const client = createTelemetry({
      endpoint: stack.collector,
      writeToken: stack.fixture.writeToken,
      projectId: stack.fixture.projectId,
      environment: 'test',
      service: 'api',
      limits: retry,
      traceLimits: retry,
      transport: async (input, init) => {
        const response = await fetch(input, init);
        if (response.status === 503)
          failures.set(new URL(response.url).pathname, await response.clone().json());
        return response;
      },
    });
    function submit(action: string) {
      return client.withSpan({ name: 'ts.gateway.call' }, (span) => {
        const id = randomUUID();
        expect(
          client.track('smoke_event', { action }, { eventId: id, userId: 'returning-buyer' }),
        ).toBe(id);
        return { id, action, trace: span.context.traceId, span: span.context.spanId };
      });
    }
    const sent: ReturnType<typeof submit>[] = [];
    try {
      sent.push(submit('before'));
      const first = await client.flush({ timeoutMs: 5000 });
      expect(first.events.acknowledgedIds).toEqual([sent[0].id]);
      expect(first.traces?.confirmedSpans).toBe(1);
      await stack.duringOutage(target, async () => {
        sent.push(submit('during'));
        const pending = await client.flush({ timeoutMs: 250 });
        if (target === 'receipt lock') {
          await expect.poll(() => failures.size, { timeout: 2000 }).toBe(2);
          expect(failures.get('/v1/ingest/server')).toMatchObject({
            error: { code: 'storage_unavailable', retryable: true, outcome: 'not_committed' },
          });
          expect(failures.get('/v1/traces')).toMatchObject({ code: 14 });
          const counts = await stack.sql.query(`SELECT
            (SELECT count(*)::int FROM telemetry.ingest_receipts) AS events,
            (SELECT count(*)::int FROM telemetry.span_receipts) AS spans`);
          expect(counts.rows).toEqual([{ events: 1, spans: 1 }]);
        }
        expect(pending.events).toEqual({
          acknowledgedIds: [],
          pendingIds: [sent[1].id],
          droppedCount: 0,
          timedOut: true,
        });
        expect(pending.traces).toMatchObject({
          confirmedSpans: 0,
          pendingSpans: 1,
          droppedSpans: 0,
          rejectedSpans: 0,
          timedOut: true,
        });
        if (target === 'postgres') {
          await expect
            .poll(async () => (await storageMetrics(stack.collector)).pending, { timeout: 1000 })
            .toBeGreaterThan(0);
        }
      });
      sent.push(submit('after'));
      const recovered = await client.flush({ timeoutMs: 15000 });
      expect(recovered.events).toMatchObject({ pendingIds: [], timedOut: false, droppedCount: 0 });
      expect(recovered.traces).toMatchObject({
        pendingSpans: 0,
        droppedSpans: 0,
        rejectedSpans: 0,
        unconfirmedSpans: 0,
        timedOut: false,
      });
      expect(client.getDiagnostics().events.dropped).toEqual({});
    } finally {
      await client.close();
    }
    if (target === 'postgres') {
      for (const service of [stack.collector, stack.query]) {
        await expect
          .poll(
            async () => {
              const health = await fetch(service + '/ready', { signal: AbortSignal.timeout(2000) });
              const ready = (await health.json()) as { ready: boolean };
              const { pending, incidents } = await storageMetrics(service);
              return { ready: ready.ready, pending, recorded: incidents > 0 };
            },
            { timeout: 6000, message: 'database restart must clear the pending cleanup gauge' },
          )
          .toEqual({ ready: true, pending: 0, recorded: true });
      }
    }
    const events = await reconcile(stack, sent.length);
    const spans = await reconcileSpans(stack, sent.length);
    for (const { id, action, trace, span } of sent) {
      expect(events.get(id)).toMatchObject({
        properties: { action },
        context: { user_id: 'returning-buyer', trace_id: trace, span_id: span },
      });
      expect(spans).toContainEqual(
        expect.objectContaining({ trace_id: trace, span_id: span, name: 'ts.gateway.call' }),
      );
    }
  });
}

test('a 503 after commit retries 20 orders and spans without changing timestamps or doubling analytics', async ({
  stack,
}) => {
  const { createTelemetry } = await serverSdk();
  const receipts = {
    '/v1/ingest/server':
      'SELECT event_id,first_received_at,retain_until FROM telemetry.ingest_receipts ORDER BY event_id',
    '/v1/traces':
      'SELECT trace_id,span_id,first_received_at,retain_until FROM telemetry.span_receipts ORDER BY trace_id,span_id',
  };
  const original = new Map<string, unknown[]>();
  const replay: IngestResponse['acknowledged'] = [];
  const client = createTelemetry({
    endpoint: stack.collector,
    projectId: stack.fixture.projectId,
    environment: 'test',
    service: 'api',
    writeToken: stack.fixture.writeToken,
    transport: async (input, init) => {
      const response = await fetch(input, init);
      const path = new URL(response.url).pathname;
      if (response.status !== 200) return response;
      if (original.has(path)) {
        if (path === '/v1/ingest/server')
          replay.push(...((await response.clone().json()) as IngestResponse).acknowledged);
        return response;
      }
      await response.arrayBuffer();
      const sql = receipts[path as keyof typeof receipts];
      original.set(path, (await stack.sql.query(sql)).rows);
      const payload =
        path === '/v1/traces'
          ? { code: 14, message: 'Commit confirmation unavailable.' }
          : {
              request_id: randomUUID(),
              error: {
                code: 'confirmation_unknown',
                message: 'Commit confirmation unavailable.',
                retryable: true,
                outcome: 'unknown',
              },
            };
      return Response.json(payload, { status: 503, headers: { 'retry-after': '1' } });
    },
  });
  const sent = Array.from({ length: 20 }, (_, i) =>
    client.withSpan({ name: 'ts.gateway.call' }, (span) => ({
      id: client.track('order_paid', { cents: i }, { userId: 'buyer' })!,
      trace: span.context.traceId,
      span: span.context.spanId,
    })),
  );
  try {
    const result = await client.flush({ timeoutMs: 10000 });
    expect(result.events.acknowledgedIds.sort()).toEqual(sent.map((row) => row.id).sort());
    expect(result.traces).toMatchObject({
      confirmedSpans: 20,
      droppedSpans: 0,
      unconfirmedSpans: 0,
      rejectedSpans: 0,
      pendingSpans: 0,
    });
  } finally {
    await client.close();
  }
  expect(replay).toHaveLength(sent.length);
  expect(replay.map(({ id, status }) => ({ id, status }))).toEqual(
    expect.arrayContaining(sent.map(({ id }) => ({ id, status: 'already_present' }))),
  );
  for (const [path, sql] of Object.entries(receipts)) {
    expect(original.get(path)).toHaveLength(20);
    expect((await stack.sql.query(sql)).rows).toEqual(original.get(path));
  }
  const metrics = await (
    await fetch(stack.collector + '/metrics', { signal: AbortSignal.timeout(2000) })
  ).text();
  expect(metrics.split('\n')).toContain('telemetry_traces_duplicate_total 20');
  const period = range();
  const events = await reconcile(stack, 20, period);
  const spans = await reconcileSpans(stack, 20, period);
  for (const { id, trace, span } of sent) {
    expect(events.get(id)?.context).toMatchObject({ trace_id: trace, span_id: span });
    expect(spans).toContainEqual(expect.objectContaining({ trace_id: trace, span_id: span }));
  }
  const series = await stack.api<AnalyticsTimeseriesResponse>(
    '/v1/analytics/timeseries?' + new URLSearchParams({ environment: 'test', ...period }),
  );
  expect(series.points.reduce((n, p) => n + p.event_count, 0)).toBe(20);
  expect(series.points.reduce((n, p) => n + p.span_count, 0)).toBe(20);
});

test('a full server queue reports refused and evicted orders separately and preserves every reserved error', async ({
  stack,
}) => {
  const { createServerClient } = await serverSdk();
  const client = createServerClient({
    endpoint: stack.collector,
    projectId: stack.fixture.projectId,
    environment: 'test',
    service: 'api',
    writeToken: stack.fixture.writeToken,
    events: { order_paid: { cents: { type: 'number' } } },
    captureStackFrames: false,
  });
  const accepted = new Map<string, number>();
  const refused: string[] = [];
  const errors = new Set<string>();
  const pending = new Set<string>();
  try {
    await stack.duringOutage('receipt lock', async () => {
      for (let cents = 1; cents <= 180; cents++) {
        const eventId = randomUUID();
        const id = client.track('order_paid', { cents }, { eventId });
        if (id === null) refused.push(eventId);
        else {
          expect(id).toBe(eventId);
          accepted.set(id, cents);
        }
      }
      expect(accepted.size).toBe(150);
      expect(refused).toHaveLength(30);
      for (let i = 0; i < 60; i++) {
        const id = randomUUID();
        expect(client.captureError(new TypeError('payment failure'), { eventId: id })).toBe(id);
        errors.add(id);
      }
      expect(client.getDiagnostics()).toMatchObject({
        queuedEvents: 200,
        dropped: { error_reserve: 30, evicted_event: 10 },
      });
      const waiting = await client.flush({ timeoutMs: 300 });
      expect(waiting).toMatchObject({ timedOut: true, acknowledgedIds: [], droppedCount: 0 });
      for (const id of waiting.pendingIds) pending.add(id);
      expect(pending.size).toBe(200);
      for (const id of errors) expect(pending.has(id)).toBe(true);
      expect(
        (await stack.sql.query('SELECT event_id FROM telemetry.ingest_receipts')).rows,
      ).toEqual([]);
    });
    const done = await client.flush({ timeoutMs: 15000 });
    expect(done).toMatchObject({ timedOut: false, pendingIds: [], droppedCount: 0 });
    expect(client.getDiagnostics().dropped).toEqual({ error_reserve: 30, evicted_event: 10 });
  } finally {
    await client.close();
  }
  const events = await reconcile(stack, 200);
  expect(new Set(events.keys())).toEqual(pending);
  for (const id of refused) expect(events.has(id)).toBe(false);
  for (const id of errors)
    expect(events.get(id)).toMatchObject({ kind: 'error', error: { type: 'TypeError' } });
  const evicted = [...accepted.keys()].filter((id) => !events.has(id));
  expect(evicted).toHaveLength(10);
  for (const [id, event] of events) {
    if (!errors.has(id)) {
      expect(accepted.has(id)).toBe(true);
      expect(event).toMatchObject({
        kind: 'event',
        name: 'order_paid',
        properties: { cents: accepted.get(id) },
      });
    }
  }
});
