import { expect, it } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import type { StoredEvent } from '../../../protocol/src/types.js';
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
function inspect(rows: StoredEvent[], threshold = 0.05) {
  const project = createTestConfiguration().configuration.projects[0]!;
  project.page_events = { view: ['arrived'], leave: ['left'] };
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
