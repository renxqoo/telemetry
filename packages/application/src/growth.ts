import type { OperationalFact as Fact } from '../../storage-contract/src/index.js';
import type { Definitions } from './definitions.js';
import { isAction, group, subject } from './visits.js';
import { ratio, businessKey } from './conversions.js';

function activePeriods(accounts: Fact[], timeZone: string, from: number, to: number) {
  const calendar = new Intl.DateTimeFormat('en-US', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const dayMs = 86400000;
  function dayIndex(time: number) {
    const [month, day, year] = calendar.format(time).split('/').map(Number);
    return Date.UTC(year!, month! - 1, day!) / dayMs;
  }
  const before = dayIndex(from - 1);
  const last = dayIndex(to - 1);
  const date = new Date(last * dayMs);
  const latest = new Map<string, number>();
  for (const f of accounts) latest.set(f.actor!, dayIndex(Date.parse(f.occurred_at)));
  function unique(start: number) {
    if (start <= before) return null;
    let total = 0;
    for (const day of latest.values()) if (day >= start) total++;
    return total;
  }
  const daily = unique(last);
  const rolling30 = unique(last - 29);
  return {
    time_zone: timeZone,
    day: date.toISOString().slice(0, 10),
    daily,
    week_to_date: unique(last - ((date.getUTCDay() + 6) % 7)),
    month_to_date: unique(last - date.getUTCDate() + 1),
    rolling_7: unique(last - 6),
    rolling_30: rolling30,
    stickiness: daily === null || rolling30 === null ? null : ratio(daily, rolling30),
  };
}
export function growth(
  facts: Fact[],
  d: Definitions,
  inWindow: (f: Fact) => boolean,
  watermark: number | null,
  allowed: string[],
  from: number,
  to: number,
  service?: string,
) {
  const accounts = facts.filter((f) => f.kind === 'event' && f.actor?.startsWith('u:'));
  const active: Fact[] = [];
  const activated = new Set<string>(),
    registered = new Set<string>();
  for (const f of accounts) {
    if (!inWindow(f)) continue;
    if (isAction(f, d)) active.push(f);
    if (f.source !== 'server') continue;
    if (d.actions[f.name] === 'activation') activated.add(f.actor!);
    if (d.actions[f.name] === 'registration') registered.add(f.actor!);
  }
  const activation = d.goals
    .filter(
      (g) =>
        g.registration &&
        g.service &&
        allowed.includes(g.service) &&
        (!service || service === g.service),
    )
    .map((g) => {
      const eligible = accounts.filter(
        (f) =>
          f.service === g.service &&
          f.source === 'server' &&
          [g.registration, g.entry, g.success].includes(f.name),
      );
      let total = 0,
        mature = 0,
        arrivals = 0,
        succeeded = 0,
        missing = 0;
      for (const list of group(eligible, subject).values()) {
        const registration = list.find((f) => f.name === g.registration && inWindow(f));
        if (!registration) continue;
        total++;
        const end = Date.parse(registration.occurred_at) + g.window_seconds * 1000;
        if (watermark === null || end > watermark) continue;
        mature++;
        const keys = new Set<string>();
        let reached = false,
          won = false;
        for (const f of list) {
          if (f.occurred_at < registration.occurred_at || Date.parse(f.occurred_at) >= end)
            continue;
          const key = businessKey(f, g.join_property);
          if (f.name === g.entry) {
            reached = true;
            if (key) keys.add(key);
            else missing++;
          }
          if (f.name === g.success && key && keys.has(key)) won = true;
        }
        if (reached) arrivals++;
        if (won) succeeded++;
      }
      return {
        key: g.key,
        label: g.label,
        registered: total,
        mature,
        pending: total - mature,
        arrivals,
        succeeded,
        missing_key: missing,
        arrival_rate: ratio(arrivals, mature),
        success_rate: ratio(succeeded, mature),
      };
    });
  return {
    active_accounts: new Set(active.map((f) => f.actor)).size,
    periods: activePeriods(active, d.time_zone, from, to),
    registered_accounts: registered.size,
    activated_accounts: activated.size,
    activation,
  };
}
