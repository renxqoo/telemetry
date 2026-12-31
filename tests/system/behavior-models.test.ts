import { arb, samples } from '../support/property.js';
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';

const url = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!url) throw new Error('Run using bun run test:integration');
const fixture = createTestConfiguration();
const configuration = fixture.configuration;
const project = configuration.projects[0]!;
const audiences = {
  tags: [{ name: 'eligible', kind: 'event', event_name: 'opted_in', min: 1 }],
  segments: [{ name: 'buyers', all: ['eligible'] }],
};
const store = (role: 'query' | 'collector') =>
  createPostgresStore({
    connectionString: url!,
    profile: 'development',
    instanceId: 'models-' + role,
    nodeId: 'local',
    role,
  });
const writer = store('collector');
const reader = store('query');
function apiFor(services: string[]) {
  const candidate = structuredClone(project);
  candidate.service_accounts[1]!.services = services;
  return createQueryApi({
    config: createConfigManager({ ...configuration, projects: [{ ...candidate, audiences }] }),
    store: reader,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
  });
}
const api = apiFor(['web', 'api']);
const operation = () => ({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal });
let endpoint: string;
const clock = {
  time_field: 'occurred_at',
  from: '2025-03-10T00:00:00.000Z',
  to: '2025-03-11T00:00:00.000Z',
};
const kinds = {
  cohort_event: 'fresh',
  return_event: 'visit_again',
  periods: '1',
  time_field: 'occurred_at',
  cohort_mode: 'first',
  time_zone: 'Asia/Singapore',
};
async function append(user: string, events: [string, string, string?, number?][]) {
  await writer.writer.appendBatch(
    {
      scope: {
        projectId: fixture.projectId,
        environment: 'test',
        service: 'api',
        source: 'server',
        release: 'v1',
        buildId: 'test',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: events.map(([name, time, channel, amount]) => ({
        digest: 'f'.repeat(64),
        payload: {
          id: randomUUID(),
          name,
          kind: 'event',
          occurred_at: new Date(time + 'Z').toISOString(),
          properties: { amount: amount ?? 1 },
          context: {
            user_id: user,
            session_id: user + '-session',
            utm_source: channel ?? 'direct',
          },
        },
      })),
    },
    operation(),
  );
}
beforeAll(async () => {
  await migrate(url);
  endpoint = await api.listen({ host: '127.0.0.1', port: 0 });
  await append('alice', [
    ['visit', '2025-03-09T23:00', 'social'],
    ['visit', '2025-03-10T01:00', 'search'],
    ['cart', '2025-03-10T01:01'],
    ['other', '2025-03-10T01:02'],
    ['paid', '2025-03-10T01:03', undefined, 20],
    ['opted_in', '2025-03-10T01:04'],
    ['renewed', '2025-03-10T01:05', undefined, 4],
    ['active', '2025-03-09T10:00'],
    ['active', '2025-03-10T10:00'],
    ['fresh', '2025-02-28T16:00'],
    ['visit_again', '2025-03-31T16:01'],
    ['fresh', '2025-03-04T07:00'],
    ['sales', '2024-03-10T09:00'],
    ['sales', '2025-02-10T09:00'],
    ['sales', '2025-03-03T09:00'],
    ['sales', '2025-03-10T09:00'],
  ]);
  await append('bob', [
    ['visit', '2025-03-10T01:00', 'email'],
    ['cart', '2025-03-10T01:01'],
    ['paid', '2025-03-10T01:03', undefined, 10],
    ['active', '2025-03-08T10:00'],
    ['active', '2025-03-10T10:00'],
    ['fresh', '2025-01-04T00:00'],
    ['fresh', '2025-03-01T07:00'],
  ]);
  await append('carol', [
    ['visit', '2025-03-10T01:00'],
    ['active', '2025-03-09T10:00'],
  ]);
  await append('dan', [
    ['visit', '2025-03-10T01:00'],
    ['active', '2025-03-08T10:00'],
  ]);
  await append('eve', [['active', '2025-03-10T10:00']]);
});
afterAll(async () => {
  await api.close();
  await Promise.all([reader.close(operation()), writer.close(operation())]);
});
async function call(route: string, data: Record<string, unknown>, status = 200, origin = endpoint) {
  const get = ['retention', 'sessions', 'top', 'timeseries', 'breakdown'].includes(route);
  const input = { environment: 'test', ...data };
  const response = await fetch(
    origin +
      '/v1/analytics/' +
      route +
      (get ? '?' + new URLSearchParams(input as Record<string, string>) : ''),
    {
      headers: { authorization: 'Bearer ' + fixture.readToken, 'content-type': 'application/json' },
      method: get ? 'GET' : 'POST',
      body: get ? undefined : JSON.stringify(input),
    },
  );
  const result = await response.json();
  expect(response.status, route + JSON.stringify(result)).toBe(status);
  return result;
}
it('applies account membership before grouping all event analyses, including the raw distribution path', async () => {
  const filter = { segment: 'buyers' };
  expect(
    await call('timeseries', { ...filter, event_name: 'paid', granularity: 'day' }),
  ).toMatchObject({ points: [{ event_count: 1, unique_users: 1 }] });
  expect(await call('top', filter)).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ key: 'paid', count: 1 })]),
  });
  expect(await call('sessions', filter)).toMatchObject({
    summary: { total_sessions: 1, unique_users: 1 },
  });
  expect(
    await call('breakdown', { ...filter, dimension: 'release', event_name: 'paid' }),
  ).toMatchObject({ items: [{ event_count: 1, unique_users: 1 }] });
  expect(
    await call('distribution', {
      ...filter,
      event_name: 'paid',
      mode: 'property',
      property: 'amount',
    }),
  ).toMatchObject({ total_samples: 1, avg: 20 });
  expect(await call('distribution', { ...filter, event_name: 'visit' })).toMatchObject({
    total_samples: 1,
    avg: 2,
  });
  expect(await call('path', { ...filter, anchor_event: 'cart' })).toMatchObject({
    total_actors: 1,
  });
  expect(
    await call('interval', { ...filter, start_event: 'cart', end_event: 'paid' }),
  ).toMatchObject({ matched_pairs: 1, unique_users: 1 });
  expect(
    await call('retention', {
      ...filter,
      cohort_event: 'cart',
      return_event: 'paid',
      periods: '1',
    }),
  ).toMatchObject({ cohorts: [{ cohort_size: 1, retained: [1, 0] }] });
});
it('pages identified funnel dropoffs and reuses the grouping and conversion decisions for members', async () => {
  const funnel = { steps: [{ name: 'visit' }, { name: 'paid' }] };
  const drop = { status: 'dropped', step: 1, limit: 1 };
  expect(await call('funnel', { ...funnel, drilldown: drop })).toMatchObject({
    steps: [{ users: 4 }, { users: 2 }],
    members: { total: 2, items: [{ user_id: 'carol' }], next_after_user_id: 'carol' },
  });
  expect(
    await call('funnel', { ...funnel, drilldown: { ...drop, after_user_id: 'carol' } }),
  ).toMatchObject({ members: { total: 2, items: [{ user_id: 'dan' }], next_after_user_id: null } });
  expect(
    await call('funnel', {
      ...funnel,
      group_by: 'ctx.utm_source',
      tag: 'eligible',
      drilldown: { status: 'converted', step: 2, group: 'social' },
    }),
  ).toMatchObject({
    steps: [{ users: 1 }, { users: 1 }],
    members: { total: 1, items: [{ user_id: 'alice' }] },
  });
  await call('funnel', { ...funnel, drilldown: { ...drop, step: 2 } }, 400);
});
it('uses first retained activity and local month or Monday boundaries rather than re-enrolling existing accounts', async () => {
  const range = { from: '2025-02-28T16:00:00.000Z', to: '2025-03-31T16:00:00.000Z' };
  expect(await call('retention', { ...range, ...kinds, granularity: 'month' })).toMatchObject({
    cohorts: [{ cohort_day: '2025-03-01', cohort_size: 1, retained: [0, 1] }],
  });
  expect(
    await call('retention', { ...range, ...kinds, granularity: 'week', return_event: 'fresh' }),
  ).toMatchObject({ cohorts: [{ cohort_day: '2025-02-24', cohort_size: 1, retained: [1, 1] }] });
  expect(
    await call('retention', { ...range, ...kinds, granularity: 'month', cohort_mode: 'every' }),
  ).toMatchObject({ cohorts: [{ cohort_size: 2, retained: [0, 1] }] });
  await call('retention', { ...range, ...kinds, granularity: 'quarter' }, 400);
  await call('retention', { ...range, ...kinds, time_zone: 'Moon/Sea' }, 400);
});
it('compares calendar periods across a DST boundary and supports custom ranges and combined event sets', async () => {
  const request = { ...clock, event_names: ['sales', 'renewed'], compare: 'previous_year' };
  for (const [compare, day] of [
    ['previous_year', '2024-03-10'],
    ['previous_month', '2025-02-10'],
    ['previous_week', '2025-03-03'],
  ]) {
    expect(await call('query', { ...request, compare })).toMatchObject({
      rows: [{ value: 2, unique_users: 1 }],
      previous_period: { range: { from: day + 'T00:00:00.000Z' }, rows: [{ value: 1 }] },
    });
  }
  expect(
    await call('query', {
      ...request,
      compare: 'previous_week',
      granularity: 'day',
      time_zone: 'America/New_York',
    }),
  ).toMatchObject({ previous_period: { range: { from: '2025-03-03T01:00:00.000Z' } } });
  expect(
    await call('query', {
      ...request,
      compare: 'custom',
      compare_from: '2025-02-01T00:00:00.000Z',
      compare_to: '2025-03-01T00:00:00.000Z',
    }),
  ).toMatchObject({ previous_period: { rows: [{ value: 1 }] } });
  await call('query', { ...request, compare: 'custom' }, 400);
  await call('query', { ...request, event_name: 'paid' }, 400);
});
it('separates five mutually exclusive lifecycle states and drills down returning users', async () => {
  expect(
    await call('model', {
      ...clock,
      model: 'lifecycle',
      event_name: 'active',
      drilldown: { state: 'returning' },
    }),
  ).toMatchObject({
    counts: { active: 1, new: 1, churned: 1, returning: 1, dormant: 1 },
    members: { total: 1, items: [{ user_id: 'bob' }] },
  });
});
it('distinguishes strict sequences from ordered ones without reusing a single event for two steps', async () => {
  const request = { ...clock, model: 'sequence', steps: ['cart', 'paid'], drilldown: {} };
  expect(await call('model', request)).toMatchObject({ users: 2, members: { total: 2 } });
  expect(await call('model', { ...request, mode: 'strict' })).toMatchObject({
    users: 1,
    members: { items: [{ user_id: 'bob' }] },
  });
  expect(await call('model', { ...request, window_seconds: 119 })).toMatchObject({ users: 0 });
  expect(await call('model', { ...request, steps: ['cart', 'cart'] })).toMatchObject({ users: 0 });
});
it('credits conversions across touches before and within the interval, never across accounts', async () => {
  const request = {
    ...clock,
    model: 'attribution',
    touch_event: 'visit',
    conversion_event: 'paid',
    value_property: 'amount',
    tag: 'eligible',
  };
  expect(await call('model', { ...request, method: 'first' })).toMatchObject({
    channels: [{ channel: 'social', value: 20, conversions: 1 }],
  });
  expect(await call('model', { ...request, method: 'last' })).toMatchObject({
    channels: [{ channel: 'search', value: 20, conversions: 1 }],
  });
  expect(await call('model', { ...request, method: 'linear' })).toMatchObject({
    channels: [
      { channel: 'search', value: 10, conversions: 0.5 },
      { channel: 'social', value: 10, conversions: 0.5 },
    ],
  });
  expect(await call('model', { ...request, lookback_seconds: 10 })).toMatchObject({
    channels: [{ channel: 'unknown', value: 20 }],
  });
});
it('evaluates typed aggregate terms and zero denominators through CLI and HTTP', async () => {
  const spec = {
    ...clock,
    model: 'metric',
    operation: 'divide',
    terms: [
      { events: ['paid', 'renewed'], metric: 'sum', property: 'amount' },
      { events: ['cart'], metric: 'unique_users' },
    ],
  };
  let output = '',
    errors = '';
  const code = await runCli(
    ['analytics', 'model', '--environment', 'test', '--spec', JSON.stringify(spec)],
    {
      env: { TELEMETRY_TOKEN: fixture.readToken, TELEMETRY_ENDPOINTS: endpoint },
      stdout: (s) => {
        output += s;
      },
      stderr: (s) => {
        errors += s;
      },
    },
  );
  expect(code, errors).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ terms: [34, 2], value: 17 });
  expect(
    await call('model', {
      ...spec,
      terms: [spec.terms[0], { events: ['absent'], metric: 'count' }],
    }),
  ).toMatchObject({ terms: [34, 0], value: null });
  await call('model', { ...spec, terms: [{ events: ['paid'], metric: 'sum' }] }, 400);
});
it('rejects unknown or out-of-scope membership instead of returning an unfiltered result', async () => {
  const filter = { segment: 'buyers', steps: [{ name: 'visit' }, { name: 'paid' }] };
  await call('funnel', { ...filter, segment: 'unknown' }, 400);
  await call('top', { kind: 'errors', tag: 'eligible' }, 400);
  const restricted = apiFor(['api']);
  try {
    const origin = await restricted.listen({ host: '127.0.0.1', port: 0 });
    await call('funnel', filter, 403, origin);
    await call('model', { model: 'lifecycle', segment: 'buyers' }, 403, origin);
  } finally {
    await restricted.close();
  }
});

