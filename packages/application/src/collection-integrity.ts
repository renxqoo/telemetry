import type { StoredEvent } from '../../protocol/src/types.js';
import type { VisitRules } from '../../protocol/src/page.js';
import { excludedTraffic } from '../../protocol/src/traffic.js';
import type { ProjectConfiguration } from './config.js';
import { definitions, type Definitions } from './definitions.js';
import { group, reconstruct, isVisitStart, durationEvidence } from './visits.js';

function evidence(rows: StoredEvent[], project: ProjectConfiguration, from: number) {
  const counts = {
    events: rows.length,
    automated: 0,
    test: 0,
    internal: 0,
    included: 0,
    account: 0,
    device: 0,
    session: 0,
    no_identity: 0,
    browser_events: 0,
    device_missing: 0,
    device_unknown: 0,
    sampled: 0,
    truncated: 0,
    before_window: 0,
    late_60s: 0,
    late_1h: 0,
    time_missing: 0,
    clock_ahead_60s: 0,
  };
  const delays: number[] = [];
  for (const event of rows) {
    const reason = excludedTraffic(event, project.traffic_exclusions?.[event.environment]);
    counts[reason ?? 'included']++;
    const ctx = event.context;
    if (ctx?.user_id) counts.account++;
    else if (ctx?.device_id) counts.device++;
    else if (ctx?.session_id) counts.session++;
    else counts.no_identity++;
    if (event.source === 'browser') {
      counts.browser_events++;
      if (!ctx?.device_type) counts.device_missing++;
      else if (ctx.device_type === 'unknown') counts.device_unknown++;
    }
    if ((event.sample_rate ?? 1) < 1) counts.sampled++;
    if (event.truncated) counts.truncated++;
    const occurred = Date.parse(event.occurred_at);
    const delta = Date.parse(event.received_at) - occurred;
    if (!Number.isFinite(delta)) {
      counts.time_missing++;
      continue;
    }
    if (occurred < from) counts.before_window++;
    if (delta > 60000) counts.late_60s++;
    if (delta > 3600000) counts.late_1h++;
    if (delta < -60000) counts.clock_ahead_60s++;
    if (delta >= 0) delays.push(delta);
  }
  delays.sort((a, b) => a - b);
  return {
    ...counts,
    lag_samples: delays.length,
    p50_lag_ms: delays[Math.ceil(delays.length * 0.5) - 1] ?? null,
    p95_lag_ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
    max_lag_ms: delays.at(-1) ?? null,
  };
}

export function collectionIntegrity(
  rows: StoredEvent[],
  project: ProjectConfiguration,
  rules: VisitRules,
  from: number,
) {
  const directories = new Map<string, Definitions>();
  const events = rows.filter((e) => e.kind === 'event');
  const versions = group(events, (e) =>
    JSON.stringify([e.environment, e.service, e.source, e.release]),
  );
  const releases = Array.from(versions.values(), (items) => {
    const { service, source, release, environment } = items[0]!;
    const timing = {
      views: 0,
      complete: 0,
      lower_bound: 0,
      missing: 0,
      interrupted: 0,
      conflict: 0,
      orphan_leaves: 0,
    };
    if (source === 'browser') {
      const defs = directories.get(environment) ?? definitions(project, environment);
      directories.set(environment, defs);
      const facts = items
        .filter((e) => isVisitStart(e, rules) || durationEvidence(e, rules))
        .map((e) => ({
          ...e,
          actor: e.context?.user_id ? 'u:' + e.context.user_id : null,
          epoch: null,
        }));
      const result = reconstruct(facts, rules, defs, -Infinity, Infinity, Infinity);
      timing.orphan_leaves = result.orphan.length;
      for (const v of result.visits) {
        if (v.continuation) continue;
        timing.views++;
        timing[v.status === 'unknown' ? 'missing' : v.status]++;
      }
    }
    return { service, source, release, ...evidence(items, project, from), ...timing };
  }).sort(
    (a, b) =>
      b.events - a.events ||
      a.service.localeCompare(b.service) ||
      a.release.localeCompare(b.release) ||
      a.source.localeCompare(b.source),
  );
  return { ...evidence(events, project, from), releases };
}
