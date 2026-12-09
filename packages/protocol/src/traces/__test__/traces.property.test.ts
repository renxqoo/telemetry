import protobuf from 'protobufjs/light.js';
import { describe, expect, it } from 'vitest';
import descriptor from '../descriptor.json';
import { canonicalTrace, canonicalTraceSpan } from '../canonical.js';
import {
  attributesToOtlp,
  decodeTraceResponse,
  decodeTraces,
  encodeTraceResponse,
  spanToOtlp,
  TraceDecodeError,
} from '../codec.js';
import { filterTraceState, traceState } from '../context.js';
import { decodeTraceJsonResponse } from '../otlp-json.js';
import { parseTraceJson } from '../json.js';
import { createSpanProjector, projectSpan, ruleAllows } from '../policy.js';
import {
  emptyTracePolicy,
  traceDefaults,
  type Attribute,
  type AttributeValue,
  type SpanData,
} from '../types.js';
import { arb, forAll, type Arbitrary, type Rng } from '../../../../../tests/support/property.js';

const root = protobuf.Root.fromJSON(descriptor);
const requestType = root.lookupType(
  'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
);

function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

function attributeValueArb(depth = 0): Arbitrary<AttributeValue> {
  return (rng: Rng): AttributeValue => {
    const maxKind = depth >= 2 ? 5 : 7;
    const kind = rng.int(0, maxKind);
    switch (kind) {
      case 0:
        return { type: 'empty' };
      case 1:
        return { type: 'string', value: arb.utf8String(0, 20)(rng) };
      case 2:
        return { type: 'bool', value: rng.bool() };
      case 3:
        return {
          type: 'int',
          value: arb
            .bigInt(
              -(1n << 63n),
              (1n << 63n) - 1n,
            )(rng)
            .toString(),
        };
      case 4: {
        if (rng.bool(0.25))
          return { type: 'double', value: rng.pick(['NaN', 'Infinity', '-Infinity'] as const) };
        const n = arb.finiteDouble()(rng);
        return { type: 'double', value: Object.is(n, -0) ? 0 : n };
      }
      case 5: {
        const len = rng.int(0, 12);
        const buf = Buffer.alloc(len);
        for (let i = 0; i < len; i++) buf[i] = rng.int(0, 255);
        return { type: 'bytes', value: buf.toString('base64') };
      }
      case 6:
        return {
          type: 'array',
          value: arb.array(attributeValueArb(depth + 1), 0, 3)(rng),
        };
      default: {
        const count = rng.int(0, 3);
        const used = new Set<string>();
        const entries: Attribute[] = [];
        for (let i = 0; i < count; i++) {
          const key = `k_${rng.int(0, 99)}`;
          if (used.has(key)) continue;
          used.add(key);
          entries.push({ key, value: attributeValueArb(depth + 1)(rng) });
        }
        return { type: 'kvlist', value: entries };
      }
    }
  };
}

function uniqueAttributesArb(max = 5): Arbitrary<Attribute[]> {
  return (rng) => {
    const count = rng.int(0, max);
    const used = new Set<string>();
    const list: Attribute[] = [];
    for (let i = 0; i < count; i++) {
      const key = `attr.${arb.string('abcdefghijklmnopqrstuvwxyz0123456789_', 1, 10)(rng)}`;
      if (used.has(key)) continue;
      used.add(key);
      list.push({ key, value: attributeValueArb(0)(rng) });
    }
    return list;
  };
}

