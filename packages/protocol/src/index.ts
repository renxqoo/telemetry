import { utf8Bytes } from './bytes.js';
import { localePattern, viewportPattern, setBrowserField, hasControlChar } from './browser-info.js';
import {
  isValidCalendarDate,
  isValidInstant,
  projectIdSchema,
  readBoundedBytes,
  uuidSchema,
  validateEndpointUrl,
  type EndpointValidationOptions,
} from './schema.js';
import { validPageField, publicPageUrl, validPageTitle } from './page.js';
import { logLevels, type LogLevel, type EventKind } from './types.js';
import type {
  Envelope,
  ErrorItem,
  ErrorData,
  EventContext,
  ProfileMutationRequest,
  Properties,
  PropertyValue,
  Source,
  ErrorFrame,
  TelemetryEvent,
} from './types.js';

export * from './types.js';
export { validPageField };
export {
  computeLlmCostMicroUsd,
  computeLlmTps,
  llmAttributeKeys,
  llmContentKeys,
  selectLlmModelPrice,
  validateAndEnrichLlmSpan,
  type LlmModelPrice,
  type LlmPolicy,
  type LlmSpanValidationResult,
  type LlmTokenUsage,
} from './llm.js';
export {
  allowedSqlRelations,
  sqlRelationCatalog,
  type SqlRelationDescriptor,
} from './sql-schema.js';
export {
  decodeOtlpLogsJson,
  decodeOtlpMetricsJson,
  mapOtlpSeverity,
  type DecodedMetricPoint,
  type DecodedOtlpLogGroup,
  type OtlpMetricKind,
} from './otlp.js';
export {
  clipUtf8,
  isSensitiveKey,
  redactProperties,
  redactText,
  redactTraceAttributes,
} from './redact.js';
export {
  parseDsn,
  resolveIngestEndpoint,
  resolveProfileEndpoint,
  resolveTracesEndpoint,
  type ParsedDsn,
} from './dsn.js';
export { parseErrorStack, sanitizeFrameFile } from './stack.js';
export {
  isValidCalendarDate,
  isValidInstant,
  projectIdSchema,
  readBoundedBytes,
  utf8Bytes,
  uuidSchema,
  validateEndpointUrl,
  type EndpointValidationOptions,
};

export class ProtocolError extends Error {
  readonly code: string;
  readonly items?: ErrorItem[];

  constructor(code: string, items?: ErrorItem[]) {
    super(code);
    this.name = 'ProtocolError';
    this.code = code;
    this.items = items;
  }
}

const uuidV4Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const eventNamePattern = /^[a-z][a-z0-9_.-]*$/;
const errorTypePattern = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const hex32Pattern = /^[a-fA-F0-9]{32}$/;
const hex16Pattern = /^[a-fA-F0-9]{16}$/;
const allZeroPattern = /^0+$/;
export const platformPattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const referrerHostPattern = /^[A-Za-z0-9.-]{1,128}$/;
export { localePattern, viewportPattern, hasControlChar };
export const countryPattern = /^[A-Za-z]{2}$/;

export const validDeviceTypes: ReadonlySet<string> = new Set([
  'desktop',
  'mobile',
  'tablet',
  'bot',
  'unknown',
]);
const validMechanisms = new Set([
  'manual',
  'window_error',
  'unhandled_rejection',
  'react_boundary',
  'next_request',
  'handled_result',
]);

export function isSafeFiniteNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

export function formatCsvCell(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ''
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value as string | number | boolean);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Object.getOwnPropertySymbols(value).length === 0
  );
}

function readDataProp(obj: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(obj, key);
  if (!descriptor || !('value' in descriptor)) throw new ProtocolError('invalid_request');
  return descriptor.value;
}

function validateText(value: unknown, max: number, min: number, code: string): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new ProtocolError(code);
  const bytes = utf8Bytes(value);
  if (bytes < min || bytes > max) throw new ProtocolError(code);
  return value;
}

