import { randomUUID, createHash } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { budget, createConnections } from '../connections.js';
import { createPostgresStore, maintain, migrate } from '../index.js';
import type {
  CanonicalBatch,
  CanonicalSpans,
  QueryAccess,
  TelemetryStore,
} from '../../../storage-contract/src/index.js';
import { samples, arb, forAllAsync } from '../../../../tests/support/property.js';

const connectionString = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!connectionString)
  throw new Error('Use the integration runner with TELEMETRY_TEST_DATABASE_URL');

const admin = new Client({ connectionString });
const stores: TelemetryStore[] = [];

function operation(ms = 5000) {
  return { signal: new AbortController().signal, deadlineAtMs: Date.now() + ms };
}

function makeStore(role: 'collector' | 'query', suffix: string, extra = {}) {
  const s = createPostgresStore({
    connectionString: connectionString!,
    profile: 'development',
    role,
    instanceId: `prp_${suffix}`.slice(0, 16),
    nodeId: 'local',
    ...extra,
  });
  stores.push(s);
  return s;
}

beforeAll(async () => {
  await admin.connect();
  await migrate(connectionString);
});

afterEach(async () => {
  while (stores.length) await stores.pop()!.close(operation(2000));
});

afterAll(async () => {
  await admin.end();
});

describe('PostgreSQL storage property invariants and bug regressions', () => {
  it('property: collector readiness requires both write and read access on every ingestion table', async () => {
    const writer = makeStore('collector', 'privileges');
    expect(await writer.readiness(operation())).toEqual({ ready: true });
    const grants = ['telemetry_events', 'ingest_receipts', 'trace_spans', 'span_receipts'].flatMap(
      (table) => ['SELECT', 'INSERT'].map((privilege) => privilege + ' ON telemetry.' + table),
    );
    for (const missing of [
      ...grants.map((grant) => [grant]),
      ...samples(7104, 5, (rng) => rng.shuffle(grants).slice(0, rng.int(2, grants.length))),
    ]) {
      try {
        for (const grant of missing)
          await admin.query('REVOKE ' + grant + ' FROM telemetry_collector');
        expect(await writer.readiness(operation()), missing.join(', ')).toEqual({
          ready: false,
          reason: 'storage_unavailable',
        });
      } finally {
        for (const grant of missing)
          await admin.query('GRANT ' + grant + ' TO telemetry_collector');
      }
    }
    expect(await writer.readiness(operation())).toEqual({ ready: true });
  });

  it('property: a same-named detached partition or missing trace dependency makes storage unready', async () => {
    const writer = makeStore('collector', 'deps');
    const reader = makeStore('query', 'deps');
    for (const [parent, prefix] of [
      ['telemetry_events', 'events_'],
      ['trace_spans', 'spans_'],
    ]) {
      const part = await admin.query(
        `SELECT c.relname AS name, pg_get_expr(c.relpartbound,c.oid) AS bound
         FROM pg_class c WHERE c.oid=to_regclass('telemetry.'||$1||to_char(now() AT TIME ZONE 'UTC','YYYYMMDD'))`,
        [prefix],
      );
      const { name, bound } = part.rows[0];
      await admin.query(`ALTER TABLE telemetry.${parent} DETACH PARTITION telemetry.${name}`);
      try {
        expect(await writer.readiness(operation()), name).toEqual({
          ready: false,
          reason: 'storage_unavailable',
        });
      } finally {
        await admin.query(
          `ALTER TABLE telemetry.${parent} ATTACH PARTITION telemetry.${name} ${bound}`,
        );
      }
    }
    const dependencies = [
      'DROP POLICY span_query ON telemetry.trace_spans',
      'DROP POLICY span_query ON telemetry.span_receipts',
      'DROP INDEX telemetry.span_trace_idx',
      'DROP INDEX telemetry.span_service_idx',
    ];
    for (const missing of [
      ...dependencies.map((drop) => [drop]),
      ...samples(7105, 3, (rng) =>
        rng.shuffle(dependencies).slice(0, rng.int(2, dependencies.length)),
      ),
    ]) {
      try {
        for (const drop of missing) await admin.query(drop);
        expect(await reader.readiness(operation()), missing.join(', ')).toEqual({
          ready: false,
          reason: 'storage_unavailable',
        });
      } finally {
        await migrate(connectionString!);
      }
    }
    expect(await reader.readiness(operation())).toEqual({ ready: true });
  });

  it('property: persisted event and audit lifetimes are 24-hour UTC days across clock changes', async () => {
    for (const [index, zone] of [
      'America/New_York',
      'Australia/Sydney',
      ...samples(7106, 1, (rng) =>
        rng
          .shuffle([
            'Europe/London',
            'Pacific/Auckland',
            'Europe/Berlin',
            'America/Chicago',
            'Australia/Adelaide',
          ])
          .slice(0, 3),
      )[0]!,
    ].entries()) {
      const url = new URL(connectionString!);
      url.searchParams.set('options', `-c timezone=${zone}`);
      const writer = makeStore('collector', `zonew${index}`, { connectionString: url.href });
      const reader = makeStore('query', `zoner${index}`, { connectionString: url.href });
      const result = await admin.query(
        `WITH current_time_at_zone AS (SELECT now() AT TIME ZONE $1 AS local_time)
         SELECT min(day)::integer AS days
         FROM current_time_at_zone, generate_series(2,366) day
         WHERE extract(epoch FROM (local_time+day*interval '1 day') AT TIME ZONE $1)
                 - extract(epoch FROM local_time AT TIME ZONE $1) <> day*86400`,
        [zone],
      );
      const days = result.rows[0].days as number;
      expect(days).toBeGreaterThan(1);
      const projectId = randomUUID();
      const receipt = await writer.writer.appendBatch(
        {
          scope: {
            projectId,
            environment: 'production',
            service: 'web',
            source: 'server',
            release: '1',
            buildId: '1',
            policyVersion: '1',
            retentionDays: days,
            receiptDays: 7,
          },
          events: [
            {
              digest: 'a'.repeat(64),
              payload: {
                id: randomUUID(),
                occurred_at: new Date().toISOString(),
                kind: 'event',
                name: 'test_evt',
                properties: {},
              },
            },
          ],
        },
        operation(),
      );
      const receivedAt = Date.parse(receipt.acknowledged[0]!.received_at);
      expect(Date.parse(receipt.acknowledged[0]!.retain_until) - receivedAt, zone).toBe(
        days * 86400000,
      );
      await reader.reader.findEvents(
        {
          from: new Date(receivedAt - 1000).toISOString(),
          to: new Date(receivedAt + 1000).toISOString(),
          limit: 5,
        },
        {
          projectId,
          environment: 'production',
          allowedServices: ['web'],
          allowedKinds: ['event'],
          actorKeyId: 'reader',
          requestId: randomUUID(),
          queryKind: 'events',
          queryDigest: 'b'.repeat(64),
          auditRetentionDays: days,
        },
        operation(),
      );
      const audit = await admin.query(
        'SELECT extract(epoch FROM retain_until-created_at)::double precision AS seconds FROM telemetry.query_audit WHERE project_id=$1',
        [projectId],
      );
      expect(audit.rows[0]?.seconds).toBeCloseTo(days * 86400, 3);
    }
  });

  it.each([7, 9, 12])(
    'property: a non-superuser maintainer can prebuild %i days',
    async (prebuildDays) => {
      const role = `prop_maint_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const password = randomUUID();
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD ${admin.escapeLiteral(password)}`);
      await admin.query(`GRANT telemetry_maintainer TO ${role}`);
      const url = new URL(connectionString);
      url.username = role;
      url.password = password;
      try {
        const result = await maintain(url.toString(), { prebuildDays });
        expect(result.acquired).toBe(true);
        const partition = await admin.query(
          `SELECT inhparent::regclass::text AS parent FROM pg_inherits
         WHERE inhrelid IN (to_regclass('telemetry.events_'||to_char((now() AT TIME ZONE 'UTC')::date+$1::int,'YYYYMMDD')),
           to_regclass('telemetry.spans_'||to_char((now() AT TIME ZONE 'UTC')::date+$1::int,'YYYYMMDD')))
         ORDER BY parent`,
          [prebuildDays],
        );
        expect(partition.rows).toEqual([
          { parent: 'telemetry.telemetry_events' },
          { parent: 'telemetry.trace_spans' },
        ]);
      } finally {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      }
    },
  );

  it.each([
    ['events', 'telemetry_events', 13],
    ['spans', 'trace_spans', 14],
  ])(
    'property: phase one prebuilds survive an expiry-lock failure on %s partitions',
    async (prefix, parent, prebuildDays) => {
      const futureDay = new Date(Date.now() + prebuildDays * 86400000);
      const futureStamp = futureDay.toISOString().slice(0, 10).replaceAll('-', '');
      const oldStart = new Date(Date.now() - 5 * 86400000);
      oldStart.setUTCHours(0, 0, 0, 0);
      const oldEnd = new Date(oldStart.getTime() + 86400000);
      const oldStamp = oldStart.toISOString().slice(0, 10).replaceAll('-', '');
      const oldName = `${prefix}_${oldStamp}`;
      for (const signal of ['events', 'spans'])
        await admin.query(`DROP TABLE IF EXISTS telemetry.${signal}_${futureStamp}`);
      await admin.query(`DROP TABLE IF EXISTS telemetry.${oldName}`);
      await admin.query(
        `CREATE TABLE telemetry.${oldName} PARTITION OF telemetry.${parent} FOR VALUES FROM ('${oldStart.toISOString()}') TO ('${oldEnd.toISOString()}')`,
      );
      await admin.query(`ALTER TABLE telemetry.${oldName} OWNER TO telemetry_owner`);
      const locker = new Client({ connectionString });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(`LOCK TABLE telemetry.${oldName} IN ACCESS SHARE MODE`);
        await expect(
          maintain(connectionString, { prebuildDays, lockTimeoutMs: 25 }),
        ).rejects.toMatchObject({ code: '55P03' });
        const futureExists = await admin.query(
          'SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhrelid IN (to_regclass($1),to_regclass($2),to_regclass($3)) ORDER BY name',
          [
            `telemetry.events_${futureStamp}`,
            `telemetry.spans_${futureStamp}`,
            `telemetry.${oldName}`,
          ],
        );
        expect(futureExists.rows.map((row) => row.name)).toEqual(
          [
            `telemetry.events_${futureStamp}`,
            `telemetry.spans_${futureStamp}`,
            `telemetry.${oldName}`,
          ].sort(),
        );
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
        await admin.query(`DROP TABLE IF EXISTS telemetry.${oldName}`);
        for (const signal of ['events', 'spans'])
          await admin.query(`DROP TABLE IF EXISTS telemetry.${signal}_${futureStamp}`);
      }
    },
  );

  it('property: confirm_span_receipts rejects NULL, non-array, duplicate, malformed, and all-zero keys', async () => {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE telemetry_collector');
      await client.query(
        "SELECT set_config('telemetry.project_id','p1',true),set_config('telemetry.environment','prod',true)",
      );
      const nonce = randomUUID();
      await expect(
        client.query('SELECT telemetry.confirm_span_receipts(NULL,$1::uuid)', [nonce]),
      ).rejects.toThrow('Invalid confirmation scope');
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE telemetry_collector');
      await client.query(
        "SELECT set_config('telemetry.project_id','p1',true),set_config('telemetry.environment','prod',true)",
      );
      await expect(
        client.query("SELECT telemetry.confirm_span_receipts('[]'::jsonb,NULL)", []),
      ).rejects.toThrow('Invalid confirmation scope');
      await client.query('ROLLBACK');
      await forAllAsync(
        arb.record({
          tid: arb.hex(32, true, false),
          sid: arb.hex(16, true, false),
          kind: arb.constantFrom('dup', 'zeroTrace', 'zeroSpan', 'badHex'),
        }),
        async ({ tid, sid, kind }) => {
          const badKeys =
            kind === 'dup'
              ? [
                  { trace_id: tid, span_id: sid },
                  { trace_id: tid, span_id: sid },
                ]
              : kind === 'zeroTrace'
                ? [{ trace_id: '0'.repeat(32), span_id: sid }]
                : kind === 'zeroSpan'
                  ? [{ trace_id: tid, span_id: '0'.repeat(16) }]
                  : [{ trace_id: 'ZZZZ'.repeat(8), span_id: sid }];
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE telemetry_collector');
          await client.query(
            "SELECT set_config('telemetry.project_id','p1',true),set_config('telemetry.environment','prod',true)",
          );
          await expect(
            client.query('SELECT telemetry.confirm_span_receipts($1::jsonb,$2::uuid)', [
              JSON.stringify(badKeys),
              randomUUID(),
            ]),
          ).rejects.toThrow('Invalid confirmation keys');
          await client.query('ROLLBACK');
        },
        { seed: 801, runs: 20 },
      );
    } finally {
      await client.end();
    }
  });

  it.each([1, 10, 500])(
    'property: per-signal locking keeps both read paths independent for limit %i',
    async (limit) => {
      const reader = makeStore('query', 'lockiso');
      const locker = new Client({ connectionString });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE ONLY telemetry.trace_spans IN ACCESS EXCLUSIVE MODE');
        const now = new Date();
        const from = new Date(now.getTime() - 3600000).toISOString();
        const to = new Date(now.getTime() + 60000).toISOString();
        const access: QueryAccess = {
          projectId: randomUUID(),
          environment: 'production',
          allowedServices: ['web'],
          allowedKinds: ['event', 'error'],
          actorKeyId: 'reader',
          requestId: randomUUID(),
          queryKind: 'events',
          queryDigest: 'a'.repeat(64),
          auditRetentionDays: 30,
        };
        const page = await reader.reader.findEvents({ from, to, limit }, access, operation());
        expect(JSON.parse(page.itemsJson)).toEqual([]);
        await locker.query('ROLLBACK');
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE ONLY telemetry.telemetry_events IN ACCESS EXCLUSIVE MODE');
        const spanPage = await reader.traces.findSpans(
          { from, to, limit, pageBytes: 4194304 },
          {
            projectId: randomUUID(),
            environment: 'production',
            allowedServices: ['web'],
            actorKeyId: 'reader',
            requestId: randomUUID(),
            queryKind: 'spans',
            queryDigest: 'b'.repeat(64),
            auditRetentionDays: 30,
          },
          operation(),
        );
        expect(JSON.parse(spanPage.itemsJson)).toEqual([]);
        await locker.query('ROLLBACK');
      } finally {
        await locker.end();
      }
    },
  );

  it.each([
    { source: 'server', kind: 'error', exists: false },
    { source: 'browser', kind: 'event', exists: true },
    { source: 'server', kind: 'event', exists: true },
  ] as const)(
    'property: hidden detail $source/$kind audits zero rows before returning absent (exists=$exists)',
    async ({ source, kind, exists }) => {
      const reader = makeStore('query', 'audit404');
      const projectId = randomUUID();
      const requestId = randomUUID();
      const id = randomUUID();
      const service = 'restricted';
      if (exists) {
        const writer = makeStore('collector', 'hidden');
        await writer.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'production',
              service,
              source,
              release: '1',
              buildId: '1',
              policyVersion: '1',
              retentionDays: 1,
              receiptDays: 7,
            },
            events: [
              {
                digest: 'a'.repeat(64),
                payload: {
                  id,
                  occurred_at: new Date().toISOString(),
                  kind: 'event',
                  name: 'viewed',
                  properties: {},
                },
              },
            ],
          },
          operation(),
        );
      }
      const access: QueryAccess = {
        projectId,
        environment: 'production',
        allowedServices: ['web'],
        allowedKinds: kind === 'error' ? ['error'] : ['event', 'error'],
        actorKeyId: 'reader',
        requestId,
        queryKind: kind,
        queryDigest: 'c'.repeat(64),
        auditRetentionDays: 30,
      };
      const lookup = await reader.reader.getEvent(
        {
          environment: 'production',
          service,
          source,
          id,
        },
        access,
        operation(),
      );
      expect(lookup).toEqual({ status: 'absent' });
      const audited = await admin.query(
        'SELECT row_count FROM telemetry.query_audit WHERE project_id=$1 AND request_id=$2',
        [projectId, requestId],
      );
      expect(audited.rows).toEqual([{ row_count: 0 }]);
    },
  );

  it.each([180, 270, 400])(
    'property: a receipt that expires after the replay starts is classified as expired (window=%i ms)',
    async (expiryMs) => {
      const writer = makeStore('collector', 'race', {
        statementTimeoutMs: 2000,
        lockTimeoutMs: 2000,
      });
      const projectId = randomUUID();
      const eventId = randomUUID();
      const digest = createHash('sha256').update(eventId).digest('hex');
      const batch: CanonicalBatch = {
        scope: {
          projectId,
          environment: 'production',
          service: 'web',
          source: 'server',
          release: '1',
          buildId: '1',
          policyVersion: '1',
          retentionDays: 1,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: eventId,
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: 'test_evt',
              properties: {},
            },
            digest,
          },
        ],
      };
      await writer.writer.appendBatch(batch, operation());
      const locker = new Client({ connectionString });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE telemetry.telemetry_events IN ACCESS EXCLUSIVE MODE');
        await locker.query(
          'DELETE FROM telemetry.telemetry_events WHERE project_id=$1 AND event_id=$2',
          [projectId, eventId],
        );
        const eventExpiry = await admin.query(
          "UPDATE telemetry.ingest_receipts SET first_received_at=clock_timestamp()-interval '2 seconds', retain_until=clock_timestamp()+$3::int*interval '1 millisecond' WHERE project_id=$1 AND event_id=$2 RETURNING retain_until::text AS at",
          [projectId, eventId, expiryMs],
        );
        const pendingBatch = writer.writer.appendBatch(batch, operation()).catch((e: unknown) => e);
        const waitDeadline = Date.now() + 1000;
        let eventBlocked = false;
        while (Date.now() < waitDeadline) {
          const waiting = await admin.query(
            "SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid=l.relation WHERE c.relname='telemetry_events' AND NOT l.granted",
          );
          if (waiting.rowCount) {
            eventBlocked = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(eventBlocked).toBe(true);
        await vi.waitFor(async () => {
          expect(
            (
              await admin.query('SELECT clock_timestamp()>=$1::timestamptz AS passed', [
                eventExpiry.rows[0]?.at,
              ])
            ).rows[0]?.passed,
          ).toBe(true);
        });
        await locker.query('COMMIT');
        expect(await pendingBatch).toMatchObject({ code: 'event_expired' });
        const tid = '1'.repeat(32);
        const sid = '2'.repeat(16);
        const spanDigest = createHash('sha256').update(`${tid}:${sid}`).digest('hex');
        const spanBatch: CanonicalSpans = {
          projectId,
          environment: 'production',
          allowedServices: ['web'],
          policyVersion: '1',
          retentionDays: 1,
          receiptDays: 7,
          spans: [
            {
              service: 'web',
              digest: spanDigest,
              payload: {
                trace_id: tid,
                span_id: sid,
                parent_span_id: null,
                trace_state: '',
                name: 'op',
                kind: 1,
                flags: 1,
                status: { code: 0, message: '' },
                start_time_unix_nano: '10',
                end_time_unix_nano: '20',
                duration_ns: '10',
                attributes: [],
                events: [],
                links: [],
                dropped_attributes_count: 0,
                dropped_events_count: 0,
                dropped_links_count: 0,
                resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
                scope: {
                  name: 's',
                  version: '1',
                  attributes: [],
                  dropped_attributes_count: 0,
                  schema_url: '',
                },
                collector_dropped: {},
              },
            },
          ],
        };
        await writer.traces.appendSpans(spanBatch, operation());
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE telemetry.trace_spans IN ACCESS EXCLUSIVE MODE');
        await locker.query(
          'DELETE FROM telemetry.trace_spans WHERE project_id=$1 AND trace_id=$2 AND span_id=$3',
          [projectId, tid, sid],
        );
        const spanExpiry = await admin.query(
          "UPDATE telemetry.span_receipts SET first_received_at=clock_timestamp()-interval '2 seconds', retain_until=clock_timestamp()+$4::int*interval '1 millisecond' WHERE project_id=$1 AND trace_id=$2 AND span_id=$3 RETURNING retain_until::text AS at",
          [projectId, tid, sid, expiryMs],
        );
        const pendingSpans = writer.traces.appendSpans(
          {
            ...spanBatch,
            spans: Array.from({ length: 1 + (expiryMs % 7) }, () => spanBatch.spans[0]),
          },
          operation(),
        );
        void pendingSpans.catch(() => undefined);
        const spanWaitDeadline = Date.now() + 1000;
        let spanBlocked = false;
        while (Date.now() < spanWaitDeadline) {
          const waiting = await admin.query(
            "SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid=l.relation WHERE c.relname='trace_spans' AND NOT l.granted",
          );
          if (waiting.rowCount) {
            spanBlocked = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(spanBlocked).toBe(true);
        await vi.waitFor(async () => {
          expect(
            (
              await admin.query('SELECT clock_timestamp()>=$1::timestamptz AS passed', [
                spanExpiry.rows[0]?.at,
              ])
            ).rows[0]?.passed,
          ).toBe(true);
        });
        await locker.query('COMMIT');
        const replay = await pendingSpans;
        expect(replay.rejectedSpans).toBe(1 + (expiryMs % 7));
        expect(replay.expiredSpans).toBe(1 + (expiryMs % 7));
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
      }
    },
  );

  it.each(['notice', 'error', 'end'])(
    'property: COMMIT aborted while registering %s remains unknown without an unhandled rejection',
    async (abortOn) => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', listener);
      const conns = createConnections({
        connectionString,
        profile: 'development',
        role: 'collector',
        instanceId: 'prp_commit',
        nodeId: 'local',
      });
      try {
        const ac = new AbortController();
        const op = { signal: ac.signal, deadlineAtMs: Date.now() + 5000 };
        const conn = await conns.acquire(budget(op));
        await conns.query(conn, 'BEGIN', undefined, budget(op));
        const commitAc = new AbortController();
        const commitBudget = budget({ signal: commitAc.signal, deadlineAtMs: Date.now() + 5000 });
        const origOn = conn.client.on.bind(conn.client);
        conn.client.on = ((event: string, fn: (...args: unknown[]) => void) => {
          if (event === abortOn) commitAc.abort();
          return origOn(event as never, fn as never);
        }) as typeof conn.client.on;
        await expect(conns.commit(conn, commitBudget)).rejects.toMatchObject({
          code: 'confirmation_unknown',
          outcome: 'unknown',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(unhandled).toEqual([]);
      } finally {
        await conns.close(operation(2000));
        process.off('unhandledRejection', listener);
      }
    },
  );

  it.each([1, 2, 4])(
    'property: SQLSTATE 25006 does not poison a pool with capacity %i',
    async (capacity) => {
      const role = `prop_ro_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const password = randomUUID();
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD ${admin.escapeLiteral(password)}`);
      await admin.query(`GRANT telemetry_collector, telemetry_cleanup TO ${role}`);
      const url = new URL(connectionString);
      url.username = role;
      url.password = password;
      const writer = createPostgresStore({
        connectionString: url.toString(),
        cleanupConnectionString: connectionString,
        profile: 'development',
        role: 'collector',
        instanceId: 'prp_ro',
        nodeId: 'local',
        maxConnections: capacity,
      });
      stores.push(writer);
      const projectId = randomUUID();
      const makeBatch = (id: string): CanonicalBatch => ({
        scope: {
          projectId,
          environment: 'production',
          service: 'web',
          source: 'server',
          release: '1',
          buildId: '1',
          policyVersion: '1',
          retentionDays: 1,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id,
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: 'ro_evt',
              properties: {},
            },
            digest: createHash('sha256').update(id).digest('hex'),
          },
        ],
      });
      try {
        await writer.writer.appendBatch(makeBatch(randomUUID()), operation());
        await admin.query(`ALTER ROLE ${role} SET default_transaction_read_only = on`);
        const roWriter = createPostgresStore({
          connectionString: url.toString(),
          cleanupConnectionString: connectionString,
          profile: 'development',
          role: 'collector',
          instanceId: 'prp_ro2',
          nodeId: 'local',
          maxConnections: capacity,
        });
        stores.push(roWriter);
        const retried = makeBatch(randomUUID());
        await expect(roWriter.writer.appendBatch(retried, operation())).rejects.toMatchObject({
          code: 'storage_unavailable',
        });
        const failedReceipt = await admin.query(
          'SELECT 1 FROM telemetry.ingest_receipts WHERE project_id=$1 AND event_id=$2',
          [projectId, retried.events[0]!.payload.id],
        );
        expect(failedReceipt.rowCount).toBe(0);
        await admin.query(`ALTER ROLE ${role} RESET default_transaction_read_only`);
        const recovered = await roWriter.writer.appendBatch(retried, operation());
        expect(recovered.acknowledged).toMatchObject([
          { id: retried.events[0]!.payload.id, status: 'stored' },
        ]);
      } finally {
        await admin
          .query(`ALTER ROLE ${role} RESET default_transaction_read_only`)
          .catch(() => undefined);
        while (stores.length) await stores.pop()!.close(operation(2000));
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      }
    },
  );

  it('property: single in-flight client abort never triggers pool-wide eviction storm on healthy primary', async () => {
    const queryStore = makeStore('query', 'abort_iso', {
      maxConnections: 4,
      maxPendingCleanup: 2,
      statementTimeoutMs: 5000,
    });
    const projectId = randomUUID();
    const baseAccess = (requestId: string): QueryAccess => ({
      projectId,
      environment: 'production',
      allowedServices: ['web'],
      allowedKinds: ['event', 'error'],
      actorKeyId: 'reader',
      requestId,
      queryKind: 'events',
      queryDigest: 'a'.repeat(64),
      auditRetentionDays: 1,
    });
    const from = new Date(Date.now() - 60000).toISOString();
    const to = new Date(Date.now() + 60000).toISOString();
    await Promise.all(
      Array.from({ length: 3 }, () =>
        queryStore.reader.findEvents(
          { from, to, limit: 10 },
          baseAccess(randomUUID()),
          operation(),
        ),
      ),
    );
    const beforePids = new Set(
      (
        await admin.query(
          "SELECT pid FROM pg_stat_activity WHERE application_name LIKE 'telemetry:prp_abort_iso:%' AND datname=current_database()",
        )
      ).rows.map((r) => Number(r.pid)),
    );
    expect(beforePids.size).toBeGreaterThanOrEqual(2);

    const abortRequestId = randomUUID();
    const blocker = new Client({ connectionString });
    await blocker.connect();
    await blocker.query('SELECT pg_advisory_lock(771122)');
    await admin.query(
      `CREATE FUNCTION telemetry.test_hold_abort_iso() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.request_id=${admin.escapeLiteral(abortRequestId)} THEN PERFORM pg_advisory_xact_lock(771122); END IF;
         RETURN NEW;
       END $$`,
    );
    await admin.query(
      'CREATE TRIGGER test_hold_abort_iso BEFORE INSERT ON telemetry.query_audit FOR EACH ROW EXECUTE FUNCTION telemetry.test_hold_abort_iso()',
    );
    try {
      const blockerPid = Number(
        (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
      );
      const controller = new AbortController();
      const pending = queryStore.reader.findEvents(
        { from, to, limit: 10 },
        baseAccess(abortRequestId),
        {
          signal: controller.signal,
          deadlineAtMs: Date.now() + 5000,
        },
      );
      void pending.catch(() => undefined);
      let blockedPid = 0;
      await vi.waitFor(async () => {
        const res = await admin.query(
          'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [blockerPid],
        );
        expect(res.rowCount).toBe(1);
        blockedPid = Number(res.rows[0]?.pid);
      });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'storage_unavailable' });
      await blocker.query('SELECT pg_advisory_unlock(771122)');

      const afterPids = new Set(
        (
          await admin.query(
            "SELECT pid FROM pg_stat_activity WHERE application_name LIKE 'telemetry:prp_abort_iso:%' AND datname=current_database()",
          )
        ).rows.map((r) => Number(r.pid)),
      );
      let surviving = 0;
      for (const pid of beforePids) {
        if (pid !== blockedPid && afterPids.has(pid)) surviving += 1;
      }
      expect(surviving).toBeGreaterThanOrEqual(beforePids.size - 1);

      const followups = await Promise.all(
        Array.from({ length: 3 }, () =>
          queryStore.reader.findEvents(
            { from, to, limit: 10 },
            baseAccess(randomUUID()),
            operation(),
          ),
        ),
      );
      expect(followups).toHaveLength(3);
    } finally {
      await blocker.end().catch(() => undefined);
      await admin
        .query('DROP TRIGGER IF EXISTS test_hold_abort_iso ON telemetry.query_audit')
        .catch(() => undefined);
      await admin
        .query('DROP FUNCTION IF EXISTS telemetry.test_hold_abort_iso()')
        .catch(() => undefined);
    }
  });

  it('property: fresh spans create zero span_receipts dead tuples, confirm_span_receipts uses PK lookup, 1e-308 doubles round-trip, and findSpans serves limit=500 with nested-null event JSON parity', async () => {
    const writer = makeStore('collector', 'span_perf');
    const reader = makeStore('query', 'span_perf_r');
    const projectId = randomUUID();
    const traceId = createHash('sha256').update(projectId).digest('hex').slice(0, 32);
    const spans: CanonicalSpans['spans'] = [];
    for (let i = 0; i < 500; i += 1) {
      const spanId = (i + 1).toString(16).padStart(16, '0');
      const payload = {
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: null,
        trace_state: '',
        name: `op_${i}`,
        kind: 1,
        flags: 1,
        status: { code: 0, message: '' },
        start_time_unix_nano: '1000',
        end_time_unix_nano: '2000',
        duration_ns: '1000',
        attributes:
          i === 0
            ? [
                { key: 'tiny', value: { type: 'double' as const, value: 1e-308 } },
                { key: 'huge', value: { type: 'double' as const, value: 1e308 } },
              ]
            : [{ key: 'i', value: { type: 'int' as const, value: String(i) } }],
        events: [],
        links: [],
        dropped_attributes_count: 0,
        dropped_events_count: 0,
        dropped_links_count: 0,
        resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
        scope: {
          name: 's',
          version: '1',
          attributes: [],
          dropped_attributes_count: 0,
          schema_url: '',
        },
        collector_dropped: {},
      };
      const serialized = JSON.stringify(payload);
      spans.push({
        service: 'web',
        payload,
        digest: createHash('sha256').update(`${traceId}:${spanId}`).digest('hex'),
        serializedPayload: serialized,
        serializedBytes: Buffer.byteLength(serialized),
      });
    }
    await admin.query('SELECT pg_stat_force_next_flush()').catch(() => undefined);
    const beforeStats = await admin.query(
      "SELECT n_tup_upd FROM pg_stat_user_tables WHERE schemaname='telemetry' AND relname='span_receipts'",
    );
    const updBefore = Number(beforeStats.rows[0]?.n_tup_upd ?? 0);
    const writeRes = await writer.traces.appendSpans(
      {
        projectId,
        environment: 'production',
        allowedServices: ['web'],
        policyVersion: '1',
        retentionDays: 1,
        receiptDays: 7,
        spans,
      },
      operation(10000),
    );
    expect(writeRes.rejectedSpans).toBe(0);
    await admin.query('SELECT pg_stat_force_next_flush()').catch(() => undefined);
    const afterStats = await admin.query(
      "SELECT n_tup_upd FROM pg_stat_user_tables WHERE schemaname='telemetry' AND relname='span_receipts'",
    );
    expect(Number(afterStats.rows[0]?.n_tup_upd ?? 0)).toBe(updBefore);

    const replayRes = await writer.traces.appendSpans(
      {
        projectId,
        environment: 'production',
        allowedServices: ['web'],
        policyVersion: '1',
        retentionDays: 1,
        receiptDays: 7,
        spans: spans.slice(0, 20),
      },
      operation(10000),
    );
    expect(replayRes.rejectedSpans).toBe(0);
    expect(replayRes.duplicateSpans).toBe(20);

    const from = new Date(Date.now() - 60000).toISOString();
    const to = new Date(Date.now() + 60000).toISOString();
    const traceAccess = {
      projectId,
      environment: 'production',
      allowedServices: ['web'],
      actorKeyId: 'reader',
      requestId: randomUUID(),
      queryKind: 'spans' as const,
      queryDigest: 'b'.repeat(64),
      auditRetentionDays: 1,
    };
    const page500 = await reader.traces.findSpans(
      { from, to, limit: 500, pageBytes: 4194304, trace_id: traceId },
      traceAccess,
      operation(10000),
    );
    const parsedSpans = JSON.parse(page500.itemsJson) as {
      span_id: string;
      attributes: { key: string; value: { type: string; value: number } }[];
    }[];
    expect(parsedSpans).toHaveLength(500);
    const scientificSpan = parsedSpans.find((s) => s.span_id === '0000000000000001');
    expect(scientificSpan?.attributes.find((a) => a.key === 'tiny')?.value.value).toBe(1e-308);
    expect(scientificSpan?.attributes.find((a) => a.key === 'huge')?.value.value).toBe(1e308);

    const eventId = randomUUID();
    const nullBatch: CanonicalBatch = {
      scope: {
        projectId,
        environment: 'production',
        service: 'web',
        source: 'server',
        release: '1',
        buildId: '1',
        policyVersion: '1',
        retentionDays: 1,
        receiptDays: 7,
      },
      events: [
        {
          payload: {
            id: eventId,
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'null_prop_evt',
            properties: { present: 'ok', nullable_key: null },
          },
          digest: createHash('sha256').update(eventId).digest('hex'),
        },
      ],
    };
    await writer.writer.appendBatch(nullBatch, operation());
    const evtAccess: QueryAccess = {
      projectId,
      environment: 'production',
      allowedServices: ['web'],
      allowedKinds: ['event', 'error'],
      actorKeyId: 'reader',
      requestId: randomUUID(),
      queryKind: 'events',
      queryDigest: 'c'.repeat(64),
      auditRetentionDays: 1,
    };
    const evtPage = await reader.reader.findEvents({ from, to, limit: 10 }, evtAccess, operation());
    const evtItems = JSON.parse(evtPage.itemsJson) as Record<string, unknown>[];
    expect(evtItems[0]?.id).toBe(eventId);
    const props = evtItems[0]!.properties as Record<string, unknown>;
    expect(Object.hasOwn(props, 'nullable_key')).toBe(true);
    expect(props.nullable_key).toBeNull();
    expect(Object.hasOwn(evtItems[0]!, 'context')).toBe(false);
    expect(Object.hasOwn(evtItems[0]!, 'error')).toBe(false);
    expect(Object.hasOwn(evtItems[0]!, 'fingerprint')).toBe(false);
    const detailRes = await reader.reader.getEvent(
      { environment: 'production', service: 'web', source: 'server', id: eventId },
      { ...evtAccess, queryKind: 'event', requestId: randomUUID() },
      operation(),
    );
    expect(detailRes.status).toBe('found');
    if (detailRes.status === 'found') {
      const detailObj = JSON.parse(detailRes.eventJson) as Record<string, unknown>;
      expect(Object.hasOwn(detailObj.properties as Record<string, unknown>, 'nullable_key')).toBe(
        true,
      );
      expect((detailObj.properties as Record<string, unknown>).nullable_key).toBeNull();
      expect(Object.hasOwn(detailObj, 'context')).toBe(false);
    }
  });

  it('property: migrate repairs drifted RLS policy expressions and readiness rejects DELETE privilege on receipts', async () => {
    await admin.query('ALTER POLICY receipt_query ON telemetry.ingest_receipts USING (false)');
    await migrate(connectionString);
    const repaired = await admin.query(
      "SELECT pg_get_expr(polqual, polrelid) AS expr FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_query'",
    );
    expect(String(repaired.rows[0]?.expr ?? '')).toContain('telemetry.project_id');

    await admin.query('GRANT DELETE ON telemetry.ingest_receipts TO telemetry_collector');
    try {
      const store = makeStore('collector', 'del_priv');
      const ready = await store.readiness(operation());
      expect(ready.ready).toBe(false);
    } finally {
      await admin
        .query('REVOKE DELETE ON telemetry.ingest_receipts FROM telemetry_collector')
        .catch(() => undefined);
      while (stores.length) await stores.pop()!.close(operation(2000));
    }

    await expect(
      maintain(`${connectionString}?options=-c%20statement_timeout=0`, { requireTls: true }),
    ).rejects.toThrow();
  });

  it('property: group-commit coalescer isolates conflicting, duplicate, and aborted callers without failing siblings', async () => {
    const writer = makeStore('collector', 'coalesce_iso', { maxConnections: 2 });
    const projectId = randomUUID();
    const scope = {
      projectId,
      environment: 'production',
      service: 'web',
      source: 'server' as const,
      release: '1',
      buildId: '1',
      policyVersion: '1',
      retentionDays: 1,
      receiptDays: 7,
    };
    const makeEventBatch = (id: string, name: string): CanonicalBatch => ({
      scope,
      events: [
        {
          payload: {
            id,
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name,
            properties: { v: name },
          },
          digest: createHash('sha256').update(`${id}:${name}`).digest('hex'),
        },
      ],
    });

    const conflictId = randomUUID();
    await writer.writer.appendBatch(makeEventBatch(conflictId, 'orig'), operation());

    const seedId = randomUUID();
    const freshIds = Array.from({ length: 6 }, () => randomUUID());
    const abortedId = randomUUID();
    const abortCtrl = new AbortController();

    const pSeed = writer.writer.appendBatch(makeEventBatch(seedId, 'seed'), operation(10000));
    const pFresh = freshIds.map((id, i) =>
      writer.writer.appendBatch(makeEventBatch(id, `fresh_${i}`), operation(10000)),
    );
    const pConflict = writer.writer.appendBatch(
      makeEventBatch(conflictId, 'conflict_mutated'),
      operation(10000),
    );
    const pAborted = writer.writer.appendBatch(makeEventBatch(abortedId, 'aborted'), {
      signal: abortCtrl.signal,
      deadlineAtMs: Date.now() + 10000,
    });
    abortCtrl.abort();

    const [seedRes, freshResults, conflictSettled, abortedSettled] = await Promise.all([
      pSeed,
      Promise.all(pFresh),
      pConflict.then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      ),
      pAborted.then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      ),
    ]);

    expect(seedRes.acknowledged).toMatchObject([{ id: seedId, status: 'stored' }]);
    for (let i = 0; i < freshIds.length; i += 1) {
      expect(freshResults[i]?.acknowledged).toMatchObject([{ id: freshIds[i], status: 'stored' }]);
    }
    expect(conflictSettled.ok).toBe(false);
    if (!conflictSettled.ok) {
      expect(conflictSettled.e).toMatchObject({ code: 'event_conflict' });
    }
    expect(abortedSettled.ok).toBe(false);
    if (!abortedSettled.ok) {
      expect(abortedSettled.e).toMatchObject({ code: 'storage_unavailable' });
    }

    const storedEvents = await admin.query(
      'SELECT event_id FROM telemetry.telemetry_events WHERE project_id=$1',
      [projectId],
    );
    const storedSet = new Set(storedEvents.rows.map((r) => String(r.event_id)));
    expect(storedSet.has(conflictId)).toBe(true);
    expect(storedSet.has(seedId)).toBe(true);
    for (const id of freshIds) expect(storedSet.has(id)).toBe(true);
    expect(storedSet.has(abortedId)).toBe(false);

    const traceId = createHash('sha256').update(projectId).digest('hex').slice(0, 32);
    const makeSpanBatch = (spanId: string, name: string): CanonicalSpans => {
      const payload = {
        trace_id: traceId,
        span_id: spanId,
        parent_span_id: null,
        trace_state: '',
        name,
        kind: 1,
        flags: 1,
        status: { code: 0, message: '' },
        start_time_unix_nano: '1000',
        end_time_unix_nano: '2000',
        duration_ns: '1000',
        attributes: [],
        events: [],
        links: [],
        dropped_attributes_count: 0,
        dropped_events_count: 0,
        dropped_links_count: 0,
        resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
        scope: {
          name: 's',
          version: '1',
          attributes: [],
          dropped_attributes_count: 0,
          schema_url: '',
        },
        collector_dropped: {},
      };
      const serialized = JSON.stringify(payload);
      return {
        projectId,
        environment: 'production',
        allowedServices: ['web'],
        policyVersion: '1',
        retentionDays: 1,
        receiptDays: 7,
        spans: [
          {
            service: 'web',
            payload,
            digest: createHash('sha256').update(`${traceId}:${spanId}:${name}`).digest('hex'),
            serializedPayload: serialized,
            serializedBytes: Buffer.byteLength(serialized),
          },
        ],
      };
    };

    const dupSpanId = '00000000000000a1';
    const conflictSpanId = '00000000000000a2';
    await writer.traces.appendSpans(makeSpanBatch(dupSpanId, 'dup_orig'), operation());
    await writer.traces.appendSpans(makeSpanBatch(conflictSpanId, 'conf_orig'), operation());

    const [sSeed, sFresh1, sFresh2, sFresh3, sFresh4, sDup, sConf] = await Promise.all([
      writer.traces.appendSpans(makeSpanBatch('00000000000000b1', 's_seed'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch('00000000000000b2', 's_f1'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch('00000000000000b3', 's_f2'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch('00000000000000b4', 's_f3'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch('00000000000000b5', 's_f4'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch(dupSpanId, 'dup_orig'), operation(10000)),
      writer.traces.appendSpans(makeSpanBatch(conflictSpanId, 'conf_mutated'), operation(10000)),
    ]);

    expect(sSeed).toMatchObject({ rejectedSpans: 0, duplicateSpans: 0 });
    expect(sFresh1).toMatchObject({ rejectedSpans: 0, duplicateSpans: 0 });
    expect(sFresh2).toMatchObject({ rejectedSpans: 0, duplicateSpans: 0 });
    expect(sFresh3).toMatchObject({ rejectedSpans: 0, duplicateSpans: 0 });
    expect(sFresh4).toMatchObject({ rejectedSpans: 0, duplicateSpans: 0 });
    expect(sDup).toMatchObject({ rejectedSpans: 0, duplicateSpans: 1 });
    expect(sConf.rejectedSpans).toBe(1);

    const storedSpans = await admin.query(
      'SELECT span_id FROM telemetry.trace_spans WHERE project_id=$1 AND trace_id=$2',
      [projectId, traceId],
    );
    const spanSet = new Set(storedSpans.rows.map((r) => String(r.span_id)));
    for (const sid of [
      dupSpanId,
      conflictSpanId,
      '00000000000000b1',
      '00000000000000b2',
      '00000000000000b3',
      '00000000000000b4',
      '00000000000000b5',
    ]) {
      expect(spanSet.has(sid)).toBe(true);
    }
  });
});
