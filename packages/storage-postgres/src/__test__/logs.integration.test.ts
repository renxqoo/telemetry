import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { LogLevel } from '../../../protocol/src/types.js';
import type {
  CanonicalBatch,
  QueryAccess,
  TelemetryStore,
} from '../../../storage-contract/src/index.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createPostgresStore, maintain, migrate } from '../index.js';

let database: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
let writer: TelemetryStore;
let reader: TelemetryStore;
const operation = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
const range = () => ({
  from: new Date(Date.now() - 60000).toISOString(),
  to: new Date(Date.now() + 60000).toISOString(),
  limit: 100,
});
function access(projectId: string, queryKind: QueryAccess['queryKind']): QueryAccess {
  return {
    projectId,
    environment: 'test',
    allowedServices: ['api'],
    allowedKinds: queryKind.startsWith('log')
      ? ['log']
      : queryKind.startsWith('error')
        ? ['error']
        : ['event', 'error'],
    queryKind,
    requestId: randomUUID(),
    actorKeyId: 'operator',
    queryDigest: 'filter',
    auditRetentionDays: 30,
  };
}
function entry(id: string, level?: LogLevel): CanonicalBatch['events'][number] {
  return {
    digest: 'a'.repeat(64),
    payload: {
      id,
      kind: level ? 'log' : 'event',
      ...(level ? { level } : {}),
      name: 'worker.task',
      occurred_at: new Date().toISOString(),
      properties: { count: 1 },
      ...(level
        ? { context: { request_id: 'request-1', user_id: 'user-1', device_id: 'device-1' } }
        : {}),
    },
  };
}
function batch(projectId: string, ...events: CanonicalBatch['events']): CanonicalBatch {
  return {
    scope: {
      projectId,
      environment: 'test',
      service: 'api',
      source: 'server',
      release: 'r',
      buildId: 'build',
      policyVersion: '1',
      retentionDays: 2,
      receiptDays: 3,
    },
    events,
  };
}
beforeAll(async () => {
  database = await startPostgres();
  admin = new Client({ connectionString: database.url });
  await admin.connect();
  await migrate(database.url);
  const options = {
    connectionString: database.url,
    profile: 'development' as const,
    nodeId: 'local',
    maxConnections: 2,
  };
  writer = createPostgresStore({ ...options, role: 'collector', instanceId: 'log-writer' });
  reader = createPostgresStore({ ...options, role: 'query', instanceId: 'log-reader' });
});
afterAll(async () => {
  await Promise.allSettled([writer?.close(operation()), reader?.close(operation()), admin?.end()]);
  await database?.stop();
});

