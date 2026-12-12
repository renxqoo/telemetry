import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, chmod, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import type { CanonicalBatch, WriteReceipt } from '../../packages/storage-contract/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { freePort, postgresBinaries } from '../support/postgres.js';

type Confirmed = { batch: CanonicalBatch; receipt: WriteReceipt };

function operation() {
  return { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 };
}

async function write(
  connectionString: string,
  projectId: string,
  mark: string,
): Promise<Confirmed> {
  const payload = {
    id: randomUUID(),
    kind: 'event' as const,
    occurred_at: new Date().toISOString(),
    name: 'recovery',
    properties: { mark },
  };
  const batch: CanonicalBatch = {
    scope: {
      projectId,
      environment: 'test',
      service: 'api',
      source: 'server',
      release: 'local',
      buildId: '1',
      policyVersion: 'v1',
      retentionDays: 30,
      receiptDays: 7,
    },
    events: [
      { payload, digest: createHash('sha256').update(JSON.stringify(payload)).digest('hex') },
    ],
  };
  const store = createPostgresStore({
    connectionString,
    role: 'collector',
    profile: 'development',
    instanceId: 'write',
    nodeId: 'local',
  });
  try {
    const receipt = await store.writer.appendBatch(batch, operation());
    expect(receipt.acknowledged).toMatchObject([{ id: payload.id, status: 'stored' }]);
    return { batch, receipt };
  } finally {
    await store.close(operation());
  }
}

async function verifyRows(client: Client, confirmed: Confirmed[]) {
  const rows =
    await client.query(`SELECT event_id,properties,payload_digest,received_at,first_received_at,
 e.retain_until,r.retain_until AS receipt_until
 FROM telemetry.telemetry_events e FULL JOIN telemetry.ingest_receipts r
 USING (project_id,environment,service,source,event_id) ORDER BY event_id`);
  const expected = confirmed
    .map(({ batch, receipt }) => {
      const { id, received_at, retain_until } = receipt.acknowledged[0];
      return {
        event_id: id,
        properties: batch.events[0].payload.properties,
        payload_digest: batch.events[0].digest,
        received_at: new Date(received_at),
        first_received_at: new Date(received_at),
        retain_until: new Date(retain_until),
        receipt_until: new Date(retain_until),
      };
    })
    .sort((a, b) => a.event_id.localeCompare(b.event_id));
  expect(rows.rows).toEqual(expected);
}

async function verifyPromotion(connectionString: string, confirmed: Confirmed[]) {
  const options = { connectionString, profile: 'development' as const, nodeId: 'promoted' };
  const collector = createPostgresStore({ ...options, role: 'collector', instanceId: 'replay' });
  try {
    for (const { batch, receipt } of confirmed) {
      expect(await collector.writer.appendBatch(batch, operation())).toEqual({
        acknowledged: [{ ...receipt.acknowledged[0], status: 'already_present' }],
      });
    }
  } finally {
    await collector.close(operation());
  }
  const projectId = confirmed[0].batch.scope.projectId;
  const all = [...confirmed, await write(connectionString, projectId, 'promoted')];
  const query = createPostgresStore({ ...options, role: 'query', instanceId: 'read' });
  try {
    for (const { batch } of all) {
      const { environment, service, source } = batch.scope;
      const { id, properties } = batch.events[0].payload;
      const found = await query.reader.getEvent(
        { environment, service, source, id },
        {
          projectId,
          environment,
          allowedServices: [service],
          allowedKinds: ['event'],
          actorKeyId: 'reader',
          queryKind: 'event',
          queryDigest: 'recovery',
          requestId: randomUUID(),
          auditRetentionDays: 7,
        },
        operation(),
      );
      expect(found.status).toBe('found');
      if (found.status === 'found')
        expect(JSON.parse(found.eventJson)).toMatchObject({ properties });
    }
  } finally {
    await query.close(operation());
  }
  await session(connectionString, (client) => verifyRows(client, all));
}

async function session(connectionString: string, work: (client: Client) => Promise<void>) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 2000,
    query_timeout: 3000,
  });
  try {
    await client.connect();
    await work(client);
  } finally {
    await client.end();
  }
}

async function waitFor(client: Client, sql: string, params: string[] = []) {
  const until = Date.now() + 4000;
  do {
    if ((await client.query(sql, params)).rowCount === 1) return;
    await delay(20);
  } while (Date.now() < until);
  throw new Error(`Replication deadline exceeded for ${sql}`);
}

