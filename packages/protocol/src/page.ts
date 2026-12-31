import { utf8Bytes } from './schema.js';
import { redactText } from './redact.js';
export function validPageField(key: 'page_key' | 'content_id', value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    (key === 'page_key'
      ? /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
      : /^[\p{L}\p{N}_~-][\p{L}\p{N}\p{M}_.~-]{0,127}$/u
    ).test(value) &&
    !Object.hasOwn(Object.prototype, value) &&
    !redactText(value).redacted
  );
}

const privateArea =
  /^(?:users?|accounts?|members?|orders?|teams?|tickets?|recharges?|customers?|profiles?|invitations?|invite|reset|reset-password|auth|oauth|tokens?|sessions?|checkout|password|verify|support|payments?|billing|private|admin|callback)$/i;
const sensitive =
  /(?:\d[ -]?){9}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[A-Za-z\d]{32,}|(?:password|secret|token|api[_-]?key|bearer)[\s:=_-]/i;
export function validPageTitle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    utf8Bytes(value) <= 256 &&
    !/[\p{Cc}\p{Cf}<>@?#]|:\/\//u.test(value) &&
    !sensitive.test(value) &&
    !redactText(value).redacted
  );
}
export function publicPageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin + url.pathname !== value ||
      url.pathname.includes('//') ||
      sensitive.test(url.hostname)
    )
      return false;
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    return parts.every(
      (part, i) =>
        validPageField('content_id', part) &&
        !sensitive.test(part) &&
        (!privateArea.test(part) || i === parts.length - 1),
    );
  } catch {
    return false;
  }
}
export interface VisitRules {
  view: string[];
  leave: string[];
}
export function pageRules(rules?: VisitRules | null) {
  return rules ?? { view: ['page_view'], leave: ['page_leave'] };
}
export const navigationWindowMs = 15000;
