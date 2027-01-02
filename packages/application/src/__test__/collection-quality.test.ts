import { validCatalog } from '../event-catalog.js';
import { expect, it } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { arb, forAll } from '../../../../tests/support/property.js';
import type { StoredEvent } from '../../../protocol/src/types.js';
import { candidateProject } from '../event-governance.js';
import { definitionHistory } from '../definitions.js';
import { qualityReport } from '../event-quality.js';

function visit(context: StoredEvent['context'], name = 'arrived'): StoredEvent {
  return {
    id: 'a',
    kind: 'event',
    name,
    source: 'browser',
    context,
    properties: {},
    project_id: 'p',
    environment: 'test',
    service: 'web',
    release: 'unknown',
    build_id: 'unknown',
    policy_version: '1',
    occurred_at: '',
    received_at: '',
    retain_until: '',
    clock_skew_ms: 0,
  };
}
function inspect(rows: StoredEvent[], threshold?: number) {
  const project = createTestConfiguration().configuration.projects[0]!;
  project.page_events = { view: ['arrived'], leave: ['left'] };
  if (threshold !== undefined)
    project.event_governance = {
      quality: { page_url_missing_rate: threshold, country_missing_rate: threshold },
    };
  return qualityReport(project, rows, [], [], new Set(), 0);
}
it('coverage alerts exclude server traffic, non-view URLs and empty windows', () => {
  expect(inspect([{ ...visit({}), source: 'server' }]).alerts).toEqual([]);
  const report = inspect([
    visit({ country: 'GB' }, 'left'),
    visit({ geo_resolution: 'not_configured' }),
    visit({ page_url_resolution: 'insufficient_evidence' }),
    visit({ page_url_resolution: 'restricted' }),
    visit({ page_url: 'https://example.org/', page_url_resolution: 'backfilled' }),
  ]);
  expect(report.pages).toMatchObject({
    views: 4,
    backfilled: 1,
    reported: 0,
    insufficient_evidence: 1,
    restricted: 1,
    missing: 1,
  });
  expect(report.alerts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ metric: 'country_missing_rate', value: 4 / 5 }),
      expect.objectContaining({ metric: 'page_url_missing_rate', value: 3 / 4 }),
    ]),
  );
});

it('uses the default coverage thresholds independently, including equality at one in twenty', () => {
  for (const total of [19, 20, 21]) {
    for (const absent of ['country', 'page_url'] as const) {
      const events = Array.from({ length: total }, (_, i) =>
        visit({
          ...(i || absent !== 'country' ? { country: 'US' } : {}),
          ...(i || absent !== 'page_url' ? { page_url: 'https://example.org/' } : {}),
        }),
      );
      expect(inspect(events).alerts).toEqual(
        total > 20 ? [] : [{ metric: absent + '_missing_rate', value: 1 / total, threshold: 0.05 }],
      );
    }
  }
});

function evidence(name: string, id: string, elapsed: number): StoredEvent {
  return {
    ...visit({ page_view_id: id, device_id: 'd', session_id: 's', tab_id: 't' }, name),
    id: crypto.randomUUID(),
    occurred_at: new Date(elapsed).toISOString(),
    received_at: new Date(1000).toISOString(),
    properties: name === 'left' ? { duration_ms: elapsed } : {},
  };
}