it('keeps old rows and receipts through a rerunnable upgrade and audits log detail reads', async () => {
  const project = randomUUID();
  const ordinary = batch(project, entry('existing'));
  const original = await writer.writer.appendBatch(ordinary, operation());
  await admin.query(`ALTER TABLE telemetry.telemetry_events DROP COLUMN IF EXISTS level;
    ALTER TABLE telemetry.telemetry_events ADD CHECK (kind IN ('event','error'));
    ALTER TABLE telemetry.ingest_receipts DROP CONSTRAINT IF EXISTS ingest_receipts_signal_check;
    ALTER TABLE telemetry.ingest_receipts ADD CHECK (kind IN ('event','error'));
    ALTER TABLE telemetry.query_audit DROP CONSTRAINT IF EXISTS query_audit_signal_check;
    ALTER TABLE telemetry.query_audit ADD CHECK (query_kind IN ('events','errors','event','error'))`);
  await migrate(database.url);
  const logs = batch(project, entry('first', 'WARN'));
  const first = await writer.writer.appendBatch(logs, operation());
  await migrate(database.url);
  expect(await writer.readiness(operation())).toEqual({ ready: true });
  expect(await reader.readiness(operation())).toEqual({ ready: true });
  const old = await writer.writer.appendBatch(ordinary, operation());
  expect(old.acknowledged).toEqual([{ ...original.acknowledged[0], status: 'already_present' }]);
  const audit = access(project, 'log');
  const key = { environment: 'test', service: 'api', source: 'server' as const, id: 'first' };
  const result = await reader.reader.getEvent(key, audit, operation());
  expect(result.status).toBe('found');
  if (result.status === 'found')
    expect(JSON.parse(result.eventJson)).toMatchObject({
      id: 'first',
      kind: 'log',
      level: 'WARN',
      received_at: first.acknowledged[0].received_at,
    });
  const rows = await admin.query(
    'SELECT query_kind,allowed_kinds,row_count FROM telemetry.query_audit WHERE request_id=$1',
    [audit.requestId],
  );
  expect(rows.rows).toEqual([{ query_kind: 'log', allowed_kinds: ['log'], row_count: 1 }]);
  expect(await reader.reader.getEvent(key, access(project, 'event'), operation())).toEqual({
    status: 'absent',
  });
  expect(
    await reader.reader.getEvent({ ...key, id: 'existing' }, access(project, 'log'), operation()),
  ).toEqual({ status: 'absent' });
  const page = await reader.reader.findEvents(range(), access(project, 'events'), operation());
  const items = JSON.parse(page.itemsJson);
  expect(items).toMatchObject([{ id: 'existing', kind: 'event' }]);
  expect(items[0]).not.toHaveProperty('level');
});

it('removes the redundant receipt index on upgrade without splitting identities by kind', async () => {
  const project = randomUUID();
  const original = batch(project, entry('second'), entry('first'));
  const initial = await writer.writer.appendBatch(original, operation());
  const indexes = async () =>
    (
      await admin.query(`SELECT indexrelid::regclass::text AS name FROM pg_index
     WHERE indrelid='telemetry.ingest_receipts'::regclass ORDER BY indexrelid`)
    ).rows;
  await admin.query(`ALTER TABLE telemetry.ingest_receipts
    ADD CONSTRAINT by_kind UNIQUE(project_id,environment,service,source,kind,event_id),
    ADD CONSTRAINT receipt_lookup UNIQUE(project_id,environment,service,source,event_id) INCLUDE(kind)`);
  try {
    const retained = await indexes();
    await admin.query(`ALTER TABLE telemetry.ingest_receipts ADD CONSTRAINT old_receipt_key
      UNIQUE(project_id,environment,service,source,event_id,kind)`);
    await migrate(database.url);
    expect(await indexes()).toEqual(retained);
    await migrate(database.url);
    expect(await indexes()).toEqual(retained);
  } finally {
    await admin.query(`ALTER TABLE telemetry.ingest_receipts
      DROP CONSTRAINT IF EXISTS by_kind, DROP CONSTRAINT IF EXISTS receipt_lookup,
      DROP CONSTRAINT IF EXISTS old_receipt_key`);
  }

  await expect(
    writer.writer.appendBatch(
      batch(project, entry('fresh', 'WARN'), entry('first', 'INFO')),
      operation(),
    ),
  ).rejects.toMatchObject({
    code: 'event_conflict',
    outcome: 'not_committed',
    items: [{ index: 1, id: 'first', reason: 'payload_mismatch' }],
  });
  const replay = await writer.writer.appendBatch(original, operation());
  expect(replay.acknowledged).toEqual([
    { ...initial.acknowledged[0], id: 'second', status: 'already_present' },
    { ...initial.acknowledged[1], id: 'first', status: 'already_present' },
  ]);
  const receipts = await admin.query(
    'SELECT event_id,kind FROM telemetry.ingest_receipts WHERE project_id=$1 ORDER BY event_id',
    [project],
  );
  expect(receipts.rows).toEqual([
    { event_id: 'first', kind: 'event' },
    { event_id: 'second', kind: 'event' },
  ]);
});