export function canonicalize(value: unknown): string {
  const ancestors = new Set<object>();
  let nodes = 0;
  function encode(input: unknown, depth: number): string {
    nodes += 1;
    if (depth > 16 || nodes > 20000) throw new ProtocolError('invalid_request');
    if (input === null) return 'null';
    const kind = typeof input;
    if (kind === 'boolean') return input ? 'true' : 'false';
    if (kind === 'string') return JSON.stringify(input);
    if (typeof input === 'number') {
      if (Number.isFinite(input) && (!Number.isInteger(input) || Number.isSafeInteger(input)))
        return input === 0 ? '0' : String(input);
      throw new ProtocolError('invalid_request');
    }
    if (kind !== 'object' || ancestors.has(input as object))
      throw new ProtocolError('invalid_request');
    ancestors.add(input as object);
    try {
      if (Array.isArray(input)) {
        const len = input.length;
        if (len > 20000) throw new ProtocolError('invalid_request');
        const entries: string[] = [];
        for (let index = 0; index < len; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
          if (!descriptor || !('value' in descriptor)) throw new ProtocolError('invalid_request');
          entries.push(encode(descriptor.value, depth + 1));
        }
        if (Object.keys(input).length !== len) throw new ProtocolError('invalid_request');
        return `[${entries.join(',')}]`;
      }
      const obj = input as Record<string, unknown>;
      const prototype: unknown = Object.getPrototypeOf(obj);
      if (prototype !== Object.prototype && prototype !== null)
        throw new ProtocolError('invalid_request');
      if (Object.getOwnPropertySymbols(obj).length !== 0)
        throw new ProtocolError('invalid_request');
      const keys = Object.keys(obj).sort();
      const entries: string[] = [];
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index]!;
        const descriptor = Object.getOwnPropertyDescriptor(obj, key);
        if (!descriptor || !('value' in descriptor)) throw new ProtocolError('invalid_request');
        entries.push(`${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`);
      }
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(input as object);
    }
  }
  try {
    return encode(value, 0);
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError('invalid_request');
  }
}

function canonicalizeTrusted(value: unknown): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return value === 0 ? '0' : String(value);
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ',';
      out += canonicalizeTrusted(value[i]);
    }
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  let out = '{';
  let written = 0;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const v = obj[key];
    if (v === undefined) continue;
    if (written++ > 0) out += ',';
    out += `${JSON.stringify(key)}:${canonicalizeTrusted(v)}`;
  }
  return `${out}}`;
}

function parseProperties(
  raw: unknown,
  code: string,
): { properties: Properties; canonical: string } {
  if (!isPlainObject(raw) || Object.hasOwn(raw, '__proto__')) throw new ProtocolError(code);
  const keys = Object.keys(raw);
  if (keys.length > 32) throw new ProtocolError(code);
  keys.sort();
  const properties: Properties = {};
  let canonical = '{';
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key.includes('\0')) throw new ProtocolError(code);
    const val = readDataProp(raw, key);
    let normalized: PropertyValue;
    let encoded: string;
    if (val === null) {
      normalized = null;
      encoded = 'null';
    } else if (typeof val === 'boolean') {
      normalized = val;
      encoded = val ? 'true' : 'false';
    } else if (typeof val === 'string') {
      if (val.includes('\0') || utf8Bytes(val) > 256) throw new ProtocolError(code);
      normalized = val;
      encoded = JSON.stringify(val);
    } else if (isSafeFiniteNumber(val)) {
      normalized = val === 0 ? 0 : val;
      encoded = String(normalized);
    } else {
      throw new ProtocolError(code);
    }
    properties[key] = normalized;
    if (i > 0) canonical += ',';
    canonical += `${JSON.stringify(key)}:${encoded}`;
  }
  canonical += '}';
  if (utf8Bytes(canonical) > 2048) throw new ProtocolError(code);
  return { properties, canonical };
}