it('a published page definition cannot hide views or valid leaves in a candidate release audit', () => {
  const { configuration } = createTestConfiguration();
  const project = configuration.projects[0]!;
  project.policy_mode = 'standard';
  const at = new Date(0).toISOString();
  project.definitions = definitionHistory.parse([
    {
      environment: 'test',
      version: 1,
      author: 'owner',
      created_at: at,
      published_at: at,
      rules: { view: ['page_view'], leave: ['page_leave'] },
    },
  ]);
  const candidate = candidateProject(configuration, project, {
    environment: 'test',
    from: at,
    to: new Date(2000).toISOString(),
    candidate: { page_events: { view: ['arrived'], leave: ['left'] } },
  });
  forAll(
    arb.array(arb.int(0, 1000), 2, 12),
    (times, rng) => {
      const rows = times.flatMap((ms, i) => {
        const id = String(i);
        return [evidence('arrived', id, 0), evidence('left', id, ms)].map((row) => ({
          ...row,
          release: 'r' + (i % 2),
        }));
      });
      rows.push({ ...evidence('page_view', 'old', 0), release: 'r0' });
      const { pages, collection } = qualityReport(
        candidate,
        rng.shuffle(rows),
        [],
        [],
        new Set(),
        0,
      );
      expect(pages.views).toBe(times.length);
      for (const [release, count] of [
        ['r0', Math.ceil(times.length / 2)],
        ['r1', Math.floor(times.length / 2)],
      ]) {
        expect(collection.releases).toContainEqual(
          expect.objectContaining({ release, views: count, complete: count }),
        );
      }
    },
    { runs: 20 },
  );
});

it('a duplicate segment delivered before a real view cannot hide the conflicting view', () => {
  forAll(
    arb.int(1, 5),
    (segments, rng) => {
      const rows = [
        evidence('arrived', 'mixed', 0),
        evidence('page_segment', 'only', 0),
        ...Array.from({ length: segments }, (_, i) => evidence('page_segment', 'mixed', i + 1)),
      ];
      for (const order of [rows, rows.toReversed(), rng.shuffle(rows)]) {
        expect(inspect(order).collection.releases).toMatchObject([
          { views: 1, conflict: 1, missing: 0 },
        ]);
      }
    },
    { runs: 12 },
  );
});
it('missing fields at the threshold alert independently and partitions conserve every view', () => {
  for (let missing = 0; missing <= 20; missing++) {
    const rows = Array.from({ length: 20 }, (_, i) =>
      visit({ country: 'US', ...(i >= missing && { page_url: 'https://example.org/' }) }),
    );
    const { alerts, pages } = inspect(rows, 0.25);
    expect(alerts.map((a) => a.metric)).toEqual(missing >= 5 ? ['page_url_missing_rate'] : []);
    expect(pages.reported + pages.missing).toBe(20);
    expect(pages.missing).toBe(missing);
  }
});

it('separates delayed and automated events and accounts for missing, partial and final timing by release', () => {
  const view = (id: string, name = 'arrived', duration?: number): StoredEvent => ({
    ...visit({ page_view_id: id, device_id: 'd', session_id: 's', tab_id: 't' }, name),
    id: crypto.randomUUID(),
    release: 'v1',
    occurred_at: new Date(duration ?? 0).toISOString(),
    received_at: new Date(1000).toISOString(),
    properties: duration ? { duration_ms: duration } : {},
  });
  const rows = [
    view('a'),
    view('a', 'page_checkpoint', 100),
    view('a', 'left', 500),
    view('b'),
    view('b', 'page_checkpoint', 100),
    view('b', 'page_checkpoint', 200),
    view('c'),
    { ...view('c', 'left', 100), service: 'elsewhere' },
    visit({ device_type: 'bot' }),
  ];
  for (const input of [rows, rows.toReversed()]) {
    const { collection } = inspect(input);
    expect(collection.automated).toBe(1);
    expect(collection.releases).toContainEqual(
      expect.objectContaining({
        service: 'web',
        release: 'v1',
        views: 3,
        complete: 1,
        lower_bound: 1,
        missing: 1,
        max_lag_ms: 1000,
      }),
    );
  }
});