it('uses only the first receipt on replay and isolates new and replayed logs from product activity', async () => {
  const project = randomUUID();
  const first = entry('first', 'ERROR');
  const second = entry('second', 'FATAL');
  const initial = await writer.writer.appendBatch(batch(project, first), operation());
  const mixed = await writer.writer.appendBatch(batch(project, second, first), operation());
  expect(mixed.acknowledged).toEqual([
    expect.objectContaining({ id: 'second', status: 'stored' }),
    { ...initial.acknowledged[0], status: 'already_present' },
  ]);
  await expect(
    writer.writer.appendBatch(batch(project, entry('first'), entry('rolled-back')), operation()),
  ).rejects.toMatchObject({ code: 'event_conflict' });
  const rows = await admin.query(
    `SELECT e.event_id,e.level,r.kind,extract(epoch from r.retain_until-r.first_received_at)::int lifetime,
  extract(epoch from r.tombstone_until-r.retain_until)::int receipt_lifetime
  FROM telemetry.telemetry_events e JOIN telemetry.ingest_receipts r USING(project_id,environment,service,source,event_id)
  WHERE e.project_id=$1 ORDER BY e.event_id`,
    [project],
  );
  expect(rows.rows).toEqual(
    ['ERROR', 'FATAL'].map((level, i) => ({
      event_id: i === 0 ? 'first' : 'second',
      level,
      kind: 'log',
      lifetime: 172800,
      receipt_lifetime: 259200,
    })),
  );
  for (const table of [
    'event_rollups_hourly',
    'daily_active_users',
    'hourly_active_users',
    'identity_links',
    'issue_shards',
    'error_issues',
    'alert_outbox',
  ]) {
    expect(
      (await admin.query(`SELECT 1 FROM telemetry.${table} WHERE project_id=$1`, [project]))
        .rowCount,
      table,
    ).toBe(0);
  }
  const result = await reader.analytics!.sql(
    {
      sql: 'SELECT event_id FROM telemetry_events',
      limit: 10,
      allowErrors: true,
      allowTraces: false,
    },
    { ...access(project, 'events'), allowedKinds: ['event', 'error'] },
    operation(),
  );
  expect(result.rows).toEqual([]);
  const outsideProduct = { ...range(), metric: 'count' as const };
  Object.assign(outsideProduct, { kind: 'log' });
  await expect(
    reader.analytics!.query(
      outsideProduct,
      {
        projectId: project,
        environment: 'test',
        actorKeyId: 'operator',
        allowedServices: ['api'],
        requestId: randomUUID(),
        queryDigest: 'filter',
        auditRetentionDays: 30,
      },
      operation(),
    ),
  ).rejects.toMatchObject({ code: 'forbidden' });
  expect(
    JSON.parse(
      (await reader.reader.findErrors(range(), access(project, 'errors'), operation())).itemsJson,
    ),
  ).toEqual([]);
  const logs = await reader.reader.findEvents(range(), access(project, 'logs'), operation());
  expect(JSON.parse(logs.itemsJson)).toHaveLength(2);
});