function parseContext(raw: unknown, code: string): { context: EventContext; canonical: string } {
  if (!isPlainObject(raw)) throw new ProtocolError(code);
  const keys = Object.keys(raw);
  const context: EventContext = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = readDataProp(raw, key);
    if (key === 'request_id') {
      context.request_id = validateText(val, 128, 0, code);
    } else if (key === 'trace_id') {
      context.trace_id = validateText(val, 128, 0, code);
    } else if (key === 'span_id') {
      context.span_id = validateText(val, 16, 16, code);
    } else if (key === 'user_id') {
      context.user_id = validateText(val, 128, 0, code);
    } else if (key === 'session_id') {
      context.session_id = validateText(val, 128, 0, code);
    } else if (key === 'device_id') {
      context.device_id = validateText(val, 128, 1, code);
    } else if (key === 'page_view_id' || key === 'tab_id') {
      if (!uuidSchema.safeParse(val).success) throw new ProtocolError(code);
      context[key] = String(val);
    } else if (key === 'tab_seq') {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1)
        throw new ProtocolError(code);
      context.tab_seq = val;
    } else if (key === 'page_key' || key === 'content_id') {
      if (!validPageField(key, val)) throw new ProtocolError(code);
      context[key] = val;
    } else if (key === 'page_url') {
      if (!publicPageUrl(val)) throw new ProtocolError(code);
      context.page_url = val;
    } else if (key === 'page_title') {
      if (!validPageTitle(val)) throw new ProtocolError(code);
      context.page_title = val;
    } else if (key === 'route') {
      context.route = validateText(val, 256, 0, code);
    } else if (key === 'platform') {
      const platform = validateText(val, 32, 1, code);
      if (!platformPattern.test(platform)) throw new ProtocolError(code);
      context.platform = platform;
    } else if (key === 'device_type') {
      const deviceType = validateText(val, 16, 1, code);
      if (!validDeviceTypes.has(deviceType)) throw new ProtocolError(code);
      context.device_type = deviceType as EventContext['device_type'];
    } else if (key === 'os') {
      context.os = validateText(val, 64, 1, code);
    } else if (key === 'browser') {
      context.browser = validateText(val, 64, 1, code);
    } else if (key === 'referrer_host') {
      const host = validateText(val, 128, 1, code);
      if (!referrerHostPattern.test(host)) throw new ProtocolError(code);
      context.referrer_host = host.toLowerCase();
    } else if (key === 'locale') {
      const locale = validateText(val, 32, 1, code);
      if (!localePattern.test(locale)) throw new ProtocolError(code);
      context.locale = locale;
    } else if (key === 'viewport') {
      const viewport = validateText(val, 32, 3, code);
      if (!viewportPattern.test(viewport)) throw new ProtocolError(code);
      context.viewport = viewport;
    } else if (key === 'utm_source') {
      context.utm_source = validateText(val, 128, 1, code);
    } else if (key === 'utm_medium') {
      context.utm_medium = validateText(val, 128, 1, code);
    } else if (key === 'utm_campaign') {
      context.utm_campaign = validateText(val, 128, 1, code);
    } else if (key === 'utm_term') {
      context.utm_term = validateText(val, 128, 1, code);
    } else if (key === 'utm_content') {
      context.utm_content = validateText(val, 128, 1, code);
    } else if (key === 'country') {
      const country = validateText(val, 2, 2, code);
      if (!countryPattern.test(country)) throw new ProtocolError(code);
      context.country = country.toUpperCase();
    } else if (key === 'region') {
      const region = validateText(val, 64, 1, code);
      if (hasControlChar(region)) throw new ProtocolError(code);
      context.region = region;
    } else if (key === 'city') {
      const city = validateText(val, 64, 1, code);
      if (hasControlChar(city)) throw new ProtocolError(code);
      context.city = city;
    } else if (!setBrowserField(context, key, val)) {
      throw new ProtocolError(code);
    }
  }
  if (context.span_id !== undefined) {
    if (
      typeof context.trace_id !== 'string' ||
      !hex32Pattern.test(context.trace_id) ||
      allZeroPattern.test(context.trace_id) ||
      !hex16Pattern.test(context.span_id) ||
      allZeroPattern.test(context.span_id)
    )
      throw new ProtocolError(code);
    context.span_id = context.span_id.toLowerCase();
    context.trace_id = context.trace_id.toLowerCase();
  }
  return { context, canonical: canonicalizeTrusted(context) };
}

