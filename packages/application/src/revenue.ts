import type { OperationalFact as Fact } from '../../storage-contract/src/index.js';
import type { Definitions } from './definitions.js';
import { group } from './visits.js';
export type Goal = Definitions['goals'][number];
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
export function perUnit(minor: bigint, count: number) {
  if (!count) return null;
  const divisor = BigInt(count);
  const cents = ((minor < 0n ? -minor : minor) * 100n + divisor / 2n) / divisor;
  return (
    (minor < 0n && cents ? '-' : '') +
    String(cents / 100n) +
    '.' +
    String(cents % 100n).padStart(2, '0')
  );
}
export function money(
  goal: Goal,
  records: Fact[],
  active: Set<string>,
  basis: 'orders' | 'confirmation' = 'orders',
) {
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
  const paid = records.filter((f) => f.name === goal.success);
  const returns = records.filter((f) => f.name === goal.refund);
  const orders = group(paid, (f) => businessKey(f, goal.join_property));
  const refunds = group(returns, (f) => businessKey(f, goal.refund_key!));
  let invalid = paid.length - [...orders.values()].reduce((n, r) => n + r.length, 0);
  let refund_conflicts = returns.length - [...refunds.values()].reduce((n, r) => n + r.length, 0);
  const missingRefundKey = refund_conflicts > 0;
  let duplicates = 0;
  const payments = new Map<string, Fact>();
  const uncertain = new Set<string>();
  const selected: Fact[] = [];
  function inconsistent(rows: Fact[]) {
    const first = rows[0]!;
    return rows.some(
      (r) =>
        r.actor !== first.actor ||
        [goal.amount_property!, goal.currency_property!, goal.join_property].some(
          (k) => r.properties[k] !== first.properties[k],
        ),
    );
  }
  for (const [key, list] of orders) {
    if (inconsistent(list)) {
      invalid++;
      continue;
    }
    payments.set(key, list[0]!);
    duplicates += list.length - 1;
    selected.push(list[0]!);
  }
  let outsideOrders = 0;
  const refunded = new Map<Fact, bigint>();
  for (const list of refunds.values()) {
    const first = list[0]!;
    const order = payments.get(businessKey(first, goal.join_property) ?? '');
    const value = first.properties[goal.amount_property];
    if (
      (!order && (basis === 'orders' || !businessKey(first, goal.join_property))) ||
      inconsistent(list) ||
      (order &&
        (order.actor !== first.actor ||
          first.occurred_at < order.occurred_at ||
          order.properties[goal.currency_property] !== first.properties[goal.currency_property])) ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      refund_conflicts++;
      for (const r of list) {
        const sale = payments.get(businessKey(r, goal.join_property) ?? '');
        if (sale) uncertain.add(String(sale.properties[goal.currency_property]));
      }
      continue;
    }
    if (!order) {
      outsideOrders++;
      duplicates += list.length - 1;
      selected.push(first);
      continue;
    }
    const cumulative = (refunded.get(order) ?? 0n) + BigInt(value);
    const gross = order.properties[goal.amount_property];
    if (typeof gross !== 'number' || !Number.isSafeInteger(gross) || cumulative > BigInt(gross)) {
      refund_conflicts++;
      uncertain.add(String(order.properties[goal.currency_property]));
      continue;
    }
    refunded.set(order, cumulative);
    selected.push(first);
    duplicates += list.length - 1;
  }
  for (const f of selected) {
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
    unmatched_refunds: outsideOrders,
    invalid,
    refund_conflicts,
    duplicates,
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
      net_minor:
        invalid ||
        (basis === 'confirmation' && refund_conflicts) ||
        uncertain.has(currency) ||
        missingRefundKey
          ? null
          : String(b.gross - b.refunds),
    })),
  };
}
