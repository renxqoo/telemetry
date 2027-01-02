import { sampleCases, arb, forAllAsync, samples } from '../support/property.js';
import { Client } from 'pg';
import { startPostgres } from '../support/postgres.js';
import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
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
project.query_quota = { requests_per_second: 500, burst: 1000 };
const account = project.service_accounts[1]!;
account.permissions.push('admin:control', 'read:journeys', 'read:logs', 'manage:alerts');
const limited = createTestConfiguration();
project.service_accounts.push({
  ...limited.configuration.projects[0]!.service_accounts[1]!,
  key_id: 'basic',
  permissions: ['read:events'],
});
const basic = limited.readToken.replace('reader.', 'basic.');
const another = createTestConfiguration();
const otherProject = another.configuration.projects[0]!;
otherProject.browser_keys[0]!.key = 'pub_other';
for (const key of otherProject.service_accounts) key.key_id = 'other_' + key.key_id;
otherProject.policy_mode = 'standard';
const otherToken = another.readToken.replace('reader.', 'other_reader.');
fixture.configuration.projects.push(otherProject);
project.environments.push('preview');
account.environments.push('preview');
const config = createConfigManager(fixture.configuration);
let reader: ReturnType<typeof createPostgresStore>,
  writer: ReturnType<typeof createPostgresStore>,
  api: ReturnType<typeof createQueryApi>,
  db: Awaited<ReturnType<typeof startPostgres>>;
const op = () => ({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal });
let endpoint: string;
let afterReceipts = 0;
beforeAll(async () => {
  db = await startPostgres();
  const connectionString = db.url;
  await migrate(connectionString);
  const database = { connectionString, profile: 'development' as const, nodeId: 'operations' };
  reader = createPostgresStore({ ...database, role: 'query', instanceId: 'journeys-reader' });
  writer = createPostgresStore({ ...database, role: 'collector', instanceId: 'journeys-writer' });
  api = createQueryApi({
    now: () => Math.max(Date.now(), afterReceipts),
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
async function send(
  events: TelemetryEvent[],
  service = 'web',
  projectId = fixture.projectId,
  environment = 'test',
  source: 'browser' | 'server' = service === 'web' ? 'browser' : 'server',
) {
  const { acknowledged } = await writer.writer.appendBatch(
    {
      scope: {
        projectId,
        environment,
        service,
        source,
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
  for (const receipt of acknowledged)
    afterReceipts = Math.max(afterReceipts, Date.parse(receipt.received_at) + 1);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(afterReceipts), { interval: 1 });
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
      'unregistered_view',
      0,
      { user_id: 'private-user' },
      { page_path: '/models/[modelId]', amount: 10 },
    ),
    event('unregistered_view', 2, {}, { page_path: '/studio' }),
  ]);
  const input = { ...range, time_field: 'occurred_at' };
  const data = await request('analytics/inventory', input);
  expect(data.rows).toContainEqual(
    expect.objectContaining({
      name: 'unregistered_view',
      count: 2,
      registered: false,
      with_account: 1,
      with_route: 2,
      resolved_pages: 2,
      resolved_content: 0,
      page_role: null,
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
    expect.objectContaining({ name: 'unregistered_view', issue: '实收未登记', affected: 2 }),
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
      url_template: 'https://example.org/models/{content_id}',
      content_property: 'model_slug',
      contents: { a: '模型 A', b: '模型 B', '42': '数字', true: '布尔' },
    },
    {
      key: 'studio',
      route: '/studio',
      label: '工作台',
      url_template: 'https://example.org/studio',
    },
    { key: 'home', route: '/', label: '首页' },
    {
      key: 'article',
      route: '/blog/[slug]',
      label: '技术文章',
      dynamic: true,
      content_property: 'article_slug',
      url_template: 'https://example.org/blog/{content_id}',
      contents: { 文章: '文章标题' },
    },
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
      ltv_days: 7,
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
  for (const url_template of [
    'https://example.org/?token=secret',
    'https://user@example.org/{content_id}',
    'https://example.org/{content_id}/../profile',
    'https://example.org/static',
    'https://example.org/{content_id}#frag',
    'javascript:alert(1)',
  ]) {
    await request(catalog, { ...draft, pages: [{ ...draft.pages[0], url_template }] }, 400);
  }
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
      'page_url:https://example.org/models/b': '模型详情 · 模型 B',
    },
  });
  await request('analytics/pages', { ...range, definition_version: 999 }, 404);
});
it('event groups separate concrete URLs under one route and drill down without exposing unknown content', async () => {
  const route = '/models/[modelId]';
  await send([
    event('detail_open', 6100, { route, user_id: 'reader-a', content_id: 'a' }),
    event('detail_open', 6101, { page_key: 'model', user_id: 'reader-a', content_id: 'a' }),
    event('detail_open', 6102, { user_id: 'reader-b' }, { page_path: route, model_slug: 'b' }),
    event('detail_open', 6103, { route, content_id: 'private-token' }),
    event('detail_open', 6104, { route, page_key: 'studio', content_id: 'a' }),
    event('detail_open', 6105, { route: '/studio' }),
    event('detail_open', 6106, { route: '/blog/[slug]' }, { article_slug: '文章' }),
  ]);
  const query = {
    ...range,
    event_name: 'detail_open',
    time_field: 'occurred_at',
    metric: 'unique_users',
    group_by: ['page_url'],
  };
  const result = await request('analytics/query', query);
  expect(result.rows).toHaveLength(5);
  expect(result.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        group: { page_url: 'https://example.org/models/a' },
        event_count: 2,
        unique_users: 1,
      }),
      expect.objectContaining({
        group: { page_url: 'https://example.org/models/b' },
        event_count: 1,
        unique_users: 1,
      }),
      expect.objectContaining({
        group: { page_url: 'https://example.org/studio' },
        event_count: 1,
      }),
      expect.objectContaining({
        group: { page_url: 'https://example.org/blog/%E6%96%87%E7%AB%A0' },
        event_count: 1,
      }),
      expect.objectContaining({ group: { page_url: 'unknown' }, event_count: 2 }),
    ]),
  );
  const selected = await request('analytics/query', {
    ...query,
    group_by: ['name'],
    filters: [{ field: 'page_url', op: 'eq', value: 'https://example.org/models/a' }],
  });
  expect(selected.rows).toMatchObject([{ group: { name: 'detail_open' }, event_count: 2 }]);
});
it.each([
  ['numeric', { model_slug: 42 }, {}, null, 5000000],
  ['boolean', { model_slug: true }, {}, null, 5000010],
  ['string', { model_slug: '42' }, {}, 'https://example.org/models/42', 5000020],
  ['explicit', { model_slug: false }, { content_id: 'b' }, 'https://example.org/models/b', 5000030],
  ['conflict', {}, { page_key: 'home', page_url: 'https://example.org/news' }, null, 5000040],
  ...samples(501, 10, (rng) => {
    const content_id = rng.pick(['a', 'b', '42', 'true']);
    const override = rng.bool();
    const slug = rng.pick([true, 42, content_id, 'other_' + arb.hex(8)(rng)]);
    const id = override ? content_id : slug === content_id ? content_id : null;
    return {
      props: { model_slug: slug },
      extra: override ? { content_id } : {},
      url: id ? 'https://example.org/models/' + id : null,
    };
  }).map(
    ({ props, extra, url }, i) => ['generated-' + i, props, extra, url, 5000050 + 10 * i] as const,
  ),
] as const)(
  'URL grouping, filtering and visit evidence disagree for %s input',
  async (_key, props, extra, url, seconds) => {
    await send([event('page_viewed', seconds, { route: '/models/[modelId]', ...extra }, props)]);
    const scope = { ...range, from: at(seconds), to: at(seconds + 1) };
    const query = {
      ...scope,
      event_name: 'page_viewed',
      metric: 'count',
      time_field: 'occurred_at',
      group_by: ['page_url'],
    };
    const grouped = await request('analytics/query', query);
    expect((await request('analytics/visits', scope)).rows).toMatchObject([{ page_url: url }]);
    expect(grouped.rows).toMatchObject([{ group: { page_url: url ?? 'unknown' }, event_count: 1 }]);
    const filtered = await request('analytics/query', {
      ...query,
      filters: [
        {
          field: 'page_url',
          op: 'eq',
          value:
            url ??
            ('page_url' in extra
              ? extra.page_url
              : 'https://example.org/models/' + String(Object.values(props)[0])),
        },
      ],
    });
    expect(filtered.rows).toHaveLength(url ? 1 : 0);
  },
);