function parseFrame(raw: unknown, code: string): ErrorFrame {
  if (!isPlainObject(raw)) throw new ProtocolError(code);
  const keys = Object.keys(raw);
  let file: string | undefined;
  let fn: string | undefined;
  let line: number | undefined;
  let column: number | undefined;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = readDataProp(raw, key);
    if (key === 'file') {
      file = validateText(val, 512, 1, code);
    } else if (key === 'function') {
      fn = validateText(val, 128, 0, code);
    } else if (key === 'line') {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1)
        throw new ProtocolError(code);
      line = val;
    } else if (key === 'column') {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0)
        throw new ProtocolError(code);
      column = val === 0 ? 0 : val;
    } else {
      throw new ProtocolError(code);
    }
  }
  if (file === undefined) throw new ProtocolError(code);
  const frame: ErrorFrame = { file };
  if (fn !== undefined) frame.function = fn;
  if (line !== undefined) frame.line = line;
  if (column !== undefined) frame.column = column;
  return frame;
}

function parseErrorData(raw: unknown, code: string): ErrorData {
  if (!isPlainObject(raw)) throw new ProtocolError(code);
  const keys = Object.keys(raw);
  let type: string | undefined;
  let mechanism: ErrorData['mechanism'] | undefined;
  let handled: boolean | undefined;
  let errCode: string | undefined;
  let safeMessage: string | undefined;
  let frames: ErrorFrame[] | undefined;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = readDataProp(raw, key);
    if (key === 'type') {
      const text = validateText(val, 64, 1, code);
      if (!errorTypePattern.test(text)) throw new ProtocolError(code);
      type = text;
    } else if (key === 'mechanism') {
      if (typeof val !== 'string' || !validMechanisms.has(val)) throw new ProtocolError(code);
      mechanism = val as ErrorData['mechanism'];
    } else if (key === 'handled') {
      if (typeof val !== 'boolean') throw new ProtocolError(code);
      handled = val;
    } else if (key === 'code') {
      errCode = validateText(val, 64, 1, code);
    } else if (key === 'safe_message') {
      safeMessage = validateText(val, 256, 0, code);
    } else if (key === 'frames') {
      if (!Array.isArray(val) || val.length > 30 || Object.keys(val).length !== val.length)
        throw new ProtocolError(code);
      frames = [];
      for (let j = 0; j < val.length; j++) {
        const desc = Object.getOwnPropertyDescriptor(val, String(j));
        if (!desc || !('value' in desc)) throw new ProtocolError(code);
        frames.push(parseFrame(desc.value, code));
      }
    } else {
      throw new ProtocolError(code);
    }
  }
  if (
    type === undefined ||
    mechanism === undefined ||
    handled === undefined ||
    frames === undefined
  )
    throw new ProtocolError(code);
  const result: ErrorData = { type, mechanism, handled, frames };
  if (errCode !== undefined) result.code = errCode;
  if (safeMessage !== undefined) result.safe_message = safeMessage;
  return result;
}

