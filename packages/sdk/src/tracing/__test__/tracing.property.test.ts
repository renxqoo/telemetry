import { describe, expect, it, vi } from 'vitest';
import { decodeTraces } from '../../../../protocol/src/traces/codec.js';
import type { SpanLink } from '../../../../protocol/src/traces/types.js';
import { extractTraceContext, injectTraceContext, sampled } from '../propagation.js';
import { createTracer } from '../server.js';
import {
  sampleCases,
  samples,
  arb,
  forAll,
  forAllAsync,
} from '../../../../../tests/support/property.js';

function exactSampledThreshold(rate: number): bigint {
  if (rate <= 0) return 0n;
  if (rate >= 1) return 1n << 64n;
  let m = rate;
  let e = 0;
  while (m < 2 ** 52) {
    m *= 2;
    e -= 1;
  }
  const intM = BigInt(m);
  const shift = e + 64;
  return shift >= 0 ? intM << BigInt(shift) : intM >> BigInt(-shift);
}

function traceWithLow64(prefix: string, low64: bigint): string {
  const clamped = low64 < 0n ? 0n : low64 >= 1n << 64n ? (1n << 64n) - 1n : low64;
  const suffix = clamped.toString(16).padStart(16, '0');
  const head = prefix === '0'.repeat(16) && suffix === '0'.repeat(16) ? '0000000000000001' : prefix;
  return `${head}${suffix}`;
}

