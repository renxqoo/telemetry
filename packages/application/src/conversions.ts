import type { OperationalFact as Fact, ProductAccess } from '../../storage-contract/src/index.js';
import type { Definitions } from './definitions.js';
import { group, subject, type Visit } from './visits.js';

type Goal = Definitions['goals'][number];
export function ratio(n: number, d: number) {
  return d ? n / d : null;
}
export function businessKey(f: Fact, property: string) {
  const value = f.properties[property];
  return typeof value === 'string' &&
    value.trim() &&
    value.length <= 128 &&
    !/^(?:\[redacted\]|\*+)$/i.test(value)
    ? value
    : null;
}
function perUnit(minor: bigint, count: number) {
  if (!count) return null;
  const divisor = BigInt(count);
  const cents = (minor * 100n + divisor / 2n) / divisor;
  return String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0');
}
function money(goal: Goal, records: Fact[], active: Set<string>) {
  if (!goal.currency_property || !goal.amount_property) return;
  const totals = new Map<
    string,
    {
      gross: bigint;
      refunds: bigint;
      orders: number;
      accountGross: bigint;
      payers: Map<string, number>;
    }
  >();
  let invalid = 0;
  for (const f of records) {
    const amount = f.properties[goal.amount_property],
      currency = f.properties[goal.currency_property];
    if (
      typeof amount !== 'number' ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      typeof currency !== 'string' ||
      !/^[A-Z]{3}$/.test(currency)
    ) {
      invalid++;
      continue;
    }
    const balance = totals.get(currency) ?? {
      gross: 0n,
      refunds: 0n,
      orders: 0,
      accountGross: 0n,
      payers: new Map<string, number>(),
    };
    if (f.name === goal.refund) balance.refunds += BigInt(amount);
    else {
      balance.gross += BigInt(amount);
      balance.orders++;
      if (f.actor && active.has(f.actor) && amount > 0) {
        balance.accountGross += BigInt(amount);
        balance.payers.set(f.actor, (balance.payers.get(f.actor) ?? 0) + 1);
      }
    }
    totals.set(currency, balance);
  }
  return {
    invalid,
    by_currency: Array.from(totals, ([currency, b]) => ({
      currency,
      orders: b.orders,
      average_order_minor: perUnit(b.gross, b.orders),
      active_accounts: active.size,
      paying_accounts: b.payers.size,
      active_gross_minor: String(b.accountGross),
      arpu_minor: perUnit(b.accountGross, active.size),
      arppu_minor: perUnit(b.accountGross, b.payers.size),
      repeat_rate: ratio([...b.payers.values()].filter((n) => n > 1).length, b.payers.size),
      gross_minor: String(b.gross),
      refund_minor: String(b.refunds),
      net_minor: String(b.gross - b.refunds),
    })),
  };
}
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
  const active = new Set(attempts.flatMap(({ f }) => (f.actor?.startsWith('u:') ? [f.actor] : [])));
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
  const refunds = new Set<string>();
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
      if (visit.session) sessions.add(visit.session);
      if (first) {
        if (visit.session) won.add(visit.session);
        succeeded++;
        duplicates += successes.length - 1;
        payments.push(first);
        outcome = 'success';
        if (goal.refund_key)
          for (const r of matched) {
            if (r.name !== goal.refund || r.occurred_at < first.occurred_at) continue;
            const ref = businessKey(r, goal.refund_key);
            if (
              !ref ||
              (goal.currency_property &&
                first.properties[goal.currency_property] !== r.properties[goal.currency_property])
            ) {
              conflicts++;
              continue;
            }
            if (refunds.has(ref)) {
              duplicates++;
              continue;
            }
            refunds.add(ref);
            payments.push(r);
          }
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
    list.push(outcome);
    outcomes.set(visit, list);
  }
  return {
    summary: {
      ...summary,
      available: true,
      attempts: attempts.length,
      missing_key: attempts.filter((a) => !businessKey(a.f, goal.join_property)).length,
      unique_keys: keys.size,
      succeeded,
      failed,
      pending,
      missing,
      conflicts,
      duplicates,
      submitted_sessions: sessions.size,
      successful_sessions: won.size,
      success_rate: ratio(succeeded, succeeded + failed + missing),
      mature_sessions: mature.size,
      overall_rate: ratio([...won].filter((id) => mature.has(id)).length, mature.size),
      money: money(goal, payments, active),
    },
    outcomes,
    won,
    sessions,
  };
}
