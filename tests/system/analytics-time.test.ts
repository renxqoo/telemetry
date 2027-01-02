import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';
import type { AnalyticsQueryResponse } from '../../packages/protocol/src/types.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';

const url = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!url) throw new Error('Run using bun run test:integration');
const fixture = createTestConfiguration();
fixture.configuration.projects[0]!.service_accounts[1]!.services = ['api'];
const store = (role: 'query' | 'collector') =>
  createPostgresStore({
    connectionString: url!,
    role,
    profile: 'development',
    instanceId: 'clock-' + role,
    nodeId: 'local',
  });
const writer = store('collector');
const reader = store('query');
const api = createQueryApi({
  config: createConfigManager(fixture.configuration),
  store: reader,
  cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
});
const operation = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 4000 });
let endpoint: string;
beforeAll(async () => {
  await migrate(url);
  endpoint = await api.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await api.close();
  await Promise.all([reader.close(operation()), writer.close(operation())]);
});

async function insert(
  name: string,
  times: string[],
  userId = 'buyer',
  service = 'api',
  properties: Record<string, string> = {},
) {
  const result = await writer.writer.appendBatch(
    {
      scope: {
        projectId: fixture.projectId,
        environment: 'test',
        service,
        source: 'server',
        release: 'v1',
        buildId: 'test',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: times.map((occurred_at, index) => ({
        digest: 'a'.repeat(64),
        payload: {
          id: randomUUID(),
          occurred_at,
          kind: 'event',
          name,
          context: { user_id: userId },
          properties: { amount: index + 1, ...properties },
        },
      })),
    },
    operation(),
  );
  return result.acknowledged[0]!.received_at;
}

async function query(body: Record<string, unknown>, status = 200) {
  const response = await fetch(endpoint + '/v1/analytics/query', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + fixture.readToken, 'content-type': 'application/json' },
    body: JSON.stringify({ environment: 'test', ...body }),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(status);
  if (status === 400) expect(result).toMatchObject({ error: { code: 'invalid_request' } });
  return result as AnalyticsQueryResponse;
}

it('applies one current audience to both periods using the selected clock and local active days', async () => {
  const configuration = structuredClone(fixture.configuration);
  const project = configuration.projects[0]!;
  project.service_accounts[1]!.services = ['api', 'web'];
  const audiences = {
    tags: [
      { name: 'frequent', kind: 'event', event_name: 'opened', metric: 'active_days', min: 2 },
    ],
    segments: [{ name: 'regulars', all: ['frequent'] }],
  };
  const app = createQueryApi({
    config: createConfigManager({ ...configuration, projects: [{ ...project, audiences }] }),
    store: reader,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
  });
  try {
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const before = '2025-03-01T15:00:00.000Z';
    const today = '2025-03-02T15:59:00.000Z';
    const tomorrow = '2025-03-02T16:00:00.000Z';
    await insert('opened', [before, today, tomorrow], 'repeat');
    await insert('opened', [before, today], 'once');
    const cli = async (args: string[]) => {
      let output = '',
        errors = '';
      const code = await runCli(
        [
          'analytics',
          ...args,
          '--environment',
          'test',
          '--tag',
          'frequent',
          '--segment',
          'regulars',
          '--time_field',
          'occurred_at',
          '--time_zone',
          'Asia/Singapore',
          '--from',
          '2025-03-02T00:00:00.000Z',
          '--to',
          '2025-03-03T00:00:00.000Z',
        ],
        {
          env: { TELEMETRY_ENDPOINTS: endpoint, TELEMETRY_TOKEN: fixture.readToken },
          stdout: (s) => {
            output += s;
          },
          stderr: (s) => {
            errors += s;
          },
        },
      );
      expect(code, errors).toBe(0);
      return JSON.parse(output);
    };
    expect(await cli(['audience'])).toMatchObject({
      total: 1,
      items: [
        { user_id: 'repeat', active_days: 2, first_activity_at: today, last_activity_at: tomorrow },
      ],
    });
    const result = await cli([
      'query',
      '--event_name',
      'opened',
      '--granularity',
      'day',
      '--compare',
      'previous_period',
    ]);
    const totals = await cli(['query', '--event_name', 'opened', '--compare', 'previous_period']);
    expect(totals.rows).toEqual([{ group: {}, value: 2, event_count: 2, unique_users: 1 }]);
    expect(totals.previous_period.rows).toMatchObject([{ value: 1, unique_users: 1 }]);
    expect(result.rows).toHaveLength(2);
    expect(result.previous_period.rows).toMatchObject([{ value: 1, unique_users: 1 }]);
  } finally {
    await app.close();
  }
});

it('keeps a 31-day previous calendar window in local time for unbucketed rankings', async () => {
  const result = await query({
    from: '2025-03-31T16:00:00.000Z',
    to: '2025-04-30T16:00:00.000Z',
    group_by: ['service'],
    compare: 'previous_month',
    time_zone: 'Asia/Singapore',
  });
  expect(result.previous_period?.range).toEqual({
    from: '2025-02-28T16:00:00.000Z',
    to: '2025-03-31T16:00:00.000Z',
  });
});

it('keeps receipt time and the UTC response shape by default but includes late arrivals on the event clock', async () => {
  const event_name = 'late';
  const from = '2025-01-01T16:00:00.000Z';
  const to = '2025-01-02T16:00:00.000Z';
  const received = await insert(event_name, [
    '2024-12-31T16:00:00.000Z',
    '2025-01-01T15:59:59.999Z',
    from,
    '2025-01-02T15:59:59.999Z',
    to,
  ]);
  const receiptRange = { from: received, to: new Date(Date.parse(received) + 1).toISOString() };
  expect(await query({ event_name, ...receiptRange, granularity: 'day' })).toEqual({
    metric: 'count',
    granularity: 'day',
    range: receiptRange,
    rows: [
      {
        bucket: received.slice(0, 10) + 'T00:00:00.000Z',
        group: {},
        value: 5,
        event_count: 5,
        unique_users: 1,
      },
    ],
  });
  const result = await query({
    event_name,
    from,
    to,
    granularity: 'day',
    time_field: 'occurred_at',
    time_zone: 'Asia/Singapore',
    compare: 'previous_period',
    metric: 'sum',
    metric_property: 'amount',
  });
  expect(result).toEqual({
    metric: 'sum',
    granularity: 'day',
    time_field: 'occurred_at',
    time_zone: 'Asia/Singapore',
    range: { from, to },
    rows: [{ bucket: from, group: {}, value: 7, event_count: 2, unique_users: 1 }],
    previous_period: {
      range: { from: '2024-12-31T16:00:00.000Z', to: from },
      rows: [
        {
          bucket: '2024-12-31T16:00:00.000Z',
          group: {},
          value: 3,
          event_count: 2,
          unique_users: 1,
        },
      ],
    },
  });
});

it('separates both occurrences of the fall-back hour and skips the spring-forward gap', async () => {
  const request = { time_field: 'occurred_at', time_zone: 'America/New_York', granularity: 'hour' };
  await insert('fall', ['2025-11-02T05:45:00.000Z', '2025-11-02T06:15:00.000Z']);
  const fall = await query({
    ...request,
    event_name: 'fall',
    from: '2025-11-02T04:00:00.000Z',
    to: '2025-11-02T08:00:00.000Z',
  });
  expect(fall.rows.map((row) => [row.bucket, row.value])).toEqual([
    ['2025-11-02T05:00:00.000Z', 1],
    ['2025-11-02T06:00:00.000Z', 1],
  ]);
  await insert('spring', [
    '2025-03-09T06:59:59.999Z',
    '2025-03-09T07:00:00.000Z',
    '2025-03-10T04:00:00.000Z',
  ]);
  const hourly = await query({
    ...request,
    event_name: 'spring',
    from: '2025-03-09T05:00:00.000Z',
    to: '2025-03-10T04:00:00.000Z',
  });
  expect(hourly.rows.map((row) => row.bucket)).toEqual([
    '2025-03-09T06:00:00.000Z',
    '2025-03-09T07:00:00.000Z',
  ]);
  const spring = await query({
    ...request,
    event_name: 'spring',
    granularity: 'day',
    from: '2025-03-09T05:00:00.000Z',
    to: '2025-03-11T04:00:00.000Z',
  });
  expect(spring.rows.map((row) => [row.bucket, row.value])).toEqual([
    ['2025-03-09T05:00:00.000Z', 2],
    ['2025-03-10T04:00:00.000Z', 1],
  ]);
});

it('runs the CLI comparison through real HTTP with independent limits and a fractional-hour time zone', async () => {
  await insert('renewal', [
    '2025-06-01T18:15:00.000Z',
    '2025-06-01T19:30:00.000Z',
    '2025-06-01T20:16:00.000Z',
    '2025-06-01T20:45:00.000Z',
    '2025-06-01T21:17:00.000Z',
  ]);
  let output = '',
    errors = '';
  const code = await runCli(
    [
      'analytics',
      'query',
      '--environment',
      'test',
      '--event_name',
      'renewal',
      '--from',
      '2025-06-01T20:15:00.000Z',
      '--to',
      '2025-06-01T22:15:00.000Z',
      '--time_field',
      'occurred_at',
      '--time_zone',
      'Asia/Kathmandu',
      '--compare',
      'previous_period',
      '--granularity',
      'hour',
      '--metric',
      'p50',
      '--metric_property',
      'amount',
      '--limit',
      '1',
    ],
    {
      env: { TELEMETRY_ENDPOINTS: endpoint, TELEMETRY_TOKEN: fixture.readToken },
      stdout: (s) => {
        output += s;
      },
      stderr: (s) => {
        errors += s;
      },
    },
  );
  expect(code, errors).toBe(0);
  expect(JSON.parse(output)).toMatchObject({
    rows: [{ bucket: '2025-06-01T20:15:00.000Z', value: 3.5 }],
    previous_period: { rows: [{ bucket: '2025-06-01T18:15:00.000Z', value: 1 }] },
  });
});

it('returns an empty ungrouped previous period on the receipt clock', async () => {
  await writer.profiles!.mutate(
    { projectId: fixture.projectId, environment: 'test', userId: 'buyer', set: { tier: 'gold' } },
    operation(),
  );
  const received = await insert('member', ['2024-04-01T00:00:00.000Z']);
  const result = await query({
    event_name: 'member',
    from: received,
    to: new Date(Date.parse(received) + 1000).toISOString(),
    time_field: 'received_at',
    compare: 'previous_period',
    filters: [{ field: 'user.tier', op: 'eq', value: 'gold' }],
  });
  expect(result.rows).toEqual([{ group: {}, value: 1, event_count: 1, unique_users: 1 }]);
  expect(result.previous_period?.rows).toEqual([
    { group: {}, value: 0, event_count: 0, unique_users: 0 },
  ]);
});

it('applies service access and profile filters independently before ranking each period', async () => {
  const before = '2025-02-01T00:00:00.000Z';
  const from = '2025-02-02T00:00:00.000Z';
  const event_name = 'segments';
  for (const [userId, region, time] of [
    ['west-buyer', 'west', before],
    ['east-buyer', 'east', from],
  ]) {
    await writer.profiles!.mutate(
      {
        projectId: fixture.projectId,
        environment: 'test',
        userId,
        set: { region, tier: 'vip' },
      },
      operation(),
    );
    await insert(event_name, [time, time], userId);
    await insert(event_name, [before, from], userId, 'web');
  }
  await insert(event_name, [before, from], 'not-vip');
  const request = {
    event_name,
    from,
    to: '2025-02-03T00:00:00.000Z',
    time_field: 'occurred_at',
    compare: 'previous_period',
    metric: 'unique_users',
    group_by: ['user.region'],
    filters: [{ field: 'user.tier', op: 'eq', value: 'vip' }],
  };
  const result = await query(request);
  expect(result.rows).toEqual([
    { group: { 'user.region': 'east' }, value: 1, event_count: 2, unique_users: 1 },
  ]);
  expect(result.previous_period?.rows).toEqual([
    { group: { 'user.region': 'west' }, value: 1, event_count: 2, unique_users: 1 },
  ]);
  await query({ ...request, service: 'web' }, 403);
});

it.each([
  { time_zone: 'America/New_York' },
  { time_zone: 'Mars/Olympus', granularity: 'hour' },
  { time_zone: '+08:00', granularity: 'day' },
  { time_zone: 'PST', granularity: 'day' },
  { time_field: 'created_at' },
  { compare: 'week_ago' },
  { compare: 'previous_period', from: '0001-01-01T00:00:00.000Z', to: '0001-01-02T00:00:00.000Z' },
  { time_field: 'occurred_at', from: '2025-01-01T00:00:00.000Z', to: '2025-01-31T00:00:00.001Z' },
])('rejects invalid or unbounded time options %j', async (body) => {
  await query(body, 400);
});

it('property: early receipts count once in adjacent occurrence windows even across report slices', async () => {
  const start = Date.now() + 52000;
  const week = 7 * 86400000;
  const iso = (ms: number) => new Date(start + ms).toISOString();
  const times = [-1, 0, 1, 59999, 60000, 60001, week - 1, week, week + 1];
  await insert('early', times.map(iso));
  const cutoff = Date.now() - 2000;
  const received = Date.parse(await insert('cutoff', [new Date(cutoff).toISOString()]));
  const batch = Array.from({ length: 20 }, (_, i) => i + 1);
  for (let i = 0; i < 25; i++) {
    await insert('early', batch.map(iso));
    times.push(...batch);
  }
  const app = createQueryApi({
    config: createConfigManager(fixture.configuration),
    store: reader,
    now: () => start + week + 5000,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
    projectReports: [
      {
        project_id: fixture.projectId,
        environment: 'test',
        sources: [{ service: 'api', source: 'server' }],
        generate: (rows, period) => {
          const count = rows.filter((row) => {
            const { name, occurred_at } = row as { name: string; occurred_at: string };
            const at = Date.parse(occurred_at);
            return (name === 'early' || name === 'cutoff') && at >= period.from && at < period.to;
          }).length;
          return {
            title: 'Events',
            summary: [['Early', count]],
            notices: [],
            sections: [{ title: 'Events', columns: ['Count'], rows: [[count]] }],
          };
        },
      },
    ],
  });
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    async function count(from: number, to: number, asOf = week + 1) {
      const params = new URLSearchParams({
        environment: 'test',
        from: iso(from),
        to: iso(to),
        as_of: iso(asOf),
      });
      const response = await fetch(base + '/v1/analytics/project-report?' + params, {
        headers: { authorization: 'Bearer ' + fixture.readToken },
      });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body.report.summary[0][1] as number;
    }
    const whole = await count(0, week + 1);
    expect(whole).toBe(507);
    const from = cutoff - start;
    expect(await count(from, from + 1, received - start)).toBe(0);
    expect(await count(from, from + 1, received - start + 1)).toBe(1);
    for (const split of [1, 60000, week]) {
      const left = await count(0, split);
      expect(left).toBe(times.filter((t) => t >= 0 && t < split).length);
      expect(left + (await count(split, week + 1))).toBe(whole);
    }
  } finally {
    await app.close();
  }
});

