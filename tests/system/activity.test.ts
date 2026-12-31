import { afterAll, beforeAll, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import { sha256Hex } from '../../packages/application/src/security.js';
import type { ReplayChunk } from '../../packages/protocol/src/replay.js';
import type { TelemetryEvent } from '../../packages/protocol/src/types.js';
import { runCli } from '../../packages/cli/src/index.js';

const f = createTestConfiguration(),
  p = f.configuration.projects[0]!;
const limited = randomUUID();
p.policy_mode = 'standard';
p.service_accounts.push({
  ...p.service_accounts[1]!,
  key_id: 'restricted',
  services: ['web'],
  permissions: ['read:events'],
  secret_sha256: sha256Hex(limited),
});
p.service_accounts[1]!.permissions.push(
  'admin:control',
  'read:logs',
  'read:traces',
  'read:replays',
  'read:journeys',
  'delete:replays',
);
p.audiences = {
  tags: [
    { name: 'selected', kind: 'list', environment: 'test', user_ids: ['alice', 'bob', 'cathy'] },
  ],
  segments: [],
};
const config = createConfigManager(f.configuration);
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
let db: Awaited<ReturnType<typeof startPostgres>>;
let reader: ReturnType<typeof createPostgresStore>,
  writer: ReturnType<typeof createPostgresStore>,
  api: ReturnType<typeof createQueryApi>,
  url: string;
beforeAll(async () => {
  db = await startPostgres();
  await migrate(db.url);
  const base = { connectionString: db.url, profile: 'development' as const, nodeId: 'node' };
  reader = createPostgresStore({ ...base, role: 'query', instanceId: 'unified-reader' });
  writer = createPostgresStore({ ...base, role: 'collector', instanceId: 'unified-writer' });
  await reader.control!.seedIfEmpty(f.configuration, 'bootstrap', op());
  api = createQueryApi({
    store: reader,
    config,
    cursorKeys: [{ id: 'c', secret: f.cursorSecret }],
  });
  url = await api.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await api?.close();
  await Promise.all([reader?.close(op()), writer?.close(op())]);
  await db?.stop();
});
async function request(
  path: string,
  body?: object,
  status = 200,
  token = f.readToken,
  method = body ? 'POST' : 'GET',
) {
  const r = await fetch(url + '/v1/' + path, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await r.json()) as Record<string, any>;
  expect(r.status, path + ' ' + JSON.stringify(data)).toBe(status);
  return data;
}
async function cli(args: string[]) {
  let out = '',
    err = '';
  const code = await runCli([...args, '--environment', 'test'], {
    env: { TELEMETRY_TOKEN: f.readToken, TELEMETRY_ENDPOINTS: url },
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
  });
  expect(code, err).toBe(0);
  return JSON.parse(out) as Record<string, any>;
}
const scope = { projectId: f.projectId, environment: 'test', service: 'web', retentionDays: 7 };
const epoch = Date.parse('2026-02-01T10:00:00.000Z');
const at = (offset: number) => new Date(epoch + offset).toISOString();
function item(
  name: string,
  user_id: string | undefined,
  t = 0,
  extra: Partial<TelemetryEvent> = {},
): TelemetryEvent {
  return {
    id: randomUUID(),
    kind: 'event',
    name,
    occurred_at: at(t),
    properties: {},
    context: { user_id },
    ...extra,
  };
}
async function append(
  events: TelemetryEvent[],
  source: 'server' | 'browser' = 'server',
  service = 'web',
) {
  return writer.writer.appendBatch(
    {
      scope: {
        ...scope,
        source,
        service,
        policyVersion: '1',
        receiptDays: 7,
        release: 'r',
        buildId: 'b',
      },
      events: events.map((payload) => ({
        payload,
        digest: sha256Hex(JSON.stringify(payload)),
        ...(payload.kind === 'error'
          ? { fingerprint: sha256Hex(service + ':' + payload.name) }
          : {}),
      })),
    },
    op(),
  );
}
function recording(fields: Partial<ReplayChunk> = {}): ReplayChunk {
  return {
    seq: 0,
    replay_id: randomUUID(),
    session_id: randomUUID(),
    started_at: at(0),
    frames: [
      { type: 'layout', t: 0, width: 200, height: 300, scroll_x: 0, scroll_y: 0, boxes: [] },
      { type: 'click', t: 300, x: 25, y: 50 },
      { type: 'end', t: 1000 },
    ],
    ...fields,
  };
}
const save = (chunk: ReplayChunk) => writer.replays!.append(scope, chunk, op());
const admin = (change: object) =>
  request('accounts/manage', { environment: 'test', projects: [f.projectId], change });

it('paginates tied events, logs, errors, trace spans and recordings without exposing payloads or widening permissions', async () => {
  const user_id = 'reader_test';
  const trace_id = '1'.repeat(32);
  const rec = recording({ user_id });
  await save(rec);
  const context = { user_id, session_id: rec.session_id, trace_id };
  const fault = item('exception', user_id, 510, {
    context,
    kind: 'error',
    error: {
      type: 'Exception',
      handled: true,
      mechanism: 'manual',
      frames: [],
      safe_message: 'not-for-timeline',
    },
  });
  const visit = item('visit', user_id, 10, { context });
  await append([visit, fault], 'browser');
  await append([
    item('warn', user_id, 100, {
      context,
      kind: 'log',
      level: 'WARN',
      properties: { text: 'private-log' },
    }),
  ]);
  await append([item('unrelated', user_id)], 'server', 'api');
  await writer.traces.appendSpans(
    {
      projectId: f.projectId,
      environment: 'test',
      allowedServices: ['web'],
      policyVersion: '1',
      retentionDays: 2,
      receiptDays: 7,
      spans: [
        {
          service: 'web',
          digest: '1'.repeat(64),
          payload: {
            trace_id,
            span_id: 'a'.repeat(16),
            parent_span_id: null,
            trace_state: '',
            name: 'span',
            kind: 2,
            flags: 1,
            status: { code: 1, message: 'private-trace' },
            start_time_unix_nano: '1000000000',
            end_time_unix_nano: '1100000000',
            duration_ns: '100000000',
            attributes: [],
            events: [],
            links: [],
            dropped_attributes_count: 0,
            dropped_events_count: 0,
            dropped_links_count: 0,
            resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
            scope: {
              name: 'test',
              version: '1',
              attributes: [],
              dropped_attributes_count: 0,
              schema_url: '',
            },
            collector_dropped: {},
          },
        },
      ],
    },
    op(),
  );
  const signals = 'event,error,log,trace,replay';
  const route = 'users/' + user_id + '/timeline?environment=test&service=web';
  const first = await cli([
    'users',
    'timeline',
    '--id',
    user_id,
    '--service',
    'web',
    '--limit',
    '2',
    '--signals',
    signals,
  ]);
  const second = await request(
    route + '&signals=' + signals + '&limit=2&cursor=' + first.next_cursor,
  );
  const third = await request(
    route + '&signals=' + signals + '&limit=2&cursor=' + second.next_cursor,
  );
  const rows = [...first.items, ...second.items, ...third.items];
  expect(third.next_cursor).toBeNull();
  expect(rows.map((r) => String(r.signal)).sort()).toEqual([
    'error',
    'event',
    'log',
    'replay',
    'trace',
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/private-log|not-for-timeline|private-trace|unrelated/);
  expect(rows.find((r) => r.signal === 'trace')).toMatchObject({ duration_ms: 100, trace_id });
  expect(rows.find((r) => r.signal === 'log')).toMatchObject({ level: 'WARN' });
  expect((await request(route)).events).toHaveLength(2);
  await request(route + '&signals=log&cursor=' + first.next_cursor, undefined, 400);
  for (const signal of ['log', 'error', 'trace', 'replay'])
    await request(route + '&signals=' + signal, undefined, 403, 'restricted.' + limited);
  await request(
    'users/' + user_id + '/timeline?environment=test&service=api&signals=event',
    undefined,
    403,
    'restricted.' + limited,
  );
  const locate = 'replays/locate?environment=test&service=web&error_id=' + fault.id;
  expect(await request(locate)).toMatchObject({
    status: 'matched',
    offset_ms: 510,
    replay_id: rec.replay_id,
    basis: 'client_clock',
  });
  await request(locate, undefined, 403, 'restricted.' + limited);
  const byEvent = 'replays/locate?environment=test&service=web&event_id=';
  expect(await request(byEvent + visit.id)).toMatchObject({
    status: 'matched',
    offset_ms: 10,
    replay_id: rec.replay_id,
  });
  await request(byEvent + visit.id, undefined, 403, 'restricted.' + limited);
  await request(byEvent + fault.id, undefined, 404);
  await request(locate + '&event_id=' + visit.id, undefined, 400);
  const dir = await mkdtemp(join(tmpdir(), 'oa-fault-'));
  try {
    const file = join(dir, 'play.html');
    expect(
      await cli(['replays', 'play', '--error_id', fault.id, '--service', 'web', '--out', file]),
    ).toMatchObject({ offset_ms: 510, basis: 'client_clock' });
    const html = await readFile(file, 'utf8');
    expect(html).toContain('510 毫秒');
    for (const secret of [rec.session_id, rec.replay_id, user_id, fault.id, at(0)])
      expect(html).not.toContain(secret);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await expect(save({ ...rec, started_at: at(50) })).rejects.toMatchObject({
    code: 'event_conflict',
  });
  await save(recording({ session_id: rec.session_id, user_id }));
  expect(await request(locate)).toEqual({ status: 'unavailable', reason: 'ambiguous' });
});

it('keeps login history with its device generation and resolves account merges and undo without rewriting identifiers', async () => {
  const device_id = randomUUID(),
    alias = 'phone',
    main = 'desktop';
  const anon = recording({ device_id });
  await save(anon);
  const list = async (account_id: string) =>
    (await cli(['replays', 'list', '--service', 'web', '--account_id', account_id])).items.map(
      (x: { replay_id: string }) => x.replay_id,
    );
  const bind = (userId: string) =>
    writer.profiles!.mutate(
      {
        projectId: f.projectId,
        environment: 'test',
        userId,
        deviceId: device_id,
        set: { test: true },
      },
      op(),
    );
  expect(await list(alias)).toEqual([]);
  await bind(alias);
  expect(await list(alias)).toEqual([anon.replay_id]);
  await bind('shared');
  const later = recording({ device_id });
  await save(later);
  const own = recording({ user_id: alias });
  await save(own);
  const merge = await admin({ action: 'merge', source: alias, target: main });
  expect((await list(main)).sort()).toEqual([anon.replay_id, own.replay_id].sort());
  expect(await list('shared')).toEqual([later.replay_id]);
  const timeline = await request('users/' + main + '/timeline?environment=test&signals=replay');
  expect(timeline.items.map((r: { id: string }) => r.id).sort()).toEqual(
    [anon.replay_id, own.replay_id].sort(),
  );
  expect((await request('replays?service=web&environment=test&user_id=' + main)).items).toEqual([]);
  await admin({ action: 'undo', change_id: merge.change_id });
  expect(await list(main)).toEqual([]);
  expect((await list(alias)).sort()).toEqual([anon.replay_id, own.replay_id].sort());
});

it('drills into a retention cell and a path node with cohort filters, stable paging and published memberships', async () => {
  for (const user of ['alice', 'bob', 'cathy', 'outsider']) {
    const visit = item('arrive', user);
    const next = item('order', user, 100);
    await append(user === 'bob' ? [visit] : [visit, next, item('again', user, 86400000)]);
  }
  const range = { environment: 'test', service: 'web', tag: 'selected' };
  const drilldown = { cohort_day: '2026-02-01', period: 1, limit: 1 };
  const retention = {
    ...range,
    from: at(-1000),
    to: at(1000),
    time_field: 'occurred_at',
    cohort_mode: 'first',
    periods: 2,
    cohort_event: 'arrive',
    return_event: 'again',
    drilldown,
  };
  const retained = await request('analytics/retention', retention);
  expect(retained.cohorts[0]).toMatchObject({ cohort_size: 3, retained: [0, 2, 0] });
  expect(retained.members).toEqual({
    items: [{ user_id: 'alice' }],
    total: 2,
    next_after_user_id: 'alice',
  });
  const page = await request('analytics/retention', {
    ...retention,
    drilldown: { ...drilldown, after_user_id: 'alice' },
  });
  expect(page.members).toEqual({
    items: [{ user_id: 'cathy' }],
    total: 2,
    next_after_user_id: null,
  });
  const dropped = await cli([
    'analytics',
    'retention',
    '--service',
    'web',
    '--tag',
    'selected',
    '--from',
    at(-1000),
    '--to',
    at(1000),
    '--time_field',
    'occurred_at',
    '--cohort_event',
    'arrive',
    '--return_event',
    'again',
    '--drilldown',
    JSON.stringify({ ...drilldown, status: 'dropped' }),
  ]);
  expect(dropped.members.items).toEqual([{ user_id: 'bob' }]);
  const path = {
    ...range,
    anchor_event: 'arrive',
    drilldown: { node: 'order', step: 2, limit: 1 },
  };
  const node = await request('analytics/path', path);
  expect(node.members).toEqual({
    items: [{ user_id: 'alice' }],
    total: 2,
    next_after_user_id: 'alice',
  });
  expect(node.edges[0]).toMatchObject({ from: 'arrive', to: 'order', unique_users: 2 });
  const edgeMembers = async (previous_node: string) =>
    (await request('analytics/path', { ...path, drilldown: { ...path.drilldown, previous_node } }))
      .members.total;
  expect(await edgeMembers('arrive')).toBe(2);
  expect(await edgeMembers('again')).toBe(0);
  const nodePage = await cli([
    'analytics',
    'path',
    '--anchor_event',
    'arrive',
    '--tag',
    'selected',
    '--service',
    'web',
    '--drilldown',
    JSON.stringify({ ...path.drilldown, after_user_id: 'alice' }),
  ]);
  expect(nodePage.members.items).toEqual([{ user_id: 'cathy' }]);
  await request(
    'analytics/retention',
    { ...retention, drilldown: { ...drilldown, period: 3 } },
    400,
  );
  await request('analytics/path', { ...path, drilldown: { ...path.drilldown, step: 8 } }, 400);
  for (const [kind, body] of [
    ['retention', retention],
    ['path', path],
  ] as const) {
    const job = await request('analytics/' + kind + '?async=true&save_as=' + kind, body, 202);
    expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
    const result = await request('analytics/jobs/' + job.id + '?environment=test');
    expect(result).toMatchObject({
      state: 'completed',
      items: [{ user_id: 'alice' }, { user_id: 'cathy' }],
    });
  }
});
it('does not inflate page views or dwell time with same-named errors and restores the default on clearing', async () => {
  const context = { user_id: 'viewer', session_id: randomUUID() };
  await append(
    [
      item('opened', 'viewer', 0, { context }),
      ...['opened', 'departed'].map((name) =>
        item(name, 'viewer', 100, {
          kind: 'error',
          context,
          properties: { duration_ms: 6000 },
          error: { type: 'Exception', handled: true, mechanism: 'manual', frames: [] },
        }),
      ),
      item('departed', 'viewer', 200, { context, properties: { duration_ms: 4500 } }),
    ],
    'server',
    'api',
  );
  const stats = async () =>
    (await request('analytics/sessions?environment=test&service=api')).summary;
  expect(await stats()).toMatchObject({
    total_sessions: 1,
    avg_page_views_per_session: 0,
    avg_duration_ms: 200,
    bounce_rate: 0,
  });
  const patch = (page_events: object | null, code = 200) =>
    request('admin/projects/' + f.projectId, { page_events }, code, f.readToken, 'PATCH');
  await patch({ view: ['opened'], leave: ['opened'] }, 400);
  await patch({ view: ['opened'], leave: ['departed'] });
  expect(await stats()).toMatchObject({
    total_sessions: 1,
    avg_page_views_per_session: 1,
    avg_duration_ms: 4500,
    avg_events_per_session: 4,
    error_session_rate: 1,
    bounce_rate: 1,
  });
  await patch(null);
  expect(await stats()).toMatchObject({
    avg_page_views_per_session: 0,
    avg_duration_ms: 200,
    bounce_rate: 0,
  });
});

it('distinguishes recordings that lack a start time from wrong-session and out-of-window errors', async () => {
  const user_id = 'legacy';
  const older = recording({ user_id, started_at: undefined }),
    newer = recording({ user_id });
  await save(older);
  await save(newer);
  for (const [session_id, reason] of [
    [older.session_id, 'missing_start'],
    [newer.session_id, 'outside_recording'],
    [randomUUID(), 'no_recording'],
    [undefined, 'missing_session'],
  ] as const) {
    const event = item('fail', user_id, 1350, {
      kind: 'error',
      context: { user_id, session_id },
      error: { type: 'Exception', handled: true, mechanism: 'manual', frames: [] },
    });
    await append([event], 'browser');
    expect(await cli(['replays', 'locate', '--service', 'web', '--error_id', event.id])).toEqual({
      status: 'unavailable',
      reason,
    });
  }
});

it('does not omit authorized errors from path drilldown audits or show error nodes to event-only readers', async () => {
  await append([
    item('begin_flow', 'alice', 900000000),
    item('flow_failed', 'alice', 900000100, {
      kind: 'error',
      error: { type: 'Exception', handled: true, mechanism: 'manual', frames: [] },
    }),
  ]);
  const path = {
    environment: 'test',
    service: 'web',
    anchor_event: 'begin_flow',
    drilldown: { step: 2, node: 'flow_failed' },
  };
  const admin = new Client({ connectionString: db.url });
  await admin.connect();
  try {
    const audit = async (key: string) =>
      (
        await admin.query(
          "SELECT allowed_kinds,row_count FROM telemetry.query_audit WHERE project_id=$1 AND actor_key_id=$2 AND query_kind='events' ORDER BY created_at DESC LIMIT 1",
          [f.projectId, key],
        )
      ).rows[0];
    const restricted = await request('analytics/path', path, 200, 'restricted.' + limited);
    expect(restricted.members.items).toEqual([]);
    expect(await audit('restricted')).toEqual({ allowed_kinds: ['event'], row_count: 0 });
    const filtered = await request('analytics/path', { ...path, tag: 'selected' });
    expect(filtered.members.items).toEqual([]);
    expect(await audit('reader')).toEqual({ allowed_kinds: ['event'], row_count: 0 });
    const full = await request('analytics/path', path);
    expect(full.members.items).toEqual([{ user_id: 'alice' }]);
    expect(await audit('reader')).toEqual({ allowed_kinds: ['event', 'error'], row_count: 1 });
  } finally {
    await admin.end();
  }
});

it('keeps first and latest browser visits across pages without mixing servers, other users or other services', async () => {
  const user_id = 'location_reader';
  const visit = (offset: number, city?: string) =>
    item('visit', user_id, offset, {
      context: { user_id, ...(city ? { country: 'CN', city } : {}) },
    });
  await append([visit(2, 'Shenzhen'), visit(1, 'Shanghai'), visit(3)], 'browser');
  await append([visit(0, 'Beijing')], 'browser', 'api');
  await append([visit(4, 'Beijing')]);
  await append(
    [
      item('visit', 'someone_else', 0, {
        context: {
          user_id: 'someone_else',
          country: 'US',
          city: 'Boston',
          trace_id: '4'.repeat(32),
        },
      }),
    ],
    'browser',
  );
  const route =
    'users/' + user_id + '/timeline?environment=test&service=web&limit=1&signals=event,trace';
  const page = await request(route);
  expect(page.geography).toEqual({
    first: { occurred_at: at(1), country: 'CN', city: 'Shanghai' },
    latest: { occurred_at: at(3) },
  });
  expect(
    (await request(route.replace('event,trace', 'event'), undefined, 200, 'restricted.' + limited))
      .geography,
  ).toEqual(page.geography);
  expect(page.next_cursor).toBeTruthy();
  expect(
    (await request(route + '&cursor=' + encodeURIComponent(page.next_cursor))).geography,
  ).toEqual(page.geography);
  expect(
    (await request('users/' + user_id + '/timeline?environment=test&signals=log')).geography,
  ).toBeUndefined();
});
