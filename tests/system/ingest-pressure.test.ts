import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTelemetry } from '../../packages/sdk/src/server.js';
import { startPostgres } from '../support/postgres.js';
import { createTestConfiguration } from '../support/config.js';

let db: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
let endpoint: string;
const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0];
project.policy_mode = 'standard';
project.service_accounts[0].permissions.push('write:logs');
fixture.configuration.limits.max_concurrent = 1;
fixture.configuration.limits.ingest_queue = { capacity: 1, wait_ms: 1000 };
let collector: ReturnType<typeof createCollector>;
let store: ReturnType<typeof createPostgresStore>;

beforeAll(async () => {
  db = await startPostgres();
  await migrate(db.url);
  admin = new Client({ connectionString: db.url });
  await admin.connect();
  store = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'pressure',
    nodeId: 'local',
    lockTimeoutMs: 100,
    statementTimeoutMs: 1000,
  });
  collector = createCollector({ store, config: createConfigManager(fixture.configuration) });
  endpoint = await collector.listen({ host: '127.0.0.1', port: 0 });
  await admin.query(`
    CREATE SEQUENCE telemetry.lock_attempts;
    GRANT USAGE ON SEQUENCE telemetry.lock_attempts TO telemetry_collector;
    CREATE FUNCTION telemetry.hold_test_write() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE attempt_no bigint;
    BEGIN
      attempt_no := nextval('telemetry.lock_attempts');
      IF NEW.name='blocked' OR attempt_no=1 THEN
        PERFORM pg_advisory_xact_lock(427);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER hold_write AFTER INSERT ON telemetry.telemetry_events
      FOR EACH ROW WHEN (NEW.name IN ('transient','blocked')) EXECUTE FUNCTION telemetry.hold_test_write();
    SELECT pg_advisory_lock(427);
  `);
});
afterAll(async () => {
  try {
    await admin?.end();
    await collector?.close();
    await store?.close({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 4000 });
  } finally {
    await db?.stop();
  }
});
function log(name: string) {
  return {
    id: randomUUID(),
    occurred_at: new Date().toISOString(),
    kind: 'log',
    level: 'WARN',
    name,
    properties: {},
  };
}
function send(...events: ReturnType<typeof log>[]) {
  return collector.request('/v1/ingest/server', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + fixture.writeToken, 'content-type': 'application/json' },
    body: JSON.stringify({
      schema_version: '1',
      environment: 'test',
      service: 'api',
      release: 'v1',
      build_id: 'b1',
      events,
    }),
  });
}
async function stored(ids: string[]) {
  const result = await admin.query(
    `SELECT (SELECT count(*)::int FROM telemetry.ingest_receipts WHERE event_id=ANY($1)) AS receipts,
     (SELECT count(*)::int FROM telemetry.telemetry_events WHERE event_id=ANY($1)) AS events`,
    [ids],
  );
  return result.rows[0];
}
it('a short lock timeout after the insert loses neither the incoming batch nor its original replay identity', async () => {
  const entries = [log('other'), log('transient')];
  await admin.query('ALTER SEQUENCE telemetry.lock_attempts RESTART WITH 1');
  const response = await send(...entries);
  expect(response.status).toBe(200);
  const ack = (await response.json()).acknowledged;
  expect(ack).toMatchObject(entries.map(({ id }) => ({ id, status: 'stored' })));
  const replay = await send(...entries);
  expect(replay.status).toBe(200);
  expect((await replay.json()).acknowledged).toEqual(
    ack.map((item: { id: string }) => ({ ...item, status: 'already_present' })),
  );
  expect(await stored(entries.map((item) => item.id))).toEqual({ receipts: 2, events: 2 });
});
it('a persistent lock exhausts exactly one retry and rolls back the whole batch without stranding other requests', async () => {
  const entries = [log('other'), log('blocked')];
  await admin.query('ALTER SEQUENCE telemetry.lock_attempts RESTART WITH 1');
  const response = await send(...entries);
  expect(response.status).toBe(503);
  expect((await response.json()).error).toMatchObject({
    code: 'storage_unavailable',
    outcome: 'not_committed',
  });
  expect(
    (await admin.query('SELECT last_value::int FROM telemetry.lock_attempts')).rows[0].last_value,
  ).toBe(2);
  expect(await stored(entries.map((item) => item.id))).toEqual({ receipts: 0, events: 0 });
  expect((await send(log('recovered'))).status).toBe(200);
});
it('the server SDK recovers the original log exactly once after the collector exhausts its lock retries', async () => {
  const statuses: number[] = [];
  const client = createTelemetry({
    endpoint,
    writeToken: fixture.writeToken,
    projectId: fixture.projectId,
    service: 'api',
    environment: 'test',
    release: 'v1',
    buildId: 'b1',
    enableTracing: false,
    limits: { retryBaseMs: 10, retryMaxMs: 10 },
    async transport(input, init) {
      const response = await fetch(input, init);
      statuses.push(response.status);
      if (statuses.length === 1) await admin.query('ROLLBACK');
      return response;
    },
  });
  try {
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
    const id = client.warn('gateway.retry', { attempt: 1 });
    expect(id).toBeTruthy();
    const { events } = await client.flush({ timeoutMs: 4000 });
    expect(statuses).toEqual([503, 200]);
    expect(events).toEqual({
      acknowledgedIds: [id],
      pendingIds: [],
      droppedCount: 0,
      timedOut: false,
    });
    expect(await stored([id!])).toEqual({ receipts: 1, events: 1 });
    expect(client.getDiagnostics().events.queuedEvents).toBe(0);
  } finally {
    if (!statuses.length) await admin.query('ROLLBACK');
    await client.close();
  }
});
it('queued writes acknowledge only after durable storage and excess batches remain absent', async () => {
  const active = log('active'),
    waiting = log('waiting'),
    excess = log('excess');
  const ids = [active.id, waiting.id, excess.id];
  await admin.query('BEGIN');
  const completed: number[] = [];
  const submit = async (item: ReturnType<typeof log>) => {
    const response = await send(item);
    completed.push(response.status);
    return response;
  };
  const metrics = async () => (await collector.request('/metrics')).text();
  let first, second;
  try {
    await admin.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
    first = submit(active);
    await vi.waitFor(
      async () => {
        expect(
          (
            await admin.query(
              'SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))',
            )
          ).rowCount,
        ).toBe(1);
      },
      { interval: 5, timeout: 600 },
    );
    second = submit(waiting);
    expect(await metrics()).toContain('telemetry_ingest_waiting 1\n');
    expect((await send(excess)).status).toBe(503);
    expect(completed).toEqual([]);
    expect(await stored(ids)).toEqual({ receipts: 0, events: 0 });
  } finally {
    await admin.query('ROLLBACK');
  }
  expect((await first).status).toBe(200);
  expect((await second).status).toBe(200);
  expect(await stored([active.id, waiting.id])).toEqual({ receipts: 2, events: 2 });
  expect(await stored([excess.id])).toEqual({ receipts: 0, events: 0 });
  expect(await metrics()).toContain('telemetry_ingest_waiting 0\n');
});

