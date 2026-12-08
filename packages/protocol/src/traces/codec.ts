import protobuf from 'protobufjs/light.js';
import descriptor from './descriptor.json';
import { utf8Bytes } from '../index.js';
import { parseTraceJson } from './json.js';
import { traceId, traceState } from './context.js';
import {
  TraceJsonError,
  attributesToOtlp,
  decimal as parseDecimal,
  decodeTraceJsonResponse,
  spanToOtlp,
  validateTraceResponseObject,
} from './otlp-json.js';
import {
  traceDefaults,
  type Attributes,
  type AttributeValue,
  type SpanData,
  type TraceLimits,
} from './types.js';
export class TraceDecodeError extends Error {
  constructor(public status = 400) {
    super('Invalid trace request.');
  }
}
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
const hexByteTable = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const root = protobuf.Root.fromJSON(descriptor);
const requestType = root.lookupType(
  'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
);
const responseType = root.lookupType(
  'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
);
const statusType = root.lookupType('google.rpc.Status');
requestType.resolveAll();
responseType.resolveAll();
statusType.resolveAll();

const wireExpectedCache = new WeakMap<
  protobuf.Type,
  Map<number, { wire: number; field: protobuf.Field }>
>();
function fieldTable(type: protobuf.Type) {
  let map = wireExpectedCache.get(type);
  if (!map) {
    map = new Map();
    for (const [idStr, field] of Object.entries(type.fieldsById)) {
      const wire =
        field.resolvedType instanceof protobuf.Type ||
        field.type === 'string' ||
        field.type === 'bytes'
          ? 2
          : field.type === 'fixed64' || field.type === 'sfixed64' || field.type === 'double'
            ? 1
            : field.type === 'fixed32' || field.type === 'sfixed32' || field.type === 'float'
              ? 5
              : 0;
      map.set(Number(idStr), { wire, field });
    }
    wireExpectedCache.set(type, map);
  }
  return map;
}

