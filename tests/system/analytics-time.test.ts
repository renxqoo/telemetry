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

async function insert(name: string, times: string[], userId = 'buyer', service = 'api') {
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
          properties: { amount: index + 1 },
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
