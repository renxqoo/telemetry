import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPostgres } from '../../../../tests/support/postgres.js';
import type { ReplayChunk } from '../../../protocol/src/replay.js';
import type { ProductAccess, TelemetryStore } from '../../../storage-contract/src/index.js';
import { createPostgresStore, migrate, maintain } from '../index.js';

let database: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
let writer: TelemetryStore;
let reader: TelemetryStore;
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
const scope = () => ({
  projectId: randomUUID(),
  environment: 'test',
  service: 'web',
  retentionDays: 30,
});
type Scope = ReturnType<typeof scope>;
function access(s: Scope): ProductAccess {
  return {
    projectId: s.projectId,
    environment: s.environment,
    allowedServices: [s.service],
    allowedKinds: [],
    actorKeyId: 'qa',
    requestId: randomUUID(),
    queryDigest: 'digest',
    auditRetentionDays: 30,
  };
}
const initial = (): ReplayChunk => ({
  replay_id: randomUUID(),
  session_id: randomUUID(),
  seq: 0,
  frames: [
    {
      type: 'layout',
      t: 0,
      width: 320,
      height: 240,
      scroll_x: 0,
      scroll_y: 0,
      boxes: [{ kind: 'masked', x: 0, y: 0, w: 40, h: 15 }],
    },
  ],
});
const step = (base: ReplayChunk, seq: number, t = seq): ReplayChunk => ({
  ...base,
  seq,
  frames: [{ type: 'click', t, x: 2, y: 3 }],
});
const append = (s: Scope, c: ReplayChunk) => writer.replays!.append(s, c, op());
const key = (s: Scope, c: ReplayChunk) => ({ service: s.service, replay_id: c.replay_id });
const read = (s: Scope, c: ReplayChunk, after_seq?: number) =>
  reader.replays!.read({ ...key(s, c), after_seq }, access(s), op());
const remove = (s: Scope, c: ReplayChunk) => reader.replays!.remove(key(s, c), access(s), op());
beforeAll(async () => {
  database = await startPostgres();
  admin = new Client({ connectionString: database.url });
  await admin.connect();
  await migrate(database.url);
  const base = { connectionString: database.url, profile: 'development' as const, nodeId: 'local' };
  writer = createPostgresStore({ ...base, role: 'collector', instanceId: 'replay-writer' });
  reader = createPostgresStore({ ...base, role: 'query', instanceId: 'replay-reader' });
});
afterAll(async () => {
  await Promise.allSettled([writer?.close(op()), reader?.close(op()), admin?.end()]);
  await database?.stop();
});

it('upgrades legacy audit records twice without losing rows, permissions or recordings', async () => {
  const s = scope(),
    c = initial();
  await admin.query(`ALTER TABLE telemetry.query_audit DROP CONSTRAINT query_audit_signal_check;
 ALTER TABLE telemetry.query_audit ADD CONSTRAINT query_audit_signal_check CHECK(query_kind IN ('event','events','logs','log','error','errors'));
 INSERT INTO telemetry.query_audit VALUES(gen_random_uuid(),'p','test','reader','old','logs','digest','scope','{log}',now(),1,now(),now()+interval '1 day')`);
  await migrate(database.url);
  await append(s, c);
  await migrate(database.url);
  expect(await writer.readiness(op())).toEqual({ ready: true });
  expect(await reader.readiness(op())).toEqual({ ready: true });
  expect((await read(s, c)).summary.chunk_count).toBe(1);
  expect(
    (await admin.query("SELECT query_kind FROM telemetry.query_audit WHERE request_id='old'")).rows,
  ).toEqual([{ query_kind: 'logs' }]);
});

it('concurrent retries store one copy and enforce identity, sequence, monotone offsets and finality', async () => {
  const s = scope(),
    c = initial();
  const conflict = { code: 'event_conflict' };
  await expect(append(s, step(c, 1))).rejects.toMatchObject(conflict);
  const results = await Promise.all([append(s, c), append(s, c), append(s, c)]);
  expect(results.map((r) => r.status).sort()).toEqual([
    'already_present',
    'already_present',
    'stored',
  ]);
  await expect(append(s, step(c, 2))).rejects.toMatchObject(conflict);
  await expect(append(s, { ...c, session_id: randomUUID() })).rejects.toMatchObject(conflict);
  await expect(append(s, { ...step(c, 1), user_id: 'wrong' })).rejects.toMatchObject(conflict);
  const next = step(c, 1, 20);
  await append(s, next);
  await expect(append(s, step(c, 1, 21))).rejects.toMatchObject(conflict);
  await expect(append(s, step(c, 2, 19))).rejects.toMatchObject(conflict);
  const final: ReplayChunk = {
    ...c,
    seq: 2,
    frames: [
      { type: 'hidden', t: 20 },
      { type: 'end', t: 23 },
    ],
  };
  await append(s, final);
  expect((await append(s, final)).status).toBe('already_present');
  await expect(append(s, step(c, 3, 30))).rejects.toMatchObject(conflict);
  const page = await read(s, c);
  expect(page.summary).toMatchObject({
    ended: true,
    chunk_count: 3,
    frame_count: 4,
    duration_ms: 23,
  });
  expect(page.chunks).toEqual([c, next, final].map(({ seq, frames }) => ({ seq, frames })));
  expect(Date.parse(page.summary.expires_at) - Date.parse(page.summary.received_at)).toBe(
    7 * 86400000,
  );
  expect(await read(s, c, 2)).toEqual({ summary: page.summary, chunks: [], next_after_seq: null });
});