it('property: a narrower report retains earlier rejection evidence without counting out-of-window rows', async () => {
  const from = Date.now() + 60000;
  const iso = (offset: number) => new Date(from + offset).toISOString();
  const config = structuredClone(fixture.configuration);
  config.projects[0]!.traffic_exclusions = {
    test: { test_device_ids: ['test-device'], user_ids: ['internal-account'] },
  };
  const app = createQueryApi({
    config: createConfigManager(config),
    store: reader,
    now: () => from + 5000,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
    projectReports: [
      {
        project_id: fixture.projectId,
        environment: 'test',
        sources: [{ service: 'api', source: 'server' }],
        trafficKey: (e) => (e as { properties: { key?: string } }).properties.key ?? null,
        generate: (rows) => {
          const subsequent = rows.filter(
            (row) => (row as { name: string }).name === 'comparison_only',
          ).length;
          const wins = rows.filter((row) => (row as { name: string }).name === 'window_win').length;
          return {
            title: 'Wins',
            summary: [
              ['Count', wins],
              ['Subsequent', subsequent],
            ],
            notices: [],
            sections: [{ title: 'Rows', columns: ['Wins'], rows: [[wins]] }],
          };
        },
      },
    ],
  });
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const traffic_type of ['test', 'automated', 'internal']) {
      await insert('window_start', [iso(-1000)], 'scope', 'api', {
        key: traffic_type,
        traffic_type,
      });
      await insert('window_start', [iso(-1000)], 'scope', 'web', { key: 'control', traffic_type });
      await insert('window_win', [iso(1)], 'scope', 'api', { key: traffic_type });
    }
    await insert('window_win', [iso(1)], 'scope', 'api', { key: 'control' });
    await insert('window_start', [iso(-1000)], 'internal-account', 'api', { key: 'old-account' });
    await insert('window_win', [iso(1)], 'scope', 'api', { key: 'old-account' });
    await insert('comparison_only', [iso(2)]);
    for (const offset of [-1000, -999, 0, 1]) {
      const params = new URLSearchParams({
        environment: 'test',
        from: iso(offset),
        to: iso(2),
        as_of: iso(3),
      });
      const response = await fetch(base + '/v1/analytics/project-report?' + params, {
        headers: { authorization: 'Bearer ' + fixture.readToken },
      });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      const removed = offset === -1000 ? 2 : 1;
      expect(result).toMatchObject({
        report: {
          summary: [
            ['Count', 1],
            ['Subsequent', 1],
          ],
        },
        excluded: { automated: removed, test: removed, internal: 2 * removed },
      });
    }
  } finally {
    await app.close();
  }
});