type ObjectValue = Record<string, unknown>;
class SpanRejectError extends Error {
  constructor(readonly reason: 'invalid_span' | 'span_too_large' = 'invalid_span') {
    super(reason);
  }
}
function object(value: unknown): ObjectValue {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TraceDecodeError();
  return value as ObjectValue;
}
function array(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TraceDecodeError();
  for (let i = 0; i < value.length; i++) if (value[i] === null) throw new TraceDecodeError();
  return value;
}
export { attributesToOtlp, decodeTraceJsonResponse, spanToOtlp };
export function decimal(value: unknown, signed = false): string {
  try {
    return parseDecimal(value, signed);
  } catch (error) {
    if (error instanceof TraceJsonError) throw new TraceDecodeError(error.status);
    throw error;
  }
}
function text(value: unknown, max = Infinity): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TraceDecodeError();
  if (value.includes('\0') || utf8Bytes(value) > max) throw new SpanRejectError('invalid_span');
  return value;
}
function spanTraceState(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new TraceDecodeError();
  return traceState(value);
}
function integer(value: unknown, uint = true): number {
  if (value === undefined || value === null) return 0;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < (uint ? 0 : -2147483648) ||
    value > (uint ? 4294967295 : 2147483647)
  )
    throw new TraceDecodeError();
  return value;
}
function normalizeAttributes(
  input: unknown,
  limits: TraceLimits = traceDefaults,
  depth = 0,
  counter = { nodes: 0, ignored: 0 },
): Attributes {
  const values = array(input);
  const keys = new Set<string>();
  const normalized: Attributes = [];
  let rejected = values.length > limits.max_attributes;
  for (let i = 0; i < values.length; i++) {
    const item = object(values[i]);
    let key = '';
    try {
      key = text(item.key, limits.max_attribute_key_bytes);
    } catch (error) {
      if (error instanceof TraceDecodeError) throw error;
      rejected = true;
    }
    const keyStrindex = integer(item.keyStrindex, false);
    if (keyStrindex !== 0) counter.ignored++;
    let normalizedValue: AttributeValue;
    try {
      normalizedValue = normalizeValue(item.value, limits, depth, counter);
    } catch (error) {
      if (error instanceof TraceDecodeError) throw error;
      rejected = true;
      continue;
    }
    if (!key && keyStrindex !== 0) continue;
    if (keys.has(key)) {
      rejected = true;
      continue;
    }
    keys.add(key);
    normalized.push({ key, value: normalizedValue });
  }
  if (rejected) throw new SpanRejectError('invalid_span');
  if (normalized.length > 1)
    normalized.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return normalized;
}
function normalizeValue(
  input: unknown,
  limits: TraceLimits,
  depth: number,
  counter: { nodes: number; ignored: number },
): AttributeValue {
  if (depth > limits.max_value_depth + 16) throw new SpanRejectError('invalid_span');
  const overBudget = depth > limits.max_value_depth || ++counter.nodes > limits.max_value_nodes;
  const item = object(input);
  let variant = '';
  let variantCount = 0;
  if (item.stringValue !== undefined && item.stringValue !== null) {
    variant = 'stringValue';
    variantCount++;
  }
  if (item.boolValue !== undefined && item.boolValue !== null) {
    variant = 'boolValue';
    variantCount++;
  }
  if (item.intValue !== undefined && item.intValue !== null) {
    variant = 'intValue';
    variantCount++;
  }
  if (item.doubleValue !== undefined && item.doubleValue !== null) {
    variant = 'doubleValue';
    variantCount++;
  }
  if (item.bytesValue !== undefined && item.bytesValue !== null) {
    variant = 'bytesValue';
    variantCount++;
  }
  if (item.arrayValue !== undefined && item.arrayValue !== null) {
    variant = 'arrayValue';
    variantCount++;
  }
  if (item.kvlistValue !== undefined && item.kvlistValue !== null) {
    variant = 'kvlistValue';
    variantCount++;
  }
  if (item.stringValueStrindex !== undefined && item.stringValueStrindex !== null) {
    variant = 'stringValueStrindex';
    variantCount++;
  }
  if (variantCount > 1) throw new TraceDecodeError();
  let result: AttributeValue;
  switch (variant) {
    case 'stringValue': {
      const str = text(item.stringValue, limits.max_value_bytes);
      result = { type: 'string', value: str };
      break;
    }
    case 'boolValue':
      if (typeof item.boolValue !== 'boolean') throw new TraceDecodeError();
      result = { type: 'bool', value: item.boolValue };
      break;
    case 'intValue':
      result = { type: 'int', value: decimal(item.intValue, true) };
      break;
    case 'doubleValue': {
      const value = item.doubleValue;
      if (
        !(typeof value === 'number' && Number.isFinite(value)) &&
        value !== 'NaN' &&
        value !== 'Infinity' &&
        value !== '-Infinity'
      )
        throw new TraceDecodeError();
      result = { type: 'double', value: value as number | 'NaN' | 'Infinity' | '-Infinity' };
      break;
    }
    case 'bytesValue': {
      const rawBytes = item.bytesValue;
      if (rawBytes instanceof Uint8Array) {
        if (rawBytes.byteLength > limits.max_value_bytes) throw new SpanRejectError('invalid_span');
        result = {
          type: 'bytes',
          value: protobuf.util.base64.encode(rawBytes, 0, rawBytes.byteLength),
        };
        break;
      }
      if (typeof rawBytes !== 'string') throw new TraceDecodeError();
      let value = rawBytes.replaceAll('-', '+').replaceAll('_', '/');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.replace(/=+$/, '').length % 4 === 1)
        throw new TraceDecodeError();
      value = value.replace(/=+$/, '');
      value += '='.repeat((4 - (value.length % 4)) % 4);
      const size = protobuf.util.base64.length(value);
      if (size > limits.max_value_bytes) throw new SpanRejectError('invalid_span');
      const bytes = protobuf.util.newBuffer(size);
      protobuf.util.base64.decode(value, bytes, 0);
      result = { type: 'bytes', value: protobuf.util.base64.encode(bytes, 0, size) };
      break;
    }
    case 'arrayValue': {
      const items = array(object(item.arrayValue).values);
      const normalized: AttributeValue[] = [];
      let softFailed = false;
      for (let i = 0; i < items.length; i++) {
        try {
          normalized.push(normalizeValue(items[i], limits, depth + 1, counter));
        } catch (error) {
          if (error instanceof TraceDecodeError) throw error;
          softFailed = true;
        }
      }
      if (softFailed) throw new SpanRejectError('invalid_span');
      result = { type: 'array', value: normalized };
      break;
    }
    case 'kvlistValue':
      result = {
        type: 'kvlist',
        value: normalizeAttributes(object(item.kvlistValue).values, limits, depth + 1, counter),
      };
      break;
    case 'stringValueStrindex':
      integer(item.stringValueStrindex, false);
      counter.ignored++;
      result = { type: 'empty' };
      break;
    default:
      result = { type: 'empty' };
      break;
  }
  if (overBudget) throw new SpanRejectError('invalid_span');
  return result;
}
function rawId(value: unknown, bytes: number, binary: boolean): string {
  if (!binary) {
    if (value !== undefined && value !== null && typeof value !== 'string')
      throw new TraceDecodeError();
    return traceId(value, bytes * 2);
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength !== bytes) throw new Error('invalid_id');
    let out = '';
    let nonZero = false;
    for (let i = 0; i < bytes; i++) {
      const b = value[i]!;
      if (b !== 0) nonZero = true;
      out += hexByteTable[b]!;
    }
    if (!nonZero) throw new Error('invalid_id');
    return out;
  }
  throw new Error('invalid_id');
}
function varintU32(reader: protobuf.Reader): number {
  const buf = reader.buf;
  const len = reader.len;
  let pos = reader.pos;
  if (pos >= len) throw new TraceDecodeError();
  let b = buf[pos++]!;
  if (b < 128) {
    reader.pos = pos;
    return b;
  }
  let val = b & 127;
  if (pos >= len) throw new TraceDecodeError();
  b = buf[pos++]!;
  val |= (b & 127) << 7;
  if (b < 128) {
    reader.pos = pos;
    return val >>> 0;
  }
  if (pos >= len) throw new TraceDecodeError();
  b = buf[pos++]!;
  val |= (b & 127) << 14;
  if (b < 128) {
    reader.pos = pos;
    return val >>> 0;
  }
  if (pos >= len) throw new TraceDecodeError();
  b = buf[pos++]!;
  val |= (b & 127) << 21;
  if (b < 128) {
    reader.pos = pos;
    return val >>> 0;
  }
  if (pos >= len) throw new TraceDecodeError();
  b = buf[pos++]!;
  if (b > 15) throw new TraceDecodeError();
  reader.pos = pos;
  return (val | (b << 28)) >>> 0;
}
function varint(reader: protobuf.Reader): bigint {
  const buf = reader.buf;
  const len = reader.len;
  let pos = reader.pos;
  if (pos >= len) throw new TraceDecodeError();
  const b0 = buf[pos]!;
  if (b0 < 128) {
    reader.pos = pos + 1;
    return BigInt(b0);
  }
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    if (pos >= len) throw new TraceDecodeError();
    const byte = buf[pos++]!;
    if (i === 9 && byte > 1) throw new TraceDecodeError();
    value |= BigInt(byte & 127) << BigInt(i * 7);
    if (!(byte & 128)) {
      reader.pos = pos;
      return value;
    }
  }
  throw new TraceDecodeError();
}
function skipUnknownGroup(
  reader: protobuf.Reader,
  field: number,
  depth: number,
  counter: { nodes: number },
): void {
  if (depth > 64) throw new TraceDecodeError();
  while (reader.pos < reader.len) {
    if (++counter.nodes > 200000) throw new TraceDecodeError();
    const tag = varintU32(reader);
    const wire = tag & 7,
      id = tag >>> 3;
    if (!id) throw new TraceDecodeError();
    if (wire === 4) {
      if (id !== field) throw new TraceDecodeError();
      return;
    }
    if (wire === 3) skipUnknownGroup(reader, id, depth + 1, counter);
    else if (wire === 0) varint(reader);
    else if (wire === 2) {
      const length = varintU32(reader);
      if (length > reader.len - reader.pos) throw new TraceDecodeError();
      reader.pos += length;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (size > reader.len - reader.pos) throw new TraceDecodeError();
      reader.pos += size;
    } else throw new TraceDecodeError();
  }
  throw new TraceDecodeError();
}
function validateWire(
  bytes: Uint8Array,
  type: protobuf.Type,
  depth = 0,
  counter = { nodes: 0, ignored: 0 },
): void {
  if (depth > 64 || ++counter.nodes > 200000) throw new TraceDecodeError();
  const fields = fieldTable(type);
  const reader = protobuf.Reader.create(bytes);
  while (reader.pos < reader.len) {
    const tag = varintU32(reader);
    const wire = tag & 7,
      id = tag >>> 3;
    if (!id) throw new TraceDecodeError();
    const entry = fields.get(id);
    const field = entry?.field;
    if (entry && wire !== entry.wire) throw new TraceDecodeError();
    if (wire === 2) {
      const length = varintU32(reader);
      if (length > reader.len - reader.pos) throw new TraceDecodeError();
      const end = reader.pos + length;
      const value = reader.buf.subarray(reader.pos, end);
      reader.pos = end;
      if (field?.type === 'string') {
        let ascii = true;
        for (let i = 0; i < value.length; i++) {
          if (value[i]! >= 128) {
            ascii = false;
            break;
          }
        }
        if (!ascii) fatalUtf8.decode(value);
      } else if (field?.resolvedType instanceof protobuf.Type)
        validateWire(value, field.resolvedType, depth + 1, counter);
    } else if (wire === 0) {
      const value = varint(reader);
      if (field && (field.type === 'uint32' || field.type === 'sint32') && value > 4294967295n)
        throw new TraceDecodeError();
      if (
        field &&
        (field.type === 'int32' || field.resolvedType instanceof protobuf.Enum) &&
        value > 2147483647n &&
        value < 18446744071562067968n
      )
        throw new TraceDecodeError();
    } else if (wire === 3 && !field) {
      skipUnknownGroup(reader, id, depth + 1, counter);
    } else {
      if (wire !== 1 && wire !== 5) throw new TraceDecodeError();
      const size = wire === 1 ? 8 : 4;
      if (reader.len - reader.pos < size) throw new TraceDecodeError();
      reader.pos += size;
    }
  }
}
export interface DecodedTraces {
  candidates: { service: string; span: SpanData }[];
  rejected: number;
  rejectedReasons: { invalid_span: number; span_too_large: number };
  total: number;
  services: string[];
  environments: unknown[];
  ignoredExtensions: number;
}
export function decodeTraces(
  body: Uint8Array,
  binary: boolean,
  limits: TraceLimits = traceDefaults,
): DecodedTraces {
  try {
    if (body.byteLength > limits.body_bytes) throw new TraceDecodeError(413);
    if (binary) validateWire(body, requestType);
    const raw = binary
      ? requestType.toObject(requestType.decode(body), {
          longs: String,
          enums: Number,
          json: true,
        })
      : parseTraceJson(fatalUtf8.decode(body));
    if (raw === null) throw new TraceDecodeError();
    const resources = array(object(raw).resourceSpans);
    if (resources.length > limits.max_resource_spans) throw new TraceDecodeError(413);
    const result: DecodedTraces = {
      candidates: [],
      rejected: 0,
      rejectedReasons: { invalid_span: 0, span_too_large: 0 },
      total: 0,
      services: [],
      environments: [],
      ignoredExtensions: 0,
    };
    for (const group of resources) {
      const resourceGroup = object(group);
      const resource = object(resourceGroup.resource);
      if (resource.entityRefs !== undefined)
        result.ignoredExtensions += array(resource.entityRefs).length;
      const original = array(resource.attributes).map(object);
      const serviceValues: unknown[] = [];
      for (const entry of original) {
        if (entry.key === 'service.name') {
          const val = object(entry.value).stringValue;
          if (val !== undefined && val !== null && typeof val !== 'string')
            throw new TraceDecodeError();
          serviceValues.push(val);
          if (typeof val === 'string' && val) result.services.push(val);
        }
        if (entry.key === 'deployment.environment.name') {
          const val = object(entry.value).stringValue;
          if (val !== undefined && val !== null && typeof val !== 'string')
            throw new TraceDecodeError();
          result.environments.push(val);
        }
      }
      const resourceDropped = integer(resource.droppedAttributesCount);
      if (
        resourceGroup.schemaUrl !== undefined &&
        resourceGroup.schemaUrl !== null &&
        typeof resourceGroup.schemaUrl !== 'string'
      )
        throw new TraceDecodeError();
      const resourceCounter = { nodes: 0, ignored: 0 };
      let normalizedResource:
        | {
            attributes: Attributes;
            dropped_attributes_count: number;
            schema_url: string;
            service: string;
          }
        | undefined;
      try {
        const resourceAttributes = normalizeAttributes(
          resource.attributes,
          limits,
          0,
          resourceCounter,
        );
        const resourceSchemaUrl = text(resourceGroup.schemaUrl, limits.max_value_bytes);
        const serviceValue = serviceValues.length === 1 ? serviceValues[0] : undefined;
        if (
          typeof serviceValue === 'string' &&
          serviceValue &&
          !serviceValue.includes('\0') &&
          utf8Bytes(serviceValue) <= 64
        )
          normalizedResource = {
            attributes: resourceAttributes,
            dropped_attributes_count: resourceDropped,
            schema_url: resourceSchemaUrl,
            service: serviceValue,
          };
      } catch (error) {
        if (error instanceof TraceDecodeError) throw error;
      }
      let normalizedResourceObj: SpanData['resource'] | undefined;
      let resourceJsonBytes = 0;
      if (normalizedResource) {
        normalizedResourceObj = {
          attributes: normalizedResource.attributes,
          dropped_attributes_count: normalizedResource.dropped_attributes_count,
          schema_url: normalizedResource.schema_url,
        };
        resourceJsonBytes = utf8Bytes(JSON.stringify(normalizedResourceObj));
      }
      const scopes = array(resourceGroup.scopeSpans);
      if (scopes.length > limits.max_scope_spans) throw new TraceDecodeError(413);
      for (const group of scopes) {
        const scopeGroup = object(group);
        const scope = object(scopeGroup.scope);
        const scopeDropped = integer(scope.droppedAttributesCount);
        for (const field of [scope.name, scope.version, scopeGroup.schemaUrl])
          if (field !== undefined && field !== null && typeof field !== 'string')
            throw new TraceDecodeError();
        const scopeCounter = { nodes: 0, ignored: 0 };
        let normalizedScope:
          | {
              name: string;
              version: string;
              attributes: Attributes;
              dropped_attributes_count: number;
              schema_url: string;
            }
          | undefined;
        let scopeJsonBytes = 0;
        try {
          const scopeAttributes = normalizeAttributes(scope.attributes, limits, 0, scopeCounter);
          normalizedScope = {
            name: text(scope.name, limits.max_value_bytes),
            version: text(scope.version, limits.max_value_bytes),
            attributes: scopeAttributes,
            dropped_attributes_count: scopeDropped,
            schema_url: text(scopeGroup.schemaUrl, limits.max_value_bytes),
          };
          scopeJsonBytes = utf8Bytes(JSON.stringify(normalizedScope));
        } catch (error) {
          if (error instanceof TraceDecodeError) throw error;
        }
        for (const input of array(scopeGroup.spans)) {
          if (++result.total > limits.max_spans) throw new TraceDecodeError(413);
          try {
            const item = object(input);
            let spanInvalid = false;
            const soft = <T>(fn: () => T, fallback: T): T => {
              try {
                return fn();
              } catch (error) {
                if (error instanceof TraceDecodeError) throw error;
                spanInvalid = true;
                return fallback;
              }
            };
            const start = decimal(item.startTimeUnixNano),
              end = decimal(item.endTimeUnixNano);
            const kind = integer(item.kind, false);
            const flags = integer(item.flags);
            const droppedAttributesCount = integer(item.droppedAttributesCount);
            const droppedEventsCount = integer(item.droppedEventsCount);
            const droppedLinksCount = integer(item.droppedLinksCount);
            const status = object(item.status);
            const statusCode = integer(status.code, false);
            const statusMessage = soft(() => text(status.message, limits.max_value_bytes), '');
            if (!binary) {
              if (
                item.parentSpanId !== undefined &&
                item.parentSpanId !== null &&
                typeof item.parentSpanId !== 'string'
              )
                throw new TraceDecodeError();
              if (
                item.traceId !== undefined &&
                item.traceId !== null &&
                typeof item.traceId !== 'string'
              )
                throw new TraceDecodeError();
              if (
                item.spanId !== undefined &&
                item.spanId !== null &&
                typeof item.spanId !== 'string'
              )
                throw new TraceDecodeError();
            }
            const traceStateValue = soft(() => spanTraceState(item.traceState), '');
            const name = soft(() => text(item.name, 256), '');
            const events = array(item.events),
              links = array(item.links);
            const counter = {
              nodes: resourceCounter.nodes + scopeCounter.nodes,
              ignored: resourceCounter.ignored + scopeCounter.ignored,
            };
            const spanAttributes = soft(
              () => normalizeAttributes(item.attributes, limits, 0, counter),
              [],
            );
            const normalizedEvents = events.length
              ? events.map((value) => {
                  const event = object(value);
                  const time = decimal(event.timeUnixNano);
                  const dropped = integer(event.droppedAttributesCount);
                  const eventName = soft(() => text(event.name, 256), '');
                  const eventAttributes = soft(
                    () => normalizeAttributes(event.attributes, limits, 0, counter),
                    [],
                  );
                  if (!eventName) spanInvalid = true;
                  return {
                    time_unix_nano: time,
                    name: eventName,
                    attributes: eventAttributes,
                    dropped_attributes_count: dropped,
                  };
                })
              : [];
            const normalizedLinks = links.length
              ? links.map((value) => {
                  const link = object(value);
                  const linkFlags = integer(link.flags);
                  const linkDropped = integer(link.droppedAttributesCount);
                  const linkTraceState = soft(() => spanTraceState(link.traceState), '');
                  const linkAttributes = soft(
                    () => normalizeAttributes(link.attributes, limits, 0, counter),
                    [],
                  );
                  const linkTraceId = soft(() => rawId(link.traceId, 16, binary), '');
                  const linkSpanId = soft(() => rawId(link.spanId, 8, binary), '');
                  return {
                    trace_id: linkTraceId,
                    span_id: linkSpanId,
                    trace_state: linkTraceState,
                    flags: linkFlags,
                    attributes: linkAttributes,
                    dropped_attributes_count: linkDropped,
                  };
                })
              : [];
            const spanId = soft(() => rawId(item.spanId, 8, binary), '');
            const parent =
              item.parentSpanId === undefined ||
              item.parentSpanId === null ||
              item.parentSpanId === '' ||
              (item.parentSpanId instanceof Uint8Array && item.parentSpanId.byteLength === 0)
                ? null
                : soft(() => rawId(item.parentSpanId, 8, binary), null);
            const spanTraceId = soft(() => rawId(item.traceId, 16, binary), '');
            if (
              spanInvalid ||
              !normalizedResource ||
              !normalizedScope ||
              counter.nodes > limits.max_value_nodes ||
              start === '0' ||
              end === '0' ||
              BigInt(end) < BigInt(start) ||
              !name ||
              events.length > limits.max_events ||
              links.length > limits.max_links ||
              parent === spanId
            )
              throw new SpanRejectError('invalid_span');
            const spanBody = {
              trace_id: spanTraceId,
              span_id: spanId,
              parent_span_id: parent,
              trace_state: traceStateValue,
              name,
              kind,
              flags,
              start_time_unix_nano: start,
              end_time_unix_nano: end,
              duration_ns: (BigInt(end) - BigInt(start)).toString(),
              status: {
                code: statusCode,
                message: statusMessage,
              },
              attributes: spanAttributes,
              events: normalizedEvents,
              links: normalizedLinks,
              dropped_attributes_count: droppedAttributesCount,
              dropped_events_count: droppedEventsCount,
              dropped_links_count: droppedLinksCount,
            };
            const spanSize =
              utf8Bytes(JSON.stringify(spanBody)) + 21 + resourceJsonBytes + scopeJsonBytes;
            if (spanSize > limits.max_span_bytes) throw new SpanRejectError('span_too_large');
            const span: SpanData = {
              ...spanBody,
              resource: normalizedResourceObj!,
              scope: normalizedScope,
            };
            result.ignoredExtensions += counter.ignored;
            result.candidates.push({ service: normalizedResource.service, span });
          } catch (error) {
            if (error instanceof TraceDecodeError) throw error;
            result.rejected++;
            if (error instanceof SpanRejectError && error.reason === 'span_too_large')
              result.rejectedReasons.span_too_large++;
            else result.rejectedReasons.invalid_span++;
          }
        }
      }
    }
    return result;
  } catch (error) {
    throw error instanceof TraceDecodeError ? error : new TraceDecodeError();
  }
}
interface TraceRejectSummary {
  invalid_span?: number;
  span_too_large?: number;
  identity_conflict?: number;
  span_expired?: number;
}
export function encodeTraceResponse(
  binary: boolean,
  rejected = 0,
  warning = false,
  reasons?: TraceRejectSummary,
): Uint8Array | object {
  let errorMessage = 'Unsafe fields removed.';
  if (rejected) {
    const names = (
      ['invalid_span', 'span_too_large', 'identity_conflict', 'span_expired'] as const
    ).filter((key) => (reasons?.[key] ?? 0) > 0);
    errorMessage = `${rejected} span rejected: ${(names.length ? names : ['invalid_span']).join(', ')}.`;
  }
  const payload =
    rejected || warning
      ? {
          partialSuccess: {
            rejectedSpans: String(rejected),
            errorMessage,
          },
        }
      : {};
  return binary ? responseType.encode(responseType.fromObject(payload)).finish() : payload;
}
export function encodeTraceStatus(
  binary: boolean,
  code: number,
  message: string,
): Uint8Array | object {
  const payload = { code, message };
  return binary ? statusType.encode(payload).finish() : payload;
}
export function decodeTraceResponse(body: Uint8Array, binary: boolean, count: number): number {
  if (!binary) return decodeTraceJsonResponse(body, count);
  validateWire(body, responseType);
  const raw = responseType.toObject(responseType.decode(body), { longs: String });
  return validateTraceResponseObject(raw, count);
}