it('pages by arrival and UUID, limits reads to 16 chunks and audits only returned rows', async () => {
  const s = scope(),
    a = { ...initial(), user_id: 'u' },
    b = { ...initial(), user_id: 'u', session_id: a.session_id };
  await append(s, a);
  for (let i = 1; i <= 16; i++) await append(s, step(a, i));
  await append(s, b);
  await append(s, initial());
  const input = { service: s.service, user_id: 'u', session_id: a.session_id, limit: 1 };
  const auth = access(s);
  const list = await reader.replays!.list(input, auth, op());
  expect(list.items.map((item) => item.replay_id)).toEqual([b.replay_id]);
  expect(list.next_after).toBe(b.replay_id);
  const rest = await reader.replays!.list({ ...input, after: list.next_after! }, access(s), op());
  expect(rest.items.map((item) => item.replay_id)).toEqual([a.replay_id]);
  expect(rest.next_after).toBeNull();
  expect(await reader.replays!.list({ ...input, after: a.replay_id }, access(s), op())).toEqual({
    items: [],
    next_after: null,
  });
  await expect(
    reader.replays!.list({ ...input, after: b.replay_id, user_id: 'other' }, access(s), op()),
  ).rejects.toMatchObject({ code: 'invalid_cursor' });
  const first = await read(s, a);
  expect(first.chunks).toHaveLength(16);
  expect(first.next_after_seq).toBe(15);
  expect((await read(s, a, 15)).chunks).toEqual([{ seq: 16, frames: step(a, 16).frames }]);
  expect(
    (
      await admin.query(
        'SELECT query_kind,allowed_kinds,row_count FROM telemetry.query_audit WHERE request_id=$1',
        [auth.requestId],
      )
    ).rows,
  ).toEqual([{ query_kind: 'replay_list', allowed_kinds: ['replay'], row_count: 1 }]);
});