it('property: a prior marker in another authorized service follows the same business key as the window advances', async () => {
  const from = Date.now() + 60000;
  const iso = (offset: number) => new Date(from + offset).toISOString();
  const config = structuredClone(fixture.configuration);
  config.projects[0]!.service_accounts[1]!.services = ['api', 'web'];
  const app = createQueryApi({
    config: createConfigManager(config),
    store: reader,
    now: () => from + 5000,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
    projectReports: [
      {
        project_id: fixture.projectId,
        environment: 'test',
        sources: [
          { service: 'api', source: 'server' },
          { service: 'web', source: 'server' },
        ],
        trafficKey: (event) =>
          (event as { properties: { order?: string } }).properties.order ?? null,
        generate: (rows) => {
          const paid = rows.filter((row) => (row as { name: string }).name === 'order_paid').length;
          return {
            title: 'Orders',
            summary: [['Count', paid]],
            notices: [],
            sections: [{ title: 'Orders', columns: ['Count'], rows: [[paid]] }],
          };
        },
      },
    ],
  });
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    await insert('order_opened', [iso(-500)], 'buyer', 'web', {
      order: 'probe',
      traffic_type: 'test',
    });
    for (const order of ['probe', 'real'])
      await insert('order_paid', [iso(1)], 'buyer', 'api', { order });
    for (const start of [-500, -499, 0, 1]) {
      const params = new URLSearchParams({
        environment: 'test',
        from: iso(start),
        to: iso(2),
        as_of: iso(3),
      });
      const response = await fetch(base + '/v1/analytics/project-report?' + params, {
        headers: { authorization: 'Bearer ' + fixture.readToken },
      });
      expect(await response.json()).toMatchObject({ report: { summary: [['Count', 1]] } });
    }
  } finally {
    await app.close();
  }
});

