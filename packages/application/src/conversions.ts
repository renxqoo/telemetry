import type { OperationalFact as Fact, ProductAccess } from '../../storage-contract/src/index.js';
import { group, subject, type Visit } from './visits.js';

import { businessKey, money, ratio, type Goal } from './revenue.js';
export function conversions(
  goal: Goal,
  facts: Fact[],
  visits: Visit[],
  watermark: number | null,
  access: ProductAccess,
  anchors: Map<string, number>,
  service?: string,
) {
  const enabled =
    !!goal.service &&
    access.allowedServices.includes(goal.service) &&
    (!service || service === goal.service);
  const summary = {
    key: goal.key,
    label: goal.label,
    owner: goal.owner,
    window_seconds: goal.window_seconds,
  };
  type Confirmation = { service: string; event: string; at: string; duration_ms: number };
  const repeated = new Map<Visit, number>();
  const confirmations = new Map<Visit, Map<number, Confirmation>>();
  const outcomes = new Map<Visit, string[]>();
  if (!enabled) return { summary: { ...summary, available: false }, outcomes };
  const windowMs = goal.window_seconds * 1000;
  const mature = new Set(
    Array.from(anchors)
      .filter(([, at]) => watermark !== null && at + windowMs <= watermark)
      .map(([session]) => session),
  );
  const attempts = visits.flatMap((visit) =>
    visit.related
      .filter(
        (f) =>
          f.kind === 'event' &&
          f.name === goal.entry &&
          Date.parse(f.occurred_at) <= anchors.get(visit.session!)! + windowMs,
      )
      .map((f) => ({ f, visit })),
  );
  attempts.sort((a, b) => a.f.occurred_at.localeCompare(b.f.occurred_at));
  const active = new Set(attempts.flatMap(({ f }) => (f.actor?.startsWith('u:') ? [f.actor] : [])));
  const withoutKey = attempts.filter(({ f }) => !businessKey(f, goal.join_property));
  for (const { visit } of withoutKey) outcomes.set(visit, ['missing_key']);
  const keys = group(attempts, (item) => businessKey(item.f, goal.join_property));
  const eligible = facts.filter(
    (f) =>
      f.service === goal.service &&
      f.kind === 'event' &&
      f.source === 'server' &&
      [goal.success, goal.failure, goal.refund].includes(f.name),
  );
  const results = group(eligible, (f) => businessKey(f, goal.join_property));
  const payments: Fact[] = [];
  const latencies: number[] = [];
  let succeeded = 0,
    failed = 0,
    missing = 0,
    pending = 0,
    conflicts = 0,
    duplicates = 0;
  const sessions = new Set<string>(),
    won = new Set<string>();
  for (const [key, entries] of keys) {
    const { f, visit } = entries[0]!;
    const deadline = anchors.get(visit.session!)! + windowMs;
    const matched = (results.get(key) ?? []).filter(
      (result) => result.occurred_at >= f.occurred_at && Date.parse(result.occurred_at) <= deadline,
    );
    const successes = matched.filter((r) => r.name === goal.success);
    const first = successes[0];
    const ambiguous =
      !visit.subject ||
      entries.some(
        (a) =>
          a.visit.subject !== visit.subject ||
          a.visit.session !== visit.session ||
          a.visit.status === 'conflict',
      ) ||
      matched.some((r) => subject(r) !== visit.subject) ||
      successes.some((r) =>
        [goal.amount_property, goal.currency_property].some(
          (k) => k && r.properties[k] !== first?.properties[k],
        ),
      );
    let outcome: string;
    if (ambiguous) {
      conflicts++;
      outcome = 'conflict';
    } else {
      for (const extra of entries.slice(1))
        repeated.set(extra.visit, (repeated.get(extra.visit) ?? 0) + 1);
      if (visit.session) sessions.add(visit.session);
      if (first) {
        if (visit.session) won.add(visit.session);
        succeeded++;
        duplicates += successes.length - 1;
        payments.push(first);
        outcome = 'success';
        latencies.push(Date.parse(first.occurred_at) - Date.parse(f.occurred_at));
        for (const r of matched) if (r.name === goal.refund) payments.push(r);
      } else if (matched.some((r) => r.name === goal.failure)) {
        failed++;
        outcome = 'failure';
      } else if (watermark === null || deadline > watermark) {
        pending++;
        outcome = 'pending';
      } else {
        missing++;
        outcome = 'unobserved';
      }
    }
    const list = outcomes.get(visit) ?? [];
    const confirmation =
      outcome === 'success'
        ? first
        : outcome === 'failure'
          ? matched.find((r) => r.name === goal.failure)
          : undefined;
    if (confirmation) {
      const evidence = confirmations.get(visit) ?? new Map<number, Confirmation>();
      evidence.set(list.length, {
        service: confirmation.service,
        event: confirmation.name,
        at: confirmation.occurred_at,
        duration_ms: Date.parse(confirmation.occurred_at) - Date.parse(f.occurred_at),
      });
      confirmations.set(visit, evidence);
    }
    list.push(outcome);
    outcomes.set(visit, list);
  }
  const ledger = money(goal, payments, active);
  return {
    summary: {
      ...summary,
      available: true,
      attempts: attempts.length,
      missing_key: withoutKey.length,
      unique_keys: keys.size,
      succeeded,
      failed,
      pending,
      missing,
      conflicts,
      duplicates: duplicates + (ledger?.duplicates ?? 0),
      mean_success_ms: ratio(
        latencies.reduce((a, b) => a + b, 0),
        succeeded,
      ),
      submitted_sessions: sessions.size,
      successful_sessions: won.size,
      success_rate: ratio(succeeded, succeeded + failed + missing),
      mature_sessions: mature.size,
      overall_rate: ratio([...won].filter((id) => mature.has(id)).length, mature.size),
      money: ledger,
    },
    outcomes,
    confirmations,
    repeated,
    won,
    sessions,
  };
}