it('same-millisecond actions before a selected page cannot convert it in any delivery order', async () => {
  const cases = [
    { seq: 1, order: [0, 1, 2] },
    { seq: 1, order: [2, 1, 0] },
    ...samples(510, 10, (rng) => ({ seq: rng.int(1, 10000), order: rng.shuffle([0, 1, 2]) })),
  ];
  for (const [index, { seq, order }] of cases.entries()) {
    const start = 5100000 + index * 1000;
    const user_id = 'ordered-' + start;
    const home = page({ user_id }, 'home');
    const model = page(home);
    const events = [
      event('page_viewed', start, { ...home, tab_seq: seq }),
      event('submit', start, { ...home, tab_seq: seq + 1 }, { order_id: user_id }),
      event('page_viewed', start, { ...model, tab_seq: seq + 2 }),
    ];
    await send(order.map((i) => events[i]!));
    await send(
      [event('paid', start + 1, { user_id }, { order_id: user_id, currency: 'USD', minor: 10 })],
      'api',
    );
    const input = { ...range, from: at(start), to: at(start + 2) };
    expect((await request('analytics/indicators', input)).rows[0]).toMatchObject({ succeeded: 1 });
    expect(
      (await request('analytics/indicators', { ...input, page_key: 'model' })).rows[0],
    ).toMatchObject({ attempts: 0, succeeded: 0 });
  }
});

it.each(sampleCases(520, 10, arb.int(1, 115), 5, 10, 11, 115))(
  'a page change at +%is cannot hide an in-window conversion after the report cutoff',
  async (delay) => {
    const start = 5200000 + delay * 1000;
    const user_id = 'follow-' + delay;
    const home = page({ user_id }, 'home');
    const model = page(home);
    await send([
      event('page_viewed', start, home),
      event('page_viewed', start + delay, model),
      event('submit', start + 116, model, { order_id: user_id }),
    ]);
    await send(
      [event('paid', start + 117, { user_id }, { order_id: user_id, currency: 'USD', minor: 10 })],
      'api',
    );
    const input = { ...range, from: at(start), to: at(start + 10), page_key: 'home' };
    const result = await request('analytics/indicators', input);
    expect(result.totals.values.views).toBe(1);
    expect(result.rows[0]).toMatchObject({ attempts: 1, succeeded: 1, overall_rate: 1 });
    expect(
      (await request('analytics/visits', { ...input, goal: 'paid', outcome: 'success' })).rows,
    ).toMatchObject([{ page_key: 'model', actions: [] }]);
  },
);

it.each(sampleCases(540, 8, arb.int(2, 24), 0, 1, 3))(
  'a later retry on another tab cannot erase an earlier success or move its drilldown (%i retries)',
  async (retries) => {
    const start = 5400000 + retries * 1000;
    const user_id = 'retry-' + retries;
    const home = page({ user_id }, 'home');
    const model = page({ ...home, tab_id: randomUUID() });
    const attempts = [
      event('page_viewed', start, home),
      event('page_viewed', start + 1, model),
      event('submit', start + 2, model, { order_id: user_id }),
      ...Array.from({ length: retries }, (_, i) =>
        event('submit', start + 4 + i, home, { order_id: user_id }),
      ),
    ];
    for (let i = 0; i < attempts.length; i += 20) await send(attempts.slice(i, i + 20));
    await send(
      [event('paid', start + 3, { user_id }, { order_id: user_id, currency: 'USD', minor: 10 })],
      'api',
    );
    const input = { ...range, from: at(start), to: at(start + 30) };
    const result = await request('analytics/indicators', input);
    expect(result.rows[0]).toMatchObject({
      attempts: 1 + retries,
      succeeded: 1,
      mean_success_ms: 1000,
    });
    expect(
      (await request('analytics/visits', { ...input, goal: 'paid', outcome: 'success' })).rows,
    ).toMatchObject([{ page_key: 'model' }]);
  },
);

it('a tab sequence at or before the claimed page cannot convert even when the wall clock advances', async () => {
  let start = 5800000;
  async function check({ first, seq, delay }: { first: number; seq: number; delay: number }) {
    start += 100;
    const valid = seq > first;
    const actor = { user_id: 'seq-' + seq };
    const v = page(actor);
    await send([
      event('submit', start + delay / 1000, { ...v, tab_seq: seq }, { order_id: actor.user_id }),
      event('page_viewed', start, { ...v, tab_seq: first }),
    ]);
    await send(
      [event('paid', start + 1, actor, { order_id: actor.user_id, minor: 100, currency: 'USD' })],
      'api',
    );
    const input = { ...range, from: at(start), to: at(start + 2) };
    const journey = await request('analytics/journey', { ...input, ...actor });
    expect(journey.rows[0].actions).toHaveLength(!valid ? 0 : 1);
    expect(journey.unassigned_total).toBe(!valid ? 2 : 1);
    expect(journey.unassigned.map((f: { name: string }) => f.name)).toEqual(
      !valid ? ['submit', 'paid'] : ['paid'],
    );
    expect((await request('analytics/indicators', input)).rows[0].succeeded).toBe(!valid ? 0 : 1);
  }
  for (const seq of [1, 3]) await check({ seq, first: 2, delay: 0 });
  await forAllAsync(
    (rng) => {
      const first = rng.int(2, 100000);
      return {
        first,
        seq: rng.pick([first, first - rng.int(1, first - 1), first + rng.int(1, 500)]),
        delay: rng.int(1, 999),
      };
    },
    check,
    { runs: 16 },
  );
});

it('an action sequenced at or after its leave cannot convert even when its timestamp is earlier', async () => {
  let t = 8760000;
  await forAllAsync(
    arb.int(3, 100000),
    async (end, rng) => {
      for (const seq of [end - 1, end, end + 1]) {
        t += 100;
        const user_id = 'leave-' + t;
        const view = page({ user_id });
        await send(
          rng.shuffle([
            event('page_viewed', t, { ...view, tab_seq: 1 }),
            event('submit', t + 1, { ...view, tab_seq: seq }, { order_id: user_id }),
            event('page_leave', t + 2, { ...view, tab_seq: end }, { duration_ms: 1000 }),
          ]),
        );
        await send(
          [event('paid', t + 3, { user_id }, { order_id: user_id, minor: 100, currency: 'USD' })],
          'api',
        );
        const input = { ...range, from: at(t), to: at(t + 4), user_id };
        const journey = await request('analytics/journey', input);
        const valid = seq < end;
        expect(journey.rows[0].status).toBe('complete');
        expect(journey.rows[0].actions).toHaveLength(valid ? 1 : 0);
        expect(journey.unassigned.map((f: { name: string }) => f.name).sort()).toEqual(
          valid ? ['paid'] : ['paid', 'submit'],
        );
        expect(journey.overview.successes).toBe(valid ? 1 : 0);
      }
    },
    { runs: 5 },
  );
});

it('duration evidence partitions real views and exact URL drilldowns preserve the complete sample', async () => {
  let start = 6000000;
  await forAllAsync(
    (rng) => ({
      visible: rng.int(0, 9000),
      delay: rng.int(10, 25),
      slug: rng.pick(['blue', '%62lue', 'blue/', 'red', '%72ed']),
    }),
    async ({ visible, delay, slug }, rng) => {
      start += 1000;
      const url = 'https://shop.example/items/' + slug;
      const ctx = {
        ...page({ user_id: 'reader-' + start }),
        page_key: undefined,
        page_url: url,
        route: '/items/[content]',
        content_id: decodeURIComponent(slug.replace('/', '')),
      };
      const other = { ...ctx, page_view_id: randomUUID() };
      const evidence = [
        event('page_viewed', start, { ...ctx, tab_seq: 1 }),
        event('page_checkpoint', start + 10, { ...ctx, tab_seq: 2 }, { duration_ms: visible }),
        event('page_leave', start + delay, { ...ctx, tab_seq: 3 }, { duration_ms: visible }),
        event('page_viewed', start + 30, { ...other, tab_seq: 4 }),
        event('page_checkpoint', start + 40, { ...other, tab_seq: 5 }, { duration_ms: 9000 }),
        event('page_leave', start + 50, { ...other, tab_seq: 6 }, { duration_ms: 1 }),
        event('page_leave', start + 1, page({}, 'studio'), { duration_ms: 8000 }),
      ];
      await send(rng.shuffle(evidence));
      const scope = {
        ...range,
        from: at(start),
        to: at(start + 60),
        group_by: 'content',
        page_url: url,
      };
      const report = await request('analytics/pages', scope);
      expect(report.rows).toMatchObject([
        {
          page_url: url,
          values: { views: 2, visitors: 1, visible_sum_ms: visible, visible_p50_ms: visible },
          quality: { complete: 1, conflict: 1, coverage: 0.5 },
        },
      ]);
      expect(report.orphan_leaves.count).toBe(0);
      const { page_key, content_id, mapping, page_url } = report.rows[0];
      const details = await request('analytics/visits', {
        ...scope,
        page_key,
        content_id,
        mapping,
        page_url,
      });
      expect(details.rows).toMatchObject([
        { page_url: url, status: 'complete', duration_ms: visible },
        { page_url: url, status: 'conflict', duration_ms: null },
      ]);
    },
    { runs: 12 },
  );
});

