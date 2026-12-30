import { Client } from 'pg';
import { startPostgres } from '../support/postgres.js';
import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type {
  EventContext,
  Properties,
  TelemetryEvent,
} from '../../packages/protocol/src/types.js';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.policy_mode = 'standard';
const account = project.service_accounts[1]!;
account.permissions.push('admin:control', 'read:journeys', 'read:logs', 'manage:alerts');
const limited = createTestConfiguration();
project.service_accounts.push({
  ...limited.configuration.projects[0]!.service_accounts[1]!,
  key_id: 'basic',
  permissions: ['read:events'],
});
const basic = limited.readToken.replace('reader.', 'basic.');
const config = createConfigManager(fixture.configuration);
let reader: ReturnType<typeof createPostgresStore>,
  writer: ReturnType<typeof createPostgresStore>,
  api: ReturnType<typeof createQueryApi>,
  db: Awaited<ReturnType<typeof startPostgres>>;
const op = () => ({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal });
let endpoint: string;
beforeAll(async () => {
  db = await startPostgres();
  const connectionString = db.url;
  await migrate(connectionString);
  const database = { connectionString, profile: 'development' as const, nodeId: 'operations' };
  reader = createPostgresStore({ ...database, role: 'query', instanceId: 'journeys-reader' });
  writer = createPostgresStore({ ...database, role: 'collector', instanceId: 'journeys-writer' });
  api = createQueryApi({
    config,
    store: reader,
    allowPrivateWebhooks: true,
    cursorKeys: [{ id: 'journey', secret: fixture.cursorSecret }],
  });

  await reader.control!.seedIfEmpty(fixture.configuration, 'bootstrap', op());
  endpoint = await api.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await api.close();
  await Promise.all([reader.close(op()), writer.close(op())]);
  await db.stop();
});
const at = (seconds: number) => new Date(Date.UTC(2026, 1, 1) + seconds * 1000).toISOString();
const range = { environment: 'test', from: at(0), to: at(86400) };
function event(
  name: string,
  seconds: number,
  context: EventContext,
  properties: Properties = {},
): TelemetryEvent {
  return { name, id: randomUUID(), kind: 'event', occurred_at: at(seconds), context, properties };
}
async function send(events: TelemetryEvent[], service = 'web') {
  await writer.writer.appendBatch(
    {
      scope: {
        projectId: fixture.projectId,
        environment: 'test',
        service,
        source: service === 'web' ? 'browser' : 'server',
        release: 'r',
        buildId: 'b',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: events.map((payload) => ({
        payload,
        digest: 'f'.repeat(64),
        ...(payload.kind === 'error' ? { fingerprint: 'e'.repeat(64) } : {}),
      })),
    },
    op(),
  );
}
async function request(path: string, body: object, status = 200, token = fixture.readToken) {
  const res = await fetch(endpoint + '/v1/' + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, any>;
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}
async function cli(name: string, spec: object) {
  let output = '',
    errors = '';
  const code = await runCli(
    ['analytics', name, '--environment', 'test', '--spec', JSON.stringify(spec)],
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
  return JSON.parse(output);
}
it('inventory with log access avoids audit rejection and lists unregistered and dormant events without private values', async () => {
  await send([
    event(
      'page_viewed',
      0,
      { user_id: 'private-user' },
      { page_path: '/models/[modelId]', amount: 10 },
    ),
    event('page_viewed', 2, {}, { page_path: '/studio' }),
  ]);
  const input = { ...range, time_field: 'occurred_at' };
  const data = await request('analytics/inventory', input);
  expect(data.rows).toContainEqual(
    expect.objectContaining({
      name: 'page_viewed',
      count: 2,
      registered: false,
      with_account: 1,
      fields: expect.arrayContaining([
        expect.objectContaining({ name: 'amount', present: 1, missing: 1 }),
      ]),
    }),
  );
  expect(data.rows).toContainEqual(
    expect.objectContaining({ name: 'smoke_event', count: 0, registered: true }),
  );
  expect(JSON.stringify(data)).not.toContain('private-user');
  expect((await cli('inventory', input)).rows).toEqual(data.rows);
  const issues = await request('analytics/inventory', { ...input, sheet: 'differences' });
  expect(issues.rows).toContainEqual(
    expect.objectContaining({ name: 'page_viewed', issue: '实收未登记', affected: 2 }),
  );
  expect(issues.rows).toContainEqual(
    expect.objectContaining({ name: 'smoke_event', issue: '范围内未收到', affected: 1 }),
  );
  const metrics = await request('analytics/inventory', { ...input, sheet: 'metrics' });
  expect(metrics.rows).toContainEqual(expect.objectContaining({ key: 'views', inputs: 0 }));
  expect(metrics.rows).toContainEqual(
    expect.objectContaining({ key: 'goal.paid', inputs: 0, service: 'api' }),
  );
  expect(
    (await request('analytics/inventory', { ...input, sheet: 'metrics', service: 'web' })).rows.map(
      (row: { key: string }) => row.key,
    ),
  ).not.toContain('goal.paid');
  expect(JSON.stringify([issues, metrics])).not.toContain('private-user');
  await request('analytics/inventory', { ...input, service: 'outside' }, 403);
});
const catalog = 'admin/projects/' + fixture.projectId + '/definitions';
const draft = {
  environment: 'test',
  expected_revision: 1,
  grace_seconds: 1,
  min_coverage: 0.7,
  engaged_seconds: 30,
  route_property: 'page_path',
  pages: [
    {
      key: 'model',
      route: '/models/[modelId]',
      dynamic: true,
      label: '模型详情',
      contents: { a: '模型 A', b: '模型 B' },
    },
    { key: 'studio', route: '/studio', label: '工作台' },
    { key: 'home', route: '/', label: '首页' },
  ],
  actions: {
    registered: 'registration',
    activated: 'activation',
    exposure: 'diagnostic',
    submit: 'action',
    logout: 'logout',
  },
  goals: [
    {
      key: 'paid',
      registration: 'registered',
      label: '成交',
      owner: 'growth',
      entry: 'submit',
      success: 'paid',
      failure: 'failed',
      service: 'api',
      join_property: 'order_id',
      window_seconds: 120,
      amount_property: 'minor',
      currency_property: 'currency',
      refund: 'refund',
      refund_key: 'refund_id',
    },
  ],
};
function page(
  actor: EventContext,
  page_key = 'model',
  content_id: string | undefined = page_key === 'model' ? 'a' : undefined,
) {
  return {
    tab_id: randomUUID(),
    session_id: randomUUID(),
    ...actor,
    page_key,
    content_id,
    page_view_id: randomUUID(),
  };
}
beforeAll(async () => {
  await request(catalog, { ...draft, pages: [...draft.pages, draft.pages[0]] }, 400);
  const saved = await request(catalog, draft, 201);
  expect(saved).toMatchObject({ version: 1, revision: 2 });
  await request(catalog, draft, 409);
  expect((await request('analytics/pages', range)).definition_version).toBe(0);
  const published = await request(catalog + '/1/publish', { expected_revision: 2 });
  expect(published.revision).toBe(3);
});
it('publication is idempotent, the live environment catalog resolves the configured path labels', async () => {
  expect((await request(catalog + '/1/publish', { expected_revision: 2 })).revision).toBe(3);
  const res = await fetch(endpoint + '/v1/analytics/catalog?environment=test', {
    headers: { authorization: 'Bearer ' + fixture.readToken },
  });
  expect(await res.json()).toMatchObject({
    page_labels: {
      'prop.page_path:/models/[modelId]': '模型详情',
      'ctx.page_key:studio': '工作台',
    },
  });
  await request('analytics/pages', { ...range, definition_version: 999 }, 404);
});
it('A: late leave replaces the cumulative lower bound, missing duration is not zero', async () => {
  const a = page({ user_id: 'private-one' }),
    b = page({ user_id: 'private-one' }),
    c = page({ device_id: 'anonymous' }),
    d = page({ user_id: 'private-two' });
  const leave = event('page_leave', 150, a, { duration_ms: 20000 });
  await send([
    event('page_view', 100, a),
    leave,
    event('page_leave', 240, b, { duration_ms: 40000 }),
    event('page_view', 300, c),
    event('page_checkpoint', 305, c, { duration_ms: 5000 }),
    event('page_checkpoint', 315, c, { duration_ms: 15000 }),
    event('page_view', 400, d),
  ]);
  await send([leave, event('page_view', 200, b)]);
  const input = { ...range, from: at(90), to: at(500), group_by: 'content' };
  const report = await request('analytics/pages', input);
  expect(report.alerts).toEqual([{ metric: 'coverage', value: 0.5, threshold: 0.7 }]);
  expect(report.rows).toHaveLength(1);
  expect(report.rows[0]).toMatchObject({
    label: '模型详情 · 模型 A',
    values: {
      views: 4,
      visitors: 3,
      accounts: 2,
      anonymous: 1,
      visible_sum_ms: 60000,
      engaged_rate: 0.5,
      visible_avg_ms: 30000,
      visible_p50_ms: 30000,
      visible_p95_ms: 39000,
    },
    quality: { complete: 2, lower_bound: 1, unknown: 1, coverage: 0.5 },
  });
  expect((await cli('pages', input)).rows).toEqual(report.rows);
  const query = { ...range, from: at(90), to: at(500), page_key: 'model', content_id: 'a' };
  const sample = await request('analytics/visits', { ...query, status: 'complete', limit: 1 });
  expect(sample.total).toBe(2);
  expect(JSON.stringify(sample)).not.toContain('private-one');
  const more = await request('analytics/visits', {
    ...query,
    status: 'complete',
    limit: 1,
    cursor: sample.next_cursor,
  });
  expect([sample.rows[0].duration_ms, more.rows[0].duration_ms].sort((a, b) => a - b)).toEqual([
    20000, 40000,
  ]);
  await request('analytics/visits', { ...query, limit: 1, cursor: sample.next_cursor }, 400);
  await send([event('page_leave', 325, c, { duration_ms: 25000 })]);
  const updated = await request('analytics/pages', input);
  expect(updated.alerts).toHaveLength(0);
  expect(updated.rows[0]).toMatchObject({
    values: { views: 4, visible_sum_ms: 85000, visible_p50_ms: 25000 },
    quality: { coverage: 0.75 },
  });
});
it('B: same-tab successors, unique conversions, affected sessions and matching saved reports', async () => {
  const home = page({ user_id: 'a' }, 'home'),
    model = page(home),
    studio = page(model, 'studio');
  const b = page({ user_id: 'b' }),
    c = page({ user_id: 'c' }),
    last = page(c, 'studio');
  await send([
    event('page_view', 5100, home),
    event('page_view', 5110, model),
    event('page_view', 5120, studio),
    event('submit', 5121, studio, { order_id: 'x' }),
    event('submit', 5122, studio, { order_id: 'x' }),
    event('page_view', 5150, b),
    event('exposure', 5151, b),
    event('page_view', 5160, c),
    event('page_view', 5170, last),
    event('submit', 5171, last, { order_id: 'y' }),
  ]);
  await send(
    [
      event('paid', 5123, { user_id: 'a' }, { order_id: 'x', minor: 1000, currency: 'CNY' }),
      event('paid', 5124, { user_id: 'a' }, { order_id: 'x', minor: 1000, currency: 'CNY' }),
      event('failed', 5172, { user_id: 'c' }, { order_id: 'y' }),
      event(
        'refund',
        5180,
        { user_id: 'a' },
        { order_id: 'x', refund_id: 'r1', minor: 300, currency: 'CNY' },
      ),
    ],
    'api',
  );
  const input = { ...range, from: at(5000), to: at(5200) };
  const data = await request('analytics/pages', input);
  expect(data.totals.values).toMatchObject({
    views: 6,
    visitors: 3,
    sessions: 3,
    depth: 2,
    bounce_rate: 1 / 3,
    error_sessions: 0,
  });
  expect(data.rows[0]).toMatchObject({
    page_key: 'model',
    values: { views: 3, entries: 2, last: 1, last_share: 1 / 3 },
    successors: [{ page_key: 'studio', count: 2, share: 1, coverage: 2 / 3 }],
  });
  const goal = { ...input, page_key: 'model', goal: 'paid' };
  const report = await request('analytics/indicators', goal);
  expect(report.rows[0]).toMatchObject({
    attempts: 3,
    succeeded: 1,
    failed: 1,
    duplicates: 1,
    submitted_sessions: 2,
    successful_sessions: 1,
    success_rate: 0.5,
    overall_rate: 1 / 3,
    money: {
      by_currency: [
        {
          currency: 'CNY',
          gross_minor: '1000',
          net_minor: '700',
          refund_minor: '300',
          orders: 1,
          average_order_minor: '1000.00',
          active_accounts: 2,
          paying_accounts: 1,
          arpu_minor: '500.00',
          arppu_minor: '1000.00',
          repeat_rate: 0,
        },
      ],
    },
  });
  const drill = await request('analytics/visits', { ...goal, outcome: 'success' });
  expect(drill.total).toBe(1);
  expect(drill.rows[0].page_key).toBe('studio');
  const task = await request('analytics/indicators?async=true&save_as=model', goal, 202);
  expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  const job = await fetch(endpoint + '/v1/analytics/jobs/' + task.id + '?environment=test', {
    headers: { authorization: 'Bearer ' + fixture.readToken },
  });
  expect(await job.json()).toMatchObject({ state: 'completed', result: { rows: report.rows } });
  const visitor = await request('analytics/visitors', { ...input, user_id: 'a' });
  const timeline = await cli('journey', { ...input, subject_ref: visitor.rows[0].subject_ref });
  expect(timeline.rows.map((r: Record<string, string>) => r.label)).toEqual([
    '首页',
    '模型详情 · 模型 A',
    '工作台',
  ]);
  expect(timeline.rows[2]).toMatchObject({
    session_status: 'inferred_timeout',
    last_activity: at(5122),
    outcomes: [{ goal: 'paid', status: 'success' }],
  });
});
it('an event without an identifiable subject has no per-user average', async () => {
  await send([event('unidentified', 7000, {})]);
  const result = await request('analytics/query', {
    ...range,
    event_name: 'unidentified',
    time_field: 'occurred_at',
    metric: 'avg_per_user',
  });
  expect(result.rows[0]).toMatchObject({ value: null, event_count: 1, unique_users: 0 });
});
it('rotation must not count a partial visit as complete or an operational bounce', async () => {
  const old = page({ user_id: 'before' }),
    after = { ...page(old), user_id: 'after' };
  await send([
    event('page_view', 8100, old),
    event('page_leave', 8108, old, { duration_ms: 8000, leave_reason: 'identity_change' }),
    event('page_segment', 8108, after),
    event('page_leave', 8119, after, { duration_ms: 9000 }),
  ]);
  const query = { ...range, from: at(8100), to: at(8120) };
  const result = await request('analytics/pages', query);
  expect(result.totals).toMatchObject({
    values: { views: 1, visible_p50_ms: null, bounce_rate: null },
    quality: { coverage: 0, segments: 1, interrupted: 1 },
  });
  const journey = await request('analytics/journey', { ...query, user_id: 'before' });
  expect(journey.rows).toHaveLength(1);
  expect(journey.rows[0]).toMatchObject({ duration_ms: 8000, status: 'interrupted' });
});
it('a repeated page ends one session, prior conversions do not belong to that page', async () => {
  const h = page({ user_id: 'early' }, 'home'),
    m = page(h),
    again = page(m);
  await send([
    event('page_view', 9000, h),
    event('submit', 9004, h, { order_id: 'early' }),
    event('page_view', 9010, m),
    event('page_view', 9020, again),
  ]);
  await send(
    [event('paid', 9006, { user_id: 'early' }, { order_id: 'early', currency: 'CNY', minor: 100 })],
    'api',
  );
  const query = { ...range, page_key: 'model', from: at(9000), to: at(9030) };
  expect
    .soft((await request('analytics/pages', query)).totals.values)
    .toMatchObject({ views: 2, last_share: 1 });
  expect((await request('analytics/indicators', query)).rows[0]).toMatchObject({
    succeeded: 0,
    overall_rate: 0,
  });
});
it('pending windows cannot appear as zero conversion; insufficient permissions never leak identities', async () => {
  const view = page({ user_id: 'pending' });
  const now = Math.floor((Date.now() - Date.parse(at(0))) / 1000);
  await send([
    event('page_view', now - 5, view),
    event('submit', now - 2, view, { order_id: 'pending' }),
  ]);
  const query = { ...range, from: at(now - 10), to: at(now + 1) };
  for (const kind of ['journey', 'visits', 'visitors'])
    await request('analytics/' + kind, query, 403, basic);
  expect(
    (await request('analytics/pages', query, 200, basic)).totals.values.error_sessions,
  ).toBeNull();
  expect((await request('analytics/indicators', query)).rows[0]).toMatchObject({
    pending: 1,
    overall_rate: null,
  });
});
it('underreported final values conflict and parallel tabs do not create a transition', async () => {
  const left = page({ user_id: 'tabs' }),
    right = { ...page(left, 'home'), tab_id: randomUUID() };
  await send([
    event('page_view', 10000, left),
    event('page_checkpoint', 10015, left, { duration_ms: 15000 }),
    event('page_leave', 10025, left, { duration_ms: 10000 }),
    event('page_view', 10001, right),
    event('page_leave', 10002, right, { duration_ms: 0 }),
  ]);
  const result = await request('analytics/pages', { ...range, from: at(10000), to: at(10030) });
  expect(result.totals).toMatchObject({
    successors: [],
    quality: { complete: 1, conflict: 1 },
    values: { visible_p50_ms: 0 },
  });
});
it('same-millisecond ordering follows tab sequence, stale clicks cannot precede a new conversion, carry-in sessions stay separate', async () => {
  const prev = page({ user_id: 'carry' }),
    v = page(prev);
  await send([
    event('page_view', 12000, prev),
    event('page_view', 12010, { ...v, tab_seq: 1 }),
    event('page_leave', 12015, { ...v, tab_seq: 3 }, { duration_ms: 5000 }),
  ]);
  await send([
    event('page_checkpoint', 12015, { ...v, tab_seq: 2 }, { duration_ms: 5000 }),
    event('submit', 12016, v, { order_id: 'stale' }),
  ]);
  await send(
    [
      event(
        'paid',
        12017,
        { user_id: 'carry' },
        { order_id: 'stale', minor: 200, currency: 'USD' },
      ),
    ],
    'api',
  );
  const q = { ...range, from: at(12001), to: at(12100) };
  const r = await request('analytics/pages', q);
  expect.soft(r.totals).toMatchObject({
    values: { sessions: 0, visible_p50_ms: 5000, last: 0, bounce_denominator: 0 },
    quality: { carry_in: 1 },
  });
  expect((await request('analytics/indicators', { ...q, from: at(12000) })).rows[0].succeeded).toBe(
    0,
  );
});
it('C: separates activation from a failed request and keeps currencies and refunds independent', async () => {
  const a = { user_id: 'server-a' },
    b = { user_id: 'server-b' },
    c = { user_id: 'server-c' };
  await send(
    [
      event('registered', 18000, a),
      event('registered', 18001, b),
      event('registered', 18002, c),
      event('submit', 18003, a, { order_id: 'x' }),
      event('failed', 18004, a, { order_id: 'x' }),
      event('submit', 18005, b, { order_id: 'y' }),
      event('paid', 18006, b, { order_id: 'y' }),
      event('activated', 18007, b),
    ],
    'api',
  );
  const stats = await request('analytics/indicators', { ...range, from: at(18000), to: at(18100) });
  expect(stats.growth).toMatchObject({
    registered_accounts: 3,
    activated_accounts: 1,
    activation: [
      { mature: 3, arrivals: 2, succeeded: 1, arrival_rate: 2 / 3, success_rate: 1 / 3 },
    ],
  });
  const p = page(a);
  await send([
    event('page_view', 20000, p),
    event('submit', 20001, p, { order_id: 'domestic' }),
    event('submit', 20002, p, { order_id: 'foreign' }),
  ]);
  await send(
    [
      event('paid', 20003, a, { order_id: 'domestic', minor: 1000, currency: 'CNY' }),
      event('paid', 20004, a, { order_id: 'domestic', minor: 1000, currency: 'CNY' }),
      event('refund', 20005, a, {
        order_id: 'domestic',
        refund_id: 'r2',
        minor: 300,
        currency: 'CNY',
      }),
      event('paid', 20006, a, { order_id: 'foreign', minor: 200, currency: 'USD' }),
    ],
    'api',
  );
  const results = await request('analytics/indicators', {
    ...range,
    from: at(20000),
    to: at(20100),
  });
  expect(results.rows[0]).toMatchObject({
    duplicates: 1,
    succeeded: 2,
    successful_sessions: 1,
    money: {
      by_currency: [
        { currency: 'CNY', gross_minor: '1000', net_minor: '700' },
        { currency: 'USD', gross_minor: '200', net_minor: '200' },
      ],
    },
  });
});
it('three server errors for one verified view affect one session; wrong account and stale page references stay isolated', async () => {
  const view = page({ user_id: 'trouble' }),
    other = page({ user_id: 'other' }),
    third = page({ user_id: 'third' });
  await send([
    event('page_view', 26000, view),
    event('page_view', 26001, other),
    event('page_view', 26002, third),
    event('open_picker', 26003, view),
  ]);
  const errors: TelemetryEvent[] = [view, view, view, third].map((v, i) => ({
    ...event('service_error', 26004 + i, { user_id: 'trouble', page_view_id: v.page_view_id }),
    kind: 'error',
    error: { type: 'Exception', handled: true, mechanism: 'manual', frames: [] },
  }));
  await send(errors, 'api');
  const input = { ...range, from: at(26000), to: at(26100) };
  const r = await request('analytics/pages', input);
  expect.soft(r.totals.values).toMatchObject({ error_sessions: 1, error_rate: 1 / 3 });
  const evidence = await request('analytics/journey', { ...input, user_id: 'trouble' });
  expect(evidence.rows[0].actions.map((a: Record<string, string>) => a.name)).toEqual([
    'open_picker',
    'service_error',
    'service_error',
    'service_error',
  ]);
  expect(evidence.unassigned).toHaveLength(1);
});
it('missing content, unlisted content, unknown routes and conflicts retain distinct drill-downs', async () => {
  const a = page({ user_id: 'mapped' });
  await send([
    event('page_view', 30000, { ...a, content_id: undefined }),
    event('page_view', 30001, page({ user_id: 'unlisted' }, 'model', 'unlisted-value')),
    event('page_view', 30002, page({ user_id: 'mapped' })),
    event('page_view', 30003, page({ user_id: 'unknown' }, 'unmapped')),
    event('page_view', 30004, page({ user_id: 'conflict', route: '/studio' })),
  ]);
  const window = { ...range, from: at(30000), to: at(30100) };
  const templates = await request('analytics/pages', window);
  expect(templates.rows).toHaveLength(3);
  expect(templates.rows[0]).toMatchObject({ label: '模型详情', values: { views: 3, visitors: 2 } });
  const report = await request('analytics/pages', { ...window, group_by: 'content' });
  expect(report.rows.map((r: { label: string }) => r.label)).toEqual([
    '模型详情 · 未采集内容',
    '模型详情 · 未登记内容',
    '模型详情 · 模型 A',
    '未登记页面',
    '页面定义冲突',
  ]);
  expect(JSON.stringify(report)).not.toContain('unlisted-value');
  for (const { page_key, content_id, mapping, label } of report.rows) {
    const visits = await request('analytics/visits', { ...window, page_key, content_id, mapping });
    expect(visits.total).toBe(1);
    expect(visits.rows[0].label).toBe(label);
  }
});

it('calendar activity resets on Monday, counts a repeat once and leaves incomplete rolling windows unavailable', async () => {
  const end = Date.UTC(2026, 7, 4);
  const rangeEnding = (days: number) => ({
    environment: 'test',
    from: new Date(end - days * 86400000).toISOString(),
    to: new Date(end).toISOString(),
  });
  const rows = [
    ['a', 1],
    ['a', 2],
    ['b', 3],
    ['c', 86401],
    ['d', 5 * 86400],
    ['e', 30 * 86400],
  ] as const;
  await send(
    rows.map(([user_id, seconds]) =>
      event('submit', (end - Date.UTC(2026, 1, 1)) / 1000 - seconds, { user_id }),
    ),
  );
  const full = await request('analytics/indicators', rangeEnding(30));
  expect(full.growth).toMatchObject({
    active_accounts: 5,
    periods: {
      day: '2026-08-03',
      daily: 2,
      week_to_date: 2,
      month_to_date: 3,
      rolling_7: 4,
      rolling_30: 5,
      stickiness: 0.4,
    },
  });
  const partial = await request('analytics/indicators', rangeEnding(1));
  expect(partial.growth.periods).toMatchObject({
    daily: 2,
    week_to_date: 2,
    month_to_date: null,
    rolling_7: null,
    rolling_30: null,
    stickiness: null,
  });
});

it('coverage alert recovers once on a measured return above the threshold', async () => {
  await request(
    'alerts/rules',
    {
      environment: 'test',
      name: 'Coverage',
      kind: 'data_quality',
      cooldown_seconds: 0,
      channels: [{ type: 'webhook', url: 'http://127.0.0.1:8765/notify' }],
    },
    201,
  );
  const v = page({ user_id: 'threshold' });
  await send([event('page_view', 36000, v)]);
  const job = await request(
    'analytics/pages?async=true',
    { ...range, from: at(36000), to: at(36100) },
    202,
  );
  const refresh = async () => {
    await request('analytics/jobs/' + job.id + '/refresh?environment=test', {});
    expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  };
  expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  await send([event('page_leave', 36010, v, { duration_ms: 9000 })]);
  await refresh();
  await refresh();
  const sql = new Client({ connectionString: db.url });
  try {
    await sql.connect();
    const result = await sql.query(
      "SELECT payload FROM telemetry.alert_outbox WHERE payload->>'job_id'=$1 ORDER BY (payload->>'version')::integer",
      [job.id],
    );
    expect(result.rows.map((row) => row.payload)).toEqual([
      { kind: 'data_quality', job_id: job.id, version: 1, alerts: 1 },
      { kind: 'data_quality', job_id: job.id, version: 2, alerts: 0, recovered: true },
    ]);
  } finally {
    await sql.end();
  }
});
