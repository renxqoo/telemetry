import { expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { test, serverSdk } from './runtime.js';
import { range, reconcile, reconcileSpans } from './reconcile.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runGoCheckout } from '../support/go-checkout.js';
import type { SpanPage } from '../../packages/protocol/src/traces/types.js';
import type {
  AlertDelivery,
  AnalyticsTimeseriesResponse,
  ErrorIssue,
} from '../../packages/protocol/src/types.js';

test('server errors group across releases and only the fixed release triggers a regression delivery', async ({
  stack,
}) => {
  const { api, fixture, collector, origin, hooks } = stack;
  const sdk = await serverSdk();
  const rules = [];
  for (const kind of ['new_issue', 'issue_regression']) {
    const rule = await api<{ id: string }>('/v1/alerts/rules', {
      status: 201,
      body: {
        environment: 'test',
        name: kind,
        kind,
        enabled: true,
        service: 'api',
        source: 'server',
        window_seconds: 300,
        cooldown_seconds: 600,
        channels: [{ type: 'webhook', url: origin + '/hook' }],
      },
    });
    rules.push({ kind, id: rule.id });
  }
  const ids: string[] = [];
  async function report(release: string, userId: string) {
    const client = sdk.createServerClient({
      endpoint: collector,
      projectId: fixture.projectId,
      environment: 'test',
      service: 'api',
      release,
      writeToken: fixture.writeToken,
      captureStackFrames: false,
    });
    try {
      const id = client.captureError(new TypeError('PRIVATE_CHECKOUT_MESSAGE'), {
        userId,
        requestId: randomUUID(),
      });
      expect(id).toBeTruthy();
      expect((await client.flush({ timeoutMs: 5000 })).acknowledgedIds).toEqual([id]);
      ids.push(id!);
    } finally {
      await client.close();
    }
  }
  const issues = async () =>
    (
      await api<{ items: ErrorIssue[] }>(
        '/v1/issues?environment=test&' + new URLSearchParams(range()),
      )
    ).items;
  await report('1.0', 'ada');
  await report('1.1', 'bob');
  const list = await issues();
  expect(list).toMatchObject([
    {
      status: 'open',
      last_release: '1.1',
      event_count: 2,
      affected_users: 2,
      last_event_id: ids[1],
    },
  ]);
  const fingerprint = list[0].fingerprint;
  await api('/v1/issues/' + fingerprint + '?environment=test', {
    method: 'PATCH',
    body: { status: 'resolved', resolved_in_release: '2.0' },
  });
  await report('1.0', 'ada');
  expect(await issues()).toMatchObject([
    { fingerprint, status: 'resolved', event_count: 3, regression_count: 0 },
  ]);
  await report('2.0', 'ada');
  expect(await issues()).toMatchObject([
    {
      fingerprint,
      status: 'open',
      event_count: 4,
      affected_users: 2,
      regression_count: 1,
      last_release: '2.0',
    },
  ]);
  const events = await reconcile(stack, 4);
  for (const id of ids)
    expect(events.get(id)).toMatchObject({
      fingerprint,
      kind: 'error',
      error: { type: 'TypeError' },
    });
  const deliveries = async () =>
    (await api<{ items: AlertDelivery[] }>('/v1/alerts/deliveries?environment=test')).items;
  await expect
    .poll(async () => (await deliveries()).map((item) => item.status), { timeout: 10000 })
    .toEqual(['sent', 'sent']);
  const sent = await deliveries();
  expect(hooks).toHaveLength(2);
  for (const { id, kind } of rules) {
    expect(hooks).toContainEqual(
      expect.objectContaining({
        event: kind,
        rule_id: id,
        project_id: fixture.projectId,
        details: expect.objectContaining({ fingerprint }),
      }),
    );
    expect(sent.find((row) => row.rule_id === id)).toMatchObject({
      attempts: 1,
      last_http_status: 204,
    });
  }
  expect(JSON.stringify([Array.from(events.values()), hooks, sent])).not.toContain(
    'PRIVATE_CHECKOUT_MESSAGE',
  );
  console.log(
    'Errors: 4 occurrences, 2 affected users, 1 issue, 1 regression, 2 HTTP webhook deliveries',
  );
});

test('published TS tracer to Go checkout and panic preserves parentage, nanoseconds and error links', async ({
  stack,
}) => {
  const { api, collector, fixture, cli } = stack;
  const tracingPath = pathToFileURL(resolve('dist/telemetry-sdk/tracing/server.js')).href;
  const {
    createTracer,
    injectTraceContext,
  }: typeof import('../../packages/sdk/src/tracing/server.js') = await import(tracingPath);
  const traceStateRules = { vendor: { safe_values: ['ok'], max_value_bytes: 16 } };
  const tracer = createTracer({
    endpoints: [collector],
    environment: 'test',
    service: 'api',
    writeToken: fixture.writeToken,
    sampleRate: 1,
    traceStateRules,
  });
  const root = tracer.startSpan({ name: 'ts.gateway.call', kind: 3 });
  const { traceId, spanId } = root.context;
  const requestId = randomUUID();
  try {
    const headers = injectTraceContext(
      { ...root.context, traceState: 'vendor=ok' },
      { traceStateRules },
    );
    await runGoCheckout(collector, fixture, headers, requestId);
  } finally {
    root.end();
    const result = await tracer.close({ timeoutMs: 5000 });
    expect(result.confirmedSpans).toBe(1);
  }
  const { from, to } = range();
  const page = await api<SpanPage>(
    '/v1/traces/' + traceId + '?' + new URLSearchParams({ environment: 'test', from, to }),
  );
  expect(page.items).toHaveLength(4);
  expect(page.next_cursor).toBeNull();
  const spans = new Map(page.items.map((item) => [item.name, item]));
  expect(spans.get('ts.gateway.call')).toMatchObject({ parent_span_id: null, span_id: spanId });
  const checkout = spans.get('POST /go/checkout')!;
  expect(checkout).toMatchObject({ parent_span_id: spanId, trace_state: 'vendor=ok' });
  const db = spans.get('go.db.query')!;
  expect(db.parent_span_id).toBe(checkout.span_id);
  const panic = spans.get('GET /go/panic')!;
  expect(panic).toMatchObject({ parent_span_id: spanId, status: { code: 2, message: 'panic' } });
  const stored = await reconcileSpans(stack, 4, { from, to });
  expect(stored).toEqual(page.items);
  const exported = await cli(
    'traces',
    'get',
    '--id',
    traceId,
    '--from',
    from,
    '--to',
    to,
    '--limit',
    '1',
    '--format',
    'ndjson',
  );
  expect(JSON.parse(exported.stderr)).toMatchObject({ complete: true, count: 4 });
  expect(
    exported.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  ).toEqual(page.items);
  const records = Array.from((await reconcile(stack, 3, { from, to }, 1)).values());
  const logs = records.filter((event) => event.kind === 'log');
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({
    name: 'checkout.stage',
    level: 'WARN',
    properties: { step: 'retry' },
  });
  const events = records.filter((event) => event.kind !== 'log');
  for (const event of records) {
    expect(event.context).toMatchObject({
      trace_id: traceId,
      request_id: requestId,
      span_id: event.error?.type === 'PanicError' ? panic.span_id : db.span_id,
    });
  }
  expect(
    events.map((event) => event.error?.type ?? String(event.properties.action)).sort(),
  ).toEqual(['CheckoutError', 'PanicError', 'go_checkout']);
  const raw = await stack.sql.query('SELECT * FROM telemetry.trace_spans');
  expect(JSON.stringify([raw.rows, stored, page, records])).not.toContain('PRIVATE_');
  const series = await api<AnalyticsTimeseriesResponse>(
    '/v1/analytics/timeseries?' + new URLSearchParams({ environment: 'test', from, to }),
  );
  const totals = { event_count: 1, error_count: 2, span_count: 4, span_error_count: 1 };
  for (const field of Object.keys(totals) as (keyof typeof totals)[]) {
    expect(
      series.points.reduce((sum, p) => sum + p[field], 0),
      field,
    ).toBe(totals[field]);
  }
  console.log(
    'Verified 4 spans, 1 checkout, 1 linked log, 2 linked errors and 4 single-span CLI pages.',
  );
});

test('OTLP durations at histogram boundaries give a 25 ms P95 despite a one-second outlier', async ({
  stack,
}) => {
  const durations = [...Array<number>(18).fill(5), 25, 1000];
  const end = BigInt(Date.now()) * 1_000_000n;
  const spans = durations.map((ms, i) => ({
    traceId: randomUUID().replaceAll('-', ''),
    spanId: (i + 1).toString(16).padStart(16, '0'),
    name: 'ts.gateway.call',
    kind: 1,
    startTimeUnixNano: (end - BigInt(ms) * 1_000_000n).toString(),
    endTimeUnixNano: end.toString(),
    status: { code: 1 },
  }));
  const response = await fetch(stack.collector + '/v1/traces', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + stack.fixture.writeToken,
      'x-oneaster-environment': 'test',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'api' } },
              { key: 'deployment.environment.name', value: { stringValue: 'test' } },
            ],
          },
          scopeSpans: [{ scope: { name: 'oneaster.manual', version: '1' }, spans }],
        },
      ],
    }),
    signal: AbortSignal.timeout(5000),
  });
  const body = (await response.json()) as { partialSuccess?: { rejectedSpans?: string | number } };
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(Number(body.partialSuccess?.rejectedSpans ?? 0)).toBe(0);
  const period = range();
  const stored = await reconcileSpans(stack, durations.length, period);
  expect(stored.map((s) => Number(s.duration_ns) / 1e6).sort((a, b) => a - b)).toEqual(durations);
  const series = await stack.api<AnalyticsTimeseriesResponse>(
    '/v1/analytics/timeseries?' + new URLSearchParams({ environment: 'test', ...period }),
  );
  expect(series.points).toMatchObject([{ span_count: 20, p95_ms: 25 }]);
});
