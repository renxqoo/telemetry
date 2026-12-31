import { arb, samples } from '../../../../tests/support/property.js';
import { expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createPostgresStore, migrate } from '../index.js';
import { budget, createConnections, RequestDeadlineExceeded } from '../connections.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import type { CanonicalBatch } from '../../../storage-contract/src/index.js';

it.each([500, 620, 740, ...samples(819, 2, arb.int(530, 770))])(
  'property: a transaction retry retains its original %i ms data budget without cancelling the peer',
  async (dataBudgetMs) => {
    const database = await startPostgres();
    const admin = new Client({ connectionString: database.url });
    const writer = createPostgresStore({
      connectionString: database.url,
      profile: 'development',
      role: 'collector',
      instanceId: 'retry-admission',
      nodeId: 'local',
      maxConnections: 1,
      statementTimeoutMs: dataBudgetMs,
      poolWaitMs: Math.ceil(dataBudgetMs / 2),
    });
    const projectId = randomUUID();
    const blockedMs = Math.ceil(dataBudgetMs * 0.7);
    const observeAfterMs = Math.floor((blockedMs * 3) / 7);
    const batch = (): CanonicalBatch => ({
      scope: {
        projectId,
        environment: 'test',
        service: 'api',
        source: 'server',
        release: 'v1',
        buildId: 'build',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: [
        {
          digest: 'a'.repeat(64),
          payload: {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'retry_admission',
            properties: {},
          },
        },
      ],
    });
    const operation = () => ({
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 3000,
    });
    try {
      await migrate(database.url);
      await admin.connect();
      expect(await writer.readiness(operation())).toEqual({ ready: true });
      const retried = batch();
      const occupying = batch();
      await admin.query('CREATE SEQUENCE telemetry.test_admission_retry_sequence');
      await admin.query(
        'GRANT USAGE ON SEQUENCE telemetry.test_admission_retry_sequence TO telemetry_collector',
      );
      await admin.query(
        `CREATE FUNCTION telemetry.test_admission_retry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_id='${retried.events[0].payload.id}' THEN IF nextval('telemetry.test_admission_retry_sequence')=1 THEN PERFORM pg_sleep(${blockedMs / 1000}); RAISE EXCEPTION 'retry' USING ERRCODE='40001'; END IF; ELSIF NEW.event_id='${occupying.events[0].payload.id}' THEN PERFORM pg_sleep(${blockedMs / 1000}); END IF; RETURN NEW; END $$`,
      );
      await admin.query(
        'CREATE TRIGGER test_admission_retry BEFORE INSERT ON telemetry.ingest_receipts FOR EACH ROW EXECUTE FUNCTION telemetry.test_admission_retry()',
      );
      const started = performance.now();
      const pending = writer.writer.appendBatch(retried, operation()).then(
        () => ({ error: undefined, elapsed: performance.now() - started }),
        (error: unknown) => ({ error, elapsed: performance.now() - started }),
      );
      let sleeping = false;
      while (performance.now() - started < blockedMs - 50) {
        const activity = await admin.query(
          `SELECT 1 FROM pg_stat_activity WHERE starts_with(application_name,'telemetry:retry-admission:')
 AND wait_event='PgSleep' AND clock_timestamp()-query_start >= $1::int*interval '1 millisecond'`,
          [observeAfterMs],
        );
        if (activity.rowCount) {
          sleeping = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(sleeping).toBe(true);
      const admitted = writer.writer.appendBatch(occupying, operation());
      const [failed, receipt] = await Promise.all([pending, admitted]);
      expect(failed.error).toMatchObject({ code: 'overloaded', outcome: 'not_committed' });
      expect(failed.elapsed).toBeGreaterThanOrEqual(dataBudgetMs - 50);
      expect(failed.elapsed).toBeLessThan(dataBudgetMs + 75);
      expect(receipt.acknowledged).toMatchObject([
        { id: occupying.events[0].payload.id, status: 'stored' },
      ]);
      expect(
        (await admin.query('SELECT last_value FROM telemetry.test_admission_retry_sequence'))
          .rows[0].last_value,
      ).toBe('1');
      const persisted = await admin.query(
        'SELECT event_id FROM telemetry.telemetry_events WHERE project_id=$1 ORDER BY event_id',
        [projectId],
      );
      expect(persisted.rows).toEqual([{ event_id: occupying.events[0].payload.id }]);
    } finally {
      await writer.close(operation());
      await admin.end();
      await database.stop();
    }
  },
);

it.each([80, 120, 180, ...samples(820, 2, arb.int(81, 200))])(
  'property: an expired %i ms pool waiter cannot borrow a released connection after the event loop stalls',
  async (poolWaitMs) => {
    const database = await startPostgres();
    const pool = createConnections({
      connectionString: database.url,
      profile: 'development',
      role: 'query',
      instanceId: 'expired-pool',
      nodeId: 'local',
      maxConnections: 1,
      poolWaitMs,
    });
    const operation = () =>
      budget({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5000,
      });
    try {
      await migrate(database.url);
      const held = await pool.acquire(operation());
      const queued = pool.acquire(operation()).then(
        (connection) => {
          pool.release(connection);
          return { acquired: true };
        },
        (error: unknown) => ({ acquired: false, error }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      pool.release(held);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, poolWaitMs + 15);
      expect(await queued).toEqual({
        acquired: false,
        error: expect.objectContaining({ code: 'overloaded', outcome: 'not_committed' }),
      });
      pool.release(await pool.acquire(operation()));
    } finally {
      await pool.close(operation().options);
      await database.stop();
    }
  },
);

it.each([20, 40, 80, ...samples(821, 3, arb.int(15, 120))])(
  'property: exhausting the %i ms caller budget preserves deadline provenance before checkout and COMMIT',
  async (deadlineMs) => {
    const connectionString = process.env.TELEMETRY_TEST_DATABASE_URL;
    if (!connectionString) throw new Error('Use the integration runner');
    await migrate(connectionString);
    const pool = createConnections({
      connectionString,
      profile: 'development',
      role: 'query',
      instanceId: 'caller-budget',
      nodeId: 'local',
      maxConnections: 1,
      poolWaitMs: 300,
      responseReserveMs: deadlineMs,
    });
    const operation = (ms = 5000) => ({
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + ms,
    });
    const held = await pool.acquire(budget(operation()));
    try {
      const queued = await pool.acquire(budget(operation(deadlineMs))).then(
        (connection) => {
          pool.release(connection);
          return null;
        },
        (error: unknown) => error,
      );
      await pool.query(held, 'BEGIN', undefined, budget(operation()));
      let commitStarted = false;
      const commit = await pool
        .commit(held, budget(operation(deadlineMs)), () => {
          commitStarted = true;
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect({ queued, commit }).toEqual({
        queued: expect.any(RequestDeadlineExceeded),
        commit: expect.any(RequestDeadlineExceeded),
      });
      expect(commitStarted).toBe(false);
    } finally {
      try {
        await pool.query(held, 'ROLLBACK', undefined, budget(operation()));
      } finally {
        pool.release(held);
        await pool.close(operation());
      }
    }
  },
);