it('isolates equal UUIDs by tenant and service, rejects ordinary SQL and forbids nonscoped roles', async () => {
  const s = scope(),
    c = initial(),
    input = key(s, c);
  await append(s, c);
  for (const other of [scope(), { ...s, service: 'foreign' }, { ...s, environment: 'other' }]) {
    await expect(read(other, c)).rejects.toMatchObject({ code: 'not_found' });
    await expect(remove(other, c)).rejects.toMatchObject({ code: 'not_found' });
    expect((await append(other, { ...c, user_id: 'foreign' })).status).toBe('stored');
    expect((await read(other, c)).summary.user_id).toBe('foreign');
  }
  expect((await read(s, c)).summary.user_id).toBeUndefined();
  await expect(
    reader.replays!.read(input, { ...access(s), allowedKinds: ['event'] }, op()),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    reader.replays!.remove(input, { ...access(s), allowedServices: ['other'] }, op()),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(reader.replays!.append(s, c, op())).rejects.toMatchObject({ code: 'forbidden' });
  await expect(writer.replays!.read(input, access(s), op())).rejects.toMatchObject({
    code: 'forbidden',
  });
  for (const table of ['replay_recordings', 'replay_chunks']) {
    await expect(
      reader.analytics!.sql(
        { sql: 'SELECT * FROM telemetry.' + table, allowTraces: false, limit: 1 },
        { ...access(s), allowedKinds: ['event'] },
        op(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  await admin.query('BEGIN; SET LOCAL ROLE telemetry_query');
  try {
    await admin.query(
      `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.replay_service',$3,true),set_config('telemetry.kinds','{event}',true)`,
      [s.projectId, s.environment, s.service],
    );
    expect((await admin.query('SELECT seq FROM telemetry.replay_chunks')).rowCount).toBe(0);
    await admin.query("SET LOCAL telemetry.kinds='{replay}'");
    expect((await admin.query('SELECT seq FROM telemetry.replay_chunks')).rows).toEqual([
      { seq: 0 },
    ]);
    await admin.query('SET LOCAL ROLE telemetry_sql_reader');
    await expect(admin.query('SELECT * FROM telemetry.replay_chunks')).rejects.toMatchObject({
      code: '42501',
    });
  } finally {
    await admin.query('ROLLBACK');
  }
});

it('audit failure rolls back removal and withholds reads, and deletion retains only a bounded tombstone', async () => {
  const s = { ...scope(), retentionDays: 2 },
    c = { ...initial(), user_id: 'old', device_id: randomUUID() };
  await append(s, c);
  await admin.query('REVOKE INSERT ON telemetry.query_audit FROM telemetry_query');
  try {
    await expect(read(s, c)).rejects.toMatchObject({ code: 'audit_unavailable' });
    await expect(remove(s, c)).rejects.toMatchObject({ code: 'audit_unavailable' });
  } finally {
    await admin.query('GRANT INSERT ON telemetry.query_audit TO telemetry_query');
  }
  const data = (await read(s, c)).summary;
  expect(Date.parse(data.expires_at) - Date.parse(data.received_at)).toBe(2 * 86400000);
  await remove(s, c);
  await expect(read(s, c)).rejects.toMatchObject({ code: 'not_found' });
  await expect(append(s, c)).rejects.toMatchObject({ code: 'event_expired' });
  expect(
    (
      await admin.query('SELECT * FROM telemetry.replay_recordings WHERE replay_id=$1', [
        c.replay_id,
      ])
    ).rows[0],
  ).toMatchObject({
    session_id: null,
    user_id: null,
    device_id: null,
    received_at: null,
    frame_count: 0,
  });
  expect(
    (await admin.query('SELECT seq FROM telemetry.replay_chunks WHERE replay_id=$1', [c.replay_id]))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        'SELECT query_kind,row_count FROM telemetry.query_audit WHERE project_id=$1 ORDER BY created_at',
        [s.projectId],
      )
    ).rows,
  ).toEqual([
    { query_kind: 'replay', row_count: 1 },
    { query_kind: 'replay_delete', row_count: 1 },
    { query_kind: 'replay', row_count: 0 },
  ]);
  const expired = initial();
  await append(s, expired);
  await admin.query(
    "UPDATE telemetry.replay_recordings SET received_at=received_at-interval '3 days',expires_at=expires_at-interval '3 days' WHERE project_id=$1",
    [s.projectId],
  );
  await expect(read(s, expired)).rejects.toMatchObject({ code: 'not_found' });
  await expect(append(s, expired)).rejects.toMatchObject({ code: 'event_expired' });
  const result = await maintain(database.url, { batchSize: 1 });
  expect(result.replaysDeleted).toBe(2);
  expect(
    (
      await admin.query('SELECT * FROM telemetry.replay_recordings WHERE project_id=$1', [
        s.projectId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query('SELECT seq FROM telemetry.replay_chunks WHERE project_id=$1', [
        s.projectId,
      ])
    ).rowCount,
  ).toBe(0);
});

it('forgetting an account removes direct and same-generation anonymous recordings without deleting a successor or explicit peer', async () => {
  const s = scope(),
    device_id = randomUUID();
  const anonymous = { ...initial(), device_id },
    direct = { ...initial(), user_id: 'alice' },
    peer = { ...initial(), device_id, user_id: 'bob' },
    successor = { ...initial(), device_id };
  await append(s, anonymous);
  await writer.profiles!.mutate({ ...s, userId: 'alice', deviceId: device_id }, op());
  await append(s, direct);
  await append(s, peer);
  await writer.profiles!.mutate({ ...s, userId: 'bob', deviceId: device_id }, op());
  await append(s, successor);
  await expect(append(s, step(anonymous, 1))).rejects.toMatchObject({ code: 'event_conflict' });
  expect((await append(s, anonymous)).status).toBe('already_present');
  await maintain(database.url, { batchSize: 1 });
  await reader.accounts!.manage([s], 'operator', { action: 'forget', account_id: 'alice' }, op());
  await maintain(database.url, { batchSize: 1 });
  for (const c of [anonymous, direct]) {
    await expect(read(s, c)).rejects.toMatchObject({ code: 'not_found' });
    await expect(append(s, c)).rejects.toMatchObject({ code: 'event_expired' });
  }
  for (const c of [successor, peer]) expect((await read(s, c)).chunks).toHaveLength(1);
});

it('uses UUID as a stable tie-break and leaves no payload after racing appends with a deletion', async () => {
  const s = scope();
  const low = { ...initial(), replay_id: '00000000-0000-4000-8000-000000000001' };
  const high = { ...initial(), replay_id: '00000000-0000-4000-8000-000000000002' };
  await append(s, low);
  await append(s, high);
  await admin.query(
    "UPDATE telemetry.replay_recordings SET received_at=now(),expires_at=now()+interval '1 day' WHERE project_id=$1",
    [s.projectId],
  );
  const first = await reader.replays!.list({ service: s.service, limit: 1 }, access(s), op());
  expect(first.next_after).toBe(high.replay_id);
  const next = await reader.replays!.list(
    { service: s.service, limit: 1, after: high.replay_id },
    access(s),
    op(),
  );
  expect(next.items[0]?.replay_id).toBe(low.replay_id);
  const pending = append(s, step(low, 1)).then(
    (r) => r.status,
    (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
  );
  await remove(s, low);
  expect(['event_expired', 'stored']).toContain(await pending);
  expect(
    (
      await admin.query('SELECT seq FROM telemetry.replay_chunks WHERE replay_id=$1', [
        low.replay_id,
      ])
    ).rowCount,
  ).toBe(0);
  expect((await read(s, high)).chunks).toHaveLength(1);
});