it('keeps diagnostic event counts separate from exclusions, device uncertainty and identity evidence across releases', () => {
  forAll(
    arb.int(1, 9),
    (n, rng) => {
      const project = createTestConfiguration().configuration.projects[0]!;
      project.traffic_exclusions = { test: { user_ids: ['staff'] } };
      const rows = Array.from({ length: n }, (_, i) =>
        [
          visit({ user_id: 'staff' }),
          visit({ device_id: 'bot', device_type: 'bot' }),
          visit({ device_id: 'phone', device_type: 'mobile' }),
          visit({ session_id: 'guest', device_type: 'unknown' }),
          { ...visit({ user_id: 'staff' }), environment: 'other' },
          { ...visit({}, 'deploy.probe'), source: 'server' as const },
          { ...visit({ device_type: 'bot' }), kind: 'error' as const },
        ].map((e) => ({ ...e, release: 'test-' + i })),
      ).flat();
      const summary = qualityReport(project, rng.shuffle(rows), [], [], new Set(), 0).collection;
      expect(summary).toMatchObject({
        events: n * 6,
        automated: n,
        test: n,
        internal: n,
        included: n * 3,
        browser_events: n * 5,
        device_missing: n * 2,
        device_unknown: n,
        account: n * 2,
        device: n * 2,
        session: n,
        no_identity: n,
      });
      expect(summary.releases).toHaveLength(n * 3);
      for (const release of summary.releases) {
        expect(release.automated + release.test + release.internal + release.included).toBe(
          release.events,
        );
        expect(release.account + release.device + release.session + release.no_identity).toBe(
          release.events,
        );
      }
    },
    { runs: 12 },
  );
});

it('a faster client clock must not masquerade as zero lag and missing timestamps have no percentile', () => {
  forAll(
    arb.int(60001, 1800000),
    (lead) => {
      const item = evidence('x', 'lead', lead + 1000);
      const { collection } = inspect([item, visit({})]);
      expect(collection).toMatchObject({
        clock_ahead_60s: 1,
        time_missing: 1,
        max_lag_ms: null,
        p95_lag_ms: null,
        p50_lag_ms: null,
      });
    },
    { runs: 16 },
  );
});

it('detects previous-window arrivals and computes global lag quantiles from the records rather than averaging versions', () => {
  forAll(
    arb.int(1, 20),
    (n, rng) => {
      const rows = Array.from({ length: n }, (_, i) =>
        [0, 60000, 60001, 3600000, 3600001].map((lag, index) => ({
          ...evidence('x', String(i), 1000 - lag),
          release: index < 3 ? 'before' : 'after',
          sample_rate: index ? 1 : 0.5,
          truncated: index === 1,
        })),
      ).flat();
      const project = createTestConfiguration().configuration.projects[0]!;
      const summary = qualityReport(
        project,
        rng.shuffle(rows),
        [],
        [],
        new Set(),
        1000 - 60000,
      ).collection;
      expect(summary).toMatchObject({
        events: n * 5,
        sampled: n,
        truncated: n,
        before_window: n * 3,
        late_60s: n * 3,
        late_1h: n,
        clock_ahead_60s: 0,
        p50_lag_ms: 60001,
        p95_lag_ms: 3600001,
        max_lag_ms: 3600001,
      });
      expect(summary.releases).toContainEqual(
        expect.objectContaining({
          release: 'before',
          late_60s: n,
          late_1h: 0,
          p50_lag_ms: 60000,
          p95_lag_ms: 60001,
        }),
      );
    },
    { runs: 16 },
  );
});
it('empty periods have no field missing rate or type drift but keep real volume changes', () => {
  const project = createTestConfiguration().configuration.projects[0]!;
  forAll(
    arb.int(1, 24),
    (count) => {
      const previous = Array.from({ length: count }, () => ({
        ...visit({}),
        properties: { entry: 'example' },
      }));
      const { quality } = qualityReport(project, [], previous, [], new Set(), 0);
      expect(quality).toMatchObject([
        {
          count: 0,
          previous_count: count,
          volume_change: -1,
          fields: [{ key: 'entry', missing_rate: null, drift: null }],
        },
      ]);
    },
    { runs: 9 },
  );
});

