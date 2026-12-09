import { describe, expect, it } from 'vitest';
import {
  canonicalize,
  isValidInstant,
  parseEnvelope,
  parseEnvelopeWithCanonicals,
  projectIdSchema,
  ProtocolError,
  readBoundedBytes,
  redactText,
  utf8Bytes,
  uuidSchema,
  validateEndpointUrl,
  validateEvent,
} from '../index.js';
import {
  arb,
  forAll,
  forAllAsync,
  type Arbitrary,
  type Rng,
} from '../../../../tests/support/property.js';

it('property: authorization redaction recognizes the configured whitespace classes', () => {
  forAll(
    arb.record({
      scheme: arb.constantFrom('Basic', 'Bearer', 'bearer'),
      separator: arb.string([' ', '\t', '\n', '\u00a0', '\u2003', '\u2028', '\u202f'], 1, 4),
      syntheticValue: arb.string('abcdefg01234567', 8, 40),
    }),
    ({ scheme, separator, syntheticValue }) => {
      expect(redactText(`${scheme}${separator}${syntheticValue}`)).toEqual({
        value: `${scheme} [REDACTED]`,
        redacted: true,
        truncated: false,
      });
    },
    { seed: 391, runs: 60 },
  );
});

function jsonValue(depth = 0): Arbitrary<unknown> {
  const leaf = arb.oneOf<unknown>(
    arb.constantFrom<unknown>(
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      0.5,
      -12.34,
      Number.MAX_SAFE_INTEGER,
    ),
    arb.utf8String(0, 16),
  );
  if (depth >= 3) return leaf;
  return (rng: Rng) => {
    const kind = rng.int(0, 4);
    if (kind <= 2) return leaf(rng);
    if (kind === 3) return arb.array(jsonValue(depth + 1), 0, 4)(rng);
    const len = rng.int(0, 4);
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const k = arb.string('abcdef0123456789_', 1, 8)(rng);
      obj[k] = jsonValue(depth + 1)(rng);
    }
    return obj;
  };
}

function shuffleKeys(value: unknown, rng: Rng): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, rng));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of rng.shuffle(Object.keys(value)))
      out[key] = shuffleKeys((value as Record<string, unknown>)[key], rng);
    return out;
  }
  return value;
}

function validEventArb(): Arbitrary<Record<string, unknown>> {
  return (rng) => ({
    id: arb.uuidV4(false)(rng),
    occurred_at: arb.instant(1, 9999)(rng),
    kind: 'event',
    name: `e_${arb.string('abcdefghijklmnopqrstuvwxyz0123456789_.-', 1, 12)(rng)}`,
    properties: {
      k: arb.utf8String(0, 20)(rng),
      n: rng.int(-1000, 1000),
      b: rng.bool(),
    },
  });
}

