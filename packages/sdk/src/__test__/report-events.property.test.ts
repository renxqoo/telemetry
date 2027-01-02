import { partitionTraffic } from '../analytics.js';
import { expect, it } from 'vitest';
import {
  createReportParser,
  reportSnapshot,
  uniqueReportEvents,
  reportPageMeasurements,
} from '../server.js';

const parse = createReportParser('test', [
  { source: 'browser', service: 'web' },
  { source: 'browser', service: 'shop' },
  { source: 'server', service: 'api' },
]);
function row(service: string, name: string, id: string, at: number, received = at) {
  return parse({
    environment: 'test',
    kind: 'event',
    service,
    source: service === 'api' ? 'server' : 'browser',
    id,
    name,
    occurred_at: new Date(at).toISOString(),
    received_at: new Date(received).toISOString(),
    context: {
      device_id: 'device',
      session_id: 'session',
      page_view_id: 'view',
      tab_id: 'tab',
      tab_seq: at,
    },
    properties: { element_id: 'add' },
  });
}
const period = { from: 100, to: 1000, asOf: 1100 };

it.each([99, 100, 999, 1000, 1099])(
  'property: receipt %d preserves post-window comparison evidence until occurrence attribution',
  (received) => {
    const completion = row('api', 'done', 'done', 1000, received);
    expect(
      reportSnapshot(
        [completion, row('api', 'done', 'cutoff', 900, 1100), row('api', 'done', 'old', 99, 99)],
        period,
      ),
    ).toEqual([completion]);
  },
);
it.each(['page_viewed', 'article_open'])(
  'property: %s counts distinct browser services, scopes clicks, and rejects server and unconfigured starts',
  (name) => {
    const rules = { view: [name], leave: ['close'] };
    for (const id of ['a', 'b']) {
      const web = row('web', name, 'a', 100);
      const shop = row('shop', name, id, 100);
      const rows = [
        web,
        shop,
        row('api', name, 'server', 100),
        row('web', 'element_expose', 'exp', 110),
        row('shop', 'element_click', 'click', 120),
      ];
      for (const batch of [rows, rows.toReversed()]) {
        const result = reportPageMeasurements(
          uniqueReportEvents(batch, () => null),
          rules,
        );
        expect(result.views.size).toBe(2);
        expect(result.exposures).toMatchObject([{ clicked: false }]);
        expect(result.unmatched).toHaveLength(1);
      }
    }
    expect(reportPageMeasurements([row('api', name, 'server', 100)], rules).views.size).toBe(0);
    expect(reportPageMeasurements([row('web', 'other', 'x', 100)], rules).views.size).toBe(0);
  },
);
it('property: retry aliases preserve earliest receipt, partial evidence, and conflict detection across permutations', () => {
  const original = row('api', 'paid', 'a', 100, 120);
  const retry = { ...original, id: 'b', received: 140, partial: true };
  const key = () => 'transaction';
  for (const rows of [
    [original, retry],
    [retry, original],
  ]) {
    const batch = reportSnapshot(rows, period);
    expect(uniqueReportEvents(batch, key)).toEqual([{ ...original, partial: true }]);
    expect(() => uniqueReportEvents([...batch, { ...retry, user: 'other' }], key)).toThrow(
      'Conflicting',
    );
  }
  expect(original.partial).toBe(false);
});

it.each([1100, 1101, 10000])(
  'property: a receipt at %i outside the snapshot cannot propagate a traffic marker to an unrelated key',
  (received) => {
    const event = (id: string, key: string, time: number, marked = false) => ({
      id,
      key,
      source: 'server' as const,
      service: 'api',
      kind: 'event' as const,
      name: 'order',
      occurred_at: new Date(200).toISOString(),
      received_at: new Date(time).toISOString(),
      properties: marked ? { traffic_type: 'test' } : {},
    });
    const sample = event('one', 'test-order', 250, true);
    const real = event('two', 'other-order', 260);
    const future = event('one', 'other-order', received);
    for (const rows of [
      [sample, real, future],
      [future, real, sample],
    ]) {
      expect(partitionTraffic(rows, period, (e) => e.key)).toEqual({
        included: [real],
        removed: { test: 1, automated: 0, internal: 0 },
      });
    }
  },
);

it.each(['page_viewed', 'page_segment'])(
  'property: an earlier %s only supplies deduplication evidence and never creates unanchored impressions',
  (name) => {
    const signal = row('web', 'element_expose', 'item', 101);
    for (const at of [90, 99, 100]) {
      const start = row('web', name, 'start', at);
      const range = { ...period, pageFrom: 90 };
      const rows = at < 100 ? [signal] : [start, signal];
      const result = reportPageMeasurements(rows, undefined, {
        snapshot: [start, signal],
        period: range,
      });
      expect(result.exposures).toHaveLength(at === 100 ? 1 : 0);
      expect(result.views.size).toBe(at === 100 && name === 'page_viewed' ? 1 : 0);
    }
  },
);

it.each(['0', '1', '123'])(
  'property: the parser respects resolved identities and epochs for page and channel evidence in generation %s',
  (epoch) => {
    const raw = (name: string, at: number, generation: string, login?: string) =>
      parse({
        environment: 'test',
        kind: 'event',
        source: 'browser',
        service: 'web',
        id: String(at),
        name,
        actor: 'u:canonical',
        epoch: generation,
        occurred_at: new Date(at).toISOString(),
        received_at: new Date(at).toISOString(),
        context: {
          session_id: 's',
          device_id: 'd',
          tab_id: 't',
          page_view_id: 'v',
          user_id: login,
          actor: 'u:other',
        },
        properties: { channel: 'search', element_id: 'signup' },
      });
    const start = raw('page_viewed', 105, epoch);
    const exposure = raw('element_expose', 110, epoch, 'alias');
    for (const generation of [epoch, String(Number(epoch) + 1)]) {
      const click = raw('element_click', 115, generation, 'alias');
      const report = reportPageMeasurements([click, exposure, start]);
      expect(report.exposures).toMatchObject([{ clicked: generation === epoch }]);
      expect([...report.channels.values()]).toEqual(generation === epoch ? ['search'] : []);
    }
  },
);

it.each([90, 99, 100])(
  'property: a first touch at %d survives a window shift without adding an out-of-window visit',
  (at) => {
    const first = {
      ...row('web', 'page_viewed', 'entry', at),
      actor: 'u:41',
      p: { channel: 'search' },
    };
    const login = { ...row('web', 'account_login', 'login', 110), actor: 'u:41', user: '41' };
    const next = {
      ...row('web', 'page_viewed', 'next', 120),
      actor: 'u:41',
      user: '41',
      view: 'next',
      p: { channel: 'internal' },
    };
    for (const current of [[login], [login, next]]) {
      const batch = at < 100 ? current : [first, ...current];
      const facts = reportPageMeasurements(batch, undefined, {
        snapshot: [...current, first],
        period: { ...period, pageFrom: 90 },
      });
      expect(facts.views.size).toBe(batch.length - 1);
      expect(facts.channels.get(login.session!)).toBe('search');
    }
  },
);