it('paginates equal-time log levels without disclosing other services or kinds', async () => {
  const project = randomUUID();
  const levels: LogLevel[] = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL', 'WARN'];
  const logs = batch(project, ...levels.map((level, i) => entry('item-' + i, level)));
  const outside = batch(project, entry('outside', 'WARN'));
  outside.scope.service = 'other';
  await Promise.all(
    [logs, outside, batch(project, entry('ordinary'))].map((data) =>
      writer.writer.appendBatch(data, operation()),
    ),
  );
  const filter = { ...range(), level: 'WARN' as const, limit: 1, request_id: 'request-1' };
  const auth = access(project, 'logs');
  const page1 = await reader.reader.findEvents(filter, auth, operation());
  expect(JSON.parse(page1.itemsJson)).toMatchObject([{ id: 'item-6', level: 'WARN' }]);
  expect(page1.nextCursor).toMatchObject({ id: 'item-6' });
  const page2 = await reader.reader.findEvents(
    { ...filter, after: page1.nextCursor! },
    access(project, 'logs'),
    operation(),
  );
  expect(JSON.parse(page2.itemsJson)).toMatchObject([{ id: 'item-3', level: 'WARN' }]);
  expect(page2.nextCursor).toBeNull();
  const all = await reader.reader.findEvents(range(), auth, operation());
  expect(JSON.parse(all.itemsJson)).toMatchObject(
    [...levels].reverse().map((level) => ({ kind: 'log', level })),
  );
  expect(
    (
      await admin.query(
        'SELECT query_kind,allowed_kinds,row_count FROM telemetry.query_audit WHERE request_id=$1 ORDER BY row_count',
        [auth.requestId],
      )
    ).rows,
  ).toEqual([1, 7].map((row_count) => ({ query_kind: 'logs', allowed_kinds: ['log'], row_count })));
  for (const bad of [
    { ...auth, allowedKinds: ['log', 'event'] as const },
    { ...auth, allowedKinds: ['error'] as const },
  ]) {
    await expect(
      reader.reader.findEvents(
        range(),
        { ...bad, allowedKinds: [...bad.allowedKinds] },
        operation(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  }
  await expect(
    reader.reader.findEvents(range(), { ...auth, queryKind: 'events' }, operation()),
  ).rejects.toMatchObject({ code: 'forbidden' });
  await expect(
    reader.reader.findEvents(filter, access(project, 'events'), operation()),
  ).rejects.toMatchObject({ code: 'invalid_request' });
  for (const extra of [
    { fingerprint: 'hidden' },
    { code: 'unexpected' },
    { level: 'warn' as LogLevel },
  ]) {
    await expect(
      reader.reader.findEvents({ ...range(), ...extra }, auth, operation()),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  await admin.query('REVOKE INSERT ON telemetry.query_audit FROM telemetry_query');
  try {
    await expect(reader.reader.findEvents(range(), auth, operation())).rejects.toMatchObject({
      code: 'audit_unavailable',
    });
  } finally {
    await admin.query('GRANT INSERT ON telemetry.query_audit TO telemetry_query');
  }
});

it('rejects mixed signals, missing or invalid levels and log error metadata before any receipt', async () => {
  const project = randomUUID();
  const valid = entry('valid', 'INFO');
  const ordinary = entry('normal');
  const missing = entry('missing', 'INFO');
  delete missing.payload.level;
  const invalid = entry('invalid', 'INFO');
  Object.assign(invalid.payload, { level: 'info' });
  const unexpected = entry('unexpected');
  unexpected.payload.level = 'WARN';
  const error = entry('error', 'ERROR');
  error.payload.error = { type: 'Error', handled: true, mechanism: 'manual', frames: [] };
  for (const entries of [
    [ordinary, valid],
    [valid, ordinary],
    [missing],
    [invalid],
    [unexpected],
    [{ ...valid, fingerprint: 'x' }],
    [error],
  ]) {
    await expect(
      writer.writer.appendBatch(batch(project, ...entries), operation()),
    ).rejects.toMatchObject({ code: 'invalid_request', outcome: 'not_committed' });
  }
  expect(
    (await admin.query('SELECT 1 FROM telemetry.ingest_receipts WHERE project_id=$1', [project]))
      .rowCount,
  ).toBe(0);
});

it('keeps browser log tombstones private until the independent receipt deadline', async () => {
  const project = randomUUID();
  const original = batch(project, entry('browser-log', 'DEBUG'));
  original.scope.source = 'browser';
  const key = {
    environment: 'test',
    service: 'api',
    source: 'browser' as const,
    id: 'browser-log',
  };
  const results = await Promise.all(
    [original, original].map((data) => writer.writer.appendBatch(data, operation())),
  );
  expect(results.map((result) => result.acknowledged[0].status).sort()).toEqual([
    'already_present',
    'stored',
  ]);
  const replay = batch(project, { ...entry('browser-log', 'ERROR'), digest: 'b'.repeat(64) });
  replay.scope.source = 'browser';
  await expect(writer.writer.appendBatch(replay, operation())).rejects.toMatchObject({
    code: 'event_conflict',
  });
  expect(await reader.reader.getEvent(key, access(project, 'log'), operation())).toMatchObject({
    status: 'found',
  });
  await admin.query(
    "UPDATE telemetry.telemetry_events SET retain_until=received_at+interval '1 millisecond' WHERE project_id=$1",
    [project],
  );
  await admin.query(
    "UPDATE telemetry.ingest_receipts SET retain_until=first_received_at+interval '1 millisecond' WHERE project_id=$1",
    [project],
  );
  expect((await maintain(database.url)).eventsDeleted).toBe(1);
  expect(await reader.reader.getEvent(key, access(project, 'log'), operation())).toEqual({
    status: 'expired',
  });
  for (const kind of ['event', 'error'] as const) {
    expect(await reader.reader.getEvent(key, access(project, kind), operation())).toEqual({
      status: 'absent',
    });
  }
  await expect(writer.writer.appendBatch(original, operation())).rejects.toMatchObject({
    code: 'event_expired',
  });
  await admin.query(
    "UPDATE telemetry.ingest_receipts SET tombstone_until=retain_until+interval '1 millisecond' WHERE project_id=$1",
    [project],
  );
  expect((await maintain(database.url)).receiptsDeleted).toBe(1);
  expect(await reader.reader.getEvent(key, access(project, 'log'), operation())).toEqual({
    status: 'absent',
  });
});

it('fails readiness without the log level index and repairs it on migration', async () => {
  await admin.query('DROP INDEX telemetry.telemetry_logs_level_idx');
  try {
    expect(await reader.readiness(operation())).toMatchObject({ ready: false });
  } finally {
    await migrate(database.url);
  }
  expect(await reader.readiness(operation())).toEqual({ ready: true });
});

it('preserves trace and span filters for fast writes and partial replays across errors and logs', async () => {
  const project = randomUUID();
  const trace = 'f'.repeat(32);
  const linkedSpan = '1'.repeat(16);
  const signals = ['log', 'error'] as const;
  for (const kind of signals) {
    const records = [linkedSpan, '2'.repeat(16), linkedSpan, linkedSpan].map((span, index) => {
      const event = entry(kind + index, kind === 'log' ? 'ERROR' : undefined);
      event.payload.kind = kind;
      event.payload.context = { trace_id: index === 3 ? 'e'.repeat(32) : trace, span_id: span };
      if (kind === 'error') {
        event.fingerprint = 'd'.repeat(64);
        event.payload.error = {
          type: 'Error',
          mechanism: 'manual',
          handled: true,
          frames: [],
          code: 'TIMEOUT',
        };
      }
      return event;
    });
    await writer.writer.appendBatch(batch(project, ...records.slice(0, 2)), operation());
    const replay = await writer.writer.appendBatch(
      batch(project, ...records.slice(1)),
      operation(),
    );
    expect(replay.acknowledged.map((a) => a.status)).toEqual([
      'already_present',
      'stored',
      'stored',
    ]);
  }
  const filter = { ...range(), trace_id: trace, span_id: linkedSpan };
  const logs = await reader.reader.findEvents(
    { ...filter, level: 'ERROR' },
    access(project, 'logs'),
    operation(),
  );
  const errors = await reader.reader.findErrors(
    { ...filter, code: 'TIMEOUT' },
    access(project, 'errors'),
    operation(),
  );
  expect(JSON.parse(logs.itemsJson)).toMatchObject([
    { id: 'log2', level: 'ERROR' },
    { id: 'log0', level: 'ERROR' },
  ]);
  expect(JSON.parse(errors.itemsJson)).toMatchObject([
    { id: 'error2', kind: 'error' },
    { id: 'error0', kind: 'error' },
  ]);
  expect(
    JSON.parse(errors.itemsJson).every((item: { level?: string }) => item.level === undefined),
  ).toBe(true);
});