function spanArb(): Arbitrary<{ service: string; span: SpanData }> {
  return (rng) => {
    const service = `svc-${arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 1, 8)(rng)}`;
    const maxUint64 = (1n << 64n) - 1n;
    const start = arb.bigInt(1n, maxUint64)(rng);
    const maxDelta = maxUint64 - start < 1000000n ? maxUint64 - start : 1000000n;
    const delta = arb.bigInt(0n, maxDelta)(rng);
    const end = start + delta;
    const spanId = arb.hex(16, true, false)(rng);
    let parentSpanId: string | null = null;
    if (rng.bool(0.5)) {
      do {
        parentSpanId = arb.hex(16, true, false)(rng);
      } while (parentSpanId === spanId);
    }
    const resourceAttrs = [
      { key: 'service.name', value: { type: 'string', value: service } as AttributeValue },
      {
        key: 'deployment.environment.name',
        value: { type: 'string', value: 'production' } as AttributeValue,
      },
      ...uniqueAttributesArb(2)(rng),
    ];
    const span: SpanData = {
      trace_id: arb.hex(32, true, false)(rng),
      span_id: spanId,
      parent_span_id: parentSpanId,
      trace_state: rng.bool(0.5)
        ? `vendor=${arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 1, 8)(rng)}`
        : '',
      name: `op.${arb.string('abcdefghijklmnopqrstuvwxyz0123456789_', 1, 12)(rng)}`,
      kind: rng.int(0, 5),
      flags: rng.int(0, 4294967295),
      start_time_unix_nano: start.toString(),
      end_time_unix_nano: end.toString(),
      duration_ns: delta.toString(),
      status: {
        code: rng.int(0, 2),
        message: arb.utf8String(0, 20)(rng),
      },
      attributes: uniqueAttributesArb(4)(rng),
      events: Array.from({ length: rng.int(0, 2) }, () => ({
        time_unix_nano: arb
          .bigInt(
            0n,
            (1n << 64n) - 1n,
          )(rng)
          .toString(),
        name: `ev.${arb.string('abcdefghijklmnopqrstuvwxyz', 1, 8)(rng)}`,
        attributes: uniqueAttributesArb(2)(rng),
        dropped_attributes_count: rng.int(0, 100),
      })),
      links: Array.from({ length: rng.int(0, 2) }, () => ({
        trace_id: arb.hex(32, true, false)(rng),
        span_id: arb.hex(16, true, false)(rng),
        trace_state: '',
        flags: rng.int(0, 4294967295),
        attributes: uniqueAttributesArb(2)(rng),
        dropped_attributes_count: rng.int(0, 100),
      })),
      dropped_attributes_count: rng.int(0, 100),
      dropped_events_count: rng.int(0, 100),
      dropped_links_count: rng.int(0, 100),
      resource: {
        attributes: resourceAttrs,
        dropped_attributes_count: rng.int(0, 10),
        schema_url: rng.bool(0.5) ? 'https://opentelemetry.io/schemas/1.24.0' : '',
      },
      scope: {
        name: `scope.${arb.string('abcdefghijklmnopqrstuvwxyz', 1, 8)(rng)}`,
        version: '1.0.0',
        attributes: uniqueAttributesArb(2)(rng),
        dropped_attributes_count: rng.int(0, 10),
        schema_url: '',
      },
    };
    return { service, span };
  };
}

function toProtoValue(value: AttributeValue): Record<string, unknown> {
  switch (value.type) {
    case 'empty':
      return {};
    case 'bytes':
      return { bytesValue: Buffer.from(value.value, 'base64') };
    case 'double':
      return {
        doubleValue:
          value.value === 'NaN'
            ? NaN
            : value.value === 'Infinity'
              ? Infinity
              : value.value === '-Infinity'
                ? -Infinity
                : value.value,
      };
    case 'array':
      return { arrayValue: { values: value.value.map(toProtoValue) } };
    case 'kvlist':
      return {
        kvlistValue: {
          values: value.value.map((entry) => ({
            key: entry.key,
            value: toProtoValue(entry.value),
          })),
        },
      };
    default:
      return { [`${value.type}Value`]: value.value };
  }
}

