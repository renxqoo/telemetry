import { utf8Bytes } from '../index.js';
import { redactText, redactTraceAttributes } from '../redact.js';
import type { PolicyMode } from '../types.js';
import { filterTraceState, traceState } from './context.js';
import type {
  AttributeRule,
  Attributes,
  AttributeValue,
  SafeSpan,
  SpanData,
  TracePolicy,
} from './types.js';

interface CompiledTracePolicy {
  spanNames: Set<string>;
  eventNames: Set<string>;
  scopeNames: Set<string>;
  scopeVersions: Set<string>;
  serviceVersions: Set<string>;
  schemaUrls: Set<string>;
  safeMessages: Set<string>;
}

const compiledPolicies = new WeakMap<TracePolicy, CompiledTracePolicy>();

function compilePolicy(policy: TracePolicy): CompiledTracePolicy {
  const frozen = Object.isFrozen(policy);
  if (frozen) {
    const cached = compiledPolicies.get(policy);
    if (cached) return cached;
  }
  const compiled: CompiledTracePolicy = {
    spanNames: new Set(policy.span_names),
    eventNames: new Set(policy.event_names),
    scopeNames: new Set(policy.scope_names),
    scopeVersions: new Set(policy.scope_versions),
    serviceVersions: new Set(policy.service_versions),
    schemaUrls: new Set(policy.schema_urls),
    safeMessages: new Set(policy.safe_messages),
  };
  if (frozen) compiledPolicies.set(policy, compiled);
  return compiled;
}

export function ruleAllows(value: AttributeValue, rule: AttributeRule, depth = 0): boolean {
  if (depth > 8 || value.type !== rule.type) return false;
  if (value.type === 'empty') return true;
  if (value.type === 'array')
    return (
      !!rule.items &&
      value.value.length <= (rule.max_items ?? 0) &&
      value.value.every((v) => ruleAllows(v, rule.items!, depth + 1))
    );
  if (value.type === 'kvlist')
    return (
      !!rule.children &&
      value.value.every(
        (v) =>
          Object.hasOwn(rule.children!, v.key) &&
          ruleAllows(v.value, rule.children![v.key]!, depth + 1),
      )
    );
  if (rule.values && !rule.values.includes(value.value)) return false;
  if (value.type === 'string' || value.type === 'bytes')
    return (
      rule.max_bytes !== undefined &&
      (value.type === 'string'
        ? utf8Bytes(value.value)
        : Math.floor((value.value.length * 3) / 4) -
          (value.value.endsWith('==') ? 2 : value.value.endsWith('=') ? 1 : 0)) <= rule.max_bytes
    );
  if (value.type === 'int')
    return (
      (rule.min === undefined || BigInt(value.value) >= BigInt(rule.min)) &&
      (rule.max === undefined || BigInt(value.value) <= BigInt(rule.max))
    );
  if (value.type === 'double')
    return (
      !(rule.finite && typeof value.value !== 'number') &&
      (rule.min === undefined ||
        (typeof value.value === 'number' && value.value >= Number(rule.min))) &&
      (rule.max === undefined ||
        (typeof value.value === 'number' && value.value <= Number(rule.max)))
    );
  return true;
}

function cloneAttributeValue(value: AttributeValue): AttributeValue {
  if (value.type === 'array') return { type: 'array', value: value.value.map(cloneAttributeValue) };
  if (value.type === 'kvlist')
    return {
      type: 'kvlist',
      value: value.value.map((item) => ({ key: item.key, value: cloneAttributeValue(item.value) })),
    };
  return { ...value };
}

function filterAttributes(
  input: Attributes,
  rules: Record<string, AttributeRule>,
  level: string,
  count: (key: string, amount?: number) => void,
  mode: PolicyMode,
  extraRedactKeys?: ReadonlySet<string>,
): Attributes {
  if (!input.length) return [];
  if (mode === 'standard') {
    const out: Attributes = [];
    for (let i = 0; i < input.length; i++) {
      const item = input[i]!;
      const rule = Object.hasOwn(rules, item.key) ? rules[item.key] : undefined;
      if (rule && !ruleAllows(item.value, rule)) {
        count(`${level}_attributes`);
        continue;
      }
      out.push(item);
    }
    const cleaned = redactTraceAttributes(out, extraRedactKeys);
    if (cleaned.redacted > 0) count('redacted', cleaned.redacted);
    return cleaned.attributes;
  }
  const out: Attributes = [];
  for (let i = 0; i < input.length; i++) {
    const item = input[i]!;
    const rule = Object.hasOwn(rules, item.key) ? rules[item.key] : undefined;
    if (rule && ruleAllows(item.value, rule)) {
      out.push({ key: item.key, value: cloneAttributeValue(item.value) });
    } else {
      count(`${level}_attributes`);
    }
  }
  return out;
}

