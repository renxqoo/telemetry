import { collectionIntegrity } from './collection-integrity.js';
import { pageRules, type VisitRules } from '../../protocol/src/page.js';
import { isSensitiveKey, redactText } from '../../protocol/src/index.js';
import type { StoredEvent, IngestRejection, Properties } from '../../protocol/src/types.js';
import { HttpError } from './errors.js';
import type { ProjectConfiguration, PropertyRule } from './config.js';
import { permitsProperty } from './event-catalog.js';
import { isTrafficType } from '../../protocol/src/traffic.js';

function propertyRule(
  schema: Record<string, PropertyRule> | undefined,
  key: string,
): PropertyRule | undefined {
  if (schema && Object.hasOwn(schema, key)) return schema[key];
  if (key === 'traffic_type') return { type: 'string', nullable: false };
}

type Metrics = keyof NonNullable<NonNullable<ProjectConfiguration['event_governance']>['quality']>;
type Counter = { present: number; type_errors: number; types: Map<string, number> };
type Stats = { count: number; conforming: number; fields: Map<string, Counter> };
function stats() {
  return { count: 0, conforming: 0, fields: new Map<string, Counter>() };
}
function counter() {
  return { present: 0, type_errors: 0, types: new Map<string, number>() };
}
function difference(current: number, total: number, old: number, previous: number) {
  return Math.abs(current * previous - old * total) / (total * previous);
}
function typeMap(properties: Properties, redacted?: Set<string>) {
  return Object.fromEntries(
    Object.entries(properties)
      .filter(([key]) => !redacted || visibleKey(key, redacted))
      .map(([key, value]) => [key, value === null ? 'null' : typeof value]),
  );
}
function visibleKey(key: string, redacted: Set<string>) {
  return (
    /^[a-z][a-z0-9_.-]{0,63}$/.test(key) &&
    !isSensitiveKey(key, redacted) &&
    !redactText(key).redacted
  );
}
function deprecatedEvent(project: ProjectConfiguration, name: string) {
  const metadata = project.event_metadata?.[name];
  return !!(metadata?.deprecated || metadata?.retired);
}
function observed(project: ProjectConfiguration, rows: StoredEvent[], redacted: Set<string>) {
  const events = new Map<string, Stats>();
  let observedFields = 0;
  const requiredCounts = new Map<string, number>();
  const visible = (key: string) => visibleKey(key, redacted);
  for (const row of rows) {
    if (row.name === 'visual_signal' && project.visual_rules) continue;
    const entry = events.get(row.name) ?? stats();
    entry.count++;
    events.set(row.name, entry);
    const schema = Object.hasOwn(project.events, row.name) ? project.events[row.name] : undefined;
    let valid = !!schema && !deprecatedEvent(project, row.name);
    if (!requiredCounts.has(row.name))
      requiredCounts.set(
        row.name,
        Object.entries(schema ?? {}).filter(([k, r]) => r.required && visible(k)).length,
      );
    let missing = requiredCounts.get(row.name)!;
    for (const [key, type] of Object.entries(typeMap(row.properties))) {
      if (!visible(key)) continue;
      if (!entry.fields.has(key) && ++observedFields > 10000)
        throw new HttpError('payload_too_large');
      const field = entry.fields.get(key) ?? counter();
      field.present++;
      field.types.set(type, (field.types.get(type) ?? 0) + 1);
      const rule = propertyRule(schema, key);
      if (rule?.required) missing--;
      if (key === 'traffic_type') {
        const marker = row.properties[key];
        if (!isTrafficType(marker) || (rule && !permitsProperty(marker, rule))) valid = false;
      }
      if (!rule && !Object.hasOwn(project.event_governance?.common_properties ?? {}, key))
        valid = false;
      if (rule && type !== rule.type && !(type === 'null' && rule.nullable)) {
        field.type_errors++;
        valid = false;
      }
      entry.fields.set(key, field);
    }
    if (valid && missing === 0) entry.conforming++;
  }
  return { events, visible };
}
function visualHealth(project: ProjectConfiguration, rows: StoredEvent[]) {
  const channel = project.visual_rules;
  if (!channel) return [];
  const rules = channel.versions
    .filter(
      (release) =>
        (release.version === channel.active_version && channel.rollout_percent !== 100) ||
        (release.version === channel.candidate_version && !!channel.rollout_percent),
    )
    .flatMap((release) =>
      release.rules.map((rule) => ({
        version: release.version,
        id: rule.id,
        target: rule.to,
        hits: 0,
        selector_missing: 0,
      })),
    );
  const byKey = new Map(rules.map((rule) => [JSON.stringify([rule.version, rule.id]), rule]));
  for (const event of rows) {
    if (event.source !== 'browser') continue;
    const { rule_id, rule_version, status } = event.properties;
    const rule = byKey.get(JSON.stringify([rule_version, rule_id]));
    if (!rule) continue;
    if (event.name === 'visual_signal' && status === 'selector_missing') rule.selector_missing++;
    else if (event.name === rule.target) rule.hits++;
  }
  return rules.map((rule) => ({
    ...rule,
    status: rule.selector_missing ? 'selector_missing' : rule.hits ? 'active' : 'no_hits',
  }));
}