function toProtoRequest(span: SpanData) {
  const attrs = (list: Attribute[]) =>
    list.map((item) => ({ key: item.key, value: toProtoValue(item.value) }));
  return {
    resourceSpans: [
      {
        schemaUrl: span.resource.schema_url,
        resource: {
          attributes: attrs(span.resource.attributes),
          droppedAttributesCount: span.resource.dropped_attributes_count,
        },
        scopeSpans: [
          {
            schemaUrl: span.scope.schema_url,
            scope: {
              name: span.scope.name,
              version: span.scope.version,
              attributes: attrs(span.scope.attributes),
              droppedAttributesCount: span.scope.dropped_attributes_count,
            },
            spans: [
              {
                traceId: hexToBase64(span.trace_id),
                spanId: hexToBase64(span.span_id),
                parentSpanId: span.parent_span_id ? hexToBase64(span.parent_span_id) : '',
                traceState: span.trace_state,
                name: span.name,
                kind: span.kind,
                flags: span.flags,
                startTimeUnixNano: span.start_time_unix_nano,
                endTimeUnixNano: span.end_time_unix_nano,
                status: span.status,
                attributes: attrs(span.attributes),
                droppedAttributesCount: span.dropped_attributes_count,
                droppedEventsCount: span.dropped_events_count,
                droppedLinksCount: span.dropped_links_count,
                events: span.events.map((ev) => ({
                  timeUnixNano: ev.time_unix_nano,
                  name: ev.name,
                  attributes: attrs(ev.attributes),
                  droppedAttributesCount: ev.dropped_attributes_count,
                })),
                links: span.links.map((link) => ({
                  traceId: hexToBase64(link.trace_id),
                  spanId: hexToBase64(link.span_id),
                  traceState: link.trace_state,
                  flags: link.flags,
                  attributes: attrs(link.attributes),
                  droppedAttributesCount: link.dropped_attributes_count,
                })),
              },
            ],
          },
        ],
      },
    ],
  };
}

function toJsonRequest(span: SpanData) {
  return {
    resourceSpans: [
      {
        schemaUrl: span.resource.schema_url,
        resource: {
          attributes: attributesToOtlp(span.resource.attributes),
          droppedAttributesCount: span.resource.dropped_attributes_count,
        },
        scopeSpans: [
          {
            schemaUrl: span.scope.schema_url,
            scope: {
              name: span.scope.name,
              version: span.scope.version,
              attributes: attributesToOtlp(span.scope.attributes),
              droppedAttributesCount: span.scope.dropped_attributes_count,
            },
            spans: [spanToOtlp(span)],
          },
        ],
      },
    ],
  };
}

