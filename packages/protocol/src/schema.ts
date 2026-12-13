import * as z from 'zod/mini';

export function utf8Bytes(value: string): number {
  const len = value.length;
  let bytes = 0;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function digit(value: string, index: number): number {
  const code = value.charCodeAt(index) - 48;
  return code >= 0 && code <= 9 ? code : -1;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1 ||
    year > 9999 ||
    month < 1 ||
    month > 12
  )
    return false;
  let maxDay = daysInMonth[month - 1]!;
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) maxDay = 29;
  return day >= 1 && day <= maxDay;
}

export function isValidInstant(value: string): boolean {
  if (
    value.length !== 24 ||
    value.charCodeAt(4) !== 45 ||
    value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 ||
    value.charCodeAt(13) !== 58 ||
    value.charCodeAt(16) !== 58 ||
    value.charCodeAt(19) !== 46 ||
    value.charCodeAt(23) !== 90
  )
    return false;
  const y0 = digit(value, 0),
    y1 = digit(value, 1),
    y2 = digit(value, 2),
    y3 = digit(value, 3);
  const m0 = digit(value, 5),
    m1 = digit(value, 6);
  const d0 = digit(value, 8),
    d1 = digit(value, 9);
  const h0 = digit(value, 11),
    h1 = digit(value, 12);
  const n0 = digit(value, 14),
    n1 = digit(value, 15);
  const s0 = digit(value, 17),
    s1 = digit(value, 18);
  const f0 = digit(value, 20),
    f1 = digit(value, 21),
    f2 = digit(value, 22);
  if ((y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1 | h0 | h1 | n0 | n1 | s0 | s1 | f0 | f1 | f2) < 0)
    return false;
  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const month = m0 * 10 + m1;
  const day = d0 * 10 + d1;
  if (!isValidCalendarDate(year, month, day)) return false;
  const hour = h0 * 10 + h1;
  const minute = n0 * 10 + n1;
  const second = s0 * 10 + s1;
  return hour <= 23 && minute <= 59 && second <= 59;
}

export function hasDisallowedUrlChars(raw: string): boolean {
  if (utf8Bytes(raw) > 2048 || raw.includes('?') || raw.includes('#')) return true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 32 || code === 92 || code === 127 || (code >= 0x80 && /\s/.test(raw[i]!)))
      return true;
  }
  return false;
}

export function extractRawHost(authority: string): string {
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return '';
    return authority.slice(0, close + 1).toLowerCase();
  }
  const colon = authority.indexOf(':');
  return (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
}

export interface EndpointValidationOptions {
  allowRelativeOrigin?: string;
  allowLoopbackHttp?: boolean;
  requireRootPath?: boolean;
}

export function validateEndpointUrl(
  value: unknown,
  options: EndpointValidationOptions = {},
): string {
  const { allowRelativeOrigin, allowLoopbackHttp = true, requireRootPath = false } = options;
  if (typeof value !== 'string' || hasDisallowedUrlChars(value))
    throw new Error('Invalid endpoint');
  const relative = allowRelativeOrigin !== undefined && value.startsWith('/');
  let rawHost = '';
  let rawPath = '';
  if (relative) {
    if (value.startsWith('//') || !allowRelativeOrigin || allowRelativeOrigin === 'null')
      throw new Error('Invalid endpoint');
    rawPath = value;
  } else {
    if (!/^https?:\/\//.test(value)) throw new Error('Invalid endpoint');
    const afterScheme = value.slice(value.indexOf('://') + 3);
    const slash = afterScheme.indexOf('/');
    const authority = slash >= 0 ? afterScheme.slice(0, slash) : afterScheme;
    rawPath = slash >= 0 ? afterScheme.slice(slash) : '';
    if (authority.includes('@')) throw new Error('Invalid endpoint');
    rawHost = extractRawHost(authority);
    if (!rawHost) throw new Error('Invalid endpoint');
  }
  const base = relative ? new URL(allowRelativeOrigin) : undefined;
  const parsed = new URL(value, base);
  if (
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.search ||
    !['http:', 'https:'].includes(parsed.protocol) ||
    (base && parsed.origin !== base.origin) ||
    (requireRootPath && (parsed.pathname !== '/' || (rawPath !== '' && rawPath !== '/'))) ||
    (!relative &&
      parsed.protocol === 'http:' &&
      (!allowLoopbackHttp ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname) ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(rawHost)))
  )
    throw new Error('Invalid endpoint');
  return relative ? parsed.href : value;
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Oversized response');
    }
  }
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Aborted');
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('Aborted');
      const { done, value } = await reader.read();
      if (signal?.aborted) throw new Error('Aborted');
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('Oversized response');
      chunks.push(value);
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export const uuidSchema = z
  .string()
  .check(z.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
export const projectIdSchema = z.uuid();
export const timestampSchema = z.string().check(z.refine(isValidInstant));