it('restores a verified base backup in isolation, replays acknowledged writes and preserves receipts through promotion', async () => {
  const bin = await postgresBinaries();
  const user = `test_${randomUUID().replaceAll('-', '')}`;
  const url = (port: number) => `postgresql://${user}@127.0.0.1:${port}/postgres`;
  const projectId = randomUUID();
  const port = await freePort();
  const root = await mkdtemp(join(tmpdir(), 'telemetry-recovery-'));
  const primary = join(root, 'primary');
  const backup = join(root, 'backup');
  const replica = join(root, 'replica');
  const run = (tool: string, ...args: string[]) => {
    const result = spawnSync(join(bin, tool), args, {
      encoding: 'utf8',
      timeout: 8000,
      env: { NODE_ENV: 'test', LC_ALL: 'C', LANG: 'C', PATH: `${bin}:/usr/bin:/bin` },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${tool} failed: ${result.stderr || result.stdout}`);
  };
  const control = (data: string, ...args: string[]) =>
    run('pg_ctl', '-D', data, '-t', '5', '-w', ...args);
  const running = (data: string) => existsSync(join(data, 'postmaster.pid'));
  async function cleanup() {
    const failures: unknown[] = [];
    for (const data of [primary, replica]) {
      if (!running(data)) continue;
      try {
        control(data, '-m', 'fast', 'stop');
      } catch {
        if (running(data))
          try {
            control(data, '-m', 'immediate', 'stop');
          } catch (error) {
            failures.push(error);
          }
      }
    }
    if (failures.length)
      throw new AggregateError(failures, `Could not stop test databases in ${root}`);
    await rm(root, { recursive: true, force: true });
  }
  try {
    run('initdb', '-D', primary, '-U', user, '--auth=trust', '--no-locale', '-E', 'UTF8');
    await appendFile(
      join(primary, 'postgresql.conf'),
      `
listen_addresses='127.0.0.1'
unix_socket_directories=''
port=${port}
wal_level=replica
hot_standby=on
wal_keep_size='64MB'
wal_retrieve_retry_interval='100ms'
`,
    );
    control(primary, '-l', primary + '.log', 'start');
    await migrate(url(port));
    const base = await write(url(port), projectId, 'backup');
    run(
      'pg_basebackup',
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      user,
      '-D',
      backup,
      '-X',
      'stream',
      '--no-password',
      '--checkpoint=fast',
      '--manifest-checksums=SHA256',
    );
    run('pg_verifybackup', backup);
    const replicaPort = await freePort();
    await cp(backup, replica, { recursive: true });
    await chmod(replica, 0o700);
    const settings = join(replica, 'postgresql.auto.conf');
    await appendFile(settings, `\nport=${replicaPort}\n`);
    await writeFile(join(replica, 'standby.signal'), '');
    control(replica, '-l', replica + '.log', 'start');
    const confirmed = [base];
    await session(url(replicaPort), async (readonly) => {
      expect(
        (
          await readonly.query(
            `SELECT pg_is_in_recovery() AS recovery,current_setting('transaction_read_only') AS mode,current_setting('primary_conninfo') AS upstream`,
          )
        ).rows,
      ).toEqual([{ recovery: true, mode: 'on', upstream: '' }]);
      await verifyRows(readonly, confirmed);
      await appendFile(
        settings,
        `primary_conninfo='host=127.0.0.1 port=${port} user=${user} application_name=fixture sslmode=disable'\n`,
      );
      control(replica, 'reload');
      await session(url(port), async (source) => {
        await source.query("ALTER SYSTEM SET synchronous_standby_names='FIRST 1 (fixture)'");
        await source.query('SELECT pg_reload_conf()');
        await waitFor(
          source,
          "SELECT 1 FROM pg_stat_replication WHERE state='streaming' AND application_name='fixture' AND sync_state='sync'",
        );
        confirmed.push(await write(url(port), projectId, 'streamed'));
        const barrier = await source.query('SELECT pg_current_wal_flush_lsn() AS lsn');
        await waitFor(readonly, 'SELECT 1 WHERE pg_last_wal_replay_lsn()>=$1::pg_lsn', [
          barrier.rows[0].lsn,
        ]);
        await verifyRows(readonly, confirmed);
      });
    });
    control(primary, '-m', 'fast', 'stop');
    expect(running(primary)).toBe(false);
    control(replica, 'promote');
    await session(url(replicaPort), (client) =>
      waitFor(client, 'SELECT 1 WHERE NOT pg_is_in_recovery()'),
    );
    await verifyPromotion(url(replicaPort), confirmed);
  } catch (error) {
    const logs = await Promise.all(
      [primary, replica].map((data) => readFile(data + '.log', 'utf8').catch(() => '')),
    );
    throw new Error(logs.join('\n'), { cause: error });
  } finally {
    await cleanup();
  }
});