function parseEventDirect(
  raw: unknown,
  code: string,
): { event: TelemetryEvent; canonical: string; canonicalBytes: number } {
  if (!isPlainObject(raw)) throw new ProtocolError(code);
  const keys = Object.keys(raw);
  let id: string | undefined;
  let occurredAt: string | undefined;
  let kind: EventKind | undefined;
  let level: LogLevel | undefined;
  let name: string | undefined;
  let propsResult: { properties: Properties; canonical: string } | undefined;
  let ctxResult: { context: EventContext; canonical: string } | undefined;
  let truncated: boolean | undefined;
  let sampleRate: number | undefined;
  let errorPayload: ErrorData | undefined;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = readDataProp(raw, key);
    if (key === 'id') {
      if (typeof val !== 'string' || !uuidV4Pattern.test(val)) throw new ProtocolError(code);
      id = val;
    } else if (key === 'occurred_at') {
      if (typeof val !== 'string' || !isValidInstant(val)) throw new ProtocolError(code);
      occurredAt = val;
    } else if (key === 'kind') {
      if (val !== 'event' && val !== 'error' && val !== 'log') throw new ProtocolError(code);
      kind = val;
    } else if (key === 'level') {
      level = logLevels.find((candidate) => candidate === val);
      if (!level) throw new ProtocolError(code);
    } else if (key === 'name') {
      const text = validateText(val, 64, 1, code);
      if (!eventNamePattern.test(text)) throw new ProtocolError(code);
      name = text;
    } else if (key === 'properties') {
      propsResult = parseProperties(val, code);
    } else if (key === 'context') {
      ctxResult = parseContext(val, code);
    } else if (key === 'truncated') {
      if (typeof val !== 'boolean') throw new ProtocolError(code);
      truncated = val;
    } else if (key === 'sample_rate') {
      if (!isSafeFiniteNumber(val) || val <= 0 || val > 1) throw new ProtocolError(code);
      sampleRate = val;
    } else if (key === 'error') {
      errorPayload = parseErrorData(val, code);
    } else {
      throw new ProtocolError(code);
    }
  }
  if (
    id === undefined ||
    occurredAt === undefined ||
    kind === undefined ||
    name === undefined ||
    propsResult === undefined
  )
    throw new ProtocolError(code);
  if ((kind === 'log') !== (level !== undefined)) throw new ProtocolError(code);
  if (kind === 'error' ? errorPayload === undefined : errorPayload !== undefined)
    throw new ProtocolError(code);

  if (
    ctxResult?.context.browser_fingerprint &&
    (kind !== 'event' || ctxResult.context.user_id || ctxResult.context.device_type === 'bot')
  )
    throw new ProtocolError(code);
  const event: TelemetryEvent = {
    id,
    occurred_at: occurredAt,
    kind,
    name,
    properties: propsResult.properties,
  };
  if (level !== undefined) event.level = level;
  if (ctxResult !== undefined) event.context = ctxResult.context;
  if (truncated !== undefined) event.truncated = truncated;
  if (sampleRate !== undefined) event.sample_rate = sampleRate;
  if (errorPayload !== undefined) event.error = errorPayload;

  let canonical = '{';
  let first = true;
  if (ctxResult !== undefined) {
    canonical += `"context":${ctxResult.canonical}`;
    first = false;
  }
  if (errorPayload !== undefined) {
    if (!first) canonical += ',';
    canonical += `"error":${canonicalizeTrusted(errorPayload)}`;
    first = false;
  }
  if (!first) canonical += ',';
  canonical += `"id":${JSON.stringify(id)},"kind":"${kind}"${level ? `,"level":"${level}"` : ''},"name":${JSON.stringify(name)},"occurred_at":"${occurredAt}","properties":${propsResult.canonical}`;
  if (sampleRate !== undefined) canonical += `,"sample_rate":${String(sampleRate)}`;
  if (truncated !== undefined) canonical += `,"truncated":${truncated ? 'true' : 'false'}`;
  canonical += '}';

  const canonicalBytes = utf8Bytes(canonical);
  return { event, canonical, canonicalBytes };
}

export function validateEvent(input: unknown): TelemetryEvent {
  let canonicalBytes = 0;
  try {
    const parsed = parseEventDirect(input, 'invalid_event');
    canonicalBytes = parsed.canonicalBytes;
    if (canonicalBytes > 8192) throw new ProtocolError('payload_too_large');
    return parsed.event;
  } catch (error) {
    if (error instanceof ProtocolError && error.code === 'payload_too_large') throw error;
    const serialized = canonicalize(input);
    if (utf8Bytes(serialized) > 8192) throw new ProtocolError('payload_too_large');
    throw new ProtocolError('invalid_event');
  }
}

