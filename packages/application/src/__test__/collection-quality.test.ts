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
  return qualityReport(project, rows, [], [], new Set());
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
      const { pages, collection } = qualityReport(candidate, rng.shuffle(rows), [], [], new Set());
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