function projectResource(
  resource: SpanData['resource'],
  policy: TracePolicy,
  compiled: CompiledTracePolicy,
  mode: PolicyMode,
  extraRedactKeys?: ReadonlySet<string>,
): {
  value: SafeSpan['resource'];
  droppedAttributes: number;
  droppedStrings: number;
  redacted: number;
} {
  const resAttrs: Attributes = [];
  let droppedAttributes = 0;
  let redacted = 0;
  for (let i = 0; i < resource.attributes.length; i++) {
    const item = resource.attributes[i]!;
    if (item.key === 'service.name' || item.key === 'deployment.environment.name') {
      resAttrs.push({ key: item.key, value: cloneAttributeValue(item.value) });
    } else if (item.key === 'service.version') {
      if (
        item.value.type === 'string' &&
        (mode === 'standard' || compiled.serviceVersions.has(item.value.value))
      ) {
        if (mode === 'standard') {
          const cleaned = redactText(item.value.value, 128);
          if (cleaned.redacted) redacted += 1;
          resAttrs.push({ key: item.key, value: { type: 'string', value: cleaned.value } });
        } else {
          resAttrs.push({ key: item.key, value: cloneAttributeValue(item.value) });
        }
      } else {
        droppedAttributes += 1;
      }
    } else {
      const rule = Object.hasOwn(policy.resource, item.key) ? policy.resource[item.key] : undefined;
      if (mode === 'standard') {
        if (rule && !ruleAllows(item.value, rule)) {
          droppedAttributes += 1;
        } else {
          const cleaned = redactTraceAttributes([item], extraRedactKeys);
          if (cleaned.redacted) redacted += 1;
          resAttrs.push(cleaned.attributes[0]!);
        }
      } else if (rule && ruleAllows(item.value, rule)) {
        resAttrs.push({ key: item.key, value: cloneAttributeValue(item.value) });
      } else {
        droppedAttributes += 1;
      }
    }
  }
  let droppedStrings = 0;
  let schemaUrl = resource.schema_url;
  if (schemaUrl && mode === 'strict' && !compiled.schemaUrls.has(schemaUrl)) {
    schemaUrl = '';
    droppedStrings += 1;
  } else if (schemaUrl && mode === 'standard') {
    const cleaned = redactText(schemaUrl, 256);
    if (cleaned.redacted) redacted += 1;
    schemaUrl = cleaned.value;
  }
  return {
    value: {
      attributes: resAttrs,
      dropped_attributes_count: resource.dropped_attributes_count,
      schema_url: schemaUrl,
    },
    droppedAttributes,
    droppedStrings,
    redacted,
  };
}

function projectScope(
  scope: SpanData['scope'],
  policy: TracePolicy,
  compiled: CompiledTracePolicy,
  mode: PolicyMode,
  extraRedactKeys?: ReadonlySet<string>,
): {
  value: SafeSpan['scope'];
  droppedAttributes: number;
  droppedStrings: number;
  redacted: number;
} {
  let droppedAttributes = 0;
  let droppedStrings = 0;
  let redacted = 0;
  const checkStr = (value: string, set: Set<string>, maxBytes = 128): string => {
    if (!value) return '';
    if (mode === 'standard') {
      const cleaned = redactText(value, maxBytes);
      if (cleaned.redacted) redacted += 1;
      return cleaned.value;
    }
    if (set.has(value)) return value;
    droppedStrings += 1;
    return '';
  };
  const attributes = filterAttributes(
    scope.attributes,
    policy.scope,
    'scope',
    (k, n = 1) => {
      if (k === 'redacted') redacted += n;
      else droppedAttributes += n;
    },
    mode,
    extraRedactKeys,
  );
  return {
    value: {
      name: checkStr(scope.name, compiled.scopeNames, 128),
      version: checkStr(scope.version, compiled.scopeVersions, 64),
      attributes,
      dropped_attributes_count: scope.dropped_attributes_count,
      schema_url: checkStr(scope.schema_url, compiled.schemaUrls, 256),
    },
    droppedAttributes,
    droppedStrings,
    redacted,
  };
}

export interface ProjectedSpanBatchItem {
  payload: SafeSpan;
  serializedPayload: string;
  serializedBytes: number;
  droppedTotal: number;
}