export interface ParsedEnvelopeWithCanonicals {
  envelope: Envelope;
  eventCanonicals: string[];
}

export function parseEnvelopeWithCanonicals(
  input: unknown,
  source: Source,
): ParsedEnvelopeWithCanonicals {
  if (!isPlainObject(input)) {
    const serialized = canonicalize(input);
    if (utf8Bytes(serialized) > 32768) throw new ProtocolError('payload_too_large');
    throw new ProtocolError('invalid_request');
  }
  const keys = Object.keys(input);
  let schemaVersion: unknown;
  let hasSchemaVersion = false;
  let rawProjectKey: unknown;
  let hasProjectKey = false;
  let rawEnvironment: unknown;
  let hasEnvironment = false;
  let rawService: unknown;
  let hasService = false;
  let rawRelease: unknown;
  let hasRelease = false;
  let rawBuildId: unknown;
  let hasBuildId = false;
  let rawEvents: unknown;
  let fastFailed = false;

  try {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const val = readDataProp(input, key);
      if (key === 'schema_version') {
        hasSchemaVersion = true;
        schemaVersion = val;
      } else if (key === 'project_key') {
        hasProjectKey = true;
        rawProjectKey = val;
      } else if (key === 'environment') {
        hasEnvironment = true;
        rawEnvironment = val;
      } else if (key === 'service') {
        hasService = true;
        rawService = val;
      } else if (key === 'release') {
        hasRelease = true;
        rawRelease = val;
      } else if (key === 'build_id') {
        hasBuildId = true;
        rawBuildId = val;
      } else if (key === 'events') {
        rawEvents = val;
      } else {
        fastFailed = true;
      }
    }
    if (hasSchemaVersion && schemaVersion !== '1') {
      const serialized = canonicalize(input);
      if (utf8Bytes(serialized) > 32768) throw new ProtocolError('payload_too_large');
      throw new ProtocolError('unsupported_schema');
    }
    if (source !== 'browser' && source !== 'server') {
      const serialized = canonicalize(input);
      if (utf8Bytes(serialized) > 32768) throw new ProtocolError('payload_too_large');
      throw new ProtocolError('invalid_request');
    }
    if (Array.isArray(rawEvents) && rawEvents.length > 20) {
      canonicalize(input);
      throw new ProtocolError('payload_too_large');
    }
    const projectKey = hasProjectKey
      ? validateText(rawProjectKey, 128, 1, 'invalid_request')
      : undefined;
    const environment = hasEnvironment
      ? validateText(rawEnvironment, 32, 1, 'invalid_request')
      : undefined;
    const service = hasService ? validateText(rawService, 64, 1, 'invalid_request') : undefined;
    const release = hasRelease ? validateText(rawRelease, 128, 1, 'invalid_request') : undefined;
    const buildId = hasBuildId ? validateText(rawBuildId, 128, 1, 'invalid_request') : undefined;
    if (
      fastFailed ||
      !hasSchemaVersion ||
      environment === undefined ||
      service === undefined ||
      release === undefined ||
      buildId === undefined ||
      !Array.isArray(rawEvents) ||
      rawEvents.length < 1 ||
      Object.keys(rawEvents).length !== rawEvents.length ||
      (source === 'browser') !== (projectKey !== undefined)
    ) {
      const serialized = canonicalize(input);
      if (utf8Bytes(serialized) > 32768) throw new ProtocolError('payload_too_large');
      throw new ProtocolError('invalid_request');
    }

    const events: TelemetryEvent[] = [];
    const eventCanonicals: string[] = [];
    const eventCanonicalBytes: number[] = [];
    let totalEventsBytes = 2;
    for (let index = 0; index < rawEvents.length; index++) {
      const desc = Object.getOwnPropertyDescriptor(rawEvents, String(index));
      if (!desc || !('value' in desc)) throw new ProtocolError('invalid_request');
      const parsed = parseEventDirect(desc.value, 'invalid_request');
      if (source !== 'browser' && parsed.event.context?.browser_fingerprint)
        throw new ProtocolError('invalid_request');
      events.push(parsed.event);
      eventCanonicals.push(parsed.canonical);
      eventCanonicalBytes.push(parsed.canonicalBytes);
      if (index > 0) totalEventsBytes += 1;
      totalEventsBytes += parsed.canonicalBytes;
    }

    let envelopeOverhead =
      2 +
      11 +
      utf8Bytes(JSON.stringify(buildId)) +
      15 +
      utf8Bytes(JSON.stringify(environment)) +
      10 +
      11 +
      utf8Bytes(JSON.stringify(release)) +
      21 +
      11 +
      utf8Bytes(JSON.stringify(service));
    if (projectKey !== undefined) {
      envelopeOverhead += 15 + utf8Bytes(JSON.stringify(projectKey));
    }
    if (envelopeOverhead + totalEventsBytes > 32768) throw new ProtocolError('payload_too_large');

    const seen = new Set<string>();
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!;
      if ((event.kind === 'log') !== (events[0]!.kind === 'log'))
        throw new ProtocolError('invalid_event', [
          { index, id: event.id, reason: 'mixed_log_batch' },
        ]);
      if (seen.has(event.id))
        throw new ProtocolError('invalid_event', [{ index, id: event.id, reason: 'duplicate_id' }]);
      seen.add(event.id);
      if (eventCanonicalBytes[index]! > 8192)
        throw new ProtocolError('payload_too_large', [
          { index, id: event.id, reason: 'event_too_large' },
        ]);
    }

    const envelope: Envelope = {
      schema_version: '1',
      ...(projectKey !== undefined ? { project_key: projectKey } : {}),
      environment,
      service,
      release,
      build_id: buildId,
      events,
    };
    return { envelope, eventCanonicals };
  } catch (error) {
    if (
      error instanceof ProtocolError &&
      (error.code === 'payload_too_large' ||
        error.code === 'unsupported_schema' ||
        error.code === 'invalid_event')
    )
      throw error;
    const serialized = canonicalize(input);
    if (utf8Bytes(serialized) > 32768) throw new ProtocolError('payload_too_large');
    throw new ProtocolError('invalid_request');
  }
}

