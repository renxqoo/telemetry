import { arb, samples } from '../support/property.js';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import {
  createPostgresStore,
  maintain,
  migrate,
} from '../../packages/storage-postgres/src/index.js';
import type {
  CanonicalBatch,
  ProductAccess,
  TelemetryStore,
} from '../../packages/storage-contract/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';

let db: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
let writer: TelemetryStore;
let reader: TelemetryStore;
const operation = () => ({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal });
const range = () => ({
  from: new Date(Date.now() - 60000).toISOString(),
  to: new Date(Date.now() + 60000).toISOString(),
  limit: 100,
});
function account(projectId: string = randomUUID(), environment = 'test'): ProductAccess {
  return {
    projectId,
    environment,
    allowedServices: ['api'],
    actorKeyId: 'reader',
    requestId: randomUUID(),
    queryDigest: 'filter',
    auditRetentionDays: 30,
  };
}
function event(name: string, userId?: string): CanonicalBatch['events'][number] {
  return {
    digest: 'a'.repeat(64),
    payload: {
      id: randomUUID(),
      name,
      occurred_at: new Date().toISOString(),
      kind: 'event',
      properties: {},
      context: { device_id: 'shared', ...(userId ? { user_id: userId } : {}) },
    },
  };
}
function send(
  access: ProductAccess,
  source: 'server' | 'browser',
  ...events: CanonicalBatch['events']
) {
  return writer.writer.appendBatch(
    {
      scope: {
        projectId: access.projectId,
        environment: access.environment,
        service: 'api',
        source,
        release: 'v1',
        buildId: 'b1',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events,
    },
    operation(),
  );
}
function bind(access: ProductAccess, userId: string) {
  return writer.profiles!.mutate(
    {
      projectId: access.projectId,
      environment: access.environment,
      userId,
      deviceId: 'shared',
      set: { tier: userId },
    },
    operation(),
  );
}
function timeline(access: ProductAccess, actorId: string) {
  return reader.profiles!.timeline({ ...range(), order: 'asc', actorId }, access, operation());
}
async function names(access: ProductAccess, actorId: string) {
  return (await timeline(access, actorId)).events.map((item) => item.name).sort();
}
beforeAll(async () => {
  db = await startPostgres();
  admin = new Client({ connectionString: db.url });
  await admin.connect();
  await migrate(db.url);
  const options = { connectionString: db.url, profile: 'development' as const, nodeId: 'local' };
  writer = createPostgresStore({ ...options, role: 'collector', instanceId: 'identity-write' });
  reader = createPostgresStore({ ...options, role: 'query', instanceId: 'identity-read' });
});
afterAll(async () => {
  await Promise.allSettled([writer?.close(operation()), reader?.close(operation()), admin?.end()]);
  await db?.stop();
});
it('a rerunnable upgrade treats existing links as first bindings and keeps closed links private', async () => {
  const a = account();
  const sameId = account();
  const session = event('legacy_visits');
  session.payload.context = { session_id: 'shared' };
  await send(sameId, 'browser', event('legacy_visits'), event('legacy_visits', 'shared'), session);
  await admin.query('DELETE FROM telemetry.hourly_active_users WHERE project_id=$1', [
    sameId.projectId,
  ]);
  await send(a, 'browser', event('legacy'));
  await bind(a, 'Alice');
  await admin.query(`DROP TRIGGER archive_device_binding ON telemetry.identity_links;
 DROP TABLE telemetry.identity_history;
 ALTER TABLE telemetry.identity_links DROP COLUMN identity_epoch, ALTER COLUMN user_id SET NOT NULL;
 ALTER TABLE telemetry.telemetry_events DROP COLUMN identity_epoch`);
  await migrate(db.url);
  await bind(a, 'Bob');
  await migrate(db.url);
  const migrated = await reader.analytics!.sql(
    {
      sql: "SELECT count(DISTINCT user_hash) AS uv FROM hourly_active_users WHERE event_name='legacy_visits'",
      limit: 1,
      allowErrors: false,
      allowTraces: false,
    },
    sameId,
    operation(),
  );
  expect(Number(migrated.rows[0]?.uv)).toBe(3);
  expect(await names(a, 'Alice')).toEqual(['legacy']);
  expect(await names(a, 'Bob')).toEqual([]);
  await admin.query('BEGIN');
  try {
    await admin.query('SET LOCAL ROLE telemetry_query');
    const history = () => admin.query('SELECT user_id FROM telemetry.identity_history');
    expect((await history()).rowCount).toBe(0);
    await admin.query(
      "SELECT set_config('telemetry.project_id',$1,true), set_config('telemetry.environment','staging',true)",
      [a.projectId],
    );
    expect((await history()).rowCount).toBe(0);
    await admin.query("SELECT set_config('telemetry.environment','test',true)");
    expect((await history()).rows).toEqual([{ user_id: 'Alice' }]);
    await expect(admin.query('DELETE FROM telemetry.identity_history')).rejects.toMatchObject({
      code: '42501',
    });
  } finally {
    await admin.query('ROLLBACK');
  }
});
it('closed associations expire with their anonymous events while retained and active ones survive maintenance', async () => {
  const a = account();
  await bind(a, 'Alice');
  await send(a, 'browser', event('old'));
  await bind(a, 'Bob');
  await send(a, 'browser', event('keep'));
  await bind(a, 'Carol');
  await admin.query(
    "UPDATE telemetry.telemetry_events SET retain_until=received_at+interval '1 microsecond' WHERE project_id=$1 AND name='old'",
    [a.projectId],
  );
  const result = await maintain(db.url, { batchSize: 1 });
  expect(result.identityHistoryDeleted).toBeGreaterThanOrEqual(1);
  const history = await admin.query(
    'SELECT user_id FROM telemetry.identity_history WHERE project_id=$1',
    [a.projectId],
  );
  expect(history.rows).toEqual([{ user_id: 'Bob' }]);
  expect(await names(a, 'Alice')).toEqual([]);
  expect(await names(a, 'Bob')).toEqual(['keep']);
  expect((await timeline(a, 'shared')).resolved_user_id).toBe('Carol');
});
it('separate simultaneous sign-ins each get a binding even when submitted in the same flush', async () => {
  const a = account();
  await send(a, 'browser', event('before'));
  await Promise.all([
    ...Array.from({ length: 12 }, () => {
      const other = event('other');
      other.payload.context = {};
      return send(a, 'server', other);
    }),
    send(a, 'server', event('login_one', 'Alice')),
    send(a, 'server', event('login_two', 'Bob')),
  ]);
  const current = (await timeline(a, 'shared')).resolved_user_id;
  expect(['Alice', 'Bob']).toContain(current);
  expect(await names(a, current!)).not.toContain('before');
  expect(await names(a, current === 'Alice' ? 'Bob' : 'Alice')).toContain('before');
});

it.each(['direct', 'alias', 'root'] as const)(
  'does not mix a same-named device into the %s timeline without a profile',
  async (kind) => {
    for (const shared of [
      'shared',
      '账户-1',
      ...samples(901, 3, arb.uuidV4()),
      ...samples(902, 4, arb.string('abc019用户-', 1, 14)),
    ]) {
      const a = account();
      const local = kind === 'direct' ? shared : 'local';
      const lookup = kind === 'alias' ? local : shared;
      const visitor = event('visitor');
      visitor.payload.context = { device_id: shared };
      const identified = event('identified');
      identified.payload.context = { user_id: local };
      await send(a, 'browser', visitor);
      expect(await names(a, shared)).toEqual(['visitor']);
      if (kind !== 'direct') {
        await reader.accounts!.manage(
          [a],
          'operator',
          { action: 'merge', source: local, target: shared },
          operation(),
        );
        expect.soft(await names(a, lookup)).toEqual([]);
      }
      await send(a, 'browser', identified);
      expect.soft(await names(a, lookup)).toEqual(['identified']);
    }
  },
);

it.each(['root', 'member'] as const)(
  'a later %s profile must not drop an inactive historical member or hide its current tags',
  async (owner) => {
    for (const [root, mobile] of [
      ['account', 'mobile'],
      ...samples(
        908,
        4,
        (rng) => ['r' + arb.utf8String(2, 9)(rng), 'm' + arb.utf8String(2, 9)(rng)] as const,
      ),
    ] as const) {
      const a = { ...account(), allowWildcardService: true };
      const recent = owner === 'root' ? root : 'desktop';
      const mutate = (userId: string, plan: string) =>
        writer.profiles!.mutate(
          { projectId: a.projectId, environment: a.environment, userId, set: { plan } },
          operation(),
        );
      await mutate(mobile, 'trial');
      const window = range();
      window.to = new Date(Date.now() - 1000).toISOString();
      await admin.query(
        "UPDATE telemetry.profile_records SET first_seen_at=$2::timestamptz-interval '1 millisecond' WHERE project_id=$1 AND user_id=$3",
        [a.projectId, window.to, mobile],
      );
      await reader.accounts!.manage(
        [a],
        'operator',
        {
          action: 'bind',
          links: (owner === 'root' ? [mobile] : [mobile, recent]).map((external_id) => ({
            namespace: 'user',
            external_id,
            expected_account_id: null,
            account_id: root,
          })),
        },
        operation(),
      );
      const members = (user_id?: string) =>
        reader.analytics!.audience(
          {
            ...window,
            user_id,
            definition: {
              tags: [{ name: 'paid', kind: 'profile', property: 'plan', value: 'paid' }],
              segments: [],
            },
          },
          a,
          operation(),
        );
      expect(await members()).toMatchObject({ total: 1, items: [{ user_id: root, tags: [] }] });
      await mutate(recent, 'paid');
      await mutate('late', 'paid');
      for (const key of [undefined, root, mobile])
        expect.soft(await members(key)).toMatchObject({
          total: 1,
          items: [{ user_id: root, tags: ['paid'], event_count: 0 }],
        });
    }
  },
);

it('does not count a logged-out device as a later account with the same id', async () => {
  const a = account();
  await bind(a, 'Alice');
  await writer.profiles!.mutate(
    {
      projectId: a.projectId,
      environment: a.environment,
      userId: 'Alice',
      deviceId: 'shared',
      unlink: true,
    },
    operation(),
  );
  await send(a, 'browser', event('gap'));
  await bind(a, 'shared');
  await send(a, 'browser', event('after'));
  expect.soft(await names(a, 'shared')).toEqual(['after']);
  const summary = await reader.analytics!.breakdown(
    { ...range(), dimension: 'release' },
    a,
    operation(),
  );
  expect.soft(summary.items).toMatchObject([{ event_count: 2, unique_users: 2 }]);
  const query = await reader.analytics!.query(
    { ...range(), metric: 'unique_users' },
    a,
    operation(),
  );
  expect(query.rows).toMatchObject([{ value: 2 }]);
});

it('a switch must not move old anonymous visits or convert them into purchases by a new user', async () => {
  const a = account();
  await send(a, 'browser', event('view'), event('explicit', 'Bob'));
  await bind(a, 'Alice');
  await send(a, 'browser', event('cart'));
  await bind(a, 'Bob');
  await send(a, 'browser', event('paid'));
  expect.soft(await names(a, 'Alice')).toEqual(['cart', 'view']);
  expect.soft(await names(a, 'Bob')).toEqual(['explicit', 'paid']);
  expect.soft(await names(a, 'shared')).toEqual(['explicit', 'paid']);
  expect((await timeline(a, 'Alice')).linked_device_ids).toEqual([]);
  const analytics = reader.analytics!;
  const summary = await analytics.breakdown({ ...range(), dimension: 'release' }, a, operation());
  expect.soft(summary.items).toMatchObject([{ event_count: 4, unique_users: 2 }]);
  const total = await analytics.query({ ...range(), metric: 'unique_users' }, a, operation());
  expect(total.rows).toMatchObject([{ value: 2, event_count: 4, unique_users: 2 }]);
  const counts = await analytics.query(
    { ...range(), metric: 'unique_users', group_by: ['user.tier'] },
    a,
    operation(),
  );
  expect.soft(counts.rows).toEqual(
    expect.arrayContaining(
      ['Alice', 'Bob'].map((tier) =>
        expect.objectContaining({
          group: { 'user.tier': tier },
          event_count: 2,
          unique_users: 1,
        }),
      ),
    ),
  );
  const funnel = await analytics.funnel(
    { ...range(), steps: [{ name: 'view' }, { name: 'paid' }], window_seconds: 300 },
    a,
    operation(),
  );
  expect.soft(funnel.steps.map((step) => step.users)).toEqual([1, 0]);
});
it('trusted logout leaves a gap anonymous, ignores stale logout and protects the archived timeline', async () => {
  const fixture = createTestConfiguration();
  const a = account(fixture.projectId);
  const app = createCollector({
    config: createConfigManager(fixture.configuration),
    store: writer,
  });
  const payload = { environment: 'test', service: 'api', device_id: 'shared', user_id: 'Alice' };
  const post = async (body: Record<string, unknown>, token = fixture.writeToken, dry = false) => {
    const response = await app.fetch(
      new Request('http://localhost/v1/profiles/server' + (dry ? '?dry_run=true' : ''), {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { remoteAddress: '127.0.0.1' },
    );
    return { status: response.status, data: await response.json() };
  };
  try {
    expect((await post(payload)).status).toBe(200);
    await send(a, 'browser', event('alice'));
    const logout = { ...payload, unlink: true };
    expect((await post(logout, fixture.readToken)).status).toBe(403);
    expect((await post({ ...logout, service: 'other' })).status).toBe(403);
    expect((await post({ ...logout, environment: 'other' })).status).toBe(403);
    expect((await post({ ...logout, device_id: undefined })).status).toBe(400);
    expect((await post({ ...logout, unlink: 'yes' })).status).toBe(400);
    expect((await post({ ...logout, increment: { points: 1 } })).status).toBe(400);
    expect(await post(logout, fixture.writeToken, true)).toMatchObject({
      status: 200,
      data: { dry_run: true, unlink: true },
    });
    expect((await timeline(a, 'shared')).resolved_user_id).toBe('Alice');
    expect.soft(await post({ ...logout, user_id: 'Unknown' })).toMatchObject({
      status: 404,
      data: { error: { code: 'not_found' } },
    });
    expect.soft(await reader.profiles!.get('Unknown', a, operation())).toBeNull();
    const firstLogout = await post(logout);
    expect(firstLogout).toMatchObject({
      status: 200,
      data: { profile: { linked_device_ids: [] } },
    });
    const originalProfile = await reader.profiles!.get('Alice', a, operation());
    expect
      .soft(await post(logout))
      .toMatchObject({ status: 200, data: { profile: originalProfile } });
    expect.soft(await reader.profiles!.get('Alice', a, operation())).toEqual(originalProfile);
    await send(a, 'browser', event('gap'));
    expect(await names(a, 'shared')).toEqual(['gap']);
    await bind(a, 'Bob');
    expect
      .soft(await post(logout))
      .toMatchObject({ status: 200, data: { profile: originalProfile } });
    await send(a, 'browser', event('bob'));
    expect(await names(a, 'Alice')).toEqual(['alice']);
    expect(await names(a, 'Bob')).toEqual(['bob']);
    expect((await timeline(a, 'shared')).resolved_user_id).toBe('Bob');
    expect(
      (await reader.analytics!.breakdown({ ...range(), dimension: 'release' }, a, operation()))
        .items,
    ).toMatchObject([{ event_count: 3, unique_users: 3 }]);
  } finally {
    await app.close();
  }
});
it('server event retries never restore a superseded link and mixed duplicate writes use the active generation', async () => {
  const a = account();
  const login = event('first', 'Alice');
  await send(a, 'server', login);
  await send(a, 'browser', event('before'));
  await send(a, 'server', event('second', 'Bob'));
  await send(a, 'server', login);
  const ack = await send(a, 'server', login, event('after'));
  expect(ack.acknowledged.map((row) => row.status)).toEqual(['already_present', 'stored']);
  expect((await timeline(a, 'shared')).resolved_user_id).toBe('Bob');
  expect(await names(a, 'Alice')).toEqual(['before', 'first']);
  expect(await names(a, 'Bob')).toEqual(['after', 'second']);
});
it('concurrent bindings cannot duplicate, orphan or transfer history across projects or environments', async () => {
  const a = account();
  const others = [account(a.projectId, 'staging'), account()];
  for (const scope of [a, ...others]) {
    await bind(scope, 'Alice');
    await send(scope, 'browser', event('before'));
  }
  await Promise.all(['Bob', 'Carol', 'Bob', 'David'].map((user) => bind(a, user)));
  await send(a, 'browser', event('after'));
  const active = (await timeline(a, 'shared')).resolved_user_id!;
  expect(['Bob', 'Carol', 'David']).toContain(active);
  expect(await names(a, 'Alice')).toEqual(['before']);
  for (const user of ['Bob', 'Carol', 'David'])
    expect(await names(a, user)).toEqual(user === active ? ['after'] : []);
  for (const scope of others) {
    expect((await timeline(scope, 'shared')).resolved_user_id).toBe('Alice');
    expect(await names(scope, active)).toEqual([]);
  }
});

it('maintenance must preserve an old binding for an anonymous insert started while a switch is still committing', async () => {
  const a = account();
  await bind(a, 'Alice');
  const incoming = new Client({ connectionString: db.url });
  await incoming.connect();
  try {
    await admin.query('BEGIN');
    await admin.query(
      "UPDATE telemetry.identity_links SET user_id='Bob' WHERE project_id=$1 AND device_id='shared'",
      [a.projectId],
    );
    await incoming.query(
      'BEGIN; SET LOCAL ROLE telemetry_collector; SET LOCAL client_min_messages=warning; SET LOCAL synchronous_commit=on',
    );
    const inserted = await incoming.query(
      `SELECT fast FROM telemetry.append_events_tx(
 $1,'test','api','browser','v1','b1','1',30,7,gen_random_uuid(),gen_random_uuid(),
 ARRAY[gen_random_uuid()::text],ARRAY['event'],ARRAY[repeat('a',64)],ARRAY[clock_timestamp()],
 ARRAY['inflight'],ARRAY['{}'::jsonb],ARRAY['{"device_id":"shared"}'::jsonb],
 ARRAY[NULL]::jsonb[],ARRAY[NULL]::text[],ARRAY[NULL]::boolean[],ARRAY[NULL]::double precision[],
 false,ARRAY[NULL]::text[],NULL)`,
      [a.projectId],
    );
    expect(inserted.rows[0].fast).toBe(true);
    await admin.query('COMMIT');
    await maintain(db.url);
    await incoming.query('COMMIT');
    await maintain(db.url);
    expect(await names(a, 'Alice')).toEqual(['inflight']);
    expect(await names(a, 'Bob')).toEqual([]);
  } finally {
    await incoming.end();
    await admin.query('ROLLBACK');
  }
});

it.each([false, true])(
  'anonymous error attribution must use the same binding as the timeline when the batch switches users (replay=%s)',
  async (replay) => {
    const a = account();
    const known = event('known', 'Alice');
    await send(a, 'server', known);
    const fingerprint = 'v1:identity-issue';
    const error = (name: string, userId?: string): CanonicalBatch['events'][number] => {
      const entry = event(name, userId);
      entry.payload.kind = 'error';
      entry.fingerprint = fingerprint;
      entry.payload.error = { type: 'Error', handled: false, mechanism: 'manual', frames: [] };
      return entry;
    };
    await send(
      a,
      'server',
      ...(replay ? [known] : []),
      event('login', 'Bob'),
      error('failure'),
      event('view'),
    );
    await send(a, 'server', error('second', 'Bob'), event('view', 'Bob'));
    expect(await names(a, 'Alice')).toEqual(['failure', 'known', 'view']);
    expect(await names(a, 'Bob')).toEqual(['login', 'second', 'view']);
    const list = await reader.issues!.findIssues({ sort: 'count', limit: 5 }, a, operation());
    expect.soft(list.items).toMatchObject([{ event_count: 2, affected_users: 2 }]);
    const stored = await reader.analytics!.sql(
      {
        sql: "SELECT count(DISTINCT user_hash) AS uv FROM hourly_active_users WHERE event_name='view'",
        limit: 1,
        allowErrors: false,
        allowTraces: false,
      },
      a,
      operation(),
    );
    expect.soft(Number(stored.rows[0]?.uv)).toBe(2);
  },
);
it('two accounts in one server batch cannot choose the device owner by event ID', async () => {
  const a = account();
  await bind(a, 'Alice');
  await send(a, 'server', event('bob', 'Bob'), event('carol', 'Carol'));
  await send(a, 'browser', event('anonymous'));
  expect(await names(a, 'Alice')).toEqual(['anonymous']);
  expect(await names(a, 'Bob')).toEqual(['bob']);
  expect(await names(a, 'Carol')).toEqual(['carol']);
});

it('a first server login also joins anonymous errors within that batch', async () => {
  const a = account();
  const fingerprint = 'v1:first-login';
  const errors = [undefined, 'Alice'].map((user): CanonicalBatch['events'][number] => {
    const entry = event('failure', user);
    entry.payload.kind = 'error';
    entry.fingerprint = fingerprint;
    entry.payload.error = { type: 'Error', handled: false, mechanism: 'manual', frames: [] };
    return entry;
  });
  await send(a, 'server', ...errors);
  expect(await names(a, 'Alice')).toEqual(['failure', 'failure']);
  expect(
    (await reader.issues!.findIssues({ sort: 'count', limit: 5 }, a, operation())).items,
  ).toMatchObject([{ event_count: 2, affected_users: 1 }]);
});

it.each(['browser', 'server'] as const)(
  'property: anonymous %s logs keep the right device binding through retries, account changes and maintenance',
  async (source) => {
    const access = { ...account(), readLogs: true };
    function log(name: string, user?: string) {
      const item = event(name, user);
      item.payload.kind = 'log';
      item.payload.level = 'INFO';
      return item;
    }
    async function logs(actorId: string) {
      const { items } = await reader.profiles!.activity!(
        { ...range(), actorId, order: 'asc', signals: ['log'] },
        access,
        operation(),
      );
      return items.map((item) => item.name!).sort();
    }
    const users = [
      'bob',
      'carol',
      ...samples(source === 'browser' ? 901 : 902, 5, arb.string('abcdef', 4, 9)).map(
        (id, i) => 'u' + i + id,
      ),
      'dave',
    ];
    const first = log('before_login');
    await send(access, source, first);
    await bind(access, 'alice');
    for (const user of users) {
      await bind(access, user);
      await send(access, source, log(user + '.fresh'), log(user + '.explicit', 'other'));
      await send(access, source, first, log(user + '.partial'));
      expect((await timeline(access, 'shared')).resolved_user_id).toBe(user);
      expect.soft(await logs(user)).toEqual([user + '.fresh', user + '.partial']);
      expect.soft(await logs('alice')).toEqual(['before_login']);
    }
    await writer.profiles!.mutate(
      {
        projectId: access.projectId,
        environment: access.environment,
        userId: 'dave',
        deviceId: 'shared',
        unlink: true,
      },
      operation(),
    );
    await send(access, source, log('gap'));
    expect(await logs('shared')).toEqual([]);
    const gap = await admin.query(
      "SELECT context FROM telemetry.telemetry_events WHERE project_id=$1 AND name='gap'",
      [access.projectId],
    );
    expect(gap.rows).toEqual([{ context: { device_id: 'shared' } }]);
    await bind(access, 'erin');
    await send(access, source, log('after_login'));
    await maintain(db.url, { batchSize: 10 });
    for (const user of users)
      expect.soft(await logs(user)).toEqual([user + '.fresh', user + '.partial']);
    expect.soft(await logs('alice')).toEqual(['before_login']);
    expect.soft(await logs('erin')).toEqual(['after_login']);
    expect(await logs('other')).toEqual(users.map((u) => u + '.explicit').sort());
    await reader.accounts!.manage(
      [access],
      'operator',
      { action: 'forget', account_id: 'carol' },
      operation(),
    );
    await maintain(db.url);
    const erased = await admin.query(
      'SELECT name FROM telemetry.telemetry_events WHERE project_id=$1 AND context IS NULL ORDER BY name',
      [access.projectId],
    );
    expect(erased.rows).toEqual([{ name: 'carol.fresh' }, { name: 'carol.partial' }]);
  },
);

it.each(['before_login', 'alice', 'bob'] as const)(
  'property: a legacy anonymous log written during %s stays unassigned without a recorded generation',
  async (stage) => {
    const access = { ...account(), readLogs: true };
    const item = event('legacy');
    item.payload.kind = 'log';
    item.payload.level = 'WARN';
    const owners = ['alice', ...samples(990, 3, arb.string('abcdefgh', 4, 12)), 'bob'];
    for (const step of ['before_login', ...owners]) {
      if (step !== 'before_login') await bind(access, step);
      if (step === stage) {
        await send(access, 'browser', item);
        await admin.query(
          'UPDATE telemetry.telemetry_events SET identity_epoch=NULL WHERE project_id=$1',
          [access.projectId],
        );
      }
    }
    await migrate(db.url);
    for (const actorId of owners) {
      const { items } = await reader.profiles!.activity!(
        { ...range(), actorId, order: 'asc', signals: ['log'] },
        access,
        operation(),
      );
      expect(items).toEqual([]);
    }
    for (const account_id of owners) {
      await reader.accounts!.manage(
        [access],
        'operator',
        { action: 'forget', account_id },
        operation(),
      );
      await maintain(db.url);
      const legacy = await admin.query(
        'SELECT context FROM telemetry.telemetry_events WHERE project_id=$1',
        [access.projectId],
      );
      expect(legacy.rows).toEqual([{ context: { device_id: 'shared' } }]);
    }
  },
);