it('reordered duplicate confirmations conserve per-currency net and cohort value, excluding the end instant', async () => {
  let start = 6500000;
  await forAllAsync(
    (rng) => ({
      gross: rng.int(20, 100000),
      refund: rng.int(0, 20),
      copies: rng.int(1, 4),
      currency: rng.pick(['CNY', 'USD', 'JPY']),
    }),
    async ({ gross, refund, copies, currency }, rng) => {
      start += 1000;
      const actor = { user_id: 'cohort-' + start };
      const order = { order_id: actor.user_id, minor: gross, currency };
      const events = [
        event('registered', start, actor),
        event('registered', start + 1, actor),
        event('registered', start, { user_id: 'unpaid-' + start }),
        ...Array.from({ length: copies }, (_, i) => event('paid', start + i + 2, actor, order)),
        ...Array.from({ length: copies }, (_, i) =>
          event('refund', start + i + 10, actor, {
            ...order,
            minor: refund,
            refund_id: actor.user_id,
          }),
        ),
        event('paid', start + 7 * 86400, actor, { ...order, order_id: 'late-' + start }),
      ];
      await send(rng.shuffle(events), 'api');
      const data = await request('analytics/indicators', {
        ...range,
        from: at(start),
        to: at(start + 20),
      });
      const balance = {
        currency,
        orders: 1,
        gross_minor: String(gross),
        refund_minor: String(refund),
        net_minor: String(gross - refund),
      };
      expect(data.growth.revenue[0].by_currency).toMatchObject([balance]);
      expect(data.growth.lifetime[0]).toMatchObject({
        status: 'observed',
        cohort: 2,
        by_currency: [{ ...balance, ltv_minor: ((gross - refund) / 2).toFixed(2) }],
      });
    },
    { runs: 12 },
  );
});
it('unconfigured URLs do not collapse across content, titles, domains or drilldowns', async () => {
  const viewed = (slug: string, host = 'shop.example') => ({
    ...page({ user_id: 'visitor' }, 'unused'),
    page_key: undefined,
    route: '/items/[content]',
    content_id: slug,
    page_url: 'https://' + host + '/items/' + slug,
    page_title: slug === 'blue' ? 'Blue cup' : 'Red cup',
  });
  const blue = viewed('blue'),
    red = viewed('red'),
    other = viewed('blue', 'edu.example');
  await send([
    event('page_viewed', 4600, { ...blue, page_title: undefined }),
    event('page_checkpoint', 4601, blue, { duration_ms: 1000 }),
    event('page_leave', 4612, blue, { duration_ms: 12000 }),
    event('page_viewed', 4620, red),
    event('page_leave', 4640, red, { duration_ms: 20000 }),
    event('page_viewed', 4650, other),
  ]);
  const q = { ...range, from: at(4599), to: at(4690), definition_version: 0 };
  const data = await request('analytics/pages', { ...q, group_by: 'content' });
  expect(data.rows).toHaveLength(3);
  expect(data.totals.values).toMatchObject({
    views: 3,
    visitors: 1,
    visible_sum_ms: 32000,
    visible_p50_ms: 16000,
  });
  const r = data.rows.find((v: Record<string, string>) => v.page_url === blue.page_url);
  expect(r).toMatchObject({
    label: 'Blue cup',
    content_id: 'blue',
    values: { views: 1, visible_sum_ms: 12000 },
  });
  expect(
    (await request('analytics/visits', { ...q, page_key: r.page_key, content_id: r.content_id }))
      .rows,
  ).toMatchObject([{ label: 'Blue cup', duration_ms: 12000 }]);
  const templates = await request('analytics/pages', { ...q, group_by: 'template' });
  expect(templates.rows).toHaveLength(2);
  const counts = await request('analytics/query', {
    ...range,
    from: q.from,
    to: q.to,
    event_name: 'page_viewed',
    time_field: 'occurred_at',
    metric: 'count',
    group_by: ['page_url'],
  });
  expect(counts.rows).toHaveLength(3);
  expect(counts.rows).toContainEqual(
    expect.objectContaining({
      group: { page_url: blue.page_url },
      page_title: 'Blue cup',
      event_count: 1,
    }),
  );
});
it('A: late leave replaces the cumulative lower bound, missing duration is not zero', async () => {
  const a = page({ user_id: 'private-one' }),
    b = page({ user_id: 'private-one' }),
    c = page({ device_id: 'anonymous' }),
    d = page({ user_id: 'private-two' });
  const leave = event('page_leave', 150, a, { duration_ms: 20000 });
  await send([
    event('page_viewed', 100, a),
    leave,
    event('page_leave', 240, b, { duration_ms: 40000 }),
    event('page_viewed', 300, c),
    event('page_checkpoint', 305, c, { duration_ms: 5000 }),
    event('page_checkpoint', 315, c, { duration_ms: 15000 }),
    event('page_viewed', 400, d),
  ]);
  await send([leave, event('page_viewed', 200, b)]);
  const input = { ...range, from: at(90), to: at(500), group_by: 'content' };
  const report = await request('analytics/pages', input);
  expect(report.alerts).toEqual([{ metric: 'coverage', value: 0.5, threshold: 0.7 }]);
  expect(report.rows).toHaveLength(1);
  expect(report.rows[0]).toMatchObject({
    label: '模型详情 · 模型 A',
    route: '/models/[modelId]',
    page_url: 'https://example.org/models/a',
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
  expect(sample.rows[0].page_url).toBe('https://example.org/models/a');
  const templates = await request('analytics/pages', { ...input, group_by: 'template' });
  expect(templates.rows[0].page_url).toBeNull();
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
    event('page_viewed', 5100, home),
    event('page_viewed', 5110, model),
    event('web_vital', 5111, model, { metric: 'LCP', value: 300 }),
    event('web_vital', 5112, model, { metric: 'LCP', value: 400 }),
    event('page_viewed', 5120, studio),
    event('submit', 5121, studio, { order_id: 'x' }),
    event('submit', 5122, studio, { order_id: 'x' }),
    event('page_viewed', 5150, b),
    event('exposure', 5151, b),
    event('web_vital', 5152, b, { metric: 'LCP', value: 1200 }),
    event('page_viewed', 5160, c),
    event('page_viewed', 5170, last),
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
    predecessors: [{ page_key: 'home', count: 1 }],
    vitals: [{ metric: 'LCP', samples: 2, p75: 1000 }],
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
    event('page_viewed', 8100, old),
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
    event('page_viewed', 9000, h),
    event('submit', 9004, h, { order_id: 'early' }),
    event('page_viewed', 9010, m),
    event('page_viewed', 9020, again),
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
    event('page_viewed', now - 5, view),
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
    event('page_viewed', 10000, left),
    event('page_checkpoint', 10015, left, { duration_ms: 15000 }),
    event('page_leave', 10025, left, { duration_ms: 10000 }),
    event('page_viewed', 10001, right),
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
    event('page_viewed', 12000, prev),
    event('page_viewed', 12010, { ...v, tab_seq: 1 }),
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
    event('page_viewed', 20000, p),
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
    event('page_viewed', 26000, view),
    event('page_viewed', 26001, other),
    event('page_viewed', 26002, third),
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
    event('page_viewed', 30000, { ...a, content_id: undefined }),
    event('page_viewed', 30001, page({ user_id: 'unlisted' }, 'model', 'unlisted-value')),
    event('page_viewed', 30002, page({ user_id: 'mapped' })),
    event('page_viewed', 30003, page({ user_id: 'unknown' }, 'unmapped')),
    event('page_viewed', 30004, page({ user_id: 'conflict', route: '/studio' })),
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

let coverageAlerts: Promise<unknown> | undefined;
function enableCoverageAlerts() {
  return (coverageAlerts ??= request(
    'alerts/rules',
    {
      environment: 'test',
      name: 'Coverage',
      kind: 'data_quality',
      cooldown_seconds: 0,
      channels: [{ type: 'webhook', url: 'http://127.0.0.1:8765/notify' }],
    },
    201,
  ));
}
it('coverage alert recovers once on a measured return above the threshold', async () => {
  await enableCoverageAlerts();
  const v = page({ user_id: 'threshold' });
  await send([event('page_viewed', 36000, v)]);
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

it('conflicting refunds must not silently count the first amount and duplicate delivery must not double pay', async () => {
  const actor = { user_id: 'r-conflict' };
  const view = page(actor);
  await send([
    event('page_viewed', 40000, view),
    event('submit', 40001, view, { order_id: 'ambiguous' }),
  ]);
  await send(
    [
      event('paid', 40002, actor, { order_id: 'ambiguous', minor: 1000, currency: 'CNY' }),
      ...[100, 250].map((minor, i) =>
        event('refund', 40003 + i, actor, {
          order_id: 'ambiguous',
          refund_id: 'dup',
          minor,
          currency: 'CNY',
        }),
      ),
    ],
    'api',
  );
  const result = await request('analytics/indicators', {
    ...range,
    from: at(40000),
    to: at(40020),
  });
  expect(result.rows[0]).toMatchObject({
    succeeded: 1,
    money: { refund_conflicts: 1, by_currency: [{ gross_minor: '1000', net_minor: null }] },
  });
});

it('seven-day realised LTV counts the entire registration cohort once, honours the exclusive end, and reconciles the saved report', async () => {
  const a = { user_id: 'ltv-a' },
    b = { user_id: 'ltv-b' },
    c = { user_id: 'ltv-c' };
  const start = 1200000;
  const q = { ...range, from: at(start), to: at(start + 60) };
  const sale = { minor: 1000, currency: 'CNY', order_id: 'L1' };
  const refund = { ...sale, minor: 200, refund_id: 'R1' };
  await send(
    [
      event('registered', start, a),
      event('registered', start + 1, a),
      event('registered', start + 2, b),
      event('registered', start + 3, c),
      event('paid', start + 10, a, sale),
      event('paid', start + 12, a, sale),
      event('refund', start + 2 * 86400, a, refund),
      event('refund', start + 2 * 86400 + 1, a, refund),
      event('paid', start + 3 * 86400, a, { ...sale, minor: 201, order_id: 'L2' }),
      event('paid', start + 4 * 86400, b, { ...sale, minor: 60, order_id: 'L3', currency: 'USD' }),
      event('paid', start + 7 * 86400, a, { ...sale, order_id: 'excluded' }),
    ],
    'api',
  );
  await send([event('paid', start + 11, a, { ...sale, order_id: 'browser' })]);
  const data = await request('analytics/indicators', q);
  const expected = [
    {
      cohort: 3,
      days: 7,
      pending: 0,
      status: 'observed',
      duplicates: 2,
      by_currency: [
        {
          currency: 'CNY',
          orders: 2,
          gross_minor: '1201',
          refund_minor: '200',
          net_minor: '1001',
          ltv_minor: '333.67',
          repeat_rate: 1,
        },
        { currency: 'USD', orders: 1, net_minor: '60', ltv_minor: '20.00' },
      ],
    },
  ];
  expect(data.growth.lifetime).toMatchObject(expected);
  expect((await cli('indicators', q)).growth.lifetime).toEqual(data.growth.lifetime);
  expect((await request('analytics/indicators', { ...q, service: 'web' })).growth.lifetime).toEqual(
    [],
  );
  const job = await request('analytics/indicators?async=true', q, 202);
  expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  const saved = await readJob(job.id);
  expect(saved.result.growth.lifetime).toMatchObject(expected);
});
async function readJob(id: string) {
  const res = await fetch(endpoint + '/v1/analytics/jobs/' + id + '?environment=test', {
    headers: { authorization: 'Bearer ' + fixture.readToken },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, any>;
}
it('unmatured cohorts and over-refunds do not yield a misleading LTV', async () => {
  const a = { user_id: 'ltv-incomplete' };
  const now = Math.floor((Date.now() - Date.UTC(2026, 1, 1)) / 1000);
  const sale = { order_id: 'unsettled', minor: 21, currency: 'CNY' };
  await send(
    [
      event('registered', now - 100, a),
      event('paid', now - 40, a, sale),
      event('registered', 2000000, a),
      event('paid', 2000010, a, sale),
      event('refund', 2000011, a, { ...sale, minor: 22, refund_id: 'excess' }),
    ],
    'api',
  );
  const read = async (start: number) =>
    (await request('analytics/indicators', { ...range, from: at(start), to: at(start + 100) }))
      .growth.lifetime[0];
  expect(await read(now - 100)).toMatchObject({
    cohort: 1,
    pending: 1,
    status: 'pending',
    by_currency: [{ ltv_minor: null }],
  });
  expect(await read(2000000)).toMatchObject({
    status: 'incomplete',
    refund_conflicts: 1,
    by_currency: [{ ltv_minor: null, net_minor: null }],
  });
});

it('owned historical reports migrate atomically, preserve frozen counts, reject stale previews and support rollback and seal', async () => {
  const seconds = Math.floor((Date.now() - Date.UTC(2026, 1, 1)) / 1000) - 7200;
  const window = { environment: 'test', from: at(seconds), to: at(seconds + 120) };
  const a = page({ user_id: 'report-owner' });
  await send([
    event('page_viewed', seconds + 1, a),
    event('page_leave', seconds + 31, a, { duration_ms: 27000 }),
  ]);
  const original = await request(
    'analytics/query?async=true',
    {
      ...window,
      kind: 'event',
      event_name: 'page_viewed',
      metric: 'count',
      time_field: 'occurred_at',
    },
    202,
  );
  const execute = async () => expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  await execute();
  const first = await readJob(original.id);
  expect(first).toMatchObject({
    state: 'completed',
    version: 1,
    result: { rows: [{ event_count: 1 }] },
  });
  const q = { id: original.id, environment: 'test', version: 1, action: 'preview' };
  const path = 'analytics/migration';
  await request(path, q, 404, basic);
  const plan = await cli('migration', q);
  expect(plan).toMatchObject({
    ready: true,
    definition_version: 1,
    before: 1,
    after: 1,
    quality: { complete: 1 },
  });
  await request(path, { ...q, action: 'apply', digest: '0'.repeat(64) }, 409);
  const change = { ...q, action: 'apply', digest: plan.digest };
  const concurrent = await Promise.all(
    [change, change].map((body) =>
      fetch(endpoint + '/v1/' + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    ),
  );
  expect(concurrent.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
  const migrated = await readJob(q.id);
  expect(migrated).toMatchObject({
    kind: 'pages',
    version: 2,
    result: { definition_version: 1, totals: { values: { views: 1, visible_sum_ms: 27000 } } },
    history: [{ version: 1, reversible: true }],
  });
  const history = await fetch(
    endpoint + '/v1/analytics/jobs/' + q.id + '?environment=test&version=1',
    { headers: { authorization: 'Bearer ' + fixture.readToken } },
  );
  expect(await history.json()).toMatchObject({
    kind: 'query',
    version: 1,
    state: 'archived',
    result: first.result,
  });
  expect(await request(path, { ...q, version: 2, source_version: 1, action: 'rollback' })).toEqual({
    version: 3,
  });
  expect(await readJob(q.id)).toMatchObject({ kind: 'query', version: 3, result: first.result });
  const fresh = await request(path, { ...q, version: 3 });
  await request(path, { ...change, version: 3, digest: fresh.digest });
  await request(path, { ...q, version: 4, source_version: 3, action: 'seal' });
  await request(path, { ...q, version: 4, source_version: 3, action: 'rollback' }, 409);
  expect((await readJob(q.id)).history.every((h: { reversible: boolean }) => !h.reversible)).toBe(
    true,
  );
  await request('analytics/jobs/' + q.id + '/refresh?environment=test', {});
  await execute();
  expect(await readJob(q.id)).toMatchObject({
    kind: 'pages',
    version: 5,
    result: { definition_version: 1, totals: { values: { views: 1 } } },
  });
  const superset = await request(
    'analytics/query?async=true',
    {
      ...window,
      kind: 'event',
      event_names: ['page_viewed', 'other_view'],
      time_field: 'occurred_at',
      metric: 'count',
    },
    202,
  );
  await execute();
  expect((await request(path, { ...q, id: superset.id })).ready).toBe(false);
  const raw = await request(
    'analytics/query?async=true',
    { ...window, kind: 'event', event_name: 'submit', metric: 'count' },
    202,
  );
  await execute();
  expect(await request(path, { ...q, id: raw.id })).toEqual({
    ready: false,
    reason: 'unsupported_scope',
  });
});

it('page selection must not include orphan leaves from other templates or reverse navigation on equal timestamps', async () => {
  const v = page({ user_id: 'same-time', tab_seq: 1 });
  const next = page({ ...v, tab_seq: 3 }, 'studio');
  await send([event('page_viewed', 41500, next)]);
  await send([
    event('page_viewed', 41500, v),
    event('page_leave', 41504, page({}, 'studio'), { duration_ms: 3000 }),
    event('page_leave', 41506, page({}), { duration_ms: 11000 }),
  ]);
  const q = { ...range, from: at(41500), to: at(41510) };
  const r = await request('analytics/pages', { ...q, page_key: 'model' });
  expect.soft(r.orphan_leaves).toMatchObject({ count: 1, visible_p50_ms: 11000 });
  const j = await request('analytics/journey', { ...q, user_id: 'same-time' });
  expect(j.rows.map((v: { page_key: string }) => v.page_key)).toEqual(['model', 'studio']);
  expect(j.rows[0].entry).toBe(true);
  expect(j.rows[1].last).toBe(true);
});

it('an unmatched refund actor cannot silently inflate cohort value and period refunds belong to confirmation day', async () => {
  const start = 2400000,
    a = { user_id: 'buyer' },
    sale = { order_id: 'foreign', currency: 'CNY', minor: 1000 };
  await send(
    [
      event('registered', start, a),
      event('paid', start + 1, a, sale),
      event(
        'refund',
        start + 100,
        { user_id: 'other' },
        { ...sale, refund_id: 'wrong', minor: 300 },
      ),
      event('refund', start + 86400, a, { ...sale, refund_id: 'right', minor: 300 }),
    ],
    'api',
  );
  const first = await request('analytics/indicators', {
    ...range,
    from: at(start),
    to: at(start + 10),
  });
  expect.soft(first.growth.lifetime[0]).toMatchObject({
    status: 'incomplete',
    refund_conflicts: 1,
    by_currency: [{ ltv_minor: null }],
  });
  const second = await request('analytics/indicators', {
    ...range,
    from: at(start + 86400),
    to: at(start + 2 * 86400),
  });
  expect(second.growth.revenue).toMatchObject([
    {
      by_currency: [
        { currency: 'CNY', orders: 0, gross_minor: '0', refund_minor: '300', net_minor: '-300' },
      ],
    },
  ]);
});
it('definition migration reconciles amounts on server-only reports and blocks lost goals even with identical views', async () => {
  await enableCoverageAlerts();
  const a = page({ user_id: 'migration' }),
    start = 3600000;
  await send(
    [
      event('registered', start, a),
      event('submit', start + 2, a, { order_id: 'M' }),
      event('paid', start + 3, a, { order_id: 'M', minor: 321, currency: 'CNY' }),
    ],
    'api',
  );
  await send([event('page_viewed', start - 1, a)]);
  const save = async (from: number) => {
    const j = await request(
      'analytics/indicators?async=true',
      { ...range, from: at(from), to: at(start + 60) },
      202,
    );
    expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
    return { environment: 'test', id: j.id, version: 1, action: 'preview' };
  };
  const server = await save(start),
    all = await save(start - 1);
  const nowSeconds = Math.floor((Date.now() - Date.UTC(2026, 1, 1)) / 1000) - 30;
  const incident = page({ user_id: 'reader' }, 'home');
  await send([event('page_viewed', nowSeconds, incident)]);
  const recurring = await request(
    'analytics/pages?async=true&interval_seconds=86400',
    { ...range, page_key: 'home', from: at(nowSeconds - 300), to: at(nowSeconds + 30) },
    202,
  );
  expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
  const subscription = { environment: 'test', id: recurring.id, version: 1 };
  const sql = new Client({ connectionString: db.url });
  await sql.connect();
  try {
    const access = (
      await sql.query(
        'UPDATE telemetry.analytics_jobs SET read_version=version WHERE id=$1 RETURNING payload',
        [recurring.id],
      )
    ).rows[0].payload.access;
    const { task, result } = await reader.jobs!.migrationSource(recurring.id, access, op());
    await expect(
      reader.jobs!.changeReport(
        recurring.id,
        1,
        { action: 'apply', task, result },
        { ...access, memberVersion: 1, actorKeyId: 'member:' + randomUUID() },
        op(),
      ),
    ).rejects.toMatchObject({ code: 'config_conflict' });
    expect((await readJob(recurring.id)).version).toBe(1);
  } finally {
    await sql.end();
  }
  const d2 = await request(
    catalog,
    { ...draft, expected_revision: 3, goals: [{ ...draft.goals[0], label: '销售' }] },
    201,
  );
  const refs = await request('analytics/preview', {
    ...range,
    version: 2,
    expected_revision: d2.revision,
  });
  expect(refs.references.subscriptions).toBe(1);
  const published = await request(catalog + '/2/publish', { expected_revision: d2.revision });
  const path = 'analytics/migration';
  const check = await request(path, { ...subscription, action: 'preview' });
  expect(check.ready, JSON.stringify(check)).toBe(true);
  await request(path, { ...subscription, action: 'apply', digest: check.digest });
  expect(await readJob(recurring.id)).toMatchObject({
    version: 2,
    result: { coverage_incident: true },
  });
  await request(path, { ...subscription, version: 2, action: 'rollback', source_version: 1 });
  const dbCheck = new Client({ connectionString: db.url });
  await dbCheck.connect();
  try {
    expect(
      (
        await dbCheck.query(
          'SELECT version,read_version FROM telemetry.analytics_jobs WHERE id=$1',
          [recurring.id],
        )
      ).rows,
    ).toEqual([{ version: 3, read_version: 3 }]);
    await send([event('page_leave', nowSeconds + 5, incident, { duration_ms: 4000 })]);
    await request('analytics/jobs/' + recurring.id + '/refresh?environment=test', {});
    expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
    expect(
      (
        await dbCheck.query(
          "SELECT payload FROM telemetry.alert_outbox WHERE payload->>'job_id'=$1 ORDER BY (payload->>'version')::int",
          [recurring.id],
        )
      ).rows,
    ).toMatchObject([
      { payload: { version: 1, alerts: 1 } },
      { payload: { version: 4, alerts: 0, recovered: true } },
    ]);
  } finally {
    await dbCheck.end();
  }
  expect.soft(await request(path, server)).toMatchObject({ ready: true, before: 0, after: 0 });
  expect((await request(path, all)).ready).toBe(true);
  const d3 = await request(
    catalog,
    { ...draft, expected_revision: published.revision, goals: [] },
    201,
  );
  const spec = {
    ...range,
    from: at(start - 1),
    to: at(start + 60),
    version: 3,
    expected_revision: d3.revision,
  };
  await request('analytics/preview', spec, 403, basic);
  const preview = await cli('preview', spec);
  expect(preview).toMatchObject({
    references: { reports: 0, subscriptions: 0 },
    active: { version: 2, growth: { lifetime: [{ by_currency: [{ ltv_minor: '321.00' }] }] } },
    candidate: { version: 3, goals: [], growth: { lifetime: [] } },
  });
  expect((await request('analytics/indicators', range)).definition_version).toBe(2);
  await request(catalog + '/3/publish', { expected_revision: d3.revision });
  await request('analytics/preview', spec, 409);
  expect(await request(path, all)).toMatchObject({
    ready: false,
    before: 1,
    after: 1,
    reason: 'incomparable',
  });
});

it('distinct addresses with the same decoded slug cannot merge durations or drilldowns', async () => {
  const base = {
    session_id: 's',
    user_id: 'same',
    tab_id: randomUUID(),
    route: '/items/[content]',
    content_id: 'blue',
  };
  const a = { ...base, page_view_id: randomUUID(), page_url: 'https://shop.example/items/blue' };
  const b = { ...base, page_view_id: randomUUID(), page_url: 'https://shop.example/items/%62lue' };
  await send([
    event('page_viewed', 49010, a),
    event('page_leave', 49020, a, { duration_ms: 10000 }),
    event('page_viewed', 49025, b),
    event('page_leave', 49040, b, { duration_ms: 15000 }),
  ]);
  const q = { environment: 'test', from: at(49000), to: at(49100) };
  const report = await request('analytics/pages', { ...q, group_by: 'content' });
  expect(report.rows).toHaveLength(2);
  expect((await request('analytics/visits', { ...q, page_url: b.page_url })).rows).toMatchObject([
    { page_url: b.page_url, duration_ms: 15000 },
  ]);
});
it('editing a discovered address cannot rename another project or environment or change counts', async () => {
  const page_url = 'https://school.example/blog/birds';
  const path = (id: string) => 'admin/projects/' + id + '/page-names';
  const pages = (environment = 'test', token = fixture.readToken) =>
    request(
      'analytics/pages',
      { environment, from: at(8010), to: at(8080), group_by: 'content' },
      200,
      token,
    );
  async function seed(id: string, environment: string, title: string, seconds: number) {
    const ctx = {
      session_id: 's',
      user_id: 'same',
      page_view_id: randomUUID(),
      tab_id: randomUUID(),
      page_url,
      route: '/blog/[content]',
      content_id: 'birds',
      page_title: title,
    };
    await send(
      [
        event('page_viewed', 8020, ctx),
        event('page_leave', 8020 + seconds, ctx, { duration_ms: seconds * 1000 }),
      ],
      'web',
      id,
      environment,
    );
  }
  await seed(project.id, 'test', 'Birds', 12);
  await seed(project.id, 'preview', 'Preview', 17);
  await seed(otherProject.id, 'test', 'Gallery', 23);
  const before = await pages();
  const input = {
    environment: 'test',
    page_url,
    label: '观鸟入门',
    expected_revision: before.revision,
  };
  await request(path(project.id), input, 403, basic);
  await request(path(otherProject.id), input, 403);
  await request(path(project.id), { ...input, page_url: page_url + '?token=secret' }, 400);
  const saved = await request(path(project.id), input);
  await request(path(project.id), input, 409);
  const details = await fetch(endpoint + '/v1/admin/projects/' + project.id, {
    headers: { authorization: 'Bearer ' + fixture.readToken },
  });
  expect(details.status).toBe(200);
  expect(await details.json()).not.toHaveProperty('page_names');
  expect((await pages()).rows).toMatchObject([
    {
      page_url,
      observed_title: 'Birds',
      custom_name: '观鸟入门',
      label: '观鸟入门',
      values: { views: 1, visitors: 1, visible_sum_ms: 12000 },
    },
  ]);
  expect((await pages('preview')).rows).toMatchObject([
    { label: 'Preview', values: { views: 1, visible_sum_ms: 17000 } },
  ]);
  expect((await pages('test', otherToken)).rows).toMatchObject([
    { label: 'Gallery', values: { views: 1, visible_sum_ms: 23000 } },
  ]);
  const range = { environment: 'test', from: at(8010), to: at(8080) };
  expect((await request('analytics/visits', range)).rows).toMatchObject([
    { label: '观鸟入门', duration_ms: 12000 },
  ]);
  const result = await request('analytics/query', {
    ...range,
    time_field: 'occurred_at',
    event_name: 'page_viewed',
    metric: 'count',
    group_by: ['page_url'],
  });
  expect(result.rows).toMatchObject([{ page_title: '观鸟入门', event_count: 1, unique_users: 1 }]);
  await request(path(project.id), { ...input, label: null, expected_revision: saved.revision });
  expect((await pages()).rows).toEqual(before.rows);
});

it('selecting a goal cannot shrink the active population or inflate revenue per active account', async () => {
  const scope = { environment: 'preview', from: at(5700000), to: at(5700100) };
  const { revision } = await request('analytics/pages', scope);
  const saved = await request(
    catalog,
    {
      ...draft,
      environment: scope.environment,
      expected_revision: revision,
      goals: [
        ...draft.goals,
        { ...draft.goals[0], key: 'second', entry: 'another_submit', success: 'another_paid' },
      ],
    },
    201,
  );
  await request(catalog + '/' + saved.version + '/publish', { expected_revision: saved.revision });
  let start = 5700000;
  async function check({ accounts, perUser }: { accounts: number; perUser: number }) {
    const payer = 'one-' + start;
    await send(
      [
        event('submit', start, { user_id: payer }),
        ...Array.from({ length: accounts - 1 }, (_, i) =>
          event('another_submit', start + 1, { user_id: 'other-' + start + '-' + i }),
        ),
        event(
          'paid',
          start + 2,
          { user_id: payer },
          { minor: perUser * accounts, currency: 'CNY', order_id: payer },
        ),
      ],
      'api',
      project.id,
      scope.environment,
    );
    for (const goal of [undefined, 'paid', 'second']) {
      const { growth } = await request('analytics/indicators', {
        ...scope,
        from: at(start),
        to: at(start + 100),
        goal,
      });
      expect(growth.active_accounts).toBe(accounts);
      expect(growth.revenue).toHaveLength(goal ? 1 : 2);
      if (goal !== 'second')
        expect(growth.revenue[0].by_currency).toMatchObject([
          { active_accounts: accounts, arpu_minor: perUser + '.00' },
        ]);
    }
    start += 200;
  }
  await check({ accounts: 2, perUser: 55 });
  await forAllAsync(arb.record({ accounts: arb.int(2, 12), perUser: arb.int(1, 10000) }), check, {
    runs: 6,
  });
});

it('server events named like checkpoints or leaves cannot corrupt a browser duration or disappear from a journey', async () => {
  let start = 7900000;
  await forAllAsync(
    arb.record({ visible: arb.int(1, 1999), lag: arb.int(1, 999) }),
    async ({ visible, lag }) => {
      start += 100;
      const user_id = 'mixed-' + start;
      const v = page({ user_id }, 'home');
      await send([
        event('page_viewed', start, v),
        event('page_leave', start + 2, v, { duration_ms: visible }),
      ]);
      const ctx = { user_id, page_view_id: v.page_view_id };
      await send(
        [
          event('page_checkpoint', start + lag / 1000, { ...ctx, page_key: 'studio' }),
          event('page_checkpoint', start + 1, ctx),
          event('page_leave', start + 1.5, ctx),
          event('page_checkpoint', start + 3, { user_id }),
        ],
        'api',
      );
      const scope = { ...range, from: at(start), to: at(start + 5), user_id };
      const journey = await request('analytics/journey', scope);
      expect(journey.rows).toMatchObject([
        {
          status: 'complete',
          duration_ms: visible,
          actions: [{ name: 'page_checkpoint' }, { name: 'page_leave' }],
        },
      ]);
      expect(journey.unassigned.map((f: { name: string }) => f.name)).toEqual([
        'page_checkpoint',
        'page_checkpoint',
      ]);
    },
    { runs: 6 },
  );
});

it('follows the exact control to a verified purchase and keeps a failed or missing destination separate', async () => {
  const h = page(
    {
      user_id: 'journey-flow',
      device_id: 'dev-flow',
      page_url: 'https://example.org/',
      route: '/',
    },
    'home',
  );
  const m = { ...page(h), page_url: 'https://example.org/models/a', route: '/models/[modelId]' };
  const props = {
    element_id: 'card',
    element_name: '首屏推荐',
    position: 3,
    region: 'search',
    href_path: '/models/a',
    href_host: 'example.org',
    navigation_target: 'same_tab',
  };
  const click = event('element_click', 80202, h, { ...props, navigation_id: randomUUID() });
  const failed = event('element_click', 80204, m, {
    ...props,
    element_id: 'checkout',
    navigation_id: randomUUID(),
  });
  await send([
    event('page_viewed', 80200, h),
    event('element_expose', 80201, h, props),
    click,
    event('page_viewed', 80203, m, {
      source_page_view_id: h.page_view_id,
      navigation_id: click.properties.navigation_id,
      trigger_event_id: click.id,
      trigger_element_id: 'card',
      navigation_type: 'click',
    }),
    failed,
    event('navigation_failed', 80205, m, {
      navigation_id: failed.properties.navigation_id,
      trigger_event_id: failed.id,
    }),
    event('scroll_depth', 80206, m, { depth: 75 }),
    event('api_timing', 80207, m, { duration_ms: 1700, status_code: 504 }),
    event('ui_stall', 80208, m, { duration_ms: 340 }),
    event('submit', 80209, m, { order_id: 'flow-purchase' }),
    event('element_click', 80212, m, { ...props, element_id: 'back', navigation_id: randomUUID() }),
  ]);
  await send(
    [
      event(
        'paid',
        80211,
        { user_id: 'journey-flow' },
        { order_id: 'flow-purchase', minor: 100, currency: 'CNY' },
      ),
    ],
    'api',
  );
  const q = { ...range, definition_version: 1, from: at(80200), to: at(80230) };
  const j = await request('analytics/journey', { ...q, user_id: 'journey-flow' });
  expect(j.rows[0].actions[1]).toMatchObject({
    label: '首屏推荐',
    properties: { position: 3 },
    destination: { status: 'confirmed', duration_ms: 1000 },
  });
  expect(j.rows[1].arrival).toMatchObject({
    element_id: 'card',
    status: 'confirmed',
    source: '首页',
  });
  expect(j.rows[1].actions[0].destination.status).toBe('failed');
  expect(j.rows[1].actions.at(-1).destination.status).toBe('unobserved');
  expect(j.rows[1].signals).toMatchObject({ depth: 75, stalls: 1, api_errors: 1 });
  expect(j.overview).toMatchObject({ arrived: 1, failed: 1, unobserved: 1 });
  expect(j.rows[1].outcomes).toMatchObject([
    { status: 'success', confirmation: { service: 'api', event: 'paid', duration_ms: 2000 } },
  ]);
  const summary = await request('analytics/pages', q);
  expect(summary.rows.find((r: { route: string }) => r.route === '/').flow.exits[0]).toMatchObject({
    element_id: 'card',
    exposures: 1,
    clicks: 1,
    confirmed: 1,
    converted: 1,
    position: 3,
  });
  expect(summary.totals.flow.entries[0]).toMatchObject({ conversion_rate: 1 });
  expect(JSON.stringify(summary)).not.toContain('journey-flow');
});
it('keeps signed-in clicks and does not lose later conversions after identity rotation or credit the previous account', async () => {
  const old = page({ user_id: 'outgoing' }, 'home');
  const signed = { ...page(old, 'home'), user_id: 'incoming' };
  const target = page(signed);
  const click = event('element_click', 80303, signed, {
    element_id: 'go',
    navigation_id: randomUUID(),
  });
  await send([
    event('page_viewed', 80300, old),
    event('page_leave', 80302, old, { duration_ms: 2000, leave_reason: 'identity_change' }),
    event('page_segment', 80302, signed),
    click,
    event('page_viewed', 80304, target, {
      navigation_type: 'click',
      source_page_view_id: signed.page_view_id,
      trigger_element_id: 'go',
      navigation_id: click.properties.navigation_id,
      trigger_event_id: click.id,
    }),
    event('submit', 80305, target, { order_id: 'signed-declined' }),
    event('submit', 80307, target, { order_id: 'signed-confirmed' }),
    event('page_viewed', 80310, page(target, 'studio')),
  ]);
  const actor = { user_id: 'incoming' };
  await send(
    [
      event('failed', 80306, actor, { order_id: 'signed-declined' }),
      event('paid', 80308, actor, { order_id: 'signed-confirmed', minor: 3990, currency: 'CNY' }),
    ],
    'api',
  );
  const q = { ...range, definition_version: 1, from: at(80300), to: at(80320) };
  const pages = await request('analytics/pages', q);
  expect(pages.totals.values.views).toBe(3);
  expect(pages.totals.flow.exits).toMatchObject([{ element_id: 'go', confirmed: 1, converted: 1 }]);
  expect(
    (await request('analytics/journey', { ...q, user_id: 'outgoing' })).overview,
  ).toMatchObject({
    clicks: 0,
    successes: 0,
    failures: 0,
  });
  const journey = await request('analytics/journey', { ...q, ...actor });
  expect(journey.overview).toMatchObject({ arrived: 1, successes: 1, failures: 1 });
  expect(journey.rows[1].outcomes).toMatchObject([
    { status: 'failure', confirmation: { event: 'failed' } },
    { status: 'success', confirmation: { event: 'paid' } },
  ]);
  expect((await request('analytics/indicators', q)).rows[0]).toMatchObject({
    attempts: 2,
    succeeded: 1,
    failed: 1,
    success_rate: 0.5,
  });
  const carry = await request('analytics/pages', { ...q, from: at(80305) });
  expect(carry.totals).toMatchObject({ values: { sessions: 0 }, quality: { carry_in: 1 } });
});
it('only the first real entry after identity rotation anchors conversions, regardless of segment order', async () => {
  let start = 8710000;
  await forAllAsync(
    (rng) => ({ prefix: rng.int(1, 6), delay: rng.int(1, 110), minor: rng.int(1, 100000) }),
    async ({ prefix, delay, minor }, rng) => {
      start += 1000;
      const user_id = 'buyer-' + start;
      const old = page({ user_id: 'previous-' + start }, 'home');
      const target = page({ ...old, user_id });
      const order = { order_id: user_id };
      const events = [
        event('page_viewed', start - 10, old),
        ...Array.from({ length: prefix }, (_, i) =>
          event('page_segment', start - prefix + i, page(target)),
        ),
        event('page_viewed', start, target),
        event('submit', start + delay, target, order),
        event('page_viewed', start + delay + 2, page(target, 'studio')),
      ];
      await send(rng.shuffle(events));
      await send(
        [event('paid', start + delay + 1, { user_id }, { ...order, minor, currency: 'USD' })],
        'api',
      );
      for (const offset of [-prefix, 0, 1]) {
        const report = await request('analytics/indicators', {
          ...range,
          definition_version: 1,
          from: at(start + offset),
          to: at(start + delay + 3),
        });
        const anchored = offset <= 0;
        expect(report.totals.values).toMatchObject({
          views: anchored ? 2 : 1,
          sessions: anchored ? 1 : 0,
        });
        expect(report.totals.quality.carry_in).toBe(anchored ? 0 : 1);
        expect(report.rows[0]).toMatchObject({
          attempts: anchored ? 1 : 0,
          succeeded: anchored ? 1 : 0,
        });
      }
    },
    { runs: 10 },
  );
});

it('a button without href cannot claim a cross-origin arrival or its verified conversion', async () => {
  const origins = [
    'https://example.org',
    'http://example.org',
    'https://shop.example.org',
    ...samples(8101, 4, (rng) => 'https://example.org:' + rng.int(1024, 65535)),
  ];
  for (const [index, origin] of origins.entries()) {
    const t = 8730000 + index * 1000;
    const user_id = 'button-' + t;
    const h = page({ user_id, device_id: 'd', page_url: 'https://example.org/' }, 'home');
    const m = { ...page(h), page_url: origin + '/models/a' };
    const click = event('element_click', t + 1, h, {
      element_id: 'go',
      navigation_id: randomUUID(),
    });
    await send([
      event('page_viewed', t, h),
      click,
      event('page_viewed', t + 2, m, {
        source_page_view_id: h.page_view_id,
        trigger_element_id: 'go',
        navigation_id: click.properties.navigation_id,
        trigger_event_id: click.id,
        navigation_type: 'click',
      }),
      event('submit', t + 3, m, { order_id: user_id }),
    ]);
    await send(
      [event('paid', t + 4, { user_id }, { order_id: user_id, currency: 'USD', minor: 10 })],
      'api',
    );
    const q = { ...range, definition_version: 1, from: at(t), to: at(t + 5) };
    const { totals } = await request('analytics/pages', q);
    const credit = index === 0 ? 1 : 0;
    expect(totals.flow).toMatchObject({
      clicks: 1,
      arrived: credit,
      unmatched: 1 - credit,
      exits: [{ confirmed: credit, converted: credit, assisted: credit }],
    });
    expect((await request('analytics/indicators', q)).rows[0].succeeded).toBe(1);
  }
});

it.each(['subject', 'destination', 'age', 'duplicate', 'tab', 'service'])(
  'does not assign ambiguous clicks across a different %s',
  async (problem) => {
    const i = ['subject', 'destination', 'age', 'duplicate', 'tab', 'service'].indexOf(problem);
    const t = 81000 + 100 * i;
    const h = page(
      {
        user_id: 'origin-' + i,
        device_id: 'device-' + i,
        page_url: 'https://example.org/',
        route: '/',
      },
      'home',
    );
    const click = event('element_click', t + 1, h, {
      element_id: 'card',
      navigation_id: randomUUID(),
      navigation_target: 'same_tab',
      href_host: 'example.org',
      href_path: '/models/a',
    });
    const m = {
      ...page(h),
      route: '/models/[modelId]',
      page_url: 'https://example.org/models/' + (problem === 'destination' ? 'b' : 'a'),
      ...(problem === 'tab' ? { tab_id: randomUUID() } : {}),
      ...(problem === 'subject' ? { user_id: 'other-' + i } : {}),
    };
    const props = {
      source_page_view_id: h.page_view_id,
      trigger_element_id: 'card',
      navigation_id: click.properties.navigation_id,
      trigger_event_id: click.id,
      navigation_type: 'click',
    };
    await send([event('page_viewed', t, h), click]);
    await send(
      [
        event('page_viewed', t + (problem === 'age' ? 20 : 2), m, props),
        ...(problem === 'duplicate' ? [event('page_viewed', t + 3, page(m), props)] : []),
      ],
      problem === 'service' ? 'api' : 'web',
      fixture.projectId,
      'test',
      'browser',
    );
    const r = await request('analytics/pages', {
      ...range,
      from: at(t),
      to: at(t + 30),
      definition_version: 1,
    });
    expect(r.totals.flow).toMatchObject({ arrived: 0, unobserved: 1, entries: [] });
  },
);
it.each(sampleCases(820, 4, arb.int(1, 50), 0))(
  'isolates identical navigation, event IDs and parent references between authorized services (%i)',
  async (index) => {
    const t = 82000 + index * 10;
    const h = page({ user_id: 'service-flow-' + index }, 'home');
    const m = page(h);
    const click = event('element_click', t + 1, h, {
      element_id: 'card',
      navigation_id: randomUUID(),
    });
    const home = event('page_viewed', t, h);
    const target = event('page_viewed', t + 2, m, {
      source_page_view_id: h.page_view_id,
      navigation_id: click.properties.navigation_id,
      trigger_event_id: click.id,
      trigger_element_id: 'card',
      navigation_type: 'click',
    });
    for (const service of ['web', 'api']) {
      await send([home, click, target], service, fixture.projectId, 'test', 'browser');
    }
    const q = {
      ...range,
      definition_version: 1,
      from: at(t),
      to: at(t + 10),
    };
    const report = await request('analytics/pages', q);
    expect(report.totals.flow).toMatchObject({ arrived: 2, unmatched: 0 });
    const { rows } = await request('analytics/journey', { ...q, user_id: h.user_id });
    expect(new Set(rows.map((row: { view_ref: string }) => row.view_ref)).size).toBe(4);
    for (const service of ['web', 'api']) {
      const [source, destination] = rows.filter(
        (row: { service: string }) => row.service === service,
      );
      expect(destination.parent_ref).toBe(source.view_ref);
    }
  },
);
it('keeps direct and later confirmed conversions distinct when the user submits on a third page', async () => {
  const home = page({ user_id: 'chain' }, 'home');
  const detail = page(home);
  const studio = page(detail, 'studio');
  const step = (view: EventContext, next: EventContext, control: string, t: number) => {
    const click = event('element_click', t, view, {
      navigation_id: randomUUID(),
      element_id: control,
    });
    return [
      click,
      event('page_viewed', t + 1, next, {
        source_page_view_id: view.page_view_id!,
        trigger_event_id: click.id,
        navigation_type: 'click',
        navigation_id: click.properties.navigation_id,
        trigger_element_id: control,
      }),
    ];
  };
  await send([
    event('page_viewed', 83000, home),
    ...step(home, detail, 'recommend', 83001),
    ...step(detail, studio, 'create', 83003),
    event('submit', 83005, studio, { order_id: 'chain' }),
  ]);
  await send(
    [
      event(
        'paid',
        83007,
        { user_id: 'chain' },
        { order_id: 'chain', minor: 250, currency: 'CNY' },
      ),
    ],
    'api',
  );
  const q = { ...range, definition_version: 1, from: at(83000), to: at(83020) };
  const report = await request('analytics/pages', q);
  expect(report.totals.flow.exits).toMatchObject([
    { element_id: 'recommend', assisted: 1, converted: 0 },
    { element_id: 'create', assisted: 1, converted: 1 },
  ]);
  expect(report.totals.flow.tails).toEqual([{ sequence: 'recommend → create → submit', count: 1 }]);
});

it('keeps the anonymous detail click credited when login splits the same page before payment', async () => {
  const device_id = randomUUID();
  const h = page({ device_id }, 'home');
  const m = page(h);
  const signed = page({ ...m, user_id: 'linked-buyer' });
  const request_id = randomUUID();
  const click = event('element_click', 80331, h, {
    element_id: 'offer',
    navigation_id: randomUUID(),
  });
  const buy = event('element_click', 80334, signed, { element_id: 'buy' });
  await send([
    event('page_viewed', 80330, h),
    click,
    event('page_viewed', 80332, m, {
      source_page_view_id: h.page_view_id,
      trigger_event_id: click.id,
      trigger_element_id: 'offer',
      navigation_type: 'click',
      navigation_id: click.properties.navigation_id,
    }),
    event('page_leave', 80333, m, { duration_ms: 1000, leave_reason: 'identity_change' }),
  ]);
  await send([event('login', 80333, { device_id, user_id: 'linked-buyer' })], 'api');
  await send([
    event('page_segment', 80333, signed, {
      source_page_view_id: m.page_view_id,
      segment_reason: 'login',
    }),
    buy,
    event('request_started', 80335, { ...signed, request_id }, { trigger_event_id: buy.id }),
    event('submit', 80336, signed, { order_id: 'linked-sale' }),
  ]);
  await send(
    [
      event(
        'paid',
        80337,
        {
          user_id: 'linked-buyer',
          request_id,
          page_view_id: signed.page_view_id,
          session_id: signed.session_id,
        },
        { order_id: 'linked-sale', minor: 3990, currency: 'CNY' },
      ),
    ],
    'api',
  );
  const q = { ...range, definition_version: 1, from: at(80330), to: at(80350) };
  const p = await request('analytics/pages', q);
  expect(p.totals.values.views).toBe(2);
  expect(p.totals.flow.exits).toContainEqual(
    expect.objectContaining({ element_id: 'offer', converted: 1, assisted: 1 }),
  );
  expect(p.totals.flow.entries).toMatchObject([{ element_id: 'offer', converted: 1 }]);
  const j = await request('analytics/journey', { ...q, user_id: 'linked-buyer' });
  expect(j.rows.map((v: { identity: string }) => v.identity)).toEqual([
    'linked',
    'linked',
    'account',
  ]);
  expect(j.rows[2]).toMatchObject({
    parent_ref: j.rows[1].view_ref,
    segment_reason: 'login',
    arrival: { element_id: 'offer' },
    actions: [
      { label: 'element_click' },
      { request_ref: expect.any(String), trigger_label: 'buy' },
      { name: 'submit' },
      { name: 'paid', request_ref: expect.any(String) },
    ],
  });
  expect(j.rows[2].actions[1].request_ref).toBe(j.rows[2].actions[3].request_ref);
  expect(j.overview).toMatchObject({ successes: 1, linked_views: 2 });
  const later = { ...q, from: at(80400), to: at(80500) };
  await send([event('page_viewed', 80401, page({ user_id: 'linked-buyer' }))]);
  const visitors = await request('analytics/visitors', later);
  const previous = await request('analytics/journey', {
    ...later,
    subject_ref: visitors.rows.find(
      (r: { identity: string; first_at: string }) => r.identity === 'u' && r.first_at === at(80401),
    ).subject_ref,
    history_window: 1,
  });
  expect(previous.rows.map((r: { entered_at: string }) => r.entered_at)).toEqual([
    at(80330),
    at(80332),
    at(80333),
  ]);
  await request('analytics/pages', { ...later, history_window: 1 }, 400);
});

it('does not lose control exposure or errors on the login portion of a page or count logout as a return visit', async () => {
  const base = page({ device_id: randomUUID() });
  const h = page(base, 'home');
  const m = page(h);
  const signed = page({ ...m, user_id: 'segment-errors' });
  await send([
    event('page_segment', 80600, base, { segment_reason: 'logout' }),
    event('page_viewed', 80601, h),
    event('page_viewed', 80602, m),
    event('page_leave', 80603, m, { duration_ms: 1000, leave_reason: 'identity_change' }),
  ]);
  await send(
    [event('login', 80603, { device_id: base.device_id, user_id: signed.user_id })],
    'api',
  );
  await send([
    event('page_segment', 80604, signed, {
      segment_reason: 'login',
      source_page_view_id: m.page_view_id,
    }),
    event('element_expose', 80605, signed, { element_id: 'send' }),
    event('element_click', 80606, signed, { element_id: 'send' }),
    event('api_timing', 80607, signed, { duration_ms: 220, status_code: 503 }),
  ]);
  await send(
    [
      {
        ...event('exception', 80608, {
          user_id: signed.user_id,
          page_view_id: signed.page_view_id,
        }),
        kind: 'error',
        error: { type: 'Exception', handled: true, mechanism: 'manual', frames: [] },
      },
    ],
    'api',
  );
  const input = { ...range, from: at(80600), to: at(80610) };
  const r = await request('analytics/pages', input);
  expect
    .soft(r.totals.values)
    .toMatchObject({ views: 2, sessions: 1, error_sessions: 1, exposed: 1, clicked: 1 });
  expect
    .soft(r.totals.flow.experiences)
    .toContainEqual(expect.objectContaining({ label: '接口错误', views: 1 }));
  expect(
    (await request('analytics/journey', { ...input, user_id: signed.user_id })).overview,
  ).toMatchObject({ session_count: 1, returning_sessions: 0 });
});

it('unresolved URL causes conserve event counts across actor and percentile aggregation', async () => {
  const context = { device_id: 'one' };
  const history = { ...context, page_url_resolution: 'insufficient_evidence' };
  const restricted = { ...context, page_url_resolution: 'restricted' };
  await send([
    event('gap_check', 21, context, { cost: 1 }),
    event('gap_check', 22, history, { cost: 2 }),
    event('gap_check', 23, restricted, { cost: 3 }),
  ]);
  for (const metric of ['count', 'p95']) {
    const result = await request('analytics/query', {
      ...range,
      event_name: 'gap_check',
      time_field: 'occurred_at',
      metric,
      ...(metric === 'p95' && { metric_property: 'cost' }),
      group_by: ['page_url'],
    });
    expect(result.rows).toMatchObject([
      {
        group: { page_url: 'unknown' },
        event_count: 3,
        unique_users: 1,
        page_url_gaps: { insufficient_evidence: 1, restricted: 1, missing: 1 },
      },
    ]);
  }
});
