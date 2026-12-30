import { redactText } from './redact.js';
export function validPageField(key: 'page_key' | 'content_id', value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (key === 'page_key'
      ? /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
      : /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/
    ).test(value) &&
    !Object.hasOwn(Object.prototype, value) &&
    !redactText(value).redacted
  );
}

export interface VisitRules {
  view: string[];
  leave: string[];
}
export function pageRules(rules?: VisitRules | null) {
  return rules ?? { view: ['$pageview', 'page_view'], leave: ['page_leave'] };
}
