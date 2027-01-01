import type { StoredEvent } from '../../protocol/src/types.js';
import type { VisitRules } from '../../protocol/src/page.js';
import type { ProjectConfiguration } from './config.js';
import { definitions, type Definitions } from './definitions.js';
import { group, reconstruct, isVisitStart, durationEvidence } from './visits.js';

export function collectionIntegrity(
  rows: StoredEvent[],
  project: ProjectConfiguration,
  rules: VisitRules,
) {
  const directories = new Map<string, Definitions>();
  const events = rows.filter((e) => e.kind === 'event');
  const versions = group(events, (e) =>
    JSON.stringify([e.environment, e.service, e.source, e.release]),
  );
  const releases = Array.from(versions.values(), (items) => {
    const { service, source, release, environment } = items[0]!;
    const automated = items.filter(
      (e) => source === 'browser' && e.context?.device_type === 'bot',
    ).length;
    let max_lag_ms: number | null = null;
    for (const row of items) {
      const lag = Date.parse(row.received_at) - Date.parse(row.occurred_at);
      if (Number.isFinite(lag)) max_lag_ms = Math.max(max_lag_ms ?? 0, lag);
    }
    const timing = {
      views: 0,
      complete: 0,
      lower_bound: 0,
      missing: 0,
      interrupted: 0,
      conflict: 0,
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
      for (const v of result.visits) {
        if (v.continuation) continue;
        timing.views++;
        timing[v.status === 'unknown' ? 'missing' : v.status]++;
      }
    }
    return { service, source, release, events: items.length, automated, max_lag_ms, ...timing };
  }).sort(
    (a, b) =>
      b.events - a.events ||
      a.service.localeCompare(b.service) ||
      a.release.localeCompare(b.release),
  );
  return { automated: releases.reduce((sum, r) => sum + r.automated, 0), releases };
}
