import { parseTraceJson } from './json.js';
import type { Attributes, AttributeValue, SpanData } from './types.js';
type ObjectValue = Record<string, unknown>;
export class TraceJsonError extends Error {
  constructor(
    message = 'Invalid trace request.',
    public status = 400,
  ) {
    super(message);
  }
}
export function decimal(value: unknown, signed = false): string {
  if (value === undefined || value === null) return '0';
  let result: bigint;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new TraceJsonError();
    result = BigInt(value);
  } else if (typeof value === 'string' && value.length <= 128) {
    const matched = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
    if (!matched) throw new TraceJsonError();
    const exponent = Number(matched[4] ?? 0) - (matched[3]?.length ?? 0);
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 128) throw new TraceJsonError();
    let digits = BigInt(`${matched[1]}${matched[2]}${matched[3] ?? ''}`);
    if (exponent >= 0) digits *= 10n ** BigInt(exponent);
    else {
      const divisor = 10n ** BigInt(-exponent);
      if (digits % divisor !== 0n) throw new TraceJsonError();
      digits /= divisor;
    }
    result = digits;
  } else throw new TraceJsonError();
  if (
    result < (signed ? -(1n << 63n) : 0n) ||
    result > (signed ? (1n << 63n) - 1n : (1n << 64n) - 1n)
  )
    throw new TraceJsonError();
  return result.toString();
}
function objectValue(value: unknown): ObjectValue {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TraceJsonError();
  return value as ObjectValue;
}
export function decodeTraceJsonResponse(body: Uint8Array, count: number): number {
  const raw = parseTraceJson(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (raw === null) throw new Error('invalid_response');
  const value = objectValue(raw);
  if (Object.keys(value).some((key) => key !== 'partialSuccess'))
    throw new Error('invalid_response');
  if (value.partialSuccess === undefined || value.partialSuccess === null) return 0;
  const partial = objectValue(value.partialSuccess);
  const rejected = BigInt(decimal(partial.rejectedSpans));
  if (
    rejected > BigInt(count) ||
    (partial.errorMessage !== undefined &&
      partial.errorMessage !== null &&
      typeof partial.errorMessage !== 'string')
  )
    throw new Error('invalid_response');
  return Number(rejected);
}
function valueToOtlp(value: AttributeValue): ObjectValue {
  switch (value.type) {
    case 'empty':
      return {};
    case 'array':
      return { arrayValue: { values: value.value.map(valueToOtlp) } };
    case 'kvlist':
      return { kvlistValue: { values: attributesToOtlp(value.value) } };
    default:
      return { [`${value.type}Value`]: value.value };
  }
}
export function attributesToOtlp(attributes: Attributes): object[] {
  return attributes.map((item) => ({ key: item.key, value: valueToOtlp(item.value) }));
}
export function spanToOtlp(span: SpanData): object {
  return {
    traceId: span.trace_id,
    spanId: span.span_id,
    parentSpanId: span.parent_span_id ?? '',
    traceState: span.trace_state,
    name: span.name,
    kind: span.kind,
    flags: span.flags,
    startTimeUnixNano: span.start_time_unix_nano,
    endTimeUnixNano: span.end_time_unix_nano,
    status: span.status,
    attributes: attributesToOtlp(span.attributes),
    droppedAttributesCount: span.dropped_attributes_count,
    droppedEventsCount: span.dropped_events_count,
    droppedLinksCount: span.dropped_links_count,
    events: span.events.map((event) => ({
      timeUnixNano: event.time_unix_nano,
      name: event.name,
      attributes: attributesToOtlp(event.attributes),
      droppedAttributesCount: event.dropped_attributes_count,
    })),
    links: span.links.map((link) => ({
      traceId: link.trace_id,
      spanId: link.span_id,
      traceState: link.trace_state,
      flags: link.flags,
      attributes: attributesToOtlp(link.attributes),
      droppedAttributesCount: link.dropped_attributes_count,
    })),
  };
}