function collection(
  rows: StoredEvent[],
  project: ProjectConfiguration,
  from: number,
  rules: VisitRules,
) {
  const views = new Set(rules.view);
  const pages = {
    views: 0,
    reported: 0,
    backfilled: 0,
    insufficient_evidence: 0,
    restricted: 0,
    missing: 0,
  };
  const sources = {
    proxy: 0,
    mmdb: 0,
    reported: 0,
    conflict: 0,
    missing_ip: 0,
    not_configured: 0,
    no_match: 0,
    resolver_error: 0,
    unmarked: 0,
  };
  let browser_events = 0,
    country = 0,
    region = 0,
    city = 0;
  for (const row of rows) {
    if (row.source !== 'browser' || row.kind !== 'event') continue;
    browser_events++;
    if (views.has(row.name)) {
      pages.views++;
      const status = row.context?.page_url_resolution;
      if (row.context?.page_url) {
        if (status === 'backfilled') pages.backfilled++;
        else pages.reported++;
      } else if (status === 'insufficient_evidence' || status === 'restricted') pages[status]++;
      else pages.missing++;
    }
    if (row.context?.country) country++;
    if (row.context?.region) region++;
    if (row.context?.city) city++;
    const code = row.context?.geo_resolution;
    if (code && Object.hasOwn(sources, code)) sources[code]++;
    else sources.unmarked++;
  }
  const attempted = browser_events - sources.reported - sources.unmarked;
  const resolved = sources.proxy + sources.mmdb;
  return {
    collection: collectionIntegrity(rows, project, rules, from),
    pages,
    geography: {
      browser_events,
      country,
      region,
      city,
      attempted,
      resolved,
      success_rate: attempted ? resolved / attempted : null,
      sources,
    },
  };
}

