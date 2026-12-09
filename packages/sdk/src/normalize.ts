import {
  parseErrorStack,
  redactProperties,
  redactText,
  utf8Bytes,
} from '../../protocol/src/index.js';
import type {
  ErrorData,
  EventContext,
  Mechanism,
  PolicyMode,
  Properties,
  PropertyValue,
} from '../../protocol/src/types.js';
import { read } from './adapters.js';
import type { CaptureContext, PropertyDefinitions } from './types.js';

export { read };

function clip(value: string, maximum: number): string {
  let result = '';
  let length = 0;
  for (const character of value) {
    const bytes = utf8Bytes(character);
    if (length + bytes > maximum) break;
    result += character;
    length += bytes;
  }
  return result;
}

export function safeProperties(
  input: unknown,
  definitions: PropertyDefinitions,
  mode: PolicyMode = 'strict',
  extraRedactKeys?: ReadonlySet<string>,
): { properties: Properties; truncated: boolean } | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  try {
    const keys = Object.keys(input);
    if (keys.length > 32) return null;
    const result: Properties = {};
    for (const key of keys) {
      if (key === '__proto__' || key.includes('\0') || utf8Bytes(key) > 128) return null;
      const hasRule = Object.hasOwn(definitions, key);
      if (!hasRule && mode === 'strict') return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !('value' in descriptor)) return null;
      const value: unknown = descriptor.value;
      if (value === undefined && mode === 'standard') continue;
      if (hasRule) {
        const rule = definitions[key]!;
        if (value === null) {
          if (!rule.nullable) return null;
          Object.defineProperty(result, key, { value: null, enumerable: true });
          continue;
        }
        if (typeof value !== rule.type) return null;
        if (
          typeof value === 'string' &&
          (value.includes('\0') || utf8Bytes(value) > Math.min(rule.maxBytes ?? 256, 256))
        )
          return null;
        if (
          typeof value === 'number' &&
          (!Number.isFinite(value) ||
            (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
            (rule.minimum !== undefined && value < rule.minimum) ||
            (rule.maximum !== undefined && value > rule.maximum))
        )
          return null;
        if (rule.enum && !rule.enum.includes(value as string | number | boolean)) return null;
        Object.defineProperty(result, key, { value, enumerable: true });
      } else {
        if (value === null || typeof value === 'boolean') {
          Object.defineProperty(result, key, { value: value as PropertyValue, enumerable: true });
        } else if (typeof value === 'string') {
          if (value.includes('\0')) return null;
          Object.defineProperty(result, key, { value, enumerable: true });
        } else if (
          typeof value === 'number' &&
          Number.isFinite(value) &&
          (!Number.isInteger(value) || Number.isSafeInteger(value))
        ) {
          Object.defineProperty(result, key, { value, enumerable: true });
        } else {
          return null;
        }
      }
    }
    for (const defKey in definitions) {
      if (!Object.hasOwn(definitions, defKey)) continue;
      if (definitions[defKey]!.required && !Object.hasOwn(result, defKey)) return null;
    }
    let finalProps = result;
    let truncated = false;
    if (mode === 'standard') {
      const cleaned = redactProperties(result, extraRedactKeys);
      finalProps = cleaned.properties;
      truncated = cleaned.truncated;
    }
    if (utf8Bytes(JSON.stringify(finalProps)) > 2048) return null;
    return { properties: finalProps, truncated };
  } catch {
    return null;
  }
}

