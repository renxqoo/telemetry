import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBoundedBytes } from '../../../protocol/src/index.js';
import type { IngestResponse } from '../../../protocol/src/types.js';
import { captureAdapted } from '../adapters.js';
import { createBrowserClient, createBrowserTelemetry, telemetry } from '../browser.js';
import { installExposurePlugin } from '../browser/plugins.js';
import { maximumTimerDelayMs } from '../config.js';
import { createServerClient, createTelemetry } from '../server.js';
import { parseRetryAfterMs, sendAttempt } from '../transport.js';
import {
  sampleCases,
  samples,
  arb,
  forAll,
  forAllAsync,
} from '../../../../tests/support/property.js';
import { decodeWireBody } from '../../../../tests/support/wire.js';

function ackResponse(body: string) {
  const parsed = JSON.parse(body) as {
    environment: string;
    service: string;
    project_key?: string;
    events: { id: string }[];
  };
  return Response.json({
    request_id: '00000000-0000-4000-8000-000000000001',
    project_id: '11111111-1111-4111-8111-111111111111',
    environment: parsed.environment,
    source: parsed.project_key ? 'browser' : 'server',
    service: parsed.service,
    acknowledged: parsed.events.map((event) => ({
      id: event.id,
      status: 'stored',
      received_at: '2026-11-01T00:00:00.000Z',
      retain_until: '2026-12-01T00:00:00.000Z',
    })),
  });
}