it('enforces the public member page budget independently from a stored analysis', async () => {
  const funnel = {
    steps: [{ name: 'cart' }, { name: 'paid' }],
    drilldown: { status: 'converted', step: 2, limit: 201 },
  };
  await call('funnel', funnel, 400);
  await call(
    'model',
    { model: 'sequence', steps: ['cart', 'paid'], drilldown: { limit: 50001 } },
    400,
  );
  expect(
    await call('model', {
      model: 'metric',
      terms: [
        {
          events: ['paid'],
          filters: [{ field: 'prop.amount', op: 'gt', value: 10 }],
          metric: 'sum',
          property: 'amount',
        },
        { events: ['paid'], metric: 'min', property: 'amount' },
      ],
      operation: 'subtract',
    }),
  ).toMatchObject({ terms: [20, 10], value: 10 });
  expect(
    await call('model', {
      model: 'attribution',
      touch_event: 'visit',
      conversion_event: 'paid',
      method: 'last',
      value_property: 'amount',
      tag: 'eligible',
    }),
  ).toMatchObject({ channels: [{ channel: 'search', conversions: 1, value: 20 }] });
});

it('property: ordered and strict sequences and funnel membership agree with exhaustive subsequence search', async () => {
  const binaryWords = (size: number) =>
    Array.from({ length: 2 ** size }, (_, n) => n.toString(2).padStart(size, '0'));
  const name = (digit: string) => 'step_' + digit;
  const streams = [
    ...new Set([
      ...[1, 2, 3, 4, 5].flatMap(binaryWords),
      ...samples(9867, 26, arb.string('012', 6, 10)),
    ]),
  ];
  for (const word of streams) {
    await append(
      'actor_' + word,
      Array.from(word).map((digit, i) => [name(digit), '2025-04-01T00:00:0' + i]),
    );
  }
  function matches(word: string, pattern: string, window: number, strict: boolean) {
    for (let selection = 1; selection < 2 ** word.length; selection++) {
      const indexes = Array.from({ length: word.length }, (_, i) => i).filter(
        (i) => (selection & (1 << i)) !== 0,
      );
      const elapsed = indexes.at(-1)! - indexes[0]!;
      if (elapsed > window || (strict && elapsed + 1 !== indexes.length)) continue;
      if (indexes.map((i) => word[i]).join('') === pattern) return true;
    }
    return false;
  }
  for (const pattern of new Set([
    ...[2, 3].flatMap(binaryWords),
    ...samples(9868, 6, arb.string('012', 2, 4)),
  ])) {
    const steps = Array.from(pattern).map(name);
    for (const window_seconds of [1, 2, 4]) {
      for (const mode of ['ordered', 'strict']) {
        const users = streams
          .filter((word) => matches(word, pattern, window_seconds, mode === 'strict'))
          .map((word) => 'actor_' + word)
          .sort();
        const members = {
          total: users.length,
          items: users.map((user_id) => ({ user_id })),
          next_after_user_id: null,
        };
        const result = await call('model', {
          model: 'sequence',
          steps,
          mode,
          window_seconds,
          drilldown: { limit: 100 },
          from: '2025-04-01T00:00:00.000Z',
          to: '2025-04-02T00:00:00.000Z',
          time_field: 'occurred_at',
        });
        expect(result, JSON.stringify({ pattern, window_seconds, mode })).toMatchObject({
          users: users.length,
          members,
        });
        if (mode === 'ordered') {
          const funnel = await call('funnel', {
            steps: steps.map((name) => ({ name })),
            window_seconds,
            drilldown: { status: 'converted', step: steps.length, limit: 100 },
          });
          expect(funnel).toMatchObject({
            members,
            steps: steps.map((_, i) => ({
              users: streams.filter((word) =>
                matches(word, pattern.slice(0, i + 1), window_seconds, false),
              ).length,
            })),
          });
        }
      }
    }
  }
});
