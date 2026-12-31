import { pageRules } from '../page.js';
import { describe, expect, it } from 'vitest';
import {
  canonicalize,
  formatCsvCell,
  isValidInstant,
  parseDsn,
  parseEnvelope,
  parseEnvelopeWithCanonicals,
  parseProfileMutation,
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

  it('property: parseDsn rejects non-canonical loopback aliases, queries, fragments, and control chars while accepting canonical HTTPS/loopback', () => {
    forAll(
      arb.record({
        key: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_', 4, 16),
        env: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_-', 2, 12),
        service: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_-', 2, 12),
        port: arb.int(1024, 65535),
        badLoopback: arb.constantFrom(
          '0x7f000001',
          '0177.0.0.1',
          '2130706433',
          '127.1',
          '127.0.1',
          '127.0.0.2',
          '[::ffff:127.0.0.1]',
          '[::ffff:7f00:1]',
          '[::0:1]',
          '[0:0:0:0:0:0:0:1]',
          'localhost.',
        ),
        goodLoopback: arb.constantFrom('127.0.0.1', 'localhost', '[::1]'),
      }),
      ({ key, env, service, port, badLoopback, goodLoopback }) => {
        const keyStr = `pub_${key}`;
        expect(() => parseDsn(`http://${keyStr}@${badLoopback}:${port}/${env}/${service}`)).toThrow(
          Error,
        );
        expect(() =>
          parseDsn(`https://${keyStr}@telemetry.example/${env}/${service}?release=1`),
        ).toThrow(Error);
        expect(() =>
          parseDsn(`https://${keyStr}@telemetry.example/${env}/${service}#frag`),
        ).toThrow(Error);
        expect(() =>
          parseDsn(`https://${keyStr}@telemetry.example/${env}/${service}\r\nx`),
        ).toThrow(Error);
        const loopParsed = parseDsn(`http://${keyStr}@${goodLoopback}:${port}/${env}/${service}`);
        expect(loopParsed.environment).toBe(env);
        expect(loopParsed.service).toBe(service);
        const httpsParsed = parseDsn(`https://${keyStr}@telemetry.example/${env}/${service}`);
        expect(httpsParsed).toEqual({
          endpoint: 'https://telemetry.example',
          credential: keyStr,
          environment: env,
          service,
        });
      },
      { seed: 111, runs: 60 },
    );
  });

  it('property: parseProfileMutation guards sparse/getter unset arrays, unsafe numbers, and 32 KiB limit', () => {
    forAll(
      arb.record({
        userId: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_-', 2, 16),
        propKey: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 10),
        incDelta: arb.int(-10000, 10000),
      }),
      ({ userId, propKey, incDelta }) => {
        const base = {
          schema_version: '1',
          environment: 'production',
          service: 'web',
          user_id: userId,
          increment: { [propKey]: incDelta },
        };
        const valid = parseProfileMutation(base);
        expect(valid.user_id).toBe(userId);
        expect(valid.increment?.[propKey]).toBe(incDelta);

        const sparse: string[] = [];
        sparse[1] = propKey;
        expect(() => parseProfileMutation({ ...base, unset: sparse })).toThrow(ProtocolError);

        let getterTouched = false;
        const getterUnset: unknown[] = [];
        Object.defineProperty(getterUnset, '0', {
          enumerable: true,
          get() {
            getterTouched = true;
            return propKey;
          },
        });
        expect(() => parseProfileMutation({ ...base, unset: getterUnset })).toThrow(ProtocolError);
        expect(getterTouched).toBe(false);

        expect(() =>
          parseProfileMutation({ ...base, increment: { [propKey]: Number.MAX_SAFE_INTEGER + 1 } }),
        ).toThrow(ProtocolError);

        const oversized: Record<string, string> = {};
        for (let i = 0; i < 64; i += 1) oversized[`k_${i}`] = 'x'.repeat(600);
        expect(() => parseProfileMutation({ ...base, set: oversized })).toThrow(ProtocolError);
      },
      { seed: 112, runs: 50 },
    );
  });

  it('property: redactText removes credentials, queries, and fragments from non-HTTP URIs without leaking secrets', () => {
    forAll(
      arb.record({
        scheme: arb.constantFrom(
          'postgres',
          'postgresql',
          'mysql',
          'redis',
          'rediss',
          'mongodb',
          'mongodb+srv',
          'amqp',
          'amqps',
          'kafka',
          'ftp',
          'sftp',
          'ldap',
          'ldaps',
          'nats',
          'smtp',
          'clickhouse',
          'mssql',
          'ws',
          'wss',
        ),
        user: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 4, 12),
        pass: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_', 8, 20),
        host: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 3, 10),
        secretParam: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 8, 16),
      }),
      ({ scheme, user, pass, host, secretParam }) => {
        const uri = `${scheme}://${user}:${pass}@${host}.internal:5432/appdb?token=${secretParam}#frag_${secretParam}`;
        const out = redactText(`failed connecting to ${uri} now`);
        expect(out.redacted).toBe(true);
        expect(out.value).not.toContain(pass);
        expect(out.value).not.toContain(user);
        expect(out.value).not.toContain(secretParam);
        expect(out.value).toContain(`${scheme}://[REDACTED]@${host}.internal:5432/appdb`);
      },
      { seed: 113, runs: 80 },
    );
  });

  it('property: formatCsvCell neutralizes spreadsheet formula prefixes and quotes RFC 4180 special characters', () => {
    forAll(
      arb.record({
        prefix: arb.constantFrom('=', '+', '-', '@', '\t', '\r'),
        tail: arb.string('abc123,"()\n', 1, 12),
        safe: arb.string('abcdefghijklmnopqrstuvwxyz0123456789_', 1, 16),
      }),
      ({ prefix, tail, safe }) => {
        const dangerous = `${prefix}${tail}`;
        const cell = formatCsvCell(dangerous);
        const unquoted =
          cell.startsWith('"') && cell.endsWith('"')
            ? cell.slice(1, -1).replaceAll('""', '"')
            : cell;
        expect(unquoted.startsWith("'")).toBe(true);
        expect(unquoted.slice(1)).toBe(dangerous);
        expect(formatCsvCell(safe)).toBe(safe);
      },
      { seed: 114, runs: 60 },
    );
  });
});

