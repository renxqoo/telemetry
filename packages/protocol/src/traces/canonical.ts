import type { SpanData } from './types.js';

export function canonicalTrace(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(input: unknown, depth: number): string {
    if (depth > 32) throw new Error('Canonical trace depth exceeded');
    if (input === null) return 'null';
    if (typeof input === 'boolean') return input ? 'true' : 'false';
    if (typeof input === 'string') return JSON.stringify(input);
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new Error('Invalid canonical trace value');
      return input === 0 ? '0' : String(input);
    }
    if (typeof input !== 'object' || ancestors.has(input))
      throw new Error('Invalid canonical trace value');
    ancestors.add(input);
    try {
      if (Array.isArray(input)) {
        let out = '[';
        for (let i = 0; i < input.length; i++) {
          if (i > 0) out += ',';
          out += encode(input[i], depth + 1);
        }
        return `${out}]`;
      }
      const proto: unknown = Object.getPrototypeOf(input);
      if (proto !== Object.prototype && proto !== null)
        throw new Error('Invalid canonical trace value');
      const obj = input as Record<string, unknown>;
      const keys = Object.keys(obj);
      if (keys.length > 1) keys.sort();
      let out = '{';
      let written = 0;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        const v = obj[key];
        if (v === undefined) continue;
        if (written++ > 0) out += ',';
        out += `${JSON.stringify(key)}:${encode(v, depth + 1)}`;
      }
      return `${out}}`;
    } finally {
      ancestors.delete(input);
    }
  }
  return encode(value, 0);
}

export function canonicalTraceSpan(
  span: SpanData,
  canonicalResource: string,
  canonicalScope: string,
): string {
  return `{"attributes":${canonicalTrace(span.attributes)},"dropped_attributes_count":${span.dropped_attributes_count},"dropped_events_count":${span.dropped_events_count},"dropped_links_count":${span.dropped_links_count},"duration_ns":${JSON.stringify(span.duration_ns)},"end_time_unix_nano":${JSON.stringify(span.end_time_unix_nano)},"events":${canonicalTrace(span.events)},"flags":${span.flags},"kind":${span.kind},"links":${canonicalTrace(span.links)},"name":${JSON.stringify(span.name)},"parent_span_id":${span.parent_span_id === null ? 'null' : JSON.stringify(span.parent_span_id)},"resource":${canonicalResource},"scope":${canonicalScope},"span_id":${JSON.stringify(span.span_id)},"start_time_unix_nano":${JSON.stringify(span.start_time_unix_nano)},"status":{"code":${span.status.code},"message":${JSON.stringify(span.status.message)}},"trace_id":${JSON.stringify(span.trace_id)},"trace_state":${JSON.stringify(span.trace_state)}}`;
}