describe('protocol property invariants and bug regressions', () => {
  it('property: canonicalize is key-order invariant, idempotent, normalizes -0, and never invokes accessors', () => {
    forAll(
      jsonValue(0),
      (value, rng) => {
        const first = canonicalize(value);
        const permuted = canonicalize(shuffleKeys(value, rng));
        expect(permuted).toBe(first);
        expect(canonicalize(JSON.parse(first))).toBe(first);
        expect(canonicalize(-0)).toBe('0');
        let touched = false;
        const trap = Object.defineProperty({}, arb.string('abcdef', 1, 6)(rng), {
          enumerable: true,
          get() {
            touched = true;
            return 'secret';
          },
        });
        expect(() => canonicalize(trap)).toThrow(ProtocolError);
        expect(touched).toBe(false);
      },
      { seed: 101, runs: 120 },
    );
  });

  it('property: year 0000 instants are universally rejected while valid years 0001-9999 pass', () => {
    forAll(
      arb.record({
        month: arb.int(1, 12),
        day: arb.int(1, 28),
        hour: arb.int(0, 23),
        minute: arb.int(0, 59),
        second: arb.int(0, 59),
        ms: arb.int(0, 999),
        validYear: arb.int(1, 9999),
        event: validEventArb(),
      }),
      ({ month, day, hour, minute, second, ms, validYear, event }) => {
        const pad = (n: number, w = 2) => String(n).padStart(w, '0');
        const suffix = `-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(ms, 3)}Z`;
        const yearZero = `0000${suffix}`;
        const ok = `${pad(validYear, 4)}${suffix}`;
        expect(isValidInstant(yearZero)).toBe(false);
        expect(isValidInstant(ok)).toBe(true);
        expect(() => validateEvent({ ...event, occurred_at: yearZero })).toThrow(ProtocolError);
        expect(validateEvent({ ...event, occurred_at: ok }).occurred_at).toBe(ok);
      },
      { seed: 102, runs: 100 },
    );
  });

  it('property: NUL bytes in any event or envelope string field are universally rejected', () => {
    forAll(
      arb.record({
        event: validEventArb(),
        prefix: arb.utf8String(0, 8),
        suffix: arb.utf8String(0, 8),
        target: arb.constantFrom('propVal', 'propKey', 'ctxUser', 'ctxRoute', 'envService'),
      }),
      ({ event, prefix, suffix, target }) => {
        const poisoned = `${prefix}\0${suffix}`;
        if (target === 'propVal') {
          expect(() => validateEvent({ ...event, properties: { a: poisoned } })).toThrow(
            ProtocolError,
          );
        } else if (target === 'propKey') {
          expect(() => validateEvent({ ...event, properties: { [poisoned]: 'ok' } })).toThrow(
            ProtocolError,
          );
        } else if (target === 'ctxUser') {
          expect(() => validateEvent({ ...event, context: { user_id: poisoned } })).toThrow(
            ProtocolError,
          );
        } else if (target === 'ctxRoute') {
          expect(() => validateEvent({ ...event, context: { route: poisoned } })).toThrow(
            ProtocolError,
          );
        } else {
          expect(() =>
            parseEnvelope(
              {
                schema_version: '1',
                environment: 'production',
                service: poisoned,
                release: '1',
                build_id: '1',
                events: [event],
              },
              'server',
            ),
          ).toThrow(ProtocolError);
        }
      },
      { seed: 103, runs: 100 },
    );
  });

  it('property: envelopes with >20 valid distinct events under 32 KiB always fail with payload_too_large', () => {
    forAll(
      arb.int(21, 35),
      (count, rng) => {
        const events = Array.from({ length: count }, () => ({
          id: arb.uuidV4(false)(rng),
          occurred_at: '2026-11-01T00:00:00.000Z',
          kind: 'event',
          name: 'e',
          properties: {},
        }));
        const env = {
          schema_version: '1',
          environment: 'production',
          service: 'web',
          release: '1',
          build_id: '1',
          events,
        };
        expect(utf8Bytes(JSON.stringify(env))).toBeLessThanOrEqual(32768);
        try {
          parseEnvelope(env, 'server');
          throw new Error('expected payload_too_large');
        } catch (error) {
          expect(error).toBeInstanceOf(ProtocolError);
          expect((error as ProtocolError).code).toBe('payload_too_large');
        }
      },
      { seed: 104, runs: 50 },
    );
  });

  it('property: paired trace_id/span_id normalize to lowercase while invalid pairs and __proto__ reject', () => {
    forAll(
      arb.record({
        event: validEventArb(),
        tid: arb.hex(32, true, true),
        sid: arb.hex(16, true, true),
        legacyTrace: arb.string('abcdefghijklmnopqrstuvwxyz0123456789-_', 1, 40),
      }),
      ({ event, tid, sid, legacyTrace }) => {
        const parsed = validateEvent({ ...event, context: { trace_id: tid, span_id: sid } });
        expect(parsed.context?.trace_id).toBe(tid.toLowerCase());
        expect(parsed.context?.span_id).toBe(sid.toLowerCase());
        expect(
          validateEvent({ ...event, context: { trace_id: legacyTrace } }).context?.trace_id,
        ).toBe(legacyTrace);
        expect(() =>
          validateEvent({ ...event, context: { trace_id: '0'.repeat(32), span_id: sid } }),
        ).toThrow(ProtocolError);
        expect(() =>
          validateEvent({ ...event, context: { trace_id: tid, span_id: '0'.repeat(16) } }),
        ).toThrow(ProtocolError);
        expect(() =>
          validateEvent({ ...event, properties: JSON.parse('{"__proto__":"x"}') }),
        ).toThrow(ProtocolError);
      },
      { seed: 105, runs: 100 },
    );
  });

  it('property: validateEndpointUrl enforces HTTPS/loopback, root-path, relative origin, and rejects credentials/controls', () => {
    forAll(
      arb.record({
        host: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 2, 10),
        port: arb.int(1024, 65000),
        pathSeg: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_-', 1, 10),
        loopback: arb.constantFrom('127.0.0.1', 'localhost', '[::1]'),
        ctrl: arb.int(0, 31),
      }),
      ({ host, port, pathSeg, loopback, ctrl }) => {
        expect(validateEndpointUrl(`https://${host}.example:${port}/${pathSeg}`)).toBe(
          `https://${host}.example:${port}/${pathSeg}`,
        );
        expect(validateEndpointUrl(`http://${loopback}:${port}`, { requireRootPath: true })).toBe(
          `http://${loopback}:${port}`,
        );
        expect(() =>
          validateEndpointUrl(`http://${loopback}:${port}/${pathSeg}`, { requireRootPath: true }),
        ).toThrow();
        expect(() => validateEndpointUrl(`http://${host}.example:${port}/ingest`)).toThrow();
        expect(() => validateEndpointUrl(`http://localhost.${host}.example/ingest`)).toThrow();
        expect(() =>
          validateEndpointUrl(`http://${loopback}:${port}`, { allowLoopbackHttp: false }),
        ).toThrow();
        expect(() => validateEndpointUrl(`https://user:pass@${host}.example/`)).toThrow();
        expect(() =>
          validateEndpointUrl(`https://@${host}.example/`, { requireRootPath: true }),
        ).toThrow();
        expect(() => validateEndpointUrl(`https://${host}.example/?q=1`)).toThrow();
        expect(() =>
          validateEndpointUrl(`https://${host}.example/?`, { requireRootPath: true }),
        ).toThrow();
        expect(() => validateEndpointUrl(`https://${host}.example/#frag`)).toThrow();
        expect(() =>
          validateEndpointUrl(`https://${host}.example/#`, { requireRootPath: true }),
        ).toThrow();
        expect(() =>
          validateEndpointUrl(`https://${host}.example/ `, { requireRootPath: true }),
        ).toThrow();
        expect(() =>
          validateEndpointUrl(`https://${host}.example/${String.fromCharCode(ctrl)}`),
        ).toThrow();
        expect(() => validateEndpointUrl(`https://${host}.example\\evil`)).toThrow();
        expect(
          validateEndpointUrl(`/${pathSeg}`, { allowRelativeOrigin: `https://${host}.example` }),
        ).toBe(`https://${host}.example/${pathSeg}`);
        expect(() =>
          validateEndpointUrl(`//${host}.evil/${pathSeg}`, {
            allowRelativeOrigin: `https://${host}.example`,
          }),
        ).toThrow();
        expect(() => validateEndpointUrl(`/${pathSeg}`, { allowRelativeOrigin: 'null' })).toThrow();
      },
      { seed: 106, runs: 100 },
    );
  });

  it('property: projectIdSchema accepts UUID v1-v8 in any case while uuidSchema accepts only lowercase v4', () => {
    forAll(
      arb.record({
        anyUuid: arb.uuidAnyVersion(true),
        v4Lower: arb.uuidV4(false),
      }),
      ({ anyUuid, v4Lower }) => {
        expect(projectIdSchema.safeParse(anyUuid).success).toBe(true);
        expect(uuidSchema.safeParse(v4Lower).success).toBe(true);
        expect(uuidSchema.safeParse(v4Lower.toUpperCase()).success).toBe(false);
      },
      { seed: 107, runs: 100 },
    );
  });

  it('property: validateEndpointUrl rejects dot-segments under requireRootPath and non-canonical loopback IPv4 forms', () => {
    forAll(
      arb.record({
        host: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 2, 10),
        port: arb.int(1024, 65000),
        dotPath: arb.constantFrom('/.', '/..', '/./', '/../', '/a/../', '/a/./'),
        nonCanonicalLoopback: arb.constantFrom(
          '0x7f000001',
          '0x7f.0.0.1',
          '2130706433',
          '0177.0.0.1',
          '127.1',
          '127.0.1',
        ),
      }),
      ({ host, port, dotPath, nonCanonicalLoopback }) => {
        expect(() =>
          validateEndpointUrl(`https://${host}.example:${port}${dotPath}`, {
            requireRootPath: true,
          }),
        ).toThrow();
        expect(() => validateEndpointUrl(`http://${nonCanonicalLoopback}:${port}/`)).toThrow();
        expect(() =>
          validateEndpointUrl(`http://${nonCanonicalLoopback}:${port}`, { requireRootPath: true }),
        ).toThrow();
      },
      { seed: 108, runs: 80 },
    );
  });

  it('property: parseEnvelopeWithCanonicals matches canonicalize byte-for-byte and utf8Bytes matches TextEncoder', () => {
    const encoder = new TextEncoder();
    forAll(
      arb.record({
        id: arb.uuidV4(false),
        text: arb.utf8String(0, 64),
        num: arb.constantFrom(0, -0, 1, -42, 3.14159, Number.MAX_SAFE_INTEGER),
        boolVal: arb.boolean(),
        traceId: arb.hex(32, true, true),
        spanId: arb.hex(16, true, true),
      }),
      ({ id, text, num, boolVal, traceId, spanId }) => {
        expect(utf8Bytes(text)).toBe(encoder.encode(text).byteLength);
        const withLoneSurrogate = `${text}\ud800${text}\udfff`;
        expect(utf8Bytes(withLoneSurrogate)).toBe(encoder.encode(withLoneSurrogate).byteLength);
        const raw = {
          schema_version: '1',
          environment: 'production',
          service: 'api',
          release: '1.0.0',
          build_id: 'b1',
          events: [
            {
              id,
              occurred_at: '2026-11-01T12:34:56.789Z',
              kind: 'event',
              name: 'prop_event',
              properties: { z_text: text, a_num: num, m_bool: boolVal, n_null: null },
              context: { trace_id: traceId, span_id: spanId },
            },
          ],
        };
        const { envelope, eventCanonicals } = parseEnvelopeWithCanonicals(raw, 'server');
        expect(eventCanonicals).toHaveLength(1);
        expect(eventCanonicals[0]).toBe(canonicalize(envelope.events[0]));
        expect(envelope.events[0]!.context?.trace_id).toBe(traceId.toLowerCase());
        expect(envelope.events[0]!.context?.span_id).toBe(spanId.toLowerCase());
      },
      { seed: 109, runs: 100 },
    );
    expect(() => parseEnvelopeWithCanonicals('a'.repeat(40000), 'server')).toThrow(ProtocolError);
    try {
      parseEnvelopeWithCanonicals('a'.repeat(40000), 'server');
    } catch (error) {
      expect((error as ProtocolError).code).toBe('payload_too_large');
    }
    try {
      parseEnvelopeWithCanonicals({ events: [], schema_version: '99' }, 'server');
    } catch (error) {
      expect((error as ProtocolError).code).toBe('unsupported_schema');
    }
    try {
      parseEnvelopeWithCanonicals(
        {
          schema_version: '1',
          environment: 'production',
          service: 'api',
          release: '1',
          build_id: 'b',
          events: Array.from({ length: 21 }, () => ({})),
        },
        'server',
      );
    } catch (error) {
      expect((error as ProtocolError).code).toBe('payload_too_large');
    }
  });

  it('property: readBoundedBytes rejects aborted streams and enforces byte limits with or without content-length', async () => {
    await forAllAsync(
      arb.record({
        limit: arb.int(8, 128),
        chunkCount: arb.int(2, 6),
        useHeader: arb.boolean(),
      }),
      async ({ limit, chunkCount, useHeader }) => {
        const oversize = new Uint8Array(limit + 1).fill(65);
        const response = new Response(oversize, {
          headers: useHeader ? { 'content-length': String(oversize.byteLength) } : {},
        });
        await expect(readBoundedBytes(response, limit)).rejects.toThrow('Oversized response');
        const controller = new AbortController();
        let sent = 0;
        const stalled = new Response(
          new ReadableStream<Uint8Array>({
            pull(stream) {
              if (sent < chunkCount - 1) {
                sent += 1;
                stream.enqueue(Uint8Array.of(97));
              } else {
                setTimeout(() => controller.abort(), 2);
              }
            },
          }),
        );
        await expect(readBoundedBytes(stalled, limit + 1024, controller.signal)).rejects.toThrow(
          'Aborted',
        );
      },
      { seed: 110, runs: 25 },
    );
  });
});
