import { expect, it } from 'vitest';
import { createReportParser, reportPageMeasurements, type ReportEvent } from '../server.js';

const parse = createReportParser('test', [{ source: 'browser', service: 'web' }]);
function row(name: string, at: number) {
  return parse({
    id: name + at,
    service: 'web',
    source: 'browser',
    environment: 'test',
    kind: 'event',
    occurred_at: new Date(at).toISOString(),
    received_at: new Date(at).toISOString(),
    name,
    properties: { element_id: 'open' },
    context: {
      device_id: 'd',
      session_id: 's',
      tab_id: 't',
      page_view_id: 'v',
    },
  });
}

const view = row('page_viewed', 100);
const exposure = row('element_expose', 120);
const click = row('element_click', 130);

it.each(['0', '1', '20'])(
  'property: verified account survives login inside epoch %s without joining unrelated identities',
  (epoch) => {
    const start = { ...view, actor: 'u:41', epoch };
    const exposed = { ...exposure, actor: 'u:41', user: '41', epoch };
    for (const rows of [
      [start, exposed],
      [exposed, start],
    ]) {
      expect(reportPageMeasurements(rows).exposures).toHaveLength(1);
      const other = { ...exposed, actor: 'u:42', user: undefined };
      expect(reportPageMeasurements([other, start]).exposures).toHaveLength(0);
    }
  },
);

it.each(['0', '1', '20'])(
  'property: successive device epochs after %s do not share anonymous impressions or clicks',
  (epoch) => {
    const start = { ...view, actor: 'd:d', epoch };
    const next = { actor: 'd:d', epoch: String(Number(epoch) + 1) };
    expect(reportPageMeasurements([start, { ...exposure, ...next }]).exposures).toHaveLength(0);
    expect(
      reportPageMeasurements([start, { ...exposure, actor: 'd:d', epoch }, { ...click, ...next }])
        .exposures,
    ).toMatchObject([{ clicked: false }]);
  },
);

it.each(['page_viewed', 'page_leave', 'page_checkpoint'])(
  'property: post-window %s conflicts veto in-window engagement within the comparison horizon only',
  (name) => {
    const period = { from: 100, to: 200, asOf: 400, pageFrom: 0, pageTo: 300 };
    const rows = [view, exposure, click];
    function result(extra: ReportEvent) {
      return reportPageMeasurements(rows, undefined, { period, snapshot: [extra, ...rows] });
    }
    for (const at of [200, 210, 299]) {
      const conflict = result({ ...row(name, at), p: { duration_ms: at } });
      expect(conflict.views.size).toBe(1);
      expect(conflict.exposures).toHaveLength(0);
      expect(result(row('element_expose', at)).exposures).toHaveLength(1);
    }
    for (const at of [300, 310]) {
      expect(result(row(name, at)).exposures).toMatchObject([{ clicked: true }]);
    }
  },
);

it('property: late activity can resolve a visit without inflating in-window metrics', () => {
  const period = { from: 100, to: 130, asOf: 400, pageTo: 300 };
  for (const at of [130, 140, 240]) {
    const extra = { ...row('element_expose', at), p: { element_id: 'next' } };
    const snapshot = [
      view,
      exposure,
      click,
      extra,
      { ...row('page_leave', 280), p: { duration_ms: 150 } },
    ];
    const result = reportPageMeasurements([view, exposure], undefined, { period, snapshot });
    expect(result.exposures).toMatchObject([{ clicked: false }]);
  }
});

it('property: a declared route conflict preserves the view but cannot count interactions', () => {
  const conflict = { ...view, pageConflict: true };
  for (const rows of [
    [conflict, exposure, click],
    [exposure, click, conflict],
  ]) {
    const result = reportPageMeasurements(rows);
    expect(result.views.size).toBe(1);
    expect(result.exposures).toHaveLength(0);
  }
});

it.each([99, 100, 101])(
  'property: unsequenced checkpoint and terminal in the same millisecond settle identically regardless of arrival order at %i ms',
  (duration) => {
    const checkpoint = { ...row('page_checkpoint', 210), p: { duration_ms: 100 } };
    const lower = { ...row('page_checkpoint', 210), id: 'earlier', p: { duration_ms: 90 } };
    const leave = { ...row('page_leave', 210), p: { duration_ms: duration } };
    for (const pair of [
      [lower, checkpoint, leave],
      [checkpoint, lower, leave],
      [leave, checkpoint, lower],
    ]) {
      const result = reportPageMeasurements([view, exposure, click, ...pair]);
      expect(result.exposures).toHaveLength(duration < 100 ? 0 : 1);
    }
  },
);
