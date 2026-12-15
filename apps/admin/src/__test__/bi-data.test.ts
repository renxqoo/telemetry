import { expect, it } from 'vitest';
import { availableGrains, metricValue, timeline, reportQueries } from '../bi-data.js';

it('returns per-user trends to zero in idle minutes but leaves anonymous activity undefined', () => {
  const range = { from: '2026-12-02T07:00:12.000Z', to: '2026-12-02T07:02:30.000Z' };
  const rows = [
    { bucket: '2026-12-02T07:00:00Z', event_count: 9, unique_users: 2 },
    { bucket: '2026-12-02T07:02:00Z', event_count: 4, unique_users: 0 },
  ];
  const points = timeline({ range, rows }, 'minute', 'count');
  expect(points.map((p) => p.触发次数)).toEqual([9, 0, 4]);
  expect(points[0].from).toBe(range.from);
  expect(points[2].to).toBe(range.to);
  expect(timeline({ range, rows }, 'minute', 'avg_per_user').map((p) => p.人均次数)).toEqual([
    4.5,
    0,
    null,
  ]);
  expect(metricValue(undefined, 'unique_users')).toBeNull();
});
it('keeps idle sums at zero without inventing samples or filling gaps in partial results', () => {
  const range = { from: '2026-12-02T07:00:00Z', to: '2026-12-02T10:00:00Z' };
  const rows = [{ bucket: '2026-12-02T08:00:00Z', value: -8, event_count: 2, unique_users: 1 }];
  const period = { range, rows };
  expect(timeline(period, 'hour', 'sum').map((p) => p.属性总和)).toEqual([0, -8, 0]);
  expect(timeline(period, 'hour', 'avg').map((p) => p.属性平均值)).toEqual([null, -8, null]);
  expect(timeline(period, 'hour', 'p95').map((p) => p.P95)).toEqual([null, -8, null]);
  const partial = { ...period, partial: true };
  expect(timeline(partial, 'hour', 'sum').map((p) => p.属性总和)).toEqual([null, -8, null]);
  expect(timeline(partial, 'hour', 'avg_per_user').map((p) => p.人均次数)).toEqual([null, 2, null]);
});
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