export function parseEnvelope(input: unknown, source: Source): Envelope {
  return parseEnvelopeWithCanonicals(input, source).envelope;
}

export function parseProfileMutation(input: unknown): ProfileMutationRequest {
  if (!isPlainObject(input)) throw new ProtocolError('invalid_request');
  const keys = Object.keys(input);
  let environment: string | undefined;
  let service: string | undefined;
  let userId: string | undefined;
  let deviceId: string | undefined;
  let unlink = false;
  let initial = false;
  const extensions: Pick<ProfileMutationRequest, 'add' | 'remove' | 'expires_at'> = {};
  let setProps: Properties | undefined;
  let setOnceProps: Properties | undefined;
  let incrementProps: Record<string, number> | undefined;
  let unsetKeys: string[] | undefined;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const val = readDataProp(input, key);
    if (key === 'schema_version') {
      if (val !== '1') throw new ProtocolError('unsupported_schema');
    } else if (key === 'environment') {
      environment = validateText(val, 32, 1, 'invalid_request');
    } else if (key === 'service') {
      service = validateText(val, 64, 1, 'invalid_request');
    } else if (key === 'user_id') {
      userId = validateText(val, 128, 1, 'invalid_request');
    } else if (key === 'device_id') {
      deviceId = validateText(val, 128, 1, 'invalid_request');
    } else if (key === 'add' || key === 'remove' || key === 'expires_at') {
      if (
        !isPlainObject(val) ||
        Object.hasOwn(val, '__proto__') ||
        !Object.keys(val).length ||
        Object.keys(val).length > 32
      )
        throw new ProtocolError('invalid_request');
      for (const field of Object.keys(val)) {
        validateText(field, 128, 1, 'invalid_request');
        const item = readDataProp(val, field);
        if (key === 'expires_at') {
          if (item !== null && (typeof item !== 'string' || !isValidInstant(item)))
            throw new ProtocolError('invalid_request');
          (extensions.expires_at ??= {})[field] = item;
        } else {
          if (!Array.isArray(item) || !item.length || item.length > 64)
            throw new ProtocolError('invalid_request');
          const members = Array.from({ length: item.length }, (_, i) =>
            validateText(
              readDataProp(item as unknown as Record<string, unknown>, String(i)),
              128,
              1,
              'invalid_request',
            ),
          );
          (extensions[key] ??= {})[field] = [...new Set(members)];
        }
      }
    } else if (key === 'initial_binding') {
      if (val !== true) throw new ProtocolError('invalid_request');
      initial = true;
    } else if (key === 'unlink') {
      if (val !== true) throw new ProtocolError('invalid_request');
      unlink = true;
    } else if (key === 'set') {
      setProps = parseProperties(val, 'invalid_request').properties;
    } else if (key === 'set_once') {
      setOnceProps = parseProperties(val, 'invalid_request').properties;
    } else if (key === 'increment') {
      if (!isPlainObject(val) || Object.hasOwn(val, '__proto__'))
        throw new ProtocolError('invalid_request');
      const incKeys = Object.keys(val);
      if (incKeys.length > 32) throw new ProtocolError('invalid_request');
      const inc: Record<string, number> = {};
      for (const k of incKeys) {
        if (!k || k.includes('\0') || utf8Bytes(k) > 128)
          throw new ProtocolError('invalid_request');
        const num = readDataProp(val, k);
        if (!isSafeFiniteNumber(num)) throw new ProtocolError('invalid_request');
        inc[k] = num === 0 ? 0 : num;
      }
      incrementProps = inc;
    } else if (key === 'unset') {
      if (!Array.isArray(val) || val.length > 32) throw new ProtocolError('invalid_request');
      const list: string[] = [];
      for (let j = 0; j < val.length; j += 1) {
        const desc = Object.getOwnPropertyDescriptor(val, String(j));
        if (!desc || !('value' in desc)) throw new ProtocolError('invalid_request');
        const k = validateText(desc.value, 128, 1, 'invalid_request');
        if (k === '__proto__') throw new ProtocolError('invalid_request');
        list.push(k);
      }
      unsetKeys = list;
    } else {
      throw new ProtocolError('invalid_request');
    }
  }

  if (
    !environment ||
    !userId ||
    (initial && unlink) ||
    ((unlink || initial) &&
      (Object.keys(extensions).length ||
        !deviceId ||
        setProps ||
        setOnceProps ||
        incrementProps ||
        unsetKeys))
  )
    throw new ProtocolError('invalid_request');
  const hasOp =
    Object.keys(extensions).length > 0 ||
    Boolean(deviceId) ||
    Boolean(setProps && Object.keys(setProps).length) ||
    Boolean(setOnceProps && Object.keys(setOnceProps).length) ||
    Boolean(incrementProps && Object.keys(incrementProps).length) ||
    Boolean(unsetKeys && unsetKeys.length);
  if (!hasOp) throw new ProtocolError('invalid_request');

  const out: ProfileMutationRequest = {
    ...extensions,
    schema_version: '1',
    environment,
    ...(service !== undefined ? { service } : {}),
    user_id: userId,
    ...(deviceId !== undefined ? { device_id: deviceId } : {}),
    ...(initial ? { initial_binding: true as const } : {}),
    ...(unlink ? { unlink: true as const } : {}),
    ...(setProps !== undefined ? { set: setProps } : {}),
    ...(setOnceProps !== undefined ? { set_once: setOnceProps } : {}),
    ...(incrementProps !== undefined ? { increment: incrementProps } : {}),
    ...(unsetKeys !== undefined ? { unset: unsetKeys } : {}),
  };
  if (utf8Bytes(JSON.stringify(out)) > 32768) throw new ProtocolError('payload_too_large');
  return out;
}