function requestUrl(value: Request | URL | string): string {
  return typeof value === 'string' ? value : value instanceof URL ? value.href : value.url;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('event SDK property invariants and bug regressions', () => {
  it.each(sampleCases(7064, 3, arb.int(2, 20), 1))(
    'property: unified strict clients never read unregistered error text or frames by default (%i)',
    async (frames) => {
      for (const source of ['browser', 'server'] as const) {
        let reads = 0;
        const submitted: string[] = [];
        const error = new Error();
        Object.defineProperties(error, {
          message: {
            get() {
              reads += 1;
              return 'private_message';
            },
          },
          stack: {
            get() {
              reads += 1;
              return 'Error: private_message' + '\n    at f (/private_frame.js:1:1)'.repeat(frames);
            },
          },
        });
        reads = 0;
        const options = {
          mode: 'strict' as const,
          endpoint: 'https://collector.example',
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          transport: (async (_url, init) => {
            const raw = decodeWireBody(init);
            submitted.push(raw);
            return ackResponse(raw);
          }) as typeof fetch,
        };
        const client =
          source === 'browser'
            ? createBrowserTelemetry({ ...options, projectKey: 'pub_strict' })
            : createTelemetry({
                ...options,
                writeToken: `writer.${'s'.repeat(32)}`,
                enableTracing: false,
              });
        try {
          expect(client.captureError(error)).toBeTruthy();
          await client.flush();
          expect(submitted).toHaveLength(1);
          expect(reads).toBe(0);
          expect(submitted[0]).not.toMatch(/private_message|private_frame/);
        } finally {
          await client.close();
        }
      }
    },
  );

  it.each(sampleCases(7065, 3, arb.int(2, 10), 1))(
    'property: dry-run and consent withdrawal cannot send queued or still-recording spans (%i)',
    async (queued) => {
      for (const debug of [undefined, 'dry_run'] as const) {
        const sent: string[] = [];
        const client = createTelemetry({
          endpoint: 'https://collector.example',
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'api',
          release: '1',
          buildId: 'b1',
          traceSampleRate: 1,
          ...(debug ? { debug } : {}),
          transport: async (url, init) => {
            expect(new URL(requestUrl(url)).pathname).toBe('/v1/traces');
            sent.push(decodeWireBody(init));
            return Response.json({});
          },
        });
        try {
          for (let i = 0; i < queued; i++) client.startSpan({ name: 'queued-before' }).end();
          const active = client.startSpan({ name: 'active-before' });
          client.client.setEnabled(false);
          client.tracer?.setEnabled(true);
          client.tracer?.startSpan({ name: 'direct-disabled' }).end();
          await client.flush();
          expect(sent).toEqual([]);
          client.setEnabled(true);
          active.end();
          client.startSpan({ name: 'new-after' }).end();
          await client.flush();
          expect(sent.join('')).not.toMatch(/queued-before|active-before|direct-disabled/);
          expect(sent.join('').includes('new-after')).toBe(debug === undefined);
          const beforeClose = client.startSpan({ name: 'active-at-close' });
          await client.client.close();
          beforeClose.end();
          client.tracer?.startSpan({ name: 'direct-after-close' }).end();
          await client.flush();
          expect(sent.join('')).not.toMatch(/active-at-close|direct-after-close/);
        } finally {
          await client.close();
        }
      }
    },
  );

  it.each(
    (['disable', 'cycle', 'close'] as const).flatMap((action) =>
      sampleCases(7047, 2, arb.int(2, 7), 1).map((cycles) => [action, cycles] as const),
    ),
  )(
    'property: %s during capture cannot enqueue or send the interrupted event (%s)',
    async (action, cycles) => {
      for (const trigger of ['property', 'context', 'filter']) {
        const submitted: string[] = [];
        function interrupt() {
          if (action === 'close') void client.close();
          else {
            client.setEnabled(false);
            if (action === 'cycle') {
              client.setEnabled(true);
              for (let i = 1; i < cycles; i++) {
                client.setEnabled(false);
                client.setEnabled(true);
              }
            }
          }
          return 'pro';
        }
        const client = createBrowserTelemetry({
          endpoint: 'https://collector.example',
          projectKey: 'pub_test',
          service: 'web',
          environment: 'production',
          persistence: 'memory',
          eventFilter: trigger === 'filter' ? () => Boolean(interrupt()) : undefined,
          transport: async (_url, init) => {
            const raw = decodeWireBody(init);
            submitted.push(raw);
            return ackResponse(raw);
          },
        });
        try {
          if (trigger === 'property') client.registerProperties({ tier: interrupt });
          const id =
            trigger === 'context'
              ? client.captureError(new Error('sample'), {
                  get operation() {
                    return interrupt();
                  },
                })
              : client.track('view');
          await client.flush();
          expect({ id, submitted }, trigger).toEqual({ id: null, submitted: [] });
          expect(client.getDiagnostics()).toMatchObject({ queuedEvents: 0, queuedBytes: 0 });
        } finally {
          await client.close();
        }
      }
    },
  );

  it.each(
    (['running', 'paused'] as const).flatMap((mode) =>
      sampleCases(7048, 2, arb.int(2, 15), 1).map((cycles) => [mode, cycles] as const),
    ),
  )(
    'property: a %s timer cannot include time while collection was disabled (%s)',
    async (mode, cycles) => {
      const client = createBrowserTelemetry({
        endpoint: 'https://collector.example',
        projectKey: 'pub_test',
        environment: 'production',
        service: 'web',
        persistence: 'memory',
        transport: async (_url, init) => ackResponse(decodeWireBody(init)),
      });
      try {
        client.trackTimerStart('visit');
        if (mode === 'paused') client.trackTimerPause('visit');
        for (let i = 0; i < cycles; i++) {
          client.setEnabled(false);
          client.setEnabled(true);
        }
        client.trackTimerResume('visit');
        expect(client.trackTimerEnd('visit')).toBeNull();
        client.trackTimerStart('visit');
        const id = client.trackTimerEnd('visit');
        expect(id).toBeTruthy();
        expect((await client.flush()).acknowledgedIds).toEqual([id]);
      } finally {
        await client.close();
      }
    },
  );

  it.each(sampleCases(7049, 3, arb.int(2, 17), 4))(
    'property: re-enabling cannot return a stale error ID for a discarded capture (%i)',
    async (cycles) => {
      const client = createServerClient({
        mode: 'standard',
        endpoint: 'https://collector.example',
        writeToken: `writer.${'s'.repeat(32)}`,
        service: 'api',
        environment: 'production',
        transport: async (_url, init) => ackResponse(decodeWireBody(init)),
      });
      try {
        const error = new Error('reused');
        const ids = new Set<string>();
        for (let i = 0; i < cycles; i++) {
          const id = client.captureError(error);
          expect(id).toBeTruthy();
          expect(client.captureError(error)).toBe(id);
          expect(ids.has(id!)).toBe(false);
          ids.add(id!);
          if (i === cycles - 1) expect((await client.flush()).acknowledgedIds).toEqual([id]);
          client.setEnabled(false);
          client.setEnabled(true);
        }
      } finally {
        await client.close();
      }
    },
  );

  it.each(
    ([1, 2, 3, 4, 5] as const).flatMap((maxAttempts) =>
      sampleCases(7050, 2, arb.int(4, 14), 3).map((hides) => [maxAttempts, hides] as const),
    ),
  )(
    'property: repeated pagehide during retries cannot exceed %i HTTP attempts per event (%s)',
    async (maxAttempts, hides) => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      const sent: boolean[] = [];
      const client = createBrowserTelemetry({
        endpoint: 'https://collector.example',
        projectKey: 'pub_test',
        environment: 'production',
        service: 'web',
        persistence: 'memory',
        limits: { maxAttempts, retryBaseMs: 1, retryMaxMs: 2 },
        transport: async (_url, init) => {
          sent.push(Boolean(init?.keepalive));
          if (init?.keepalive) return ackResponse(decodeWireBody(init));
          for (let i = 0; i < hides; i++) target.dispatchEvent(new Event('pagehide'));
          return new Response(null, { status: 503 });
        },
      });
      try {
        expect(client.track('visit')).toBeTruthy();
        const result = await client.flush();
        expect(sent).toHaveLength(maxAttempts);
        expect(sent.filter(Boolean)).toHaveLength(Math.floor(maxAttempts / 2));
        expect(result).toMatchObject({
          acknowledgedIds: [],
          pendingIds: [],
          droppedCount: 1,
          timedOut: false,
        });
      } finally {
        await client.close();
      }
    },
  );

  it.each(['track', 'captureError', 'adapted', 'timer'])(
    'property: %s in an active span preserves inherited metadata, ignores throwing getters and links the event',
    async (method) => {
      const submitted: unknown[] = [];
      const client = createTelemetry({
        endpoint: 'https://collector.example',
        writeToken: `writer.${'s'.repeat(32)}`,
        service: 'api',
        environment: 'production',
        transport: async (url, init) => {
          if (requestUrl(url).endsWith('/v1/traces')) return Response.json({});
          const raw = decodeWireBody(init);
          submitted.push(...JSON.parse(raw).events);
          return ackResponse(raw);
        },
      });
      try {
        await forAllAsync(
          arb.uuidV4(),
          async (eventId) => {
            const context = Object.create({ eventId, occurredAt: '2026-10-01T00:00:00Z' }) as {
              eventId: string;
            };
            Object.defineProperty(context, 'userId', {
              enumerable: true,
              get() {
                throw new Error('unavailable');
              },
            });
            const { traceId, spanId } = client.withSpan({ name: 'operation' }, (span) => {
              const error = new Error('sample');
              client.trackTimerStart('visit');
              const id =
                method === 'adapted'
                  ? captureAdapted(client, error, context, 'manual', true)
                  : method === 'captureError'
                    ? client.captureError(error, context)
                    : method === 'timer'
                      ? client.trackTimerEnd('visit', {}, context)
                      : client.track('visit', {}, context);
              expect(id).toBe(eventId);
              client.track('explicit', {}, { traceId: 'business-trace' });
              return span.context;
            });
            await client.flush();
            expect(submitted.splice(0)).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  id: eventId,
                  occurred_at: '2026-10-01T00:00:00.000Z',
                  context: { trace_id: traceId, span_id: spanId },
                }),
                expect.objectContaining({ context: { trace_id: 'business-trace' } }),
              ]),
            );
          },
          { seed: 493, runs: 4 },
        );
      } finally {
        await client.close();
      }
    },
  );

  it.each([
    0,
    1.5,
    30001,
    ...samples(7051, 6, (rng) => (rng.bool() ? rng.int(1, 29999) + 0.5 : rng.int(30002, 90000))),
  ])(
    'property: rejecting a unified close timeout of %s cannot close only the events client',
    async (timeoutMs) => {
      const client = createTelemetry({
        endpoint: 'https://collector.example',
        writeToken: `writer.${'s'.repeat(32)}`,
        service: 'api',
        environment: 'production',
        transport: async (_url, init) => ackResponse(decodeWireBody(init)),
      });
      try {
        await expect(client.close({ timeoutMs })).rejects.toThrow('Invalid flush timeout');
        expect(client.isEnabled()).toBe(true);
        const id = client.track('visit');
        expect(id).toBeTruthy();
        expect((await client.close()).events.acknowledgedIds).toEqual([id]);
        expect(client.getDiagnostics().traces?.closed).toBe(true);
      } finally {
        await client.close();
      }
    },
  );

  it('property: automatic page dwell excludes time before consent was restored', async () => {
    const target = Object.assign(new EventTarget(), { location: { pathname: '/orders' } });
    vi.stubGlobal('window', target);
    let time = 0;
    vi.stubGlobal('performance', { now: () => time });
    const submitted: number[] = [];
    const client = createBrowserTelemetry({
      endpoint: 'https://collector.example',
      projectKey: 'pub_test',
      environment: 'production',
      service: 'web',
      persistence: 'memory',
      autoPageLeave: true,
      autoContext: false,
      transport: async (_url, init) => {
        const raw = decodeWireBody(init);
        submitted.push(JSON.parse(raw).events[0].properties.duration_ms);
        return ackResponse(raw);
      },
    });
    try {
      for (const { duration, disabled } of [
        ...[10, 20, 40].map((duration) => ({ duration, disabled: 500 })),
        ...samples(
          7052,
          10,
          arb.record({ duration: arb.int(1, 20000), disabled: arb.int(10, 100000) }),
        ),
      ]) {
        time += 50;
        client.setEnabled(false);
        time += disabled;
        client.setEnabled(true);
        time += duration;
        target.dispatchEvent(new Event('pagehide'));
        expect(submitted.at(-1)).toBe(duration);
      }
    } finally {
      await client.close({ timeoutMs: 0 });
    }
  });

  it.each(
    (['throw', 'cycle'] as const).flatMap((action) =>
      [...new Set(['visit', ...samples(7053, 2, (rng) => 'timer_' + arb.hex(8)(rng))])].map(
        (name) => [action, name] as const,
      ),
    ),
  )(
    'property: timer property getter failure (%s) cannot escape or send a discarded capture (%s)',
    async (action, name) => {
      let sent = 0;
      const client = createBrowserTelemetry({
        endpoint: 'https://collector.example',
        projectKey: 'pub_test',
        environment: 'production',
        service: 'web',
        persistence: 'memory',
        transport: async (_url, init) => {
          sent++;
          return ackResponse(decodeWireBody(init));
        },
      });
      try {
        client.trackTimerStart(name);
        const id = client.trackTimerEnd(name, {
          get plan() {
            if (action === 'throw') throw new Error('unavailable');
            client.setEnabled(false);
            client.setEnabled(true);
            return 'pro';
          },
        });
        await client.flush();
        expect({ id, sent }).toEqual({ id: null, sent: 0 });
      } finally {
        await client.close();
      }
    },
  );

  it.each(
    (['browser', 'server'] as const).flatMap((source) =>
      sampleCases(7054, 2, arb.int(10, 1000), 0).map((size) => [source, size] as const),
    ),
  )(
    'property: a %s attempt cancelled while preparing the body cannot reach transport (%s)',
    async (source, size) => {
      const controller = new AbortController();
      const calls: string[] = [];
      const pending = sendAttempt(
        async (url, init) => {
          calls.push(requestUrl(url));
          return ackResponse(decodeWireBody(init));
        },
        `https://collector.example/v1/ingest/${source}`,
        {
          schema_version: '1',
          environment: 'production',
          service: 'web',
          release: '1',
          build_id: 'b1',
          ...(source === 'browser' ? { project_key: 'pub_test' } : {}),
          events: [
            {
              id: crypto.randomUUID(),
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: 'visit',
              properties: size ? { text: 'x'.repeat(size) } : {},
            },
          ],
        },
        source,
        undefined,
        undefined,
        controller,
        () => undefined,
      );
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(calls).toEqual([]);
    },
  );

  it('property: queued replays of one event ID never invalidate the whole batch', async () => {
    await forAllAsync(
      arb.record({ id: arb.uuidV4(), copies: arb.int(2, 6), batchSize: arb.int(3, 8) }),
      async ({ id, copies, batchSize }) => {
        const submitted: string[][] = [];
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { action: {} },
          limits: { batchSize, maxAttempts: 1, flushIntervalMs: 10000 },
          transport: async (_url, init) => {
            const raw = decodeWireBody(init);
            const { events } = JSON.parse(raw) as { events: { id: string }[] };
            const ids = events.map((event) => event.id);
            submitted.push(ids);
            return new Set(ids).size === ids.length
              ? ackResponse(raw)
              : new Response(null, { status: 400 });
          },
        });
        try {
          for (let i = 0; i < copies; i += 1) {
            expect(
              client.track('action', {}, { eventId: id, occurredAt: '2026-11-01T00:00:00Z' }),
            ).toBe(id);
          }
          const other = client.track('action');
          const flushed = await client.flush();
          expect(submitted.every((ids) => new Set(ids).size === ids.length)).toBe(true);
          expect(submitted.flat().filter((value) => value === id)).toHaveLength(copies);
          expect(flushed.acknowledgedIds).toEqual(expect.arrayContaining([id, other]));
          expect(flushed.pendingIds).toEqual([]);
          expect(client.getDiagnostics().dropped.invalid_event ?? 0).toBe(0);
        } finally {
          await client.close();
        }
      },
      { seed: 366, runs: 14 },
    );
  });

  it('property: acknowledgements preserve exact batch identity, scope and the first confirmed project', async () => {
    await forAllAsync(
      arb.record({
        project: arb.uuidAnyVersion(true),
        count: arb.int(2, 12),
        invalid: arb.constantFrom('duplicate', 'missing', 'environment', 'service', 'project'),
      }),
      async ({ project, count, invalid }) => {
        let requests = 0;
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { action: {} },
          limits: { maxAttempts: 1, flushIntervalMs: 10000 },
          transport: async (_url, init) => {
            const response = (await ackResponse(decodeWireBody(init)).json()) as IngestResponse;
            response.project_id = project;
            response.acknowledged.reverse();
            response.acknowledged[0]!.status = 'already_present';
            if (++requests === 2) {
              if (invalid === 'duplicate') response.acknowledged[1] = response.acknowledged[0]!;
              if (invalid === 'missing') response.acknowledged.pop();
              if (invalid === 'environment') response.environment = 'other';
              if (invalid === 'service') response.service = 'other';
              if (invalid === 'project')
                response.project_id = '00000000-0000-4000-8000-000000000001';
            }
            return Response.json(response);
          },
        });
        try {
          for (const accepts of [true, false, true]) {
            const ids = Array.from({ length: count }, () => client.track('action'));
            expect(ids.every((id) => typeof id === 'string')).toBe(true);
            const flushed = await client.flush();
            expect(flushed.acknowledgedIds).toHaveLength(accepts ? count : 0);
            if (accepts) expect(flushed.acknowledgedIds).toEqual(expect.arrayContaining(ids));
            expect(flushed.pendingIds).toEqual([]);
          }
          expect(requests).toBe(3);
        } finally {
          await client.close();
        }
      },
      { seed: 309, runs: 40 },
    );
  });

  it('property: strict Error privacy never touches message/stack getters and never leaks private strings even after mutation', async () => {
    await forAllAsync(
      arb.record({
        secret: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 10, 18),
        errName: arb.constantFrom('TypeError', 'RangeError', 'CustomError', 'Bad Name!', ''),
        mutateField: arb.constantFrom('name', 'message', 'none'),
        tid: arb.hex(32, true, true),
        sid: arb.hex(16, true, true),
      }),
      async ({ secret, errName, mutateField, tid, sid }) => {
        const sent: string[] = [];
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          errorCodes: ['E_SAFE'],
          safeMessages: { E_SAFE: 'safe_text' },
          transport: async (_url, init) => {
            const body = decodeWireBody(init);
            sent.push(body);
            return ackResponse(body);
          },
        });
        try {
          let touched = false;
          const poisoned = { name: errName, code: 'E_SAFE' };
          Object.defineProperty(poisoned, 'message', {
            get() {
              touched = true;
              return `priv_${secret}`;
            },
          });
          Object.defineProperty(poisoned, 'stack', {
            get() {
              touched = true;
              return `Error: priv_${secret}\n    at fn (/app.js:1:1)`;
            },
          });
          const id1 = client.captureError(poisoned, { traceId: tid, spanId: sid });
          expect(id1).toBeTruthy();
          expect(touched).toBe(false);
          const nativeErr = new Error(`priv_${secret}`);
          void nativeErr.stack;
          if (mutateField === 'name') nativeErr.name = 'RenamedError';
          if (mutateField === 'message') nativeErr.message = 'short';
          const id2 = client.captureError(nativeErr);
          expect(id2).toBeTruthy();
          await client.flush({ timeoutMs: 2000 });
          expect(sent.join('\n')).not.toContain(secret);
          const payload = JSON.parse(sent[0]!) as {
            events: {
              context?: { trace_id?: string; span_id?: string };
              error?: { frames: unknown[] };
            }[];
          };
          expect(payload.events[0]?.context).toEqual({
            trace_id: tid.toLowerCase(),
            span_id: sid.toLowerCase(),
          });
          expect(payload.events.every((e) => e.error?.frames.length === 0)).toBe(true);
        } finally {
          await client.close({ timeoutMs: 100 });
        }
      },
      { seed: 301, runs: 40 },
    );
  });

  it('property: non-destructive error eviction never drops ordinary events when an incoming error still cannot fit, and preserves all queue invariants', async () => {
    await forAllAsync(
      arb.record({
        queueCapacity: arb.int(4, 10),
        errorReserve: arb.int(1, 3),
        queueBytes: arb.int(700, 1400),
        ops: arb.array(
          arb.record({
            kind: arb.constantFrom('event', 'error'),
            size: arb.int(1, 220),
          }),
          8,
          24,
        ),
      }),
      async ({ queueCapacity, errorReserve, queueBytes, ops }) => {
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: { v: { type: 'string' } } },
          errorProperties: { operation: { type: 'string' } },
          limits: {
            queueCapacity,
            errorReserve: Math.min(errorReserve, queueCapacity - 1),
            queueBytes,
            flushIntervalMs: 60000,
          },
          transport: () => new Promise<Response>(() => undefined),
        });
        try {
          for (const op of ops) {
            const before = client.getDiagnostics();
            const evBefore = before.dropped.evicted_event ?? 0;
            const id =
              op.kind === 'event'
                ? client.track('e', { v: 'x'.repeat(op.size) })
                : client.captureError(new Error('m'), { operation: 'y'.repeat(op.size) });
            const after = client.getDiagnostics();
            expect(after.queuedEvents).toBeLessThanOrEqual(queueCapacity);
            expect(after.queuedBytes).toBeLessThanOrEqual(queueBytes);
            expect(after.queuedBytes).toBeGreaterThanOrEqual(0);
            if (op.kind === 'error' && id === null) {
              expect(after.dropped.evicted_event ?? 0).toBe(evBefore);
            }
          }
        } finally {
          await client.close({ timeoutMs: 1 });
        }
      },
      { seed: 302, runs: 50 },
    );
  });

  it('property: wall-clock rollbacks never extend dedupe windows or stall automatic flushing', async () => {
    await forAllAsync(
      arb.int(60000, 3600000),
      async (rollbackMs) => {
        vi.useFakeTimers();
        let wall = Date.UTC(2026, 10, 1, 12, 0, 0);
        vi.setSystemTime(wall);
        const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wall);
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          limits: { dedupeWindowMs: 100, flushIntervalMs: 50 },
          transport: async (_url, init) => ackResponse(decodeWireBody(init)),
        });
        try {
          const shared = new Error('repeat');
          const first = client.captureError(shared);
          wall -= rollbackMs;
          await vi.advanceTimersByTimeAsync(150);
          const second = client.captureError(shared);
          expect(first).toBeTruthy();
          expect(second).toBeTruthy();
          expect(second).not.toBe(first);
          await vi.advanceTimersByTimeAsync(200);
          expect(client.getDiagnostics().queuedEvents).toBe(0);
        } finally {
          dateSpy.mockRestore();
          await client.close({ timeoutMs: 10 });
          vi.useRealTimers();
        }
      },
      { seed: 303, runs: 15 },
    );
  });

  it('property: 429 malformed or huge Retry-After never rotates endpoints and 413 items drop only offending indices', async () => {
    await forAllAsync(
      arb.record({
        header: arb.constantFrom('999999999999', 'not-a-date', '1', '0', 'x'.repeat(200)),
        badIndex: arb.int(0, 2),
      }),
      async ({ header, badIndex }) => {
        expect(parseRetryAfterMs(header)).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(parseRetryAfterMs(header))).toBe(true);
        const abortCtrl = new AbortController();
        const streaming = new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"partial":'));
              setTimeout(() => abortCtrl.abort(), 5);
            },
          }),
        );
        await expect(readBoundedBytes(streaming, 65536, abortCtrl.signal)).rejects.toThrow(
          'Aborted',
        );
        const seenUrls: string[] = [];
        const throttled = createServerClient({
          endpoints: ['https://a.example/v1/ingest/server', 'https://b.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          limits: { maxAttempts: 2, retryBaseMs: 1, retryMaxMs: 2, retryBudgetMs: 200 },
          transport: async (url) => {
            seenUrls.push(url instanceof URL ? url.href : (url as string));
            return new Response('not-json', {
              status: 429,
              headers: {
                'retry-after': header === '999999999999' ? String(maximumTimerDelayMs) : header,
              },
            });
          },
        });
        try {
          throttled.track('e', {});
          await throttled.flush({ timeoutMs: 40 });
          expect(seenUrls.every((u) => u === 'https://a.example/v1/ingest/server')).toBe(true);
        } finally {
          await throttled.close({ timeoutMs: 1 });
        }
        let calls = 0;
        const splitClient = createServerClient({
          endpoints: ['https://a.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          limits: { maxAttempts: 3, retryBaseMs: 1, retryMaxMs: 2, flushIntervalMs: 60000 },
          transport: async (_url, init) => {
            calls++;
            const body = decodeWireBody(init);
            const parsed = JSON.parse(body) as { events: { id: string }[] };
            if (calls === 1) {
              return Response.json(
                {
                  request_id: '00000000-0000-4000-8000-000000000002',
                  error: {
                    code: 'payload_too_large',
                    message: 'too large',
                    retryable: false,
                    outcome: 'not_committed',
                    items: [
                      {
                        index: badIndex,
                        id: parsed.events[badIndex]!.id,
                        reason: 'event_too_large',
                      },
                    ],
                  },
                },
                { status: 413 },
              );
            }
            return ackResponse(body);
          },
        });
        try {
          const ids = [
            splitClient.track('e', {})!,
            splitClient.track('e', {})!,
            splitClient.track('e', {})!,
          ];
          const flushed = await splitClient.flush({ timeoutMs: 1000 });
          expect(flushed.acknowledgedIds.sort()).toEqual(
            ids.filter((_, i) => i !== badIndex).sort(),
          );
          expect(splitClient.getDiagnostics().dropped.payload_too_large).toBe(1);
        } finally {
          await splitClient.close({ timeoutMs: 10 });
        }
      },
      { seed: 304, runs: 15 },
    );
  });

  it('property: eventFilter always receives undefined this, frozen snapshot, rejects recursion, and handles non-boolean returns', async () => {
    await forAllAsync(
      arb.constantFrom<unknown>(true, false, null, 1, 'yes', {}, Promise.resolve(true), 'throw'),
      async (outcome) => {
        let thisWasUndefined = false;
        let mutationThrew = false;
        let recursiveResult: string | null = 'unset';
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: { k: { type: 'string' } } },
          eventFilter: function (this: unknown, event) {
            thisWasUndefined = this === undefined;
            try {
              (event.properties as Record<string, unknown>).k = 'mutated';
            } catch {
              mutationThrew = true;
            }
            recursiveResult = client.track('e', { k: 'nested' });
            if (outcome === 'throw') throw new Error('boom');
            return outcome as boolean;
          },
          transport: async (_url, init) => ackResponse(decodeWireBody(init)),
        });
        try {
          const id = client.track('e', { k: 'ok' });
          expect(thisWasUndefined).toBe(true);
          expect(mutationThrew).toBe(true);
          expect(recursiveResult).toBeNull();
          if (outcome === true) expect(id).toBeTruthy();
          else expect(id).toBeNull();
        } finally {
          await client.close({ timeoutMs: 50 });
        }
      },
      { seed: 305, runs: 20 },
    );
  });

  it('property: multiple browser clients preserve Beacon routing and existing global error subscriptions', async () => {
    forAll(
      arb.array(arb.boolean(), 2, 4),
      (flags) => {
        const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const beacons: string[] = [];
        vi.stubGlobal('window', {
          addEventListener(type: string, fn: (...args: unknown[]) => void) {
            const set = listeners.get(type) ?? new Set();
            set.add(fn);
            listeners.set(type, set);
          },
          removeEventListener(type: string, fn: (...args: unknown[]) => void) {
            listeners.get(type)?.delete(fn);
          },
        });
        vi.stubGlobal('document', {
          visibilityState: 'hidden',
          addEventListener(type: string, fn: (...args: unknown[]) => void) {
            const set = listeners.get(type) ?? new Set();
            set.add(fn);
            listeners.set(type, set);
          },
          removeEventListener(type: string, fn: (...args: unknown[]) => void) {
            listeners.get(type)?.delete(fn);
          },
        });
        const clients = flags.map((captureGlobalErrors, index) =>
          createBrowserClient({
            endpoints: [`https://c${index}.example/v1/ingest/browser`],
            projectKey: 'pub_shared',
            environment: 'production',
            service: 'web',
            release: '1',
            buildId: 'b1',
            events: { e: {} },
            captureGlobalErrors,
            limits: { flushIntervalMs: 60000 },
            transport: (url, init) => {
              if (init?.keepalive) {
                expect(init.credentials).toBe('omit');
                beacons.push(
                  typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
                );
                return Promise.resolve(new Response(null, { status: 200 }));
              }
              return new Promise<Response>(() => undefined);
            },
          }),
        );
        try {
          for (const client of clients) client.track('e', {});
          for (const fn of listeners.get('pagehide') ?? []) fn();
          expect(beacons).toEqual(clients.map((_, i) => `https://c${i}.example/v1/ingest/browser`));
          if (flags.some(Boolean)) {
            for (const fn of listeners.get('error') ?? []) fn({ error: new Error('boom') });
            expect(clients.map((client) => client.getDiagnostics().queuedEvents)).toEqual(
              flags.map((capture) => (capture ? 2 : 1)),
            );
          }
        } finally {
          for (const client of clients) void client.close({ timeoutMs: 1 });
          vi.unstubAllGlobals();
        }
      },
      { seed: 306, runs: 25 },
    );
  });

  it('property: non-JSON proxy 400 drops immediately without retrying across endpoints, and writeToken/definitions reject controls and NUL', async () => {
    await forAllAsync(
      arb.record({
        body: arb.constantFrom(
          '<html>400 Bad Request</html>',
          'bad gateway syntax',
          '{"unknown":1}',
        ),
        endpointCount: arb.int(1, 3),
      }),
      async ({ body, endpointCount }) => {
        let calls = 0;
        const client = createServerClient({
          endpoints: Array.from(
            { length: endpointCount },
            (_, i) => `https://c${i}.example/v1/ingest/server`,
          ),
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          limits: { maxAttempts: 4, retryBaseMs: 1, retryMaxMs: 2, retryBudgetMs: 500 },
          transport: async () => {
            calls += 1;
            return new Response(body, { status: 400 });
          },
        });
        try {
          client.track('e', {});
          const flushed = await client.flush({ timeoutMs: 300 });
          expect(calls).toBe(1);
          expect(flushed.droppedCount).toBe(1);
          expect(client.getDiagnostics().dropped.invalid_request).toBe(1);
        } finally {
          await client.close({ timeoutMs: 1 });
        }
      },
      { seed: 307, runs: 15 },
    );
    expect(() =>
      createServerClient({
        endpoints: ['https://c.example/v1/ingest/server'],
        writeToken: `writer.${'s'.repeat(32)}`,
        environment: 'production',
        service: 'web',
        release: '1',
        buildId: 'b1',
        events: { e: { 'bad\0key': { type: 'string' } } },
      }),
    ).toThrow();
    expect(() =>
      createServerClient({
        endpoints: ['https://c.example/v1/ingest/server'],
        writeToken: `writer.${'s'.repeat(32)}`,
        environment: 'production',
        service: 'web',
        release: '1',
        buildId: 'b1',
        events: { e: { k: { type: 'string', maxBytes: 4, enum: ['toolong'] } } },
      }),
    ).toThrow();
  });

  it('property: browser unload uses keepalive+omit on same-origin and supplements an in-flight batch at most once per attempt', async () => {
    await forAllAsync(
      arb.record({ repeatCount: arb.int(2, 5), dryRun: arb.constantFrom(true, false) }),
      async ({ repeatCount, dryRun }) => {
        const listeners = new Map<string, Set<() => void>>();
        vi.stubGlobal('window', {
          addEventListener(type: string, fn: () => void) {
            const set = listeners.get(type) ?? new Set();
            set.add(fn);
            listeners.set(type, set);
          },
          removeEventListener(type: string, fn: () => void) {
            listeners.get(type)?.delete(fn);
          },
        });
        vi.stubGlobal('document', {
          visibilityState: 'hidden',
          addEventListener(type: string, fn: () => void) {
            const set = listeners.get(type) ?? new Set();
            set.add(fn);
            listeners.set(type, set);
          },
          removeEventListener(type: string, fn: () => void) {
            listeners.get(type)?.delete(fn);
          },
        });
        vi.stubGlobal('location', { origin: 'https://same.example' });
        let keepaliveCount = 0;
        const keepaliveUrls: string[] = [];
        let resolveFirst!: (res: Response) => void;
        let resolveFirstStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
          resolveFirstStarted = resolve;
        });
        const client = createBrowserClient({
          endpoints: ['/v1/ingest/browser'],
          projectKey: 'pub_same',
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          ...(dryRun ? { debug: 'dry_run' as const } : {}),
          limits: { flushIntervalMs: 60000 },
          transport: (url, init) => {
            if (init?.keepalive) {
              expect(init.credentials).toBe('omit');
              keepaliveCount += 1;
              keepaliveUrls.push(requestUrl(url));
              return Promise.resolve(new Response(null, { status: 200 }));
            }
            resolveFirstStarted();
            return new Promise<Response>((resolve) => {
              resolveFirst = resolve;
            });
          },
        });
        try {
          let reads = 0;
          const ctx = {
            get spanId() {
              reads += 1;
              return '1234567890abcdef';
            },
            traceId: '1234567890abcdef1234567890abcdef',
          };
          expect(() => client.identify('bad\0user')).toThrow();
          client.track('e', {}, ctx);
          expect(reads).toBe(1);
          const pendingFlush = client.flush({ timeoutMs: 200 });
          await firstStarted;
          for (let i = 0; i < repeatCount; i += 1) {
            for (const fn of listeners.get('visibilitychange') ?? []) fn();
          }
          expect(keepaliveCount).toBe(1);
          expect(
            new URL(keepaliveUrls[0]!, 'https://same.example').searchParams.has('dry_run'),
          ).toBe(dryRun);
          resolveFirst(new Response('err', { status: 503 }));
          await pendingFlush;
        } finally {
          await client.close({ timeoutMs: 1 });
          vi.unstubAllGlobals();
        }
      },
      { seed: 308, runs: 10 },
    );
  });

  it.each(sampleCases(7066, 3, arb.int(2, 9), 1))(
    'property: offline queues never replay across dry-run and sending clients (%i)',
    async (count) => {
      for (const dryRunFirst of [true, false]) {
        const data = new Map<string, string>();
        vi.stubGlobal('window', {
          localStorage: {
            getItem: (key: string) => data.get(key) ?? null,
            setItem: (key: string, value: string) => data.set(key, value),
            removeItem: (key: string) => data.delete(key),
          },
          addEventListener() {},
          removeEventListener() {},
        });
        const options = {
          endpoints: ['https://collector.example/v1/ingest/browser'],
          projectKey: 'pub_same',
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          offlineQueue: true,
          persistence: 'localStorage' as const,
          limits: { flushIntervalMs: 60000, maxAttempts: 1 },
          events: { e: {} },
        };
        const offline = createBrowserClient({
          ...options,
          ...(dryRunFirst ? { debug: 'dry_run' as const } : {}),
          transport: async () => new Response(null, { status: 503 }),
        });
        const calls: string[] = [];
        for (let i = 0; i < count; i++) expect(offline.track('e')).toBeTruthy();
        const online = createBrowserClient({
          ...options,
          ...(dryRunFirst ? {} : { debug: 'dry_run' as const }),
          transport: async (url, init) => {
            calls.push(requestUrl(url));
            return ackResponse(decodeWireBody(init));
          },
        });
        try {
          await online.flush();
          expect(calls).toEqual([]);
        } finally {
          await online.close();
          await offline.close();
          vi.unstubAllGlobals();
        }
      }
    },
  );

  it.each(['increment', 'unset'] as const)(
    'property: a malformed profile %s never sends a partial mutation or reports success',
    async (operation) => {
      const requests: unknown[] = [];
      const client = createServerClient({
        endpoints: ['https://one.example/v1/ingest/server'],
        writeToken: `writer.${'s'.repeat(32)}`,
        environment: 'production',
        service: 'api',
        release: '1',
        buildId: 'b1',
        transport: async (_, init) => {
          requests.push(JSON.parse(decodeWireBody(init)));
          return new Response(null, { status: 200 });
        },
      });
      try {
        await forAllAsync(
          arb.int(1, 31),
          async (count, rng) => {
            const keys = Array.from({ length: count }, (_, i) => 'field' + i);
            const badKey = rng.pick(['', 'bad\0key', '__proto__', '字'.repeat(43)]);
            const mixed = rng.shuffle([...keys, badKey]);
            const valid = Object.fromEntries(keys.map((key) => [key, 1]));
            const before = requests.length;
            if (operation === 'increment') {
              for (const amount of [NaN, Infinity, 2 ** 53]) {
                expect(await client.profileIncrement('person', { ...valid, invalid: amount })).toBe(
                  false,
                );
              }
              expect(await client.profileIncrement('person', { ...valid, [badKey]: 1 })).toBe(
                false,
              );
            } else {
              expect(await client.profileUnset('person', mixed)).toBe(false);
              expect(await client.profileUnset('person', Array<string>(33).fill('active'))).toBe(
                false,
              );
            }
            expect(requests).toHaveLength(before);
            const ok =
              operation === 'increment'
                ? await client.profileIncrement('person', valid)
                : await client.profileUnset('person', [...keys, keys[0]!]);
            expect(ok).toBe(true);
            expect(requests.at(-1)).toMatchObject(
              operation === 'increment' ? { increment: valid } : { unset: keys },
            );
          },
          { seed: 1203, runs: 12 },
        );
      } finally {
        await client.close();
      }
    },
  );

  it.each(
    (['set', 'setOnce', 'increment', 'unset'] as const).flatMap((action) =>
      [...new Set(['person', ...samples(7055, 2, (rng) => 'person_' + arb.hex(8)(rng))])].map(
        (user) => [action, user] as const,
      ),
    ),
  )(
    'property: profile %s cannot outlive consent or propagate an input exception during validation (%s)',
    async (action, user) => {
      let sent = 0;
      const client = createServerClient({
        endpoints: ['https://one.example/v1/ingest/server'],
        writeToken: `writer.${'s'.repeat(32)}`,
        environment: 'production',
        service: 'web',
        release: '1',
        buildId: 'b1',
        transport: async () => {
          sent++;
          return new Response(null, { status: 200 });
        },
      });
      function submit(read: () => void) {
        if (action === 'unset') {
          return client.profileUnset(
            user,
            new Proxy(['visits'], {
              get(target, property) {
                if (property === '0') read();
                return Reflect.get(target, property);
              },
              getOwnPropertyDescriptor(target, property) {
                if (property === '0') read();
                return Reflect.getOwnPropertyDescriptor(target, property);
              },
            }),
          );
        }
        const data = new Proxy(
          { visits: 1 },
          {
            ownKeys(target) {
              read();
              return Reflect.ownKeys(target);
            },
          },
        );
        if (action === 'set') return client.profileSet(user, data);
        if (action === 'setOnce') return client.profileSetOnce(user, data);
        return client.profileIncrement(user, data);
      }
      try {
        await expect
          .soft(
            submit(() => {
              client.setEnabled(false);
              client.setEnabled(true);
            }),
          )
          .resolves.toBe(false);
        await expect
          .soft(
            submit(() => {
              throw new Error('invalid input');
            }),
          )
          .resolves.toBe(false);
        expect.soft(sent).toBe(0);
        await expect(submit(() => {})).resolves.toBe(true);
        expect(sent).toBe(1);
      } finally {
        await client.close();
      }
    },
  );

  it.each(sampleCases(7067, 3, arb.int(2, 700), 1))(
    'property: profile mutations never replay an ambiguous result at another endpoint (%i)',
    async (visits) => {
      for (const outcome of ['disconnect', 'proxy', 'unknown', 'not_committed'] as const) {
        const calls: string[] = [];
        const client = createServerClient({
          endpoints: [
            'https://one.example/v1/ingest/server',
            'https://two.example/v1/ingest/server',
          ],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          transport: async (url) => {
            calls.push(new URL(requestUrl(url)).hostname);
            if (calls.length > 1) return new Response(null, { status: 200 });
            if (outcome === 'disconnect') throw new TypeError('connection lost');
            if (outcome === 'proxy') return new Response(null, { status: 502 });
            return Response.json(
              {
                request_id: '00000000-0000-4000-8000-000000000001',
                error: {
                  code: 'storage_unavailable',
                  message: 'Unavailable',
                  retryable: true,
                  outcome,
                },
              },
              { status: 503 },
            );
          },
        });
        try {
          const retry = outcome === 'not_committed';
          expect(await client.profileIncrement('person', { visits })).toBe(retry);
          expect(calls).toEqual(retry ? ['one.example', 'two.example'] : ['one.example']);
        } finally {
          await client.close();
        }
      }
    },
  );

  it.each(sampleCases(7068, 3, arb.int(4, 40), 3))(
    'property: closing or disabling the SDK cancels an outstanding profile write (%i)',
    async (width) => {
      for (const action of ['disable', 'close'] as const) {
        let finish!: (value: Response) => void;
        let start!: (signal: AbortSignal | null | undefined) => void;
        const started = new Promise<AbortSignal | null | undefined>((resolve) => {
          start = resolve;
        });
        const client = createServerClient({
          endpoint: 'https://collector.example',
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          transport: (_url, init) => {
            start(init?.signal);
            return new Promise<Response>((resolve) => {
              finish = resolve;
            });
          },
        });
        const profile = client.profileSet('person', { plan: 'pro'.padEnd(width, 'a') });
        try {
          const signal = await started;
          if (action === 'disable') client.setEnabled(false);
          else await client.close();
          expect(signal?.aborted).toBe(true);
          expect(await profile).toBe(false);
        } finally {
          finish(new Response(null, { status: 200 }));
          await profile;
          await client.close();
        }
      }
    },
  );

  it('property: occurredAt rejects non-existent calendar dates that Date.parse rolls over and accepts valid leap days', async () => {
    await forAllAsync(
      arb.record({
        badDate: arb.constantFrom(
          '2026-02-29T12:00:00Z',
          '2026-02-30T00:00:00Z',
          '2026-02-31T08:15:30+08:00',
          '2025-04-31T10:00:00Z',
          '2026-06-31T00:00:00.000Z',
          '2026-09-31T23:59:59Z',
          '2026-11-31T01:02:03Z',
          '2026-01-32T00:00:00Z',
          '2026-13-01T00:00:00Z',
          '2026-01-10T24:00:00Z',
          '2026-01-10T12:60:00Z',
        ),
        goodLeap: arb.constantFrom(
          '2024-02-29T12:00:00Z',
          '2024-02-29T23:30:00+02:00',
          '2000-02-29T00:00:00.123Z',
        ),
      }),
      async ({ badDate, goodLeap }) => {
        const sent: { occurred_at: string }[] = [];
        const client = createServerClient({
          endpoints: ['https://collector.example/v1/ingest/server'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          transport: async (_url, init) => {
            const body = decodeWireBody(init);
            const parsed = JSON.parse(body) as { events: { occurred_at: string }[] };
            sent.push(...parsed.events);
            return ackResponse(body);
          },
        });
        try {
          expect(client.track('e', {}, { occurredAt: badDate })).toBeNull();
          const id = client.track('e', {}, { occurredAt: goodLeap });
          expect(typeof id).toBe('string');
          await client.flush({ timeoutMs: 1000 });
          expect(sent).toHaveLength(1);
          expect(sent[0]!.occurred_at).toBe(new Date(Date.parse(goodLeap)).toISOString());
        } finally {
          await client.close({ timeoutMs: 100 });
        }
      },
      { seed: 310, runs: 30 },
    );
  });

  it('property: captureAdapted resolves both telemetry singleton and createTelemetry unified instances, and setEnabled(false) suppresses spans', async () => {
    await forAllAsync(
      arb.record({
        userId: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_', 3, 12),
        delta: arb.int(-50, 50),
      }),
      async ({ userId, delta }) => {
        const unifiedEvents: string[] = [];
        const unifiedTraces: string[] = [];
        const unified = createTelemetry({
          endpoints: ['https://collector.example'],
          writeToken: `writer.${'s'.repeat(32)}`,
          environment: 'production',
          service: 'api',
          release: '1.0.0',
          buildId: 'b1',
          sampleRate: { event: 1, error: 1 },
          traceSampleRate: 1,
          transport: async (url, init) => {
            const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
            const body = decodeWireBody(init);
            if (href.includes('/v1/traces')) {
              unifiedTraces.push(body);
              return Response.json({});
            }
            if (href.includes('/v1/profiles/')) {
              return Response.json({ ok: true });
            }
            unifiedEvents.push(body);
            return ackResponse(body);
          },
        });
        try {
          const capturedId = captureAdapted(
            unified,
            new Error('boom'),
            { route: '/orders' },
            'manual',
            true,
          );
          expect(typeof capturedId).toBe('string');
          await unified.flush({ timeoutMs: 1000 });
          expect(unifiedEvents.length).toBe(1);

          unified.setEnabled(false);
          const disabledSpan = unified.startSpan({ name: 'suppressed.op' });
          disabledSpan.setAttribute('k', { type: 'string', value: 'v' });
          disabledSpan.end();
          await unified.flush({ timeoutMs: 1000 });
          expect(unifiedTraces.length).toBe(0);

          unified.setEnabled(true);
          const badInc: Record<string, number> = {};
          for (let i = 0; i < 33; i += 1) badInc[`k_${i}`] = 1;
          expect(await unified.profileIncrement(userId, badInc)).toBe(false);
          expect(await unified.profileIncrement(userId, { c: Number.MAX_SAFE_INTEGER + 1 })).toBe(
            false,
          );
          expect(
            await unified.profileUnset(
              userId,
              Array.from({ length: 33 }, (_, i) => `u_${i}`),
            ),
          ).toBe(false);
          expect(await unified.profileIncrement(userId, { score: delta })).toBe(true);
        } finally {
          await unified.close({ timeoutMs: 100 });
        }

        const browserEventBodies: string[] = [];
        telemetry.identify(userId);
        const browser = telemetry.init({
          endpoints: ['https://collector.example'],
          projectKey: 'pub_singleton',
          environment: 'production',
          service: 'web',
          release: '1.0.0',
          buildId: 'b1',
          transport: async (url, init) => {
            const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
            const body = decodeWireBody(init);
            expect(new URL(href).pathname).toBe('/v1/ingest/browser');
            browserEventBodies.push(body);
            return ackResponse(body);
          },
        });
        try {
          const adaptedId = captureAdapted(
            telemetry,
            new Error('ui_crash'),
            { route: '/home' },
            'react_boundary',
            true,
          );
          expect(typeof adaptedId).toBe('string');
          await browser.flush({ timeoutMs: 1000 });
          expect(browserEventBodies.length).toBe(1);
          expect(JSON.parse(browserEventBodies[0]!).events[0].context.user_id).toBe(userId);
        } finally {
          await browser.close({ timeoutMs: 100 });
        }
      },
      { seed: 311, runs: 15 },
    );
  });

  it('property: offline queue restore enforces errorReserve, dedupes IDs, freezes entries, and prunes corrupt items', async () => {
    await forAllAsync(
      arb.record({
        queueCapacity: arb.int(4, 12),
        errorReserve: arb.int(1, 3),
        validEvents: arb.int(2, 10),
        validErrors: arb.int(1, 5),
      }),
      async ({ queueCapacity, errorReserve, validEvents, validErrors }) => {
        const storageMap = new Map<string, string>();
        const fakeStorage = {
          getItem: (k: string) => storageMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storageMap.set(k, v);
          },
          removeItem: (k: string) => {
            storageMap.delete(k);
          },
        };
        vi.stubGlobal('window', {
          localStorage: fakeStorage,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        });
        vi.stubGlobal('localStorage', fakeStorage);
        const seedClient = createBrowserClient({
          endpoints: ['https://collector.example/v1/ingest/browser'],
          projectKey: 'pub_offline',
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          persistence: 'localStorage',
          offlineQueue: true,
          limits: { queueCapacity: 50, errorReserve: 1, flushIntervalMs: 60000 },
          transport: async () => new Response('down', { status: 503 }),
        });
        seedClient.track('e', {});
        const queueKey = [...storageMap.keys()].find((k) => k.startsWith('__oa_telemetry_q_'))!;
        expect(typeof queueKey).toBe('string');
        await seedClient.close({ timeoutMs: 1 });

        const dupId = '11111111-1111-4111-8111-111111111111';
        const seeded: unknown[] = [
          { broken: true },
          'not-an-object',
          {
            id: dupId,
            occurred_at: '2026-11-01T00:00:00.000Z',
            kind: 'event',
            name: 'e',
            properties: {},
          },
          {
            id: dupId,
            occurred_at: '2026-11-01T00:00:00.000Z',
            kind: 'event',
            name: 'e',
            properties: {},
          },
        ];
        for (let i = 0; i < validEvents; i += 1) {
          seeded.push({
            id: crypto.randomUUID(),
            occurred_at: '2026-11-01T00:00:00.000Z',
            kind: 'event',
            name: 'e',
            properties: { i },
          });
        }
        for (let i = 0; i < validErrors; i += 1) {
          seeded.push({
            id: crypto.randomUUID(),
            occurred_at: '2026-11-01T00:00:00.000Z',
            kind: 'error',
            name: 'runtime.error',
            properties: {},
            error: { type: 'Error', mechanism: 'manual', handled: true, frames: [] },
          });
        }
        storageMap.set(queueKey, JSON.stringify(seeded));

        const deliveredIds: string[] = [];
        const deliveredKinds: string[] = [];
        const client = createBrowserClient({
          endpoints: ['https://collector.example/v1/ingest/browser'],
          projectKey: 'pub_offline',
          environment: 'production',
          service: 'web',
          release: '1',
          buildId: 'b1',
          events: { e: {} },
          persistence: 'localStorage',
          offlineQueue: true,
          limits: { queueCapacity, errorReserve, flushIntervalMs: 60000 },
          transport: async (_url, init) => {
            const body = decodeWireBody(init);
            const parsed = JSON.parse(body) as { events: { id: string; kind: string }[] };
            for (const ev of parsed.events) {
              deliveredIds.push(ev.id);
              deliveredKinds.push(ev.kind);
            }
            return ackResponse(body);
          },
        });
        try {
          const diag = client.getDiagnostics();
          expect(diag.queuedEvents).toBeGreaterThan(0);
          expect(diag.queuedEvents).toBeLessThanOrEqual(queueCapacity);
          await client.flush({ timeoutMs: 1000 });
          expect(new Set(deliveredIds).size).toBe(deliveredIds.length);
          const deliveredEventCount = deliveredKinds.filter((k) => k === 'event').length;
          expect(deliveredEventCount).toBeLessThanOrEqual(
            Math.max(0, queueCapacity - errorReserve),
          );
        } finally {
          await client.close({ timeoutMs: 100 });
          vi.unstubAllGlobals();
        }
      },
      { seed: 312, runs: 25 },
    );
  });

  it('property: exposure plugin cancels pending dwell timers when elements unmount before minDurationMs', () => {
    forAll(
      arb.record({
        minDurationMs: arb.int(50, 500),
        unmountRatio: arb.int(1, 9),
      }),
      ({ minDurationMs, unmountRatio }) => {
        vi.useFakeTimers();
        let ioCb:
          | ((
              entries: Array<{
                target: Element;
                isIntersecting: boolean;
                intersectionRatio: number;
              }>,
            ) => void)
          | undefined;
        let moCb:
          | ((mutations: Array<{ removedNodes: unknown[]; addedNodes: unknown[] }>) => void)
          | undefined;
        const el = {
          nodeType: 1,
          tagName: 'DIV',
          isConnected: true,
          getAttribute: (name: string) => (name === 'data-telemetry-expose' ? 'card_1' : null),
          matches: () => true,
          closest: () => null,
          querySelectorAll: () => [],
        };
        class FakeIO {
          constructor(cb: typeof ioCb) {
            ioCb = cb;
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        }
        class FakeMO {
          constructor(cb: typeof moCb) {
            moCb = cb;
          }
          observe() {}
          disconnect() {}
        }
        vi.stubGlobal('window', {});
        vi.stubGlobal('document', {
          documentElement: { querySelectorAll: () => [el] },
          querySelectorAll: () => [el],
        });
        vi.stubGlobal('IntersectionObserver', FakeIO);
        vi.stubGlobal('MutationObserver', FakeMO);
        const emitted: string[] = [];
        const cleanup = installExposurePlugin(
          {
            track: (name) => {
              emitted.push(name);
              return 'id';
            },
          },
          { threshold: 0.5, minDurationMs },
        );
        try {
          ioCb?.([
            { target: el as unknown as Element, isIntersecting: true, intersectionRatio: 0.9 },
          ]);
          const waitBeforeUnmount = Math.max(1, Math.floor((minDurationMs * unmountRatio) / 10));
          vi.advanceTimersByTime(Math.min(minDurationMs - 1, waitBeforeUnmount));
          el.isConnected = false;
          moCb?.([{ removedNodes: [el], addedNodes: [] }]);
          vi.advanceTimersByTime(minDurationMs + 100);
          expect(emitted).toEqual([]);
        } finally {
          cleanup();
          vi.useRealTimers();
          vi.unstubAllGlobals();
        }
      },
      { seed: 313, runs: 25 },
    );
  });
});