describe('tracing SDK property invariants and bug regressions', () => {
  it.each(sampleCases(7056, 7, arb.int(3, 23), 1, 2, 4))(
    'property: reentrant creation cannot exceed %i active spans',
    async (maxActiveSpans) => {
      const tracer = createTracer({
        endpoints: ['https://collector.example'],
        service: 'web',
        environment: 'production',
        writeToken: `writer.${'s'.repeat(32)}`,
        sampleRate: 1,
        limits: { maxActiveSpans },
        transport: async () => Response.json({}),
      });
      try {
        const handles = Array.from({ length: maxActiveSpans - 1 }, () =>
          tracer.startSpan({ name: 'active' }),
        );
        handles.push(
          tracer.startSpan({
            get name() {
              handles.push(tracer.startSpan({ name: 'inner' }));
              return 'outer';
            },
          }),
        );
        expect(tracer.getDiagnostics().activeSpans).toBe(maxActiveSpans);
        for (const handle of handles) handle.end();
        expect((await tracer.flush()).confirmedSpans).toBe(maxActiveSpans);
        expect(tracer.getDiagnostics()).toMatchObject({ activeSpans: 0, recordingBytes: 0 });
      } finally {
        await tracer.close();
      }
    },
  );

  it.each(
    (['attribute', 'event'] as const).flatMap((method) =>
      [...new Set(['ok', ...samples(7057, 2, arb.string('abc', 3, 100))])].map(
        (text) => [method, text] as const,
      ),
    ),
  )(
    'property: ending a span during %s normalization cannot re-charge released bytes (%s)',
    async (method, text) => {
      const tracer = createTracer({
        endpoints: ['https://collector.example'],
        service: 'web',
        environment: 'production',
        writeToken: `writer.${'s'.repeat(32)}`,
        sampleRate: 1,
        transport: async () => Response.json({}),
      });
      try {
        const span = tracer.startSpan({ name: 'outer' });
        const value = {
          type: 'string' as const,
          get value() {
            span.end();
            return text;
          },
        };
        if (method === 'attribute') span.setAttribute('field', value);
        else span.addEvent('nested', [{ key: 'field', value }]);
        span.end();
        expect((await tracer.flush()).confirmedSpans).toBe(1);
        expect(tracer.getDiagnostics()).toMatchObject({ activeSpans: 0, recordingBytes: 0 });
      } finally {
        await tracer.close();
      }
    },
  );

  it('property: sampled(trace, rate) is exact over all IEEE-754 binary64 normals, subnormals, and off-by-one boundaries', () => {
    const maxLow = (1n << 64n) - 1n;
    forAll(
      arb.record({
        prefix: arb.hex(16, true, false),
        trace: arb.hex(32, true, false),
        rate: arb.ieeeRate(),
      }),
      ({ prefix, trace, rate }) => {
        const threshold = exactSampledThreshold(rate);
        expect(sampled(trace, rate)).toBe(BigInt(`0x${trace.slice(16)}`) < threshold);
        const probes = [0n, maxLow, threshold - 1n, threshold, threshold + 1n].filter(
          (v) => v >= 0n && v <= maxLow,
        );
        for (const low of probes) {
          expect(sampled(traceWithLow64(prefix, low), rate)).toBe(low < threshold);
        }
      },
      { seed: 401, runs: 500 },
    );
  });

  it('property: W3C propagation rejects multi-value traceparent and whitespace extensions, merges mixed-case tracestate, and preserves IDs on invalid tracestate', () => {
    forAll(
      arb.record({
        tid: arb.hex(32, true, false),
        sid: arb.hex(16, true, false),
        flags: arb.int(0, 255),
        ver: arb.int(1, 254),
        ext: arb.string('abcdefghijklmnopqrstuvwxyz0123456789-_', 1, 10),
        badExtChar: arb.constantFrom(' ', '\t', '\r', '\n'),
        k1: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 6),
        v1: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 2, 6),
        k2: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 6),
        v2: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 2, 6),
      }),
      ({ tid, sid, flags, ver, ext, badExtChar, k1, v1, k2, v2 }) => {
        const verHex = ver.toString(16).padStart(2, '0');
        const flagHex = flags.toString(16).padStart(2, '0');
        const futureValid = `${verHex}-${tid}-${sid}-${flagHex}-${ext}`;
        const futureBad = `${verHex}-${tid}-${sid}-${flagHex}-${ext}${badExtChar}x`;
        expect(extractTraceContext({ traceparent: futureValid })?.traceId).toBe(tid);
        expect(extractTraceContext({ traceparent: futureBad })).toBeUndefined();
        expect(
          extractTraceContext({ traceparent: `${verHex}-${tid}-${sid}-${flagHex}-` }),
        ).toBeUndefined();
        expect(
          extractTraceContext({
            traceparent: futureValid,
            Traceparent: `00-${tid}-${sid}-01`,
          }),
        ).toBeUndefined();
        expect(
          extractTraceContext({ traceparent: `${futureValid}, 00-${tid}-${sid}-01` }),
        ).toBeUndefined();
        if (k1 !== k2) {
          const rules = {
            [k1]: { safe_values: [v1], max_value_bytes: 32 },
            [k2]: { safe_values: [v2], max_value_bytes: 32 },
          };
          const merged = extractTraceContext(
            {
              traceparent: `00-${tid}-${sid}-${flagHex}`,
              TraceState: `${k1}=${v1}`,
              tracestate: `${k2}=${v2}`,
            },
            { traceStateRules: rules },
          );
          expect(merged?.traceState).toBe(`${k1}=${v1},${k2}=${v2}`);
        }
        const invalidStateParent = extractTraceContext({
          traceparent: `00-${tid}-${sid}-${flagHex}`,
          tracestate: 'INVALID KEY=bad value',
        });
        expect(invalidStateParent).toMatchObject({ traceId: tid, spanId: sid, traceState: '' });
        expect(
          injectTraceContext({
            traceId: tid,
            spanId: sid,
            traceFlags: flags,
            traceState: 'bad state',
            isRemote: false,
          }),
        ).toEqual({
          traceparent: `00-${tid}-${sid}-${(flags & 1).toString(16).padStart(2, '0')}`,
        });
      },
      { seed: 402, runs: 100 },
    );
  });

  it('property: invalid SpanLink flags, drop counts, or extra properties never poison valid batches', async () => {
    await forAllAsync(
      arb.record({
        badFlags: arb.constantFrom(-1, 4294967296, 1.5, NaN),
        badDropped: arb.constantFrom(-1, 4294967296, 0.5),
        goodTid: arb.hex(32, true, false),
        goodSid: arb.hex(16, true, false),
      }),
      async ({ badFlags, badDropped, goodTid, goodSid }) => {
        const payloads: string[] = [];
        const t = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          transport: async (_url, init) => {
            payloads.push((init?.body as string | undefined) ?? '');
            return Response.json({});
          },
        });
        try {
          const validWithExtra = {
            trace_id: goodTid,
            span_id: goodSid,
            trace_state: '',
            flags: 1,
            attributes: [],
            dropped_attributes_count: 0,
            poisonExtra: 'x'.repeat(1000),
          } as unknown as SpanLink;
          const badFlagLink = {
            trace_id: goodTid,
            span_id: goodSid,
            trace_state: '',
            flags: badFlags,
            attributes: [],
            dropped_attributes_count: 0,
          } as unknown as SpanLink;
          const badDropLink = {
            trace_id: goodTid,
            span_id: goodSid,
            trace_state: '',
            flags: 1,
            attributes: [],
            dropped_attributes_count: badDropped,
          } as unknown as SpanLink;
          const span = t.startSpan({
            name: 'op',
            links: [validWithExtra, badFlagLink, badDropLink],
          });
          span.end();
          const result = await t.flush({ timeoutMs: 2000 });
          expect(result.confirmedSpans).toBe(1);
          expect(payloads[0]).not.toContain('poisonExtra');
          const decoded = decodeTraces(new TextEncoder().encode(payloads[0]!), false);
          expect(decoded.rejected).toBe(0);
          expect(decoded.candidates[0]!.span.links).toHaveLength(1);
          expect(decoded.candidates[0]!.span.dropped_links_count).toBe(2);
        } finally {
          await t.close({ timeoutMs: 100 });
        }
      },
      { seed: 403, runs: 30 },
    );
  });

  it('property: discarded attributes and links cannot spend capacity needed by a valid link', async () => {
    await forAllAsync(
      arb.record({
        trace: arb.hex(32, true, false),
        span: arb.hex(16, true, false),
        values: arb.int(2, 8),
        invalid: arb.constantFrom('attributes', 'link'),
      }),
      async ({ trace, span, values, invalid }) => {
        const bodies: string[] = [];
        const tracer = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { maxValueNodes: values + 2 },
          transport: async (_url, init) => {
            bodies.push(init?.body as string);
            return Response.json({});
          },
        });
        try {
          const attributes = Array.from({ length: values }, (_, index) => ({
            key: `key_${index}`,
            value: { type: 'bool' as const, value: true },
          }));
          const duplicateKey = [attributes[0]!, attributes[0]!];
          const valid: SpanLink = {
            trace_id: trace,
            span_id: span,
            trace_state: '',
            flags: 1,
            attributes,
            dropped_attributes_count: 0,
          };
          tracer
            .startSpan({
              name: 'op',
              ...(invalid === 'link'
                ? { links: [{ ...valid, attributes: duplicateKey }, valid] }
                : { attributes: duplicateKey, links: [valid] }),
            })
            .end();
          expect(await tracer.flush({ timeoutMs: 2000 })).toMatchObject({ confirmedSpans: 1 });
          const decoded = decodeTraces(new TextEncoder().encode(bodies[0]!), false);
          expect(decoded.candidates[0]?.span.links).toEqual([valid]);
          expect(decoded.candidates[0]?.span.dropped_links_count).toBe(invalid === 'link' ? 1 : 0);
          expect(decoded.candidates[0]?.span.dropped_attributes_count).toBe(
            invalid === 'attributes' ? 2 : 0,
          );
        } finally {
          await tracer.close({ timeoutMs: 100 });
        }
      },
      { seed: 407, runs: 30 },
    );
  });

  it('property: a continuing stream of spans never postpones the first automatic export', async () => {
    await forAllAsync(
      arb.record({ interval: arb.int(30, 150), spacing: arb.int(2, 12) }),
      async ({ interval, spacing }) => {
        vi.useFakeTimers();
        let sends = 0;
        const tracer = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { flushIntervalMs: interval },
          transport: async () => {
            sends++;
            return Response.json({});
          },
        });
        try {
          tracer.startSpan({ name: 'first' }).end();
          let elapsed = 0;
          let spans = 1;
          while (elapsed + spacing < interval) {
            await vi.advanceTimersByTimeAsync(spacing);
            elapsed += spacing;
            tracer.startSpan({ name: 'later' }).end();
            spans++;
          }
          await vi.advanceTimersByTimeAsync(interval - elapsed - 1);
          expect(sends).toBe(0);
          await vi.advanceTimersByTimeAsync(1);
          expect(sends).toBe(1);
          expect(tracer.getDiagnostics()).toMatchObject({
            queuedSpans: 0,
            counts: { confirmed: spans },
          });
        } finally {
          const closing = tracer.close({ timeoutMs: 100 });
          await vi.advanceTimersByTimeAsync(100);
          await closing;
          vi.useRealTimers();
        }
      },
      { seed: 408, runs: 24 },
    );
  });

  it('property: a terminated throttled batch cannot give later batches an early send', async () => {
    await forAllAsync(
      arb.record({
        seconds: arb.int(1, 4),
        later: arb.int(1, 5),
        exhausted: arb.boolean(),
      }),
      async ({ seconds, later, exhausted }) => {
        vi.useFakeTimers();
        const host = 'http://127.0.0.1:4320';
        const calls: Array<{ endpoint: string; time: number }> = [];
        const tracer = createTracer({
          endpoints: [host, 'http://127.0.0.1:4321'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { batchSize: 1, ...(exhausted ? { maxAttempts: 1 } : { retryBudgetMs: 100 }) },
          transport: async (endpoint) => {
            calls.push({
              endpoint:
                typeof endpoint === 'string'
                  ? endpoint
                  : endpoint instanceof URL
                    ? endpoint.href
                    : endpoint.url,
              time: performance.now(),
            });
            return calls.length === 1
              ? Response.json({}, { status: 429, headers: { 'Retry-After': String(seconds) } })
              : Response.json({});
          },
        });
        try {
          tracer.startSpan({ name: 'throttled' }).end();
          const initial = tracer.flush({ timeoutMs: 100 });
          await vi.advanceTimersByTimeAsync(10);
          expect(calls).toHaveLength(1);
          expect(await initial).toMatchObject({ droppedSpans: 1, pendingSpans: 0 });
          for (let count = 0; count < later; count++) tracer.startSpan({ name: 'pending' }).end();
          const flushed = tracer.flush({ timeoutMs: 6000 });
          const ready = calls[0]!.time + seconds * 1000;
          await vi.advanceTimersByTimeAsync(ready - performance.now() - 1);
          expect(calls).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(10);
          expect(calls).toHaveLength(later + 1);
          expect(calls.slice(1).every((call) => call.endpoint === `${host}/v1/traces`)).toBe(true);
          expect(await flushed).toMatchObject({ pendingSpans: 0, confirmedSpans: later });
        } finally {
          const closing = tracer.close({ timeoutMs: 100 });
          await vi.advanceTimersByTimeAsync(100);
          await closing;
          vi.useRealTimers();
        }
      },
      { seed: 409, runs: 24 },
    );
  });

  it('property: recording budget, active span count, and drop counter byte bounds are conserved and released on end()', async () => {
    await forAllAsync(
      arb.record({
        maxActiveSpans: arb.int(2, 6),
        maxSpanBytes: arb.int(1200, 2400),
        recordingBytes: arb.int(2500, 6000),
        spanCount: arb.int(3, 10),
        opsPerSpan: arb.int(2, 8),
      }),
      async ({ maxActiveSpans, maxSpanBytes, recordingBytes, spanCount, opsPerSpan }, rng) => {
        const sent: string[] = [];
        const t = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { maxActiveSpans, maxSpanBytes, recordingBytes, flushIntervalMs: 60000 },
          transport: async (_url, init) => {
            sent.push((init?.body as string | undefined) ?? '');
            return Response.json({});
          },
        });
        try {
          const handles = Array.from({ length: spanCount }, (_, i) =>
            t.startSpan({ name: `op_${i}` }),
          );
          const mid = t.getDiagnostics();
          expect(mid.activeSpans).toBeLessThanOrEqual(maxActiveSpans);
          expect(mid.recordingBytes).toBeLessThanOrEqual(recordingBytes);
          for (const handle of handles) {
            for (let j = 0; j < opsPerSpan; j++) {
              const kind = rng.int(0, 3);
              if (kind === 0)
                handle.setAttribute(`k${j}`, {
                  type: 'string',
                  value: 'a'.repeat(rng.int(1, 600)),
                });
              else if (kind === 1)
                handle.setAttribute(`d${j}`, {
                  type: 'double',
                  value: rng.pick([NaN, Infinity, -Infinity, 1e30, 0.5]),
                });
              else if (kind === 2)
                handle.addEvent(`ev_${j}`, [
                  { key: 'p', value: { type: 'string', value: 'b'.repeat(rng.int(1, 300)) } },
                ]);
              else handle.setStatus(rng.int(0, 2), 's'.repeat(rng.int(0, 50)));
              const diag = t.getDiagnostics();
              expect(diag.activeSpans).toBeLessThanOrEqual(maxActiveSpans);
              expect(diag.recordingBytes).toBeLessThanOrEqual(recordingBytes);
              expect(diag.recordingBytes).toBeGreaterThanOrEqual(0);
            }
          }
          for (const handle of handles) {
            handle.end();
            handle.end();
          }
          const afterEnd = t.getDiagnostics();
          expect(afterEnd.activeSpans).toBe(0);
          expect(afterEnd.recordingBytes).toBe(0);
          await t.flush({ timeoutMs: 2000 });
          for (const body of sent) {
            const decoded = decodeTraces(new TextEncoder().encode(body), false);
            expect(decoded.rejected).toBe(0);
          }
        } finally {
          await t.close({ timeoutMs: 100 });
        }
      },
      { seed: 404, runs: 30 },
    );
  });

  it('property: flush and close snapshots satisfy the 5-way conservation law across all HTTP outcomes', async () => {
    await forAllAsync(
      arb.record({
        spanCount: arb.int(1, 10),
        batchSize: arb.int(1, 5),
        mode: arb.constantFrom(
          'ok',
          'partial',
          'bad400',
          'retry503',
          'malformed200',
          'throttle429',
        ),
      }),
      async ({ spanCount, batchSize, mode }, rng) => {
        const t = createTracer({
          endpoints: ['http://127.0.0.1:4320', 'http://127.0.0.1:4321'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: {
            batchSize,
            maxAttempts: 2,
            retryBaseMs: 1,
            retryMaxMs: 2,
            retryBudgetMs: 80,
            flushIntervalMs: 60000,
          },
          transport: async (_url, init) => {
            const parsed = JSON.parse((init?.body as string | undefined) ?? '{}') as {
              resourceSpans: { scopeSpans: { spans: unknown[] }[] }[];
            };
            const n = parsed.resourceSpans[0]!.scopeSpans[0]!.spans.length;
            if (mode === 'ok') return Response.json({});
            if (mode === 'partial') {
              const rej = rng.int(0, n);
              return Response.json({ partialSuccess: { rejectedSpans: String(rej) } });
            }
            if (mode === 'bad400') return new Response('{}', { status: 400 });
            if (mode === 'retry503') return new Response('{}', { status: 503 });
            if (mode === 'malformed200') return Response.json({ partialSuccess: 'broken' });
            return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
          },
        });
        try {
          for (let i = 0; i < spanCount; i++) {
            const s = t.startSpan({ name: `op_${i}` });
            s.end();
          }
          const res = await t.flush({ timeoutMs: 2000 });
          const total =
            res.confirmedSpans +
            res.rejectedSpans +
            res.unconfirmedSpans +
            res.pendingSpans +
            res.droppedSpans;
          expect(total).toBe(spanCount);
          if (mode === 'ok') expect(res.confirmedSpans).toBe(spanCount);
          if (mode === 'bad400') expect(res.rejectedSpans).toBe(spanCount);
          if (mode === 'retry503' || mode === 'malformed200')
            expect(res.unconfirmedSpans).toBe(spanCount);
          if (mode === 'throttle429') expect(res.droppedSpans).toBe(spanCount);
        } finally {
          const closed = await t.close({ timeoutMs: 100 });
          expect(
            closed.confirmedSpans +
              closed.rejectedSpans +
              closed.unconfirmedSpans +
              closed.pendingSpans +
              closed.droppedSpans,
          ).toBe(0);
        }
      },
      { seed: 405, runs: 40 },
    );
  });

  it('property: system resource attributes always count toward maxAttributes and invalid traceStateRules are rejected', () => {
    forAll(
      arb.int(127, 130),
      (userAttrCount) => {
        const attrs = Array.from({ length: userAttrCount }, (_, i) => ({
          key: `u_${i}`,
          value: { type: 'string' as const, value: 'v' },
        }));
        expect(() =>
          createTracer({
            endpoints: ['http://127.0.0.1:4320'],
            writeToken: `writer.${'s'.repeat(32)}`,
            service: 'web',
            environment: 'production',
            sampleRate: 1,
            resourceAttributes: attrs,
          }),
        ).toThrow();
        expect(() =>
          createTracer({
            endpoints: ['http://127.0.0.1:4320'],
            writeToken: `writer.${'s'.repeat(32)}`,
            service: 'web',
            environment: 'production',
            sampleRate: 1,
            traceStateRules: { 'BAD KEY': { safe_values: [], max_value_bytes: -1 } },
          }),
        ).toThrow();
      },
      { seed: 406, runs: 10 },
    );
  });

  it('property: TS tracer flushes immediately on full batch, halts recording after 401/403, and accepts OWS content-type', async () => {
    await forAllAsync(
      arb.record({
        batchSize: arb.int(2, 6),
        authStatus: arb.constantFrom(401, 403),
      }),
      async ({ batchSize, authStatus }) => {
        let batches = 0;
        let receivedSpans = 0;
        let resolveDelivered!: () => void;
        const delivered = new Promise<void>((resolve) => {
          resolveDelivered = resolve;
        });
        const fast = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { batchSize, flushIntervalMs: 30000 },
          transport: async (_url, init) => {
            batches += 1;
            const parsed = JSON.parse(init?.body as string) as {
              resourceSpans: { scopeSpans: { spans: unknown[] }[] }[];
            };
            receivedSpans += parsed.resourceSpans[0]!.scopeSpans[0]!.spans.length;
            resolveDelivered();
            return new Response('{}', {
              status: 200,
              headers: { 'content-type': 'application/json ; charset=utf-8' },
            });
          },
        });
        try {
          for (let i = 0; i < batchSize; i += 1) {
            const s = fast.startSpan({ name: `op_${i}` });
            s.end();
          }
          await delivered;
          expect(batches).toBe(1);
          expect(receivedSpans).toBe(batchSize);
        } finally {
          await fast.close({ timeoutMs: 200 });
        }

        const locked = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { flushIntervalMs: 5 },
          transport: async () => new Response('denied', { status: authStatus }),
        });
        try {
          const first = locked.startSpan({ name: 'first' });
          first.end();
          await locked.flush({ timeoutMs: 500 });
          const after = locked.startSpan({ name: 'after_auth_fail' });
          expect(locked.getDiagnostics().activeSpans).toBe(0);
          expect(locked.getDiagnostics().recordingBytes).toBe(0);
          after.setAttribute('k', { type: 'string', value: 'v' });
          after.end();
          expect(locked.getDiagnostics().counts.authorization).toBeGreaterThanOrEqual(1);
        } finally {
          await locked.close({ timeoutMs: 200 });
        }
      },
      { seed: 407, runs: 8 },
    );
  });

  it('property: lone UTF-16 surrogates in span names and attributes never produce invalid UTF-8 JSON payloads', async () => {
    await forAllAsync(
      arb.record({
        prefix: arb.string('abcdef0123456789_', 1, 10),
        surrogate: arb.constantFrom('\ud800', '\udbff', '\udc00', '\udfff'),
        suffix: arb.string('abcdef0123456789_', 0, 10),
      }),
      async ({ prefix, surrogate, suffix }) => {
        const sent: string[] = [];
        const tracer = createTracer({
          endpoints: ['http://127.0.0.1:4320'],
          writeToken: `writer.${'s'.repeat(32)}`,
          service: 'web',
          environment: 'production',
          sampleRate: 1,
          limits: { flushIntervalMs: 60000 },
          transport: async (_url, init) => {
            sent.push((init?.body as string | undefined) ?? '');
            return Response.json({});
          },
        });
        try {
          const span = tracer.startSpan({ name: `${prefix}${surrogate}${suffix}` });
          span.setAttribute('raw', { type: 'string', value: `${prefix}${surrogate}${suffix}` });
          span.end();
          await tracer.flush({ timeoutMs: 1000 });
          for (const body of sent) {
            expect(decodeTraces(new TextEncoder().encode(body), false).rejected).toBe(0);
          }
        } finally {
          await tracer.close({ timeoutMs: 100 });
        }
      },
      { seed: 408, runs: 30 },
    );
  });
});