it.each(['declared', 'streamed', 'pre-aborted', 'aborted'] as const)(
  'property: %s responses release the reader and settle even if cancellation is pending',
  async (stage) => {
    await forAllAsync(
      arb.int(1, 1024),
      async (limit) => {
        let release!: () => void;
        const cancellation = new Promise<void>((resolve) => {
          release = resolve;
        });
        let cancelled = 0;
        const signal = new AbortController();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (stage === 'streamed') controller.enqueue(new Uint8Array(limit + 1));
          },
          cancel() {
            cancelled++;
            return cancellation;
          },
        });
        const response = new Response(body, {
          headers: stage === 'declared' ? { 'content-length': String(limit + 1) } : {},
        });
        if (stage === 'pre-aborted') signal.abort();
        const read = readBoundedBytes(response, limit, signal.signal).then(
          () => 'accepted',
          (error: Error) => error.message,
        );
        if (stage === 'aborted') signal.abort();
        try {
          const result = await Promise.race([
            read,
            new Promise<string>((resolve) => setImmediate(() => resolve('pending'))),
          ]);
          expect(result).toBe(stage.endsWith('aborted') ? 'Aborted' : 'Oversized response');
          expect(cancelled).toBe(1);
          expect(body.locked).toBe(false);
        } finally {
          release();
          await read;
        }
      },
      { seed: 1204, runs: 4 },
    );
  },
);

it('every default page role must be ingestible through the event protocol', () => {
  const rules = pageRules();
  forAll(validEventArb(), (event) => {
    for (const name of [...rules.view, ...rules.leave]) {
      expect(validateEvent({ ...event, name }).name).toBe(name);
    }
  });
});
