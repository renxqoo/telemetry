import type { StoredEvent } from '../../protocol/src/types.js';
import type { ProjectConfiguration } from './config.js';
import { definitions } from './definitions.js';
import { group, reconstruct } from './visits.js';

export function collectionIntegrity(rows: StoredEvent[], project: ProjectConfiguration) {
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
      const defs = definitions(project, environment);
      const facts = items
        .filter(
          (e) =>
            defs.rules.view.includes(e.name) ||
            defs.rules.leave.includes(e.name) ||
            e.name === 'page_checkpoint' ||
            e.name === 'page_segment',
        )
        .map((e) => ({
          ...e,
          actor: e.context?.user_id ? 'u:' + e.context.user_id : null,
          epoch: null,
        }));
      const result = reconstruct(facts, defs.rules, defs, -Infinity, Infinity, Infinity);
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