it.each(['span', 'nested', 'kvlist', 'resource', 'scope'] as const)(
  'property: sparse %s attributes cannot poison delivery of adjacent valid spans',
  async (location) => {
    for (const { hole, width } of [
      ...[0, 1, 2].map((hole) => ({ hole, width: 3 })),
      ...samples(7034, 5, (rng) => {
        const width = rng.int(4, 30);
        return { width, hole: rng.int(0, width - 1) };
      }),
    ]) {
      const items: { key: string; value: { type: 'string'; value: string } }[] = [];
      items.length = width;
      for (let i = 0; i < items.length; i++) {
        if (i !== hole) items[i] = { key: 'key' + i, value: { type: 'string', value: 'ok' } };
      }
      const values = items.map((item) => item.value);
      const sent: string[] = [];
      const config = {
        endpoints: ['https://collector.example'],
        service: 'web',
        environment: 'production',
        writeToken: `writer.${'s'.repeat(32)}`,
        sampleRate: 1,
        transport: (async (_url, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected JSON');
          sent.push(init.body);
          return Response.json({});
        }) as typeof fetch,
      };
      if (location === 'resource' || location === 'scope') {
        const options =
          location === 'resource'
            ? { resourceAttributes: items }
            : { scope: { name: 'test', attributes: items } };
        expect(() => createTracer({ ...config, ...options })).toThrow();
        continue;
      }
      const tracer = createTracer(config);
      try {
        tracer.startSpan({ name: 'good' }).end();
        tracer
          .startSpan({
            name: 'other',
            attributes:
              location === 'span'
                ? items
                : [
                    {
                      key: 'list',
                      value:
                        location === 'nested'
                          ? { type: 'array', value: values }
                          : { type: 'kvlist', value: items },
                    },
                  ],
          })
          .end();
        expect((await tracer.flush()).confirmedSpans).toBe(2);
        expect(sent).toHaveLength(1);
        const decoded = decodeTraces(new TextEncoder().encode(sent[0]!), false);
        expect(decoded.rejected).toBe(0);
        expect(decoded.candidates.map(({ span }) => span.name)).toEqual(['good', 'other']);
        expect(decoded.candidates[1]!.span.dropped_attributes_count).toBe(
          location === 'span' ? width : 1,
        );
      } finally {
        await tracer.close();
      }
    }
  },
);