it('property: page and inventory facts exclude the exact receipt cutoff just like project reports', async () => {
  const occurred = Date.now() - 3000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const receipt = Date.parse(await insert('at_cutoff', [iso(occurred)]));
  const access = {
    projectId: fixture.projectId,
    environment: 'test',
    allowedServices: ['api'],
    allowedKinds: ['event'] as const,
    actorKeyId: 'reader',
    auditRetentionDays: 7,
    queryDigest: 'a'.repeat(64),
    requestId: randomUUID(),
  };
  for (const inventory of [false, true]) {
    for (const delta of [-1, 0, 1]) {
      const rows = await reader.analytics!.facts(
        {
          from: iso(occurred),
          to: iso(occurred + 1),
          time_field: 'occurred_at',
          as_of: iso(receipt + delta),
          inventory,
          max_bytes: 1024 * 1024,
        },
        access,
        operation(),
      );
      expect(rows.filter((row) => row.name === 'at_cutoff')).toHaveLength(delta > 0 ? 1 : 0);
    }
  }
});

it('property: retained same-key evidence follows the window and published roles without importing unrelated history', async () => {
  const from = Date.now() + 45000;
  const iso = (offset: number) => new Date(from + offset).toISOString();
  const config = structuredClone(fixture.configuration);
  const project = config.projects[0]!;
  project.page_events = { view: ['draft_view'], leave: ['draft_leave'] };
  const { definitionHistory } = await import('../../packages/application/src/definitions.js');
  project.definitions = definitionHistory.parse([
    {
      environment: 'test',
      version: 1,
      author: 'owner',
      created_at: iso(-1000),
      published_at: iso(-900),
      rules: { view: ['open'], leave: ['close'] },
    },
  ]);
  await insert('begin', [iso(-100)], 'one', 'api', { reference: 'same' });
  await insert('begin', [iso(-100)], 'one', 'api', { reference: 'other' });
  await insert('end', [iso(0)], 'one', 'api', { reference: 'same' });
  const app = createQueryApi({
    config: createConfigManager(config),
    store: reader,
    now: () => from + 1000,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
    projectReports: [
      {
        project_id: fixture.projectId,
        environment: 'test',
        sources: [{ service: 'api', source: 'server' }],
        evidence: [{ names: ['begin', 'end'], field: 'reference' }],
        trafficKey: (raw) =>
          (raw as { properties: { reference?: string } }).properties.reference ?? null,
        generate: (events, period, rules) => {
          const rows = events as { name: string; occurred_at: string; actor?: string }[];
          return {
            title: 'Report',
            summary: [
              ['Begin', rows.filter((row) => row.name === 'begin').length],
              [
                'Current',
                rows.filter(
                  (row) => row.name === 'end' && Date.parse(row.occurred_at) >= period.from,
                ).length,
              ],
              ['Actor', rows.filter((row) => row.name === 'end' && row.actor === 'u:one').length],
              ['Rule', rules?.view[0] ?? ''],
            ],
            notices: [],
            sections: [{ title: 'Pages', columns: ['Event'], rows: [[rules?.leave[0] ?? '']] }],
          };
        },
      },
    ],
  });
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const offset of [-99, -1, 0]) {
      const params = new URLSearchParams({
        environment: 'test',
        from: iso(offset),
        to: iso(1),
        as_of: iso(2),
      });
      const response = await fetch(base + '/v1/analytics/project-report?' + params, {
        headers: { authorization: 'Bearer ' + fixture.readToken },
      });
      const data = await response.json();
      expect(response.status, JSON.stringify(data)).toBe(200);
      expect(data.report.summary).toEqual([
        ['Begin', 1],
        ['Current', 1],
        ['Actor', 1],
        ['Rule', 'open'],
      ]);
      expect(data.report.sections[0].rows).toEqual([['close']]);
    }
  } finally {
    await app.close();
  }
});
