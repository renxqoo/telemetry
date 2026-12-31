import { arb, samples } from '../../tests/support/property.js';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { runProbe } from '../probe.js';

const project = '873f33a6-02cf-4110-96bd-fde46f4a63a3';
const configuration = {
  collector_endpoints: ['https://collector-a.example', 'https://collector-b.example'],
  query_endpoints: ['https://query-a.example', 'https://query-b.example'],
  project_id: project,
  environment: 'production',
  service: 'api',
  release: 'probe-test',
  build_id: 'probe-test',
  event_name: 'availability_probe',
};
const secrets = { writeToken: `writer.${'w'.repeat(32)}`, readToken: `reader.${'r'.repeat(32)}` };

afterEach(() => vi.unstubAllGlobals());

test.each(['collector', 'query'] as const)(
  'regression: a blackholed first %s endpoint cannot hide a healthy later endpoint',
  async (blackhole) => {
    const calls: string[] = [];
    let storedId = '';
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(input);
        calls.push(url.hostname);
        if (url.hostname === `${blackhole}-a.example`)
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) reject(signal.reason);
            else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        if (init?.method === 'POST') {
          if (typeof init.body !== 'string') throw new Error('Expected serialized request');
          const payload = JSON.parse(init.body) as { events: { id: string }[] };
          storedId = payload.events[0]!.id;
          return Response.json({
            request_id: randomUUID(),
            project_id: project,
            environment: 'production',
            service: 'api',
            source: 'server',
            acknowledged: [
              {
                id: storedId,
                status: 'stored',
                received_at: '2026-11-01T00:00:00.000Z',
                retain_until: '2026-12-01T00:00:00.000Z',
              },
            ],
          });
        }
        return Response.json({
          id: storedId,
          project_id: project,
          environment: 'production',
          service: 'api',
          source: 'server',
        });
      }),
    );
    const result = await runProbe(configuration, secrets);
    expect(result.success).toBe(true);
    expect(calls).toContain(`${blackhole}-b.example`);
    expect(result.durationMs).toBeLessThan(5000);
  },
);

test.each([
  { prefix: '{', total: 300 },
  ...samples(904, 4, (rng) => ({
    prefix: '{"payload":"' + arb.hex(rng.int(1, 300))(rng),
    total: rng.int(300, 540),
  })),
])(
  'a stalled query body is cancelled before trying a healthy endpoint within $total ms',
  async ({ prefix, total }) => {
    let storedId = '';
    let cancelled = false;
    const queries: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(input);
        if (init?.method === 'POST') {
          if (typeof init.body !== 'string') throw new Error('Expected serialized request');
          storedId = (JSON.parse(init.body) as { events: { id: string }[] }).events[0]!.id;
          return Response.json({
            request_id: randomUUID(),
            project_id: project,
            environment: 'production',
            service: 'api',
            source: 'server',
            acknowledged: [
              {
                id: storedId,
                status: 'stored',
                received_at: '2026-11-01T00:00:00.000Z',
                retain_until: '2026-12-01T00:00:00.000Z',
              },
            ],
          });
        }
        queries.push(url.hostname);
        if (url.hostname === 'query-a.example')
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(prefix));
              },
              cancel() {
                cancelled = true;
              },
            }),
          );
        return Response.json({
          id: storedId,
          project_id: project,
          environment: 'production',
          service: 'api',
          source: 'server',
        });
      }),
    );
    const result = await runProbe(
      { ...configuration, timeouts: { total_ms: total, write_ms: 100 } },
      secrets,
    );
    expect(result.success).toBe(true);
    expect(cancelled).toBe(true);
    expect(queries).toEqual(['query-a.example', 'query-b.example']);
  },
);

test('unavailable collectors fail without performing an unconfirmed read', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw new Error('Unreachable endpoint');
  });
  vi.stubGlobal('fetch', fetch);
  const result = await runProbe(configuration, secrets);
  expect(result.success).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) expect(init?.method).toBe('POST');
});

test.each(['probe.span', ...samples(7084, 4, (rng) => 'span.' + arb.hex(9)(rng))])(
  'regression: runProbe verifies trace OTLP write and audited trace read when traces probing is configured (%s)',
  async (span) => {
    let storedEventId = '';
    let storedTraceId = '';
    let storedSpanId = '';
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = input instanceof Request ? new URL(input.url) : new URL(input);
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
        if (init?.method === 'POST' && url.pathname === '/v1/ingest/server') {
          if (typeof init.body !== 'string') throw new Error('Expected string body');
          const payload = JSON.parse(init.body) as { events: { id: string }[] };
          storedEventId = payload.events[0]!.id;
          return Response.json({
            request_id: randomUUID(),
            project_id: project,
            environment: 'production',
            service: 'api',
            source: 'server',
            acknowledged: [
              {
                id: storedEventId,
                status: 'stored',
                received_at: '2026-11-01T00:00:00.000Z',
                retain_until: '2026-12-01T00:00:00.000Z',
              },
            ],
          });
        }
        if (url.pathname.startsWith('/v1/events/server/')) {
          return Response.json({
            id: storedEventId,
            project_id: project,
            environment: 'production',
            service: 'api',
            source: 'server',
          });
        }
        if (init?.method === 'POST' && url.pathname === '/v1/traces') {
          if (typeof init.body !== 'string') throw new Error('Expected string body');
          const payload = JSON.parse(init.body) as {
            resourceSpans: { scopeSpans: { spans: { traceId: string; spanId: string }[] }[] }[];
          };
          const span = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
          storedTraceId = span.traceId;
          storedSpanId = span.spanId;
          return Response.json({});
        }
        if (url.pathname === `/v1/traces/${storedTraceId}`) {
          return Response.json({
            items: [
              {
                trace_id: storedTraceId,
                span_id: storedSpanId,
                service: 'api',
                name: span,
                received_at: '2026-11-01T00:00:00.000Z',
                duration_ns: '1000',
                attributes: [],
                events: [],
                links: [],
              },
            ],
            next_cursor: null,
            scope: 'authorized_services',
            consistency: 'primary_committed',
            pagination: 'live-pagination',
            completeness: 'unknown',
            range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
            query_id: randomUUID(),
          });
        }
        return Response.json({}, { status: 404 });
      }),
    );
    const result = await runProbe({ ...configuration, traces: { span_name: span } }, secrets);
    expect(result.success).toBe(true);
    expect(result.traceSuccess).toBe(true);
    expect(calls).toContain('POST /v1/traces');
    expect(calls).toContain(`GET /v1/traces/${storedTraceId}`);
  },
);