it('property: historical browser automation is excluded without removing visits from the same device or account', () => {
  forAll(
    arb.int(1, 8),
    (n, rng) => {
      const account = { user_id: 'customer', device_id: 'device' };
      const human = visit({
        ...account,
        user_agent: 'Mozilla/5.0 (Android; CUBOT KingKong) Chrome/130 Mobile',
      });
      const bot = visit({
        ...account,
        user_agent: 'Mozilla/5.0 HeadlessChrome/145',
        device_type: 'desktop',
      });
      const server = { ...bot, source: 'server' as const };
      const rows = rng.shuffle([human, server, ...Array.from({ length: n }, () => bot)]);
      expect(inspect(rows).collection).toMatchObject({ events: n + 2, automated: n, included: 2 });
    },
    { seed: 9225, runs: 6 },
  );
});

it.each(['automated', 'internal', 'test'])(
  'property: %s is a registered optional classification, including in rejection samples',
  (traffic_type) => {
    const project = createTestConfiguration().configuration.projects[0]!;
    project.event_governance = { quality: { missing_rate: 0.5 } };
    const row = visit({});
    const rejected = {
      ...row,
      code: 'invalid_event',
      reason: 'invalid_event',
      event_name: row.name,
      sample: { kind: 'event', property_types: { traffic_type: 'string', unexpected: 'boolean' } },
    };
    for (const declared of [false, true]) {
      project.events.arrived = declared
        ? { traffic_type: { type: 'string', nullable: false } }
        : {};
      const report = qualityReport(
        project,
        [row, { ...row, properties: { traffic_type } }],
        [],
        [rejected],
        new Set(),
        0,
      );
      expect(report.compliance).toEqual({ inspected: 2, conforming: 2, score: 100 });
      expect(report.rejection_samples).toMatchObject([{ unknown: ['unexpected'], invalid: [] }]);
      expect(report.metrics.unknown_properties).toBe(1);
      expect(report.quality[0]!.fields).toMatchObject([
        { key: 'traffic_type', registered: true, missing_rate: null },
      ]);
      expect(report.alerts.filter((a) => a.metric === 'missing_rate')).toEqual([]);
    }
    project.events.arrived = { traffic_type: { type: 'string', nullable: false, required: true } };
    expect(qualityReport(project, [row], [], [], new Set(), 0).alerts).toContainEqual(
      expect.objectContaining({ metric: 'missing_rate', property: 'traffic_type', value: 1 }),
    );
  },
);

it.each(['automated', 'internal', 'test'])(
  'property: a project restricted to %s cannot count historical markers outside that enum as conforming',
  (allowed) => {
    const project = createTestConfiguration().configuration.projects[0]!;
    project.events.arrived = {
      traffic_type: { type: 'string', nullable: false, values: [allowed] },
    };
    const rows = ['automated', 'internal', 'test'].map((traffic_type) => ({
      ...visit({}),
      properties: { traffic_type },
    }));
    const report = qualityReport(project, rows, [], [], new Set(), 0);
    expect(report.compliance).toMatchObject({ inspected: 3, conforming: 1 });
    expect(report.metrics.type_errors).toBe(0);
  },
);

it.each(['standard', 'strict'] as const)(
  'property: %s mappings cannot strip or manufacture traffic markers',
  (policy_mode) => {
    const project = createTestConfiguration().configuration.projects[0]!;
    project.policy_mode = policy_mode;
    project.events.arrived = {};
    project.events.converted = { tag: { type: 'string', nullable: false } };
    for (const [from, to] of [
      ['traffic_type', 'tag'],
      ['tag', 'traffic_type'],
      ['tag', 'label'],
    ] as const) {
      project.event_mappings = [
        { source: 'browser', from: 'arrived', to: 'converted', transforms: [{ from, to }] },
      ];
      expect(validCatalog(project)).toBe(to === 'label');
    }
  },
);