describe('OTLP trace codec, digest, and privacy policy properties', () => {
  it('property: JSON and Binary Protobuf decoding produce identical SpanData, digests, and max_span_bytes verdicts', () => {
    forAll(
      spanArb(),
      ({ span }) => {
        const jsonBytes = new TextEncoder().encode(JSON.stringify(toJsonRequest(span)));
        const protoBytes = requestType
          .encode(requestType.fromObject(toProtoRequest(span)))
          .finish();
        const fromJson = decodeTraces(jsonBytes, false);
        const fromBin = decodeTraces(protoBytes, true);
        expect(fromJson.rejected).toBe(0);
        expect(fromBin.rejected).toBe(0);
        expect(fromBin.candidates).toEqual(fromJson.candidates);
        expect(canonicalTrace(fromBin.candidates[0]!.span)).toBe(
          canonicalTrace(fromJson.candidates[0]!.span),
        );
        const exactSize = new TextEncoder().encode(
          JSON.stringify(fromJson.candidates[0]!.span),
        ).byteLength;
        const tightLimits = { ...traceDefaults, max_span_bytes: exactSize - 1 };
        const fitLimits = { ...traceDefaults, max_span_bytes: exactSize };
        expect(decodeTraces(jsonBytes, false, tightLimits).rejected).toBe(1);
        expect(decodeTraces(protoBytes, true, tightLimits).rejected).toBe(1);
        expect(decodeTraces(jsonBytes, false, fitLimits).rejected).toBe(0);
        expect(decodeTraces(protoBytes, true, fitLimits).rejected).toBe(0);
      },
      { seed: 201, runs: 80 },
    );
  });

  it('property: shuffling attribute order preserves canonical SpanData and identity digest', () => {
    forAll(
      spanArb(),
      ({ span }, rng) => {
        const shuffled: SpanData = {
          ...span,
          attributes: rng.shuffle(span.attributes),
          resource: { ...span.resource, attributes: rng.shuffle(span.resource.attributes) },
          scope: { ...span.scope, attributes: rng.shuffle(span.scope.attributes) },
        };
        const a = decodeTraces(
          new TextEncoder().encode(JSON.stringify(toJsonRequest(span))),
          false,
        );
        const b = decodeTraces(
          new TextEncoder().encode(JSON.stringify(toJsonRequest(shuffled))),
          false,
        );
        expect(canonicalTrace(a.candidates[0]!.span)).toBe(canonicalTrace(b.candidates[0]!.span));
      },
      { seed: 202, runs: 80 },
    );
  });

  it('property: standard, urlsafe, unpadded, and dirty-trailing-bit base64 encodings normalize identically', () => {
    forAll(
      arb.array(arb.int(0, 255), 1, 24),
      (rawBytes) => {
        const buf = Buffer.from(rawBytes);
        const standard = buf.toString('base64');
        const urlsafe = standard.replaceAll('+', '-').replaceAll('/', '_');
        const unpadded = urlsafe.replace(/=+$/, '');
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        let dirty = standard;
        if (standard.endsWith('==')) {
          const idx = alphabet.indexOf(standard[standard.length - 3]!);
          dirty = `${standard.slice(0, -3)}${alphabet[idx | 1]}==`;
        } else if (standard.endsWith('=')) {
          const idx = alphabet.indexOf(standard[standard.length - 2]!);
          dirty = `${standard.slice(0, -2)}${alphabet[idx | 1]}=`;
        }
        const decodeBytes = (encoded: string) => {
          const req = {
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: 'web' } }],
                },
                scopeSpans: [
                  {
                    scope: { name: 's' },
                    spans: [
                      {
                        traceId: '1'.repeat(32),
                        spanId: '2'.repeat(16),
                        name: 'op',
                        startTimeUnixNano: '1',
                        endTimeUnixNano: '2',
                        attributes: [{ key: 'b', value: { bytesValue: encoded } }],
                      },
                    ],
                  },
                ],
              },
            ],
          };
          return decodeTraces(new TextEncoder().encode(JSON.stringify(req)), false).candidates[0]!
            .span.attributes[0]!.value;
        };
        const expected = { type: 'bytes', value: standard };
        expect(decodeBytes(standard)).toEqual(expected);
        expect(decodeBytes(urlsafe)).toEqual(expected);
        expect(decodeBytes(unpadded)).toEqual(expected);
        expect(decodeBytes(dirty)).toEqual(expected);
      },
      { seed: 203, runs: 100 },
    );
  });

  it('property: overflowing binary varints and out-of-range positive int32/enum values throw TraceDecodeError', () => {
    forAll(
      arb.record({
        tenthByte: arb.int(2, 127),
        badKind: arb.bigInt(2147483648n, 4294967295n),
      }),
      ({ tenthByte, badKind }) => {
        const overflowPayload = Uint8Array.from([16, ...Array<number>(9).fill(128), tenthByte]);
        expect(() => decodeTraces(overflowPayload, true)).toThrow(TraceDecodeError);
        const encodeVarint = (n: bigint) => {
          const out: number[] = [];
          let v = n;
          while (v >= 128n) {
            out.push(Number((v & 127n) | 128n));
            v >>= 7n;
          }
          out.push(Number(v));
          return out;
        };
        const spanBytes = [
          10,
          16,
          ...Array<number>(16).fill(1),
          18,
          8,
          ...Array<number>(8).fill(2),
          42,
          2,
          111,
          112,
          48,
          ...encodeVarint(badKind),
        ];
        const scopeSpans = [18, spanBytes.length, ...spanBytes];
        const resourceSpans = [18, scopeSpans.length, ...scopeSpans];
        const full = Uint8Array.from([10, resourceSpans.length, ...resourceSpans]);
        expect(() => decodeTraces(full, true)).toThrow(TraceDecodeError);
      },
      { seed: 204, runs: 80 },
    );
  });

  it('property: multiple keyStrindex attributes omit cleanly without empty-key collision and count ignoredExtensions', () => {
    forAll(
      arb.int(2, 6),
      (count) => {
        const req = {
          resourceSpans: [
            {
              resource: {
                attributes: [{ key: 'service.name', value: { stringValue: 'web' } }],
              },
              scopeSpans: [
                {
                  scope: { name: 's' },
                  spans: [
                    {
                      traceId: '1'.repeat(32),
                      spanId: '2'.repeat(16),
                      name: 'op',
                      startTimeUnixNano: '10',
                      endTimeUnixNano: '20',
                      attributes: [
                        ...Array.from({ length: count }, (_, i) => ({
                          keyStrindex: i + 1,
                          value: { stringValue: `p${i}` },
                        })),
                        { key: 'real', value: { stringValue: 'ok' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };
        const decoded = decodeTraces(new TextEncoder().encode(JSON.stringify(req)), false);
        expect(decoded.rejected).toBe(0);
        expect(decoded.ignoredExtensions).toBe(count);
        expect(decoded.candidates[0]!.span.attributes).toEqual([
          { key: 'real', value: { type: 'string', value: 'ok' } },
        ]);
      },
      { seed: 205, runs: 50 },
    );
  });

  it('property: all service.name and deployment.environment.name entries are collected and non-string ProtoJSON types throw 400 even with zero spans', () => {
    forAll(
      arb.record({
        firstSvc: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 8),
        secondSvc: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 8),
        badField: arb.constantFrom('traceId', 'spanId', 'parentSpanId', 'traceState'),
        badVal: arb.constantFrom<unknown>(123, true, {}, []),
      }),
      ({ firstSvc, secondSvc, badField, badVal }) => {
        const multiReq = {
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: 'service.name', value: { stringValue: firstSvc } },
                  { key: 'service.name', value: { stringValue: secondSvc } },
                  { key: 'deployment.environment.name', value: { stringValue: 'production' } },
                  { key: 'deployment.environment.name', value: { stringValue: 'staging' } },
                ],
              },
              scopeSpans: [],
            },
          ],
        };
        const decoded = decodeTraces(new TextEncoder().encode(JSON.stringify(multiReq)), false);
        expect(decoded.services).toEqual([firstSvc, secondSvc]);
        expect(decoded.environments).toEqual(['production', 'staging']);
        const badEmptyScope = {
          resourceSpans: [
            {
              resource: {
                attributes: [{ key: 'service.name', value: { stringValue: 42 } }],
              },
              scopeSpans: [],
            },
          ],
        };
        expect(() =>
          decodeTraces(new TextEncoder().encode(JSON.stringify(badEmptyScope)), false),
        ).toThrow(TraceDecodeError);
        const badSpanWire = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] },
              scopeSpans: [
                {
                  scope: { name: 's' },
                  spans: [
                    {
                      traceId: '1'.repeat(32),
                      spanId: '2'.repeat(16),
                      name: 'op',
                      startTimeUnixNano: '1',
                      endTimeUnixNano: '2',
                      [badField]: badVal,
                    },
                  ],
                },
              ],
            },
          ],
        };
        expect(() =>
          decodeTraces(new TextEncoder().encode(JSON.stringify(badSpanWire)), false),
        ).toThrow(TraceDecodeError);
        const maskedAttrWire = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] },
              scopeSpans: [
                {
                  scope: { name: 's' },
                  spans: [
                    {
                      traceId: '1'.repeat(32),
                      spanId: '2'.repeat(16),
                      name: 'op',
                      startTimeUnixNano: '1',
                      endTimeUnixNano: '2',
                      status: { code: 1, message: 'bad\0msg' },
                      attributes: [
                        { key: 'k'.repeat(200), value: { stringValue: 'ok' } },
                        { key: 'b', value: { boolValue: 123 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        };
        expect(() =>
          decodeTraces(new TextEncoder().encode(JSON.stringify(maskedAttrWire)), false),
        ).toThrow(TraceDecodeError);
        const maskedIdWire = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] },
              scopeSpans: [
                {
                  scope: { name: 's' },
                  spans: [
                    {
                      traceId: 12345,
                      spanId: '2'.repeat(16),
                      name: 'op',
                      startTimeUnixNano: '1',
                      endTimeUnixNano: '2',
                      status: { code: 1, message: 'bad\0msg' },
                    },
                  ],
                },
              ],
            },
          ],
        };
        expect(() =>
          decodeTraces(new TextEncoder().encode(JSON.stringify(maskedIdWire)), false),
        ).toThrow(TraceDecodeError);
      },
      { seed: 206, runs: 80 },
    );
  });

  it('property: NUL bytes in trace string fields permanently reject the span', () => {
    forAll(
      arb.constantFrom('name', 'statusMessage', 'attrKey', 'attrVal', 'eventName'),
      (slot, rng) => {
        const bad = `a\0${arb.string('abcdef', 1, 6)(rng)}`;
        const spanObj: Record<string, unknown> = {
          traceId: '1'.repeat(32),
          spanId: '2'.repeat(16),
          name: slot === 'name' ? bad : 'op',
          startTimeUnixNano: '1',
          endTimeUnixNano: '2',
          status: { code: 1, message: slot === 'statusMessage' ? bad : '' },
          attributes:
            slot === 'attrKey'
              ? [{ key: bad, value: { stringValue: 'ok' } }]
              : slot === 'attrVal'
                ? [{ key: 'k', value: { stringValue: bad } }]
                : [],
          events: slot === 'eventName' ? [{ name: bad, timeUnixNano: '1', attributes: [] }] : [],
        };
        const req = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }] },
              scopeSpans: [{ scope: { name: 's' }, spans: [spanObj] }],
            },
          ],
        };
        const result = decodeTraces(new TextEncoder().encode(JSON.stringify(req)), false);
        expect(result.total).toBe(1);
        expect(result.rejected).toBe(1);
        expect(result.candidates).toEqual([]);
      },
      { seed: 207, runs: 50 },
    );
  });

  it('property: W3C tracestate skips empty OWS list members and projectSpan leaks zero unregistered secrets without mutating upstream drop counts', () => {
    forAll(
      arb.record({
        spanWrap: spanArb(),
        secret: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 10, 16),
        vendorKey: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 8),
        vendorVal: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 2, 8),
      }),
      ({ spanWrap, secret, vendorKey, vendorVal }) => {
        const paddedState = ` , ${vendorKey}=${vendorVal} , \t , `;
        expect(traceState(paddedState)).toBe(`${vendorKey}=${vendorVal}`);
        expect(
          filterTraceState(paddedState, {
            [vendorKey]: { safe_values: [vendorVal], max_value_bytes: 32 },
          }),
        ).toBe(`${vendorKey}=${vendorVal}`);
        const tagged: SpanData = structuredClone(spanWrap.span);
        tagged.name = `secret_${secret}`;
        tagged.status.message = `msg_${secret}`;
        tagged.trace_state = `${vendorKey}=priv_${secret}`;
        tagged.attributes = [{ key: 'secret_attr', value: { type: 'string', value: secret } }];
        tagged.resource.schema_url = `https://secret.example/${secret}`;
        tagged.scope.name = `scope_${secret}`;
        tagged.events = [
          {
            time_unix_nano: '1',
            name: `ev_${secret}`,
            attributes: [{ key: 'e', value: { type: 'string', value: secret } }],
            dropped_attributes_count: 7,
          },
        ];
        tagged.links = [
          {
            trace_id: 'a'.repeat(32),
            span_id: 'b'.repeat(16),
            trace_state: ` , ${vendorKey}=priv_${secret} , `,
            flags: 1,
            attributes: [{ key: 'l', value: { type: 'string', value: secret } }],
            dropped_attributes_count: 5,
          },
        ];
        const projected = projectSpan(tagged, emptyTracePolicy);
        expect(JSON.stringify(projected)).not.toContain(secret);
        expect(projected.dropped_attributes_count).toBe(tagged.dropped_attributes_count);
        expect(projected.dropped_events_count).toBe(tagged.dropped_events_count);
        expect(projected.dropped_links_count).toBe(tagged.dropped_links_count);
        expect(projected.events[0]!.dropped_attributes_count).toBe(7);
        expect(projected.links[0]!.dropped_attributes_count).toBe(5);
        expect(projected.collector_dropped.tracestate).toBe(2);
      },
      { seed: 208, runs: 80 },
    );
  });

  it('property: decodeTraceResponse enforces rejectedSpans<=count, accepts null errorMessage, and encodes structured rejection reasons', () => {
    forAll(
      arb.record({
        count: arb.int(1, 512),
        binary: arb.boolean(),
        reason: arb.constantFrom(
          'invalid_span',
          'span_too_large',
          'identity_conflict',
          'span_expired',
        ),
      }),
      ({ count, binary, reason }, rng) => {
        const rejected = rng.int(1, count);
        const encoded = encodeTraceResponse(binary, rejected, false, { [reason]: rejected });
        const bytes = binary
          ? (encoded as Uint8Array)
          : new TextEncoder().encode(JSON.stringify(encoded));
        expect(decodeTraceResponse(bytes, binary, count)).toBe(rejected);
        if (!binary) {
          const text = (encoded as { partialSuccess: { errorMessage: string } }).partialSuccess
            .errorMessage;
          expect(text).toContain(reason);
        }
        const nullMsg = new TextEncoder().encode(
          JSON.stringify({
            partialSuccess: { rejectedSpans: String(rejected), errorMessage: null },
          }),
        );
        expect(decodeTraceResponse(nullMsg, false, count)).toBe(rejected);
        const over = new TextEncoder().encode(
          JSON.stringify({ partialSuccess: { rejectedSpans: String(count + 1) } }),
        );
        expect(() => decodeTraceResponse(over, false, count)).toThrow();
      },
      { seed: 209, runs: 80 },
    );
  });

  it('property: ruleAllows enforces int64/double bounds, finite checks, and max depth 8', () => {
    forAll(
      arb.record({
        a: arb.bigInt(-1000000n, 1000000n),
        b: arb.bigInt(-1000000n, 1000000n),
        x: arb.bigInt(-1500000n, 1500000n),
      }),
      ({ a, b, x }) => {
        const min = a < b ? a : b;
        const max = a < b ? b : a;
        expect(
          ruleAllows(
            { type: 'int', value: x.toString() },
            { type: 'int', min: min.toString(), max: max.toString() },
          ),
        ).toBe(x >= min && x <= max);
        expect(
          ruleAllows({ type: 'double', value: 'Infinity' }, { type: 'double', finite: true }),
        ).toBe(false);
        expect(ruleAllows({ type: 'empty' }, { type: 'empty' }, 9)).toBe(false);
      },
      { seed: 210, runs: 100 },
    );
  });

  it('property: decodeTraceJsonResponse rejects unknown keys inside partialSuccess across arbitrary key names', () => {
    forAll(
      arb.record({
        extraKey: arb.string('abcdefghijklmnopqrstuvwxyz_', 3, 18),
        count: arb.int(1, 256),
      }),
      ({ extraKey, count }) => {
        const key =
          extraKey === 'rejectedSpans' || extraKey === 'errorMessage'
            ? `${extraKey}_extra`
            : extraKey;
        const raw = new TextEncoder().encode(
          JSON.stringify({ partialSuccess: { [key]: String(count) } }),
        );
        expect(() => decodeTraceJsonResponse(raw, count)).toThrow();
        expect(() => decodeTraceResponse(raw, false, count)).toThrow();
      },
      { seed: 211, runs: 80 },
    );
  });

  it('property: bytesValue NUL and arrayValue wire errors after node-limit overflow always raise 400 TraceDecodeError', () => {
    forAll(
      arb.record({
        traceId: arb.hex(32, true, false),
        spanId: arb.hex(16, true, false),
        extraItems: arb.int(2, 6),
      }),
      ({ traceId, spanId, extraItems }) => {
        const nulBytesPayload = new TextEncoder().encode(
          JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: 'api' } }],
                },
                scopeSpans: [
                  {
                    scope: { name: 's' },
                    spans: [
                      {
                        traceId,
                        spanId,
                        name: 'op',
                        startTimeUnixNano: '1',
                        endTimeUnixNano: '2',
                        attributes: [{ key: 'b', value: { bytesValue: 'AAAA\0' } }],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        expect(() => decodeTraces(nulBytesPayload, false, traceDefaults)).toThrow(TraceDecodeError);
        const arrayValues = [
          ...Array.from({ length: extraItems }, () => ({ stringValue: 'ok' })),
          { intValue: 'not-an-int' },
        ];
        const overflowThenWirePayload = new TextEncoder().encode(
          JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: 'api' } }],
                },
                scopeSpans: [
                  {
                    scope: { name: 's' },
                    spans: [
                      {
                        traceId,
                        spanId,
                        name: 'op',
                        startTimeUnixNano: '1',
                        endTimeUnixNano: '2',
                        attributes: [
                          { key: 'arr', value: { arrayValue: { values: arrayValues } } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        expect(() =>
          decodeTraces(overflowThenWirePayload, false, {
            ...traceDefaults,
            max_value_nodes: extraItems,
          }),
        ).toThrow(TraceDecodeError);
      },
      { seed: 212, runs: 50 },
    );
  });

  it('property: canonicalTraceSpan matches canonicalTrace and createSpanProjector matches projectSpan across arbitrary spans', () => {
    forAll(
      spanArb(),
      ({ span }) => {
        const fastCanon = canonicalTraceSpan(
          span,
          canonicalTrace(span.resource),
          canonicalTrace(span.scope),
        );
        expect(fastCanon).toBe(canonicalTrace(span));
        const policy = Object.freeze({
          ...emptyTracePolicy,
          span_names: [span.name],
          scope_names: [span.scope.name],
          scope_versions: [span.scope.version],
        });
        const projector = createSpanProjector(policy);
        const batchOut = projector(span);
        const direct = projectSpan(span, policy);
        expect(batchOut.payload).toEqual(direct);
        expect(batchOut.serializedPayload).toBe(JSON.stringify(direct));
        expect(batchOut.serializedBytes).toBe(Buffer.byteLength(batchOut.serializedPayload));
      },
      { seed: 213, runs: 80 },
    );
  });

  it('property: canonicalTrace rejects cycles/deep-nesting/non-plain-objects and parseTraceJson handles large arrays', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalTrace(cycle)).toThrow();
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(() => canonicalTrace(deep)).toThrow();
    expect(() => canonicalTrace(new Map())).toThrow();
    const bigArray = `[${Array.from({ length: 10000 }, (_, i) => i).join(',')}]`;
    const parsed = parseTraceJson(bigArray) as number[];
    expect(parsed).toHaveLength(10000);
    expect(parsed[0]).toBe(0);
    expect(parsed[9999]).toBe(9999);
  });

  it('property: projectSpan accurately accounts collector_dropped.redacted across resource, scope, and span attributes', () => {
    forAll(
      arb.record({
        resSecrets: arb.int(0, 3),
        scopeSecrets: arb.int(0, 3),
        spanSecrets: arb.int(0, 3),
        token: arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 10, 18),
      }),
      ({ resSecrets, scopeSecrets, spanSecrets, token }) => {
        const secretEmail = `leak_${token}@example.com`;
        const makeAttrs = (prefix: string, count: number) =>
          Array.from({ length: count }, (_, i) => ({
            key: `${prefix}_note_${i}`,
            value: { type: 'string' as const, value: `contact ${secretEmail}` },
          }));
        const span: SpanData = {
          trace_id: '11'.repeat(16),
          span_id: '22'.repeat(8),
          parent_span_id: null,
          trace_state: '',
          name: 'http.request',
          kind: 2,
          flags: 1,
          start_time_unix_nano: '1000',
          end_time_unix_nano: '2000',
          duration_ns: '1000',
          status: { code: 1, message: '' },
          resource: {
            attributes: [
              { key: 'service.name', value: { type: 'string', value: 'api' } },
              ...makeAttrs('res', resSecrets),
            ],
            dropped_attributes_count: 0,
            schema_url: '',
          },
          scope: {
            name: 'app',
            version: '1',
            attributes: makeAttrs('scope', scopeSecrets),
            dropped_attributes_count: 0,
            schema_url: '',
          },
          attributes: makeAttrs('span', spanSecrets),
          events: [],
          links: [],
          dropped_attributes_count: 0,
          dropped_events_count: 0,
          dropped_links_count: 0,
        };
        const projected = projectSpan(span, emptyTracePolicy, 'standard');
        const expected = resSecrets + scopeSecrets + spanSecrets;
        expect(projected.collector_dropped.redacted ?? 0).toBe(expected);
        expect(JSON.stringify(projected)).not.toContain(secretEmail);
      },
      { seed: 214, runs: 60 },
    );
  });
});