export function createSpanProjector(
  policy: TracePolicy,
  mode: PolicyMode = 'strict',
  extraRedactKeys?: ReadonlySet<string>,
) {
  const compiled = compilePolicy(policy);
  const resourceCache = new Map<
    SpanData['resource'],
    {
      value: SafeSpan['resource'];
      json: string;
      droppedAttributes: number;
      droppedStrings: number;
      redacted: number;
    }
  >();
  const scopeCache = new Map<
    SpanData['scope'],
    {
      value: SafeSpan['scope'];
      json: string;
      droppedAttributes: number;
      droppedStrings: number;
      redacted: number;
    }
  >();

  return function projectForBatch(span: SpanData): ProjectedSpanBatchItem {
    let resEntry = resourceCache.get(span.resource);
    if (!resEntry) {
      const projected = projectResource(span.resource, policy, compiled, mode, extraRedactKeys);
      resEntry = { ...projected, json: JSON.stringify(projected.value) };
      resourceCache.set(span.resource, resEntry);
    }
    let scopeEntry = scopeCache.get(span.scope);
    if (!scopeEntry) {
      const projected = projectScope(span.scope, policy, compiled, mode, extraRedactKeys);
      scopeEntry = { ...projected, json: JSON.stringify(projected.value) };
      scopeCache.set(span.scope, scopeEntry);
    }

    const drops: Record<string, number> = {};
    let droppedTotal = 0;
    function count(key: string, amount = 1) {
      if (amount > 0) {
        drops[key] = (drops[key] ?? 0) + amount;
        droppedTotal += amount;
      }
    }
    count('resource_attributes', resEntry.droppedAttributes);
    count('strings', resEntry.droppedStrings);
    count('redacted', resEntry.redacted);
    count('scope_attributes', scopeEntry.droppedAttributes);
    count('strings', scopeEntry.droppedStrings);
    count('redacted', scopeEntry.redacted);

    function allowed(value: string, set: Set<string>, fallback = '', maxBytes = 128): string {
      if (!value) return '';
      if (mode === 'standard') {
        const cleaned = redactText(value, maxBytes);
        if (cleaned.redacted) count('redacted');
        return cleaned.value || fallback;
      }
      if (set.has(value)) return value;
      count('strings');
      return fallback;
    }
    function state(value: string): string {
      if (!value) return '';
      const normalized = traceState(value);
      const safe = filterTraceState(normalized, policy.tracestate_rules);
      if (normalized !== safe) {
        count(
          'tracestate',
          (normalized ? normalized.split(',').length : 0) - (safe ? safe.split(',').length : 0),
        );
      }
      return safe;
    }

    const events = span.events.length
      ? span.events.map((event) => ({
          time_unix_nano: event.time_unix_nano,
          name: allowed(event.name, compiled.eventNames, 'event', 128),
          attributes: filterAttributes(
            event.attributes,
            policy.event,
            'event',
            count,
            mode,
            extraRedactKeys,
          ),
          dropped_attributes_count: event.dropped_attributes_count,
        }))
      : [];

    const links = span.links.length
      ? span.links.map((link) => ({
          trace_id: link.trace_id,
          span_id: link.span_id,
          trace_state: state(link.trace_state),
          flags: link.flags,
          attributes: filterAttributes(
            link.attributes,
            policy.link,
            'link',
            count,
            mode,
            extraRedactKeys,
          ),
          dropped_attributes_count: link.dropped_attributes_count,
        }))
      : [];

    const bodyPart = {
      trace_id: span.trace_id,
      span_id: span.span_id,
      parent_span_id: span.parent_span_id,
      trace_state: state(span.trace_state),
      name: allowed(span.name, compiled.spanNames, 'span', 128),
      kind: span.kind,
      flags: span.flags,
      status: {
        code: span.status.code,
        message: allowed(span.status.message, compiled.safeMessages, '', 256),
      },
      start_time_unix_nano: span.start_time_unix_nano,
      end_time_unix_nano: span.end_time_unix_nano,
      duration_ns: span.duration_ns,
      attributes: filterAttributes(
        span.attributes,
        policy.span,
        'span',
        count,
        mode,
        extraRedactKeys,
      ),
      events,
      links,
      dropped_attributes_count: span.dropped_attributes_count,
      dropped_events_count: span.dropped_events_count,
      dropped_links_count: span.dropped_links_count,
    };
    const bodyJson = JSON.stringify(bodyPart);
    const dropsJson = JSON.stringify(drops);
    const serializedPayload = `${bodyJson.slice(0, -1)},"resource":${resEntry.json},"scope":${scopeEntry.json},"collector_dropped":${dropsJson}}`;
    const serializedBytes = utf8Bytes(serializedPayload);
    const payload: SafeSpan = {
      ...bodyPart,
      resource: resEntry.value,
      scope: scopeEntry.value,
      collector_dropped: drops,
    };
    return { payload, serializedPayload, serializedBytes, droppedTotal };
  };
}

export function projectSpan(
  span: SpanData,
  policy: TracePolicy,
  mode: PolicyMode = 'strict',
  extraRedactKeys?: ReadonlySet<string>,
): SafeSpan {
  return createSpanProjector(policy, mode, extraRedactKeys)(span).payload;
}
