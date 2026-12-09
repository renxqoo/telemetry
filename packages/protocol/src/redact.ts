import { utf8Bytes } from './schema.js';
import type { Properties } from './types.js';
import type { Attributes, AttributeValue } from './traces/types.js';

const defaultSensitiveKeyFragments = [
  'password',
  'passwd',
  'secret',
  'token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'set_cookie',
  'credit_card',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
  'private_key',
  'access_key',
  'client_secret',
  'bearer',
  'jwt',
  'auth_header',
  'passphrase',
];

const authHeaderPattern = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const jwtPattern = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const secretKeyPattern =
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AKIA|ASIA)[A-Za-z0-9_-]{12,}\b/g;
const emailPattern = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const urlPattern = /\bhttps?:\/\/[^\s"'<>]+/gi;
const cardCandidatePattern = /\b(?:\d[ -]?){13,19}\b/g;

function luhnValid(digits: string): boolean {
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

export function clipUtf8(value: string, maxBytes: number): { value: string; clipped: boolean } {
  if (maxBytes <= 0) return { value: '', clipped: value.length > 0 };
  if (utf8Bytes(value) <= maxBytes) return { value, clipped: false };
  let out = '';
  let used = 0;
  for (const ch of value) {
    const b = utf8Bytes(ch);
    if (used + b > maxBytes) return { value: out, clipped: true };
    out += ch;
    used += b;
  }
  return { value: out, clipped: false };
}

const hardSensitiveKeyFragments = [
  'password',
  'passwd',
  'passphrase',
  'credit_card',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
  'cookie',
  'set_cookie',
  'private_key',
];

const safeMetadataSuffixes = ['_id', '_count', '_type', '_status', '_len', '_length', '_prefix'];

function hasExtraSensitiveKey(
  key: string,
  lower: string,
  extraKeys?: ReadonlySet<string>,
): boolean {
  return Boolean(extraKeys?.has(lower) || extraKeys?.has(key));
}

function isSafeMetadataKey(lower: string): boolean {
  let hasSafeSuffix = false;
  for (let i = 0; i < safeMetadataSuffixes.length; i++) {
    if (lower.endsWith(safeMetadataSuffixes[i]!)) {
      hasSafeSuffix = true;
      break;
    }
  }
  if (!hasSafeSuffix) return false;
  for (let i = 0; i < hardSensitiveKeyFragments.length; i++) {
    if (lower.includes(hardSensitiveKeyFragments[i]!)) return false;
  }
  return true;
}

function isNumericTokenMetric(lower: string, isNumber: boolean): boolean {
  if (!isNumber || !lower.includes('token')) return false;
  for (let i = 0; i < defaultSensitiveKeyFragments.length; i++) {
    const frag = defaultSensitiveKeyFragments[i]!;
    if (frag === 'token') continue;
    if (lower.includes(frag)) return false;
  }
  return true;
}

export function isSensitiveKey(key: string, extraKeys?: ReadonlySet<string>): boolean {
  const lower = key.toLowerCase();
  if (hasExtraSensitiveKey(key, lower, extraKeys)) return true;
  if (isSafeMetadataKey(lower)) return false;
  for (let i = 0; i < defaultSensitiveKeyFragments.length; i++) {
    if (lower.includes(defaultSensitiveKeyFragments[i]!)) return true;
  }
  return false;
}

export function redactText(
  input: string,
  maxBytes = 256,
): { value: string; redacted: boolean; truncated: boolean } {
  let text = input.includes('\0') ? input.replaceAll('\0', '') : input;
  let redacted = text !== input;

  const afterAuth = text.replace(authHeaderPattern, (_m, scheme: string) => `${scheme} [REDACTED]`);
  if (afterAuth !== text) {
    redacted = true;
    text = afterAuth;
  }

  const afterJwt = text.replace(jwtPattern, '[REDACTED_JWT]');
  if (afterJwt !== text) {
    redacted = true;
    text = afterJwt;
  }

  const afterKeys = text.replace(secretKeyPattern, '[REDACTED_KEY]');
  if (afterKeys !== text) {
    redacted = true;
    text = afterKeys;
  }

  const afterUrls = text.replace(urlPattern, (raw) => {
    try {
      const parsed = new URL(raw);
      const cleaned = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      return cleaned;
    } catch {
      return raw;
    }
  });
  if (afterUrls !== text) {
    redacted = true;
    text = afterUrls;
  }

  const afterEmails = text.replace(emailPattern, '[REDACTED_EMAIL]');
  if (afterEmails !== text) {
    redacted = true;
    text = afterEmails;
  }

  const afterCards = text.replace(cardCandidatePattern, (raw) => {
    const digits = raw.replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) return '[REDACTED_CARD]';
    return raw;
  });
  if (afterCards !== text) {
    redacted = true;
    text = afterCards;
  }

  const clipped = clipUtf8(text, maxBytes);
  return { value: clipped.value, redacted, truncated: clipped.clipped };
}

export function redactProperties(
  input: Properties,
  extraKeys?: ReadonlySet<string>,
): { properties: Properties; redacted: boolean; truncated: boolean } {
  const result: Properties = {};
  let redacted = false;
  let truncated = false;
  for (const key in input) {
    if (!Object.hasOwn(input, key)) continue;
    const val = input[key]!;
    if (val === null) {
      result[key] = null;
      continue;
    }
    const lower = key.toLowerCase();
    const explicitExtra = hasExtraSensitiveKey(key, lower, extraKeys);
    if (
      explicitExtra ||
      (!isNumericTokenMetric(lower, typeof val === 'number') && isSensitiveKey(key, extraKeys))
    ) {
      result[key] = '[REDACTED]';
      redacted = true;
      continue;
    }
    if (typeof val === 'string') {
      const cleaned = redactText(val, 256);
      result[key] = cleaned.value;
      if (cleaned.redacted) redacted = true;
      if (cleaned.truncated) truncated = true;
      continue;
    }
    result[key] = val;
  }
  return { properties: result, redacted, truncated };
}

function redactAttributeValue(
  value: AttributeValue,
  extraKeys: ReadonlySet<string> | undefined,
  depth: number,
): { value: AttributeValue; redacted: number } {
  if (depth > 8) return { value: { type: 'empty' }, redacted: 1 };
  if (value.type === 'string') {
    const cleaned = redactText(value.value, 4096);
    return {
      value: { type: 'string', value: cleaned.value },
      redacted: cleaned.redacted ? 1 : 0,
    };
  }
  if (value.type === 'array') {
    let redacted = 0;
    const out: AttributeValue[] = [];
    for (let i = 0; i < value.value.length; i++) {
      const item = redactAttributeValue(value.value[i]!, extraKeys, depth + 1);
      out.push(item.value);
      redacted += item.redacted;
    }
    return { value: { type: 'array', value: out }, redacted };
  }
  if (value.type === 'kvlist') {
    const nested = redactTraceAttributes(value.value, extraKeys, depth + 1);
    return { value: { type: 'kvlist', value: nested.attributes }, redacted: nested.redacted };
  }
  return { value: { ...value }, redacted: 0 };
}

export function redactTraceAttributes(
  attrs: Attributes,
  extraKeys?: ReadonlySet<string>,
  depth = 0,
): { attributes: Attributes; redacted: number } {
  if (!attrs.length) return { attributes: [], redacted: 0 };
  const out: Attributes = [];
  let redacted = 0;
  for (let i = 0; i < attrs.length; i++) {
    const item = attrs[i]!;
    const lower = item.key.toLowerCase();
    const isNumAttr = item.value.type === 'int' || item.value.type === 'double';
    if (
      hasExtraSensitiveKey(item.key, lower, extraKeys) ||
      (!isNumericTokenMetric(lower, isNumAttr) && isSensitiveKey(item.key, extraKeys))
    ) {
      out.push({ key: item.key, value: { type: 'string', value: '[REDACTED]' } });
      redacted += 1;
      continue;
    }
    const cleaned = redactAttributeValue(item.value, extraKeys, depth);
    out.push({ key: item.key, value: cleaned.value });
    redacted += cleaned.redacted;
  }
  return { attributes: out, redacted };
}
