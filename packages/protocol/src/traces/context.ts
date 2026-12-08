import { utf8Bytes } from '../schema.js';
import type { TraceStateRules } from './types.js';
export interface SpanContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly traceState: string;
  readonly isRemote: boolean;
}
const traceStateMemberPattern =
  /^([a-z][a-z0-9_*/-]{0,255}|[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13})=([\x20-\x2b\x2d-\x3c\x3e-\x7e]{1,256})$/;
export function traceId(value: unknown, length = 32): string {
  if (typeof value !== 'string' || value.length !== length) throw new Error('invalid_id');
  let nonZero = false;
  let needsLower = false;
  for (let i = 0; i < length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      if (code !== 48) nonZero = true;
    } else if (code >= 97 && code <= 102) {
      nonZero = true;
    } else if (code >= 65 && code <= 70) {
      nonZero = true;
      needsLower = true;
    } else {
      throw new Error('invalid_id');
    }
  }
  if (!nonZero) throw new Error('invalid_id');
  return needsLower ? value.toLowerCase() : value;
}
export function traceState(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 512) throw new Error('invalid_tracestate');
  const keys = new Set<string>();
  const normalized: string[] = [];
  for (const raw of value.split(',')) {
    const member = raw.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!member) continue;
    if (normalized.length >= 32) throw new Error('invalid_tracestate');
    const match = traceStateMemberPattern.exec(member);
    if (!match || keys.has(match[1]!) || match[2]!.endsWith(' '))
      throw new Error('invalid_tracestate');
    keys.add(match[1]!);
    normalized.push(`${match[1]}=${match[2]}`);
  }
  return normalized.join(',');
}
export function filterTraceState(value: string, rules: TraceStateRules = {}): string {
  if (!value) return '';
  const clean = traceState(value);
  if (!clean) return '';
  const members = clean.split(',');
  const kept: string[] = [];
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!;
    if (!member) continue;
    const split = member.indexOf('=');
    const key = member.slice(0, split);
    const item = member.slice(split + 1);
    const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (rule && rule.safe_values.includes(item) && utf8Bytes(item) <= rule.max_value_bytes)
      kept.push(member);
  }
  return kept.join(',');
}