const deviceTypeSet = new Set(['desktop', 'mobile', 'tablet', 'bot', 'unknown']);
const platformPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const referrerHostPattern = /^[A-Za-z0-9.-]{1,128}$/;
const localePattern = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const viewportPattern = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;
const countryPattern = /^[A-Za-z]{2}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function normalizeContext(
  input: CaptureContext | undefined,
  userId?: string,
  sessionId?: string,
  deviceId?: string,
  defaults?: Partial<CaptureContext>,
): { context: EventContext; truncated: boolean } {
  const result: EventContext = {};
  let truncated = false;
  const mappings = [
    ['requestId', 'request_id', 128],
    ['traceId', 'trace_id', 128],
    ['spanId', 'span_id', 16],
    ['userId', 'user_id', 128],
    ['sessionId', 'session_id', 128],
    ['deviceId', 'device_id', 128],
    ['route', 'route', 256],
    ['platform', 'platform', 32],
    ['deviceType', 'device_type', 16],
    ['os', 'os', 64],
    ['browser', 'browser', 64],
    ['referrerHost', 'referrer_host', 128],
    ['locale', 'locale', 32],
    ['viewport', 'viewport', 32],
    ['utmSource', 'utm_source', 128],
    ['utmMedium', 'utm_medium', 128],
    ['utmCampaign', 'utm_campaign', 128],
    ['utmTerm', 'utm_term', 128],
    ['utmContent', 'utm_content', 128],
    ['country', 'country', 2],
    ['region', 'region', 64],
    ['city', 'city', 64],
  ] as const;
  let rawSpan: string | undefined;
  let rawTrace: string | undefined;
  for (const [key, wireKey, maximum] of mappings) {
    const explicit = read(input, key);
    const fallback =
      key === 'userId'
        ? userId
        : key === 'sessionId'
          ? sessionId
          : key === 'deviceId'
            ? deviceId
            : defaults?.[key];
    const value = explicit ?? fallback;
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.includes('\0'))
      throw new Error('Invalid capture context');
    if (key === 'spanId') rawSpan = value;
    if (key === 'traceId') rawTrace = value;
    if (key === 'deviceType') {
      if (!deviceTypeSet.has(value)) throw new Error('Invalid capture context');
      result.device_type = value as EventContext['device_type'];
      continue;
    }
    if (key === 'platform') {
      const lowered = value.toLowerCase();
      if (!platformPattern.test(lowered)) throw new Error('Invalid capture context');
      result.platform = lowered;
      continue;
    }
    if (key === 'referrerHost') {
      const lowered = value.toLowerCase();
      if (!referrerHostPattern.test(lowered)) throw new Error('Invalid capture context');
      result.referrer_host = lowered;
      continue;
    }
    if (key === 'locale') {
      if (!localePattern.test(value)) throw new Error('Invalid capture context');
      result.locale = value;
      continue;
    }
    if (key === 'viewport') {
      if (!viewportPattern.test(value)) throw new Error('Invalid capture context');
      result.viewport = value;
      continue;
    }
    if (key === 'country') {
      const upper = value.trim().toUpperCase();
      if (!countryPattern.test(upper)) throw new Error('Invalid capture context');
      result.country = upper;
      continue;
    }
    if (key === 'region' || key === 'city') {
      const trimmed = value.trim();
      if (!trimmed || hasControlChar(trimmed)) throw new Error('Invalid capture context');
      result[wireKey] = clip(trimmed, maximum);
      truncated ||= result[wireKey] !== value;
      continue;
    }
    if (key === 'deviceId' && !value) continue;
    if ((key === 'os' || key === 'browser') && !value) continue;
    const clean = key === 'route' ? value.split(/[?#]/, 1)[0] : value;
    result[wireKey] = clip(clean, maximum);
    truncated ||= result[wireKey] !== value;
  }
  if (rawSpan !== undefined) {
    if (
      rawTrace === undefined ||
      !/^[a-fA-F0-9]{16}$/.test(rawSpan) ||
      /^0+$/.test(rawSpan) ||
      !/^[a-fA-F0-9]{32}$/.test(rawTrace) ||
      /^0+$/.test(rawTrace)
    )
      throw new Error('Invalid span context');
    result.span_id = rawSpan.toLowerCase();
    result.trace_id = rawTrace.toLowerCase();
  }
  return { context: result, truncated };
}

export function normalizeError(
  input: unknown,
  mechanism: Mechanism,
  handled: boolean,
  codes: readonly string[],
  messages: Readonly<Record<string, string>>,
  options: { mode?: PolicyMode; captureStackFrames?: boolean; captureSafeMessage?: boolean } = {},
): { error: ErrorData; truncated: boolean } {
  const mode = options.mode ?? 'strict';
  const name = read(input, 'name');
  let truncated = false;
  const frames = options.captureStackFrames
    ? parseErrorStack(
        typeof read(input, 'stack') === 'string' ? String(read(input, 'stack')) : undefined,
      )
    : [];
  const error: ErrorData = {
    type:
      typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(name) && utf8Bytes(name) <= 64
        ? name
        : 'Error',
    mechanism,
    handled,
    frames,
  };
  const code = read(input, 'code');
  if (typeof code === 'string') {
    if (codes.includes(code)) {
      error.code = code;
      if (Object.hasOwn(messages, code)) error.safe_message = messages[code];
    } else if (mode === 'standard' && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(code)) {
      error.code = code;
    }
  }
  if (error.safe_message === undefined && options.captureSafeMessage) {
    const rawMsg = read(input, 'message');
    if (typeof rawMsg === 'string' && rawMsg.trim()) {
      const cleaned = redactText(rawMsg, 256);
      if (cleaned.value) error.safe_message = cleaned.value;
      if (cleaned.truncated) truncated = true;
    }
  }
  return { error, truncated };
}