it.each(
  (['disabled', 'reentrant', 'enableInParent'] as const).flatMap((stage) =>
    sampleCases(7035, 2, arb.int(2, 6), 1).map((cycles) => [stage, cycles] as const),
  ),
)(
  'property: a %s start cannot reactivate a discarded trace context after enabling (%s)',
  async (stage, cycles) => {
    const tracer = createTracer({
      endpoints: ['https://collector.example'],
      service: 'web',
      environment: 'production',
      writeToken: `writer.${'s'.repeat(32)}`,
      sampleRate: 1,
      transport: async () => Response.json({}),
    });
    try {
      for (let i = 1; i < cycles; i++) {
        tracer.setEnabled(false);
        tracer.setEnabled(true);
      }
      if (stage !== 'reentrant') tracer.setEnabled(false);
      await tracer.withSpan(
        {
          get parent() {
            if (stage === 'enableInParent') tracer.setEnabled(true);
            return null;
          },
          get name() {
            if (stage === 'reentrant') {
              tracer.setEnabled(false);
              tracer.setEnabled(true);
            }
            return 'discarded';
          },
        },
        async (parent) => {
          await Promise.resolve();
          tracer.setEnabled(true);
          expect(tracer.currentContext()).toBeUndefined();
          tracer.withSpan({ name: 'child' }, (child) => {
            expect(tracer.currentContext()).toEqual(child.context);
            expect(child.context.traceId).not.toBe(parent.context.traceId);
          });
        },
      );
      expect((await tracer.flush()).confirmedSpans).toBe(1);
    } finally {
      await tracer.close();
    }
  },
);
