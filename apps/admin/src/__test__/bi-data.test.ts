import { arb, samples, forAll } from '../../../../tests/support/property.js';
import { expect, it } from 'vitest';
import { availableGrains, metricValue, timeline, reportQueries } from '../bi-data.js';

it.each([9, ...samples(7022, 8, arb.int(2, 60))])(
  'returns per-user trends to zero in idle minutes but leaves anonymous activity undefined (%i)',
  (events) => {
    const range = { from: '2026-12-02T07:00:12.000Z', to: '2026-12-02T07:02:30.000Z' };
    const rows = [
      { bucket: '2026-12-02T07:00:00Z', event_count: events, unique_users: 2 },
      { bucket: '2026-12-02T07:02:00Z', event_count: 4, unique_users: 0 },
    ];
    const points = timeline({ range, rows }, 'minute', 'count');
    expect(points.map((p) => p.触发次数)).toEqual([events, 0, 4]);
    expect(points[0].from).toBe(range.from);
    expect(points[2].to).toBe(range.to);
    expect(timeline({ range, rows }, 'minute', 'avg_per_user').map((p) => p.人均次数)).toEqual([
      events / 2,
      0,
      null,
    ]);
    expect(metricValue(undefined, 'unique_users')).toBeNull();
  },
);
it.each([-8, ...samples(7023, 8, arb.int(-200, 200))])(
  'keeps idle sums at zero without inventing samples or filling gaps in partial results (%i)',
  (amount) => {
    const range = { from: '2026-12-02T07:00:00Z', to: '2026-12-02T10:00:00Z' };
    const rows = [
      { bucket: '2026-12-02T08:00:00Z', value: amount, event_count: 2, unique_users: 1 },
    ];
    const period = { range, rows };
    expect(timeline(period, 'hour', 'sum').map((p) => p.属性总和)).toEqual([0, amount, 0]);
    expect(timeline(period, 'hour', 'avg').map((p) => p.属性平均值)).toEqual([null, amount, null]);
    expect(timeline(period, 'hour', 'p95').map((p) => p.P95)).toEqual([null, amount, null]);
    const partial = { ...period, partial: true };
    expect(timeline(partial, 'hour', 'sum').map((p) => p.属性总和)).toEqual([null, amount, null]);
    expect(timeline(partial, 'hour', 'avg_per_user').map((p) => p.人均次数)).toEqual([
      null,
      2,
      null,
    ]);
  },
);
it('keeps the first and last partial minutes inside the query row budget', () => {
  const from = '2026-12-02T07:00:30Z';
  expect(availableGrains({ from, to: '2026-12-02T10:19:30Z' })).toContain('minute');
  expect(availableGrains({ from, to: '2026-12-02T10:20:30Z' })).toEqual(['hour', 'day']);
});

it('keeps the local audience and calendar comparison for both trend and full-window queries', () => {
  const range = { from: '2025-03-31T16:00:00Z', to: '2025-04-30T16:00:00Z' };
  const query = { ...range, granularity: 'day', group_by: ['service'], compare: 'previous_month' };
  const { detail, summary, grouped } = reportQueries(query, range, { environment: 'test' });
  expect(detail).not.toHaveProperty('group_by');
  expect(detail.time_zone).toBeTruthy();
  expect(summary).toMatchObject({ time_zone: detail.time_zone, compare: 'previous_month' });
  expect(grouped).toMatchObject({ time_zone: detail.time_zone, group_by: ['service'] });
  expect(grouped).not.toHaveProperty('granularity');
  expect(summary.group_by).toBeUndefined();
  expect(reportQueries({ ...query, compare: '', tag: 'active' }, range, {}).summary.time_zone).toBe(
    detail.time_zone,
  );
  expect(reportQueries({ ...query, compare: '' }, range, {}).summary.time_zone).toBeUndefined();
});

it('missing samples stay distinct from idle counts across clipping, partial periods and input permutations', () => {
  forAll(
    (rng) => ({
      step: rng.pick([60000, 3600000]),
      width: rng.int(3, 48),
      partial: rng.bool(),
      left: rng.int(0, 59999),
      right: rng.int(0, 59999),
    }),
    ({ step, width, partial, left, right }, rng) => {
      const base = new Date(2026, 1, 2).getTime();
      const iso = (n: number) => new Date(n).toISOString();
      const range = { from: iso(base + left), to: iso(base + step * width - right) };
      const counts = Array.from({ length: width }, () => rng.int(0, 10));
      const rows = rng.shuffle(
        counts.flatMap((n, i) =>
          n
            ? [{ bucket: iso(base + i * step), event_count: n, unique_users: n % 3, value: -n }]
            : [],
        ),
      );
      const period = { range, rows, partial };
      const grain = step === 60000 ? 'minute' : 'hour';
      const result = timeline(period, grain, 'count');
      expect(result.map((p) => p.触发次数)).toEqual(
        counts.map((n) => (n === 0 && partial ? null : n)),
      );
      expect(timeline(period, grain, 'avg').map((p) => p.属性平均值)).toEqual(
        counts.map((n) => (n ? -n : null)),
      );
      expect(timeline(period, grain, 'avg_per_user').map((p) => p.人均次数)).toEqual(
        counts.map((n) => (!n && !partial ? 0 : n % 3 ? n / (n % 3) : null)),
      );
      expect(result[0]!.from).toBe(range.from);
      expect(result.at(-1)!.to).toBe(range.to);
      expect(result.slice(1).map((p) => p.from)).toEqual(result.slice(0, -1).map((p) => p.to));
    },
  );
});