it('a short burst waits in the configured queue when the database has fewer slots than HTTP', async () => {
  const scoped = structuredClone(fixture.configuration);
  scoped.limits.max_concurrent = 3;
  scoped.limits.ingest_queue = { capacity: 2, wait_ms: 1500 };
  const limited = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'pressure-pool',
    nodeId: 'local',
    maxConnections: 1,
    poolWaitMs: 100,
    statementTimeoutMs: 2000,
    lockTimeoutMs: 1500,
  });
  const site = createCollector({ store: limited, config: createConfigManager(scoped) });
  const items = [log('occupy'), log('wait')];
  const push = async (index: number) =>
    site.request('/v1/ingest/server', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        schema_version: '1',
        environment: 'test',
        service: 'api',
        release: 'v1',
        build_id: 'b1',
        events: [items[index]],
      }),
    });
  const work: Promise<Response>[] = [];
  try {
    expect(
      await limited.readiness({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 4000,
      }),
    ).toEqual({ ready: true });
    await admin.query('BEGIN');
    try {
      await admin.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
      work.push(push(0));
      await vi.waitFor(
        async () =>
          expect(
            (
              await admin.query(
                'SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))',
              )
            ).rowCount,
          ).toBe(1),
        { timeout: 800, interval: 10 },
      );
      work.push(push(1));
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(await stored(items.map((x) => x.id))).toEqual({ receipts: 0, events: 0 });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await Promise.all(work)).map((res) => res.status)).toEqual([200, 200]);
    expect(await stored(items.map((x) => x.id))).toEqual({ receipts: 2, events: 2 });
    expect(await (await site.request('/metrics')).text()).toContain(
      'telemetry_ingest_queue_total{outcome="admitted"} 1',
    );
  } finally {
    await Promise.allSettled(work);
    await site.close();
    await limited.close({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 4000 });
  }
});