export function qualityReport(
  project: ProjectConfiguration,
  rows: StoredEvent[],
  previous: StoredEvent[] | null,
  rejections: IngestRejection[],
  redacted: Set<string>,
  from: number,
  pageRoles: VisitRules = pageRules(project.page_events),
) {
  const thresholds = project.event_governance?.quality;
  const alerts: {
    metric: Metrics;
    value: number;
    threshold: number;
    event?: string;
    property?: string;
  }[] = [];
  function check(metric: Metrics, value: number, event?: string, property?: string) {
    const threshold =
      thresholds?.[metric] ??
      (metric === 'country_missing_rate' || metric === 'page_url_missing_rate' ? 0.05 : undefined);
    if (threshold !== undefined && value >= threshold)
      alerts.push({ metric, value, threshold, event, property });
  }
  const { events, visible } = observed(project, rows, redacted);
  const prior = observed(project, previous ?? [], redacted).events;
  const metrics = {
    unknown_events: 0,
    unknown_properties: 0,
    type_errors: 0,
    deprecated_events: 0,
    invalid_rules: 0,
    silent_rules: 0,
    rejected_events: 0,
  };
  const details = [];
  for (const name of new Set([...events.keys(), ...prior.keys()])) {
    const now = events.get(name) ?? stats();
    const before = prior.get(name) ?? stats();
    const schema = Object.hasOwn(project.events, name) ? project.events[name] : undefined;
    const deprecated = deprecatedEvent(project, name);
    if (!schema) metrics.unknown_events += now.count;
    if (deprecated) metrics.deprecated_events += now.count;
    const volumeChange = before.count ? (now.count - before.count) / before.count : null;
    if (volumeChange !== null) check('drift_rate', Math.abs(volumeChange), name);
    const fields = [];
    const fieldNames = new Set([
      ...Object.keys(schema ?? {}).filter(visible),
      ...now.fields.keys(),
      ...before.fields.keys(),
    ]);
    for (const key of fieldNames) {
      const field = now.fields.get(key) ?? counter();
      const old = before.fields.get(key) ?? counter();
      const rule = propertyRule(schema, key);
      const registered =
        !!rule || Object.hasOwn(project.event_governance?.common_properties ?? {}, key);
      const missing_rate =
        now.count && (key !== 'traffic_type' || rule?.required)
          ? (now.count - field.present) / now.count
          : null;
      if (!registered) metrics.unknown_properties += field.present;
      metrics.type_errors += field.type_errors;
      if (missing_rate !== null && registered) check('missing_rate', missing_rate, name, key);
      let drift = 0;
      if (before.count && now.count) {
        for (const type of new Set([...field.types.keys(), ...old.types.keys()])) {
          drift = Math.max(
            drift,
            difference(
              field.types.get(type) ?? 0,
              now.count,
              old.types.get(type) ?? 0,
              before.count,
            ),
          );
        }
        drift = Math.max(drift, difference(field.present, now.count, old.present, before.count));
        check('drift_rate', drift, name, key);
      }
      fields.push({
        key,
        registered,
        missing_rate,
        types: Object.fromEntries(field.types),
        type_errors: field.type_errors,
        drift: before.count && now.count ? drift : null,
      });
    }
    details.push({
      name,
      registered: !!schema,
      deprecated,
      count: now.count,
      conforming: now.conforming,
      previous_count: previous ? before.count : null,
      volume_change: volumeChange,
      fields,
    });
  }
  const rejects = [];
  for (const row of rejections) {
    const sample = row.sample;
    if (sample?.kind !== 'event' || !row.event_name) continue;
    const name = row.event_name;
    const schema = Object.hasOwn(project.events, name) ? project.events[name] : undefined;
    const types = sample.property_types as Record<string, string> | undefined;
    const keys = Object.keys(types ?? {}).filter(visible);
    const unknown = keys.filter(
      (key) =>
        !propertyRule(schema, key) &&
        !Object.hasOwn(project.event_governance?.common_properties ?? {}, key),
    );
    const invalid = keys.filter((key) => {
      const rule = propertyRule(schema, key);
      return rule && types?.[key] !== rule.type && !(types?.[key] === 'null' && rule.nullable);
    });
    const missing = Object.entries(schema ?? {})
      .filter(([key, rule]) => types && rule.required && !Object.hasOwn(types, key) && visible(key))
      .map(([key]) => key);
    metrics.rejected_events++;
    if (!schema && name !== 'visual_signal') metrics.unknown_events++;
    metrics.unknown_properties += unknown.length;
    metrics.type_errors += invalid.length;
    rejects.push({ name, reason: row.reason, missing, unknown, invalid });
  }
  const rules = visualHealth(project, rows);
  metrics.silent_rules = rules.filter((rule) => rule.status === 'no_hits').length;
  metrics.invalid_rules = rules.filter((rule) => rule.selector_missing > 0).length;
  for (const [name, value] of Object.entries(metrics)) check(name as Metrics, value);
  const inspected = details.reduce((n, row) => n + row.count, 0);
  const conforming = details.reduce((n, row) => n + row.conforming, 0);
  const { pages, geography, collection: integrity } = collection(rows, project, from, pageRoles);
  if (geography.browser_events)
    check(
      'country_missing_rate',
      (geography.browser_events - geography.country) / geography.browser_events,
    );
  if (pages.views)
    check('page_url_missing_rate', (pages.views - pages.reported - pages.backfilled) / pages.views);
  return {
    collection: integrity,
    pages,
    geography,
    compliance: {
      inspected,
      conforming,
      score: inspected ? Math.round((10000 * conforming) / inspected) / 100 : null,
    },
    metrics,
    alerts,
    quality: details,
    rules,
    rejection_samples: rejects,
    rejection_samples_limited: rejections.length === 200,
  };
}

export { typeMap };
