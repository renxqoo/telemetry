import { expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { createPostgresStore, maintain, migrate } from '../index.js';
import { budget, createConnections } from '../connections.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';
import type { CanonicalBatch } from '../../../storage-contract/src/index.js';

it('property: cold statistics do not prevent confirmation of fresh and mixed replay batches', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const writer = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'initial-stats',
    nodeId: 'local',
  });
  const projectId = randomUUID();
  const batch = (count = 20, width = 900): CanonicalBatch => ({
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
    events: Array.from({ length: count }, () => ({
      digest: 'a'.repeat(64),
      payload: {
        id: randomUUID(),
        occurred_at: new Date().toISOString(),
        kind: 'event',
        name: 'load_event',
        properties: { value: 'x'.repeat(width) },
      },
    })),
  });
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 3000,
  });
  try {
    await migrate(database.url);
    await admin.connect();
    await admin.query('ALTER TABLE telemetry.ingest_receipts SET (autovacuum_enabled=false)');
    const partitions = await admin.query(
      "SELECT relid::regclass::text AS name FROM pg_partition_tree('telemetry.telemetry_events') WHERE isleaf",
    );
    for (const row of partitions.rows)
      await admin.query(`ALTER TABLE ${row.name} SET (autovacuum_enabled=false)`);
    const seed = batch();
    await writer.writer.appendBatch(seed, operation());
    await admin.query(
      `INSERT INTO telemetry.ingest_receipts
 SELECT project_id,environment,service,source,gen_random_uuid()::text,kind,payload_digest,
 first_received_at,retain_until,tombstone_until,first_operation_id,confirmation_nonce,policy_version
 FROM telemetry.ingest_receipts CROSS JOIN generate_series(1,5000) WHERE project_id=$1`,
      [projectId],
    );
    await admin.query(
      `INSERT INTO telemetry.telemetry_events
 SELECT r.project_id,r.environment,r.service,r.source,r.first_received_at,r.event_id,r.kind,
 e.occurred_at,e.release,e.build_id,e.name,e.properties,e.context,e.error,e.fingerprint,e.truncated,
 e.sample_rate,r.policy_version,r.retain_until
 FROM telemetry.ingest_receipts r CROSS JOIN LATERAL
 (SELECT * FROM telemetry.telemetry_events WHERE project_id=$1 LIMIT 1) e
 WHERE r.project_id=$1 AND r.event_id<>ALL($2::text[])`,
      [projectId, seed.events.map((event) => event.payload.id)],
    );
    const fresh = batch();
    const receipt = await writer.writer.appendBatch(fresh, operation());
    expect(receipt.acknowledged).toHaveLength(20);
    expect(receipt.acknowledged.every((item) => item.status === 'stored')).toBe(true);
    const replay = await writer.writer.appendBatch(fresh, operation());
    expect(replay.acknowledged).toHaveLength(20);
    expect(replay.acknowledged.every((item) => item.status === 'already_present')).toBe(true);
    const stored = await admin.query(
      'SELECT count(*)::integer AS count FROM telemetry.telemetry_events WHERE project_id=$1 AND event_id=ANY($2::text[])',
      [projectId, fresh.events.map((event) => event.payload.id)],
    );
    expect(stored.rows[0].count).toBe(20);
    await forAllAsync(
      arb.record({ size: arb.int(2, 20), width: arb.int(10, 900), existing: arb.int(1, 19) }),
      async ({ size, width, existing }, rng) => {
        const known = seed.events.slice(0, Math.min(existing, size - 1));
        const knownIds = new Set(known.map((entry) => entry.payload.id));
        const incoming = batch(size - known.length, width);
        incoming.events = rng.shuffle([...known, ...incoming.events]);
        const ids = incoming.events.map((entry) => entry.payload.id);
        const first = await writer.writer.appendBatch(incoming, operation());
        expect(first.acknowledged.map(({ id, status }) => [id, status])).toEqual(
          ids.map((id) => [id, knownIds.has(id) ? 'already_present' : 'stored']),
        );
        const second = await writer.writer.appendBatch(incoming, operation());
        expect(second.acknowledged).toEqual(
          first.acknowledged.map((receipt) => ({ ...receipt, status: 'already_present' })),
        );
        const rows = await admin.query(
          'SELECT event_id FROM telemetry.telemetry_events WHERE project_id=$1 AND event_id=ANY($2::text[]) ORDER BY event_id',
          [projectId, ids],
        );
        expect(rows.rows.map((row) => row.event_id)).toEqual([...ids].sort());
      },
      { seed: 821, runs: 10 },
    );
    const stats = await admin.query(
      `SELECT last_analyze,last_autoanalyze FROM pg_stat_user_tables
       WHERE schemaname='telemetry' AND relname='ingest_receipts'`,
    );
    expect(stats.rows).toEqual([{ last_analyze: null, last_autoanalyze: null }]);
  } finally {
    await writer.close(operation());
    await admin.end();
    await database.stop();
  }
});

function planNodeTypes(node: Record<string, unknown>, out: string[] = []): string[] {
  const type = node['Node Type'];
  if (typeof type === 'string') out.push(type);
  const relation = node['Relation Name'];
  if (typeof relation === 'string' && typeof type === 'string') out.push(`${type}:${relation}`);
  const indexName = node['Index Name'];
  if (typeof indexName === 'string') out.push(`Index:${indexName}`);
  const children = node.Plans;
  if (Array.isArray(children)) {
    for (const child of children) {
      if (child && typeof child === 'object') planNodeTypes(child as Record<string, unknown>, out);
    }
  }
  return out;
}

it('property: generated batches touch at most one rollup shard per event or span name to prevent multi-shard lock convoy', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const writer = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'single-shard',
    nodeId: 'local',
    maxConnections: 1,
  });
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 5000,
  });
  try {
    await migrate(database.url);
    await admin.connect();
    await forAllAsync(
      arb.record({
        eventCount: arb.int(2, 20),
        spanCount: arb.int(1, 60),
      }),
      async ({ eventCount, spanCount }, rng) => {
        const projectId = randomUUID();
        const errorCount = rng.int(1, eventCount - 1);
        const events = Array.from({ length: eventCount }, (_, i) => ({
          digest: 'b'.repeat(64),
          fingerprint: i < errorCount ? 'fp-convoy-test' : undefined,
          payload: {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: (i < errorCount ? 'error' : 'event') as 'error' | 'event',
            name: i < errorCount ? 'convoy.error' : 'convoy_event',
            properties: { idx: i },
            context: { user_id: 'u_same', device_id: 'd_same' },
            ...(i < errorCount
              ? {
                  error: {
                    type: 'Error',
                    mechanism: 'manual' as const,
                    handled: true,
                    frames: [],
                  },
                }
              : {}),
          },
        }));
        await writer.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'test',
              service: 'api',
              source: 'server',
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

        const traceId = '11'.repeat(16);
        const nowNs = BigInt(Date.now()) * 1_000_000n;
        await writer.traces.appendSpans(
          {
            projectId,
            environment: 'test',
            allowedServices: ['api'],
            policyVersion: '1',
            retentionDays: 30,
            receiptDays: 7,
            spans: Array.from({ length: spanCount }, (_, i) => ({
              service: 'api',
              digest: 'c'.repeat(64),
              payload: {
                trace_id: traceId,
                span_id: (i + 1).toString(16).padStart(16, '0'),
                parent_span_id: null,
                trace_state: '',
                name: 'convoy.span',
                kind: 2,
                flags: 1,
                start_time_unix_nano: (nowNs - 5_000_000n).toString(),
                end_time_unix_nano: nowNs.toString(),
                duration_ns: '5000000',
                status: { code: 1, message: '' },
                resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
                scope: {
                  name: 'test',
                  version: '1',
                  attributes: [],
                  dropped_attributes_count: 0,
                  schema_url: '',
                },
                attributes: [],
                events: [],
                links: [],
                dropped_attributes_count: 0,
                dropped_events_count: 0,
                dropped_links_count: 0,
                collector_dropped: {},
              },
            })),
          },
          operation(),
        );

        const evShards = await admin.query(
          "SELECT count(*)::int AS shards, sum(event_count)::int AS total FROM telemetry.event_rollups_hourly WHERE project_id=$1 AND name='convoy_event'",
          [projectId],
        );
        expect(evShards.rows[0]).toEqual({ shards: 1, total: eventCount - errorCount });

        const issueShards = await admin.query(
          "SELECT count(*)::int AS shards, sum(event_count)::int AS total FROM telemetry.issue_shards WHERE project_id=$1 AND fingerprint='fp-convoy-test'",
          [projectId],
        );
        expect(issueShards.rows[0]).toEqual({ shards: 1, total: errorCount });

        const traceShards = await admin.query(
          "SELECT count(*)::int AS shards, sum(span_count)::int AS total FROM telemetry.trace_rollups_hourly WHERE project_id=$1 AND name='convoy.span'",
          [projectId],
        );
        expect(traceShards.rows[0]).toEqual({ shards: 1, total: spanCount });

        const beforeCtid = (
          await admin.query(
            "SELECT ctid::text AS ctid, user_id FROM telemetry.identity_links WHERE project_id=$1 AND device_id='d_same'",
            [projectId],
          )
        ).rows[0];
        await writer.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'test',
              service: 'api',
              source: 'server',
              release: 'v1',
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 30,
              receiptDays: 7,
            },
            events: [
              {
                digest: 'd'.repeat(64),
                payload: {
                  id: randomUUID(),
                  occurred_at: new Date().toISOString(),
                  kind: 'event',
                  name: 'convoy_event',
                  properties: {},
                  context: { user_id: 'u_same', device_id: 'd_same' },
                },
              },
            ],
          },
          operation(),
        );
        const afterSameCtid = (
          await admin.query(
            "SELECT ctid::text AS ctid, user_id FROM telemetry.identity_links WHERE project_id=$1 AND device_id='d_same'",
            [projectId],
          )
        ).rows[0];
        expect(afterSameCtid).toEqual(beforeCtid);

        await writer.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'test',
              service: 'api',
              source: 'server',
              release: 'v1',
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 30,
              receiptDays: 7,
            },
            events: [
              {
                digest: 'e'.repeat(64),
                payload: {
                  id: randomUUID(),
                  occurred_at: new Date().toISOString(),
                  kind: 'event',
                  name: 'convoy_event',
                  properties: {},
                  context: { user_id: 'u_changed', device_id: 'd_same' },
                },
              },
            ],
          },
          operation(),
        );
        const afterChanged = (
          await admin.query(
            "SELECT user_id FROM telemetry.identity_links WHERE project_id=$1 AND device_id='d_same'",
            [projectId],
          )
        ).rows[0];
        expect(afterChanged.user_id).toBe('u_changed');
      },
      { seed: 808, runs: 8 },
    );
  } finally {
    await writer.close(operation());
    await admin.end();
    await database.stop();
  }
});

it('regression: a locked issue must not exhaust writer slots and reject unrelated events', () =>
  checkLockedIssue(false));

it('regression: a locked issue across releases and builds must leave capacity for unrelated writes', () =>
  checkLockedIssue(true));

async function checkLockedIssue(acrossReleases: boolean) {
  const database = await startPostgres();
  const blocker = new Client({ connectionString: database.url });
  const writer = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'issue-writer',
    nodeId: 'local',
    maxConnections: 2,
    poolWaitMs: 1000,
    lockTimeoutMs: 3000,
    statementTimeoutMs: 4000,
  });
  const projectId = randomUUID();
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 10000,
  });
  function eventBatch(fingerprint?: string): CanonicalBatch {
    return {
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
          digest: 'b'.repeat(64),
          fingerprint,
          payload: {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: fingerprint ? 'error' : 'event',
            name: fingerprint ? 'runtime.error' : 'purchase',
            properties: {},
            ...(fingerprint
              ? {
                  error: { type: 'Error', handled: true, mechanism: 'manual' as const, frames: [] },
                }
              : {}),
          },
        },
      ],
    };
  }
  try {
    await migrate(database.url);
    await blocker.connect();
    await writer.writer.appendBatch(eventBatch('busy'), operation());
    await blocker.query('BEGIN');
    const held = await blocker.query(
      "SELECT 1 FROM telemetry.error_issues WHERE project_id=$1 AND fingerprint='busy' FOR UPDATE",
      [projectId],
    );
    expect(held.rowCount).toBe(1);
    const batches = [eventBatch('busy'), eventBatch('busy'), eventBatch('busy')];
    if (acrossReleases) {
      batches[1]!.scope.release = 'v2';
      batches[2]!.scope.buildId = 'new-build';
    }
    const pending = Promise.allSettled(
      batches.map((entry) => writer.writer.appendBatch(entry, operation())),
    );
    try {
      await vi.waitFor(async () => {
        const waiting = await blocker.query(
          'SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))',
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
      const other = eventBatch();
      await expect(writer.writer.appendBatch(other, operation())).resolves.toMatchObject({
        acknowledged: [{ id: other.events[0].payload.id, status: 'stored' }],
      });
      if (acrossReleases) {
        const otherProject = eventBatch('busy');
        otherProject.scope.projectId = randomUUID();
        const otherEnvironment = eventBatch('busy');
        otherEnvironment.scope.environment = 'preview';
        for (const independent of [otherProject, otherEnvironment]) {
          await expect(writer.writer.appendBatch(independent, operation())).resolves.toMatchObject({
            acknowledged: [{ id: independent.events[0].payload.id, status: 'stored' }],
          });
        }
      }
    } finally {
      await blocker.query('ROLLBACK');
      await pending;
    }
    expect(await pending).toMatchObject(
      batches.map((entry) => ({
        status: 'fulfilled',
        value: { acknowledged: [{ id: entry.events[0].payload.id, status: 'stored' }] },
      })),
    );
    const totals = await blocker.query(
      `SELECT (SELECT sum(event_count)::int FROM telemetry.issue_shards WHERE project_id=$1 AND fingerprint='busy') AS errors,
        (SELECT count(*)::int FROM telemetry.alert_outbox WHERE project_id=$1 AND kind='new_issue') AS alerts`,
      [projectId],
    );
    if (!acrossReleases) {
      expect(totals.rows).toEqual([{ errors: 4, alerts: 1 }]);
    } else {
      expect(totals.rows).toEqual([{ errors: 5, alerts: 2 }]);
      const rows = await blocker.query(
        'SELECT event_id, release, build_id FROM telemetry.telemetry_events WHERE project_id=$1 AND environment=$2 AND kind=$3',
        [projectId, 'test', 'error'],
      );
      expect(rows.rows).toEqual(
        expect.arrayContaining(
          batches.map(({ scope, events }) => ({
            event_id: events[0]!.payload.id,
            release: scope.release,
            build_id: scope.buildId,
          })),
        ),
      );
    }
  } finally {
    await blocker.end();
    await writer.close(operation());
    await database.stop();
  }
}

it('regression: maintenance does not fail at the collector read timeout during a permitted lock wait', async () => {
  const database = await startPostgres();
  const blocker = new Client({ connectionString: database.url });
  const observer = new Client({ connectionString: database.url });
  try {
    await migrate(database.url);
    await blocker.connect();
    await observer.connect();
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE telemetry.trace_query_audit IN ACCESS EXCLUSIVE MODE');
    const pending = maintain(database.url, {
      lockTimeoutMs: 3000,
      deadlineAtMs: Date.now() + 5000,
    }).catch((error: unknown) => error);
    try {
      await vi.waitFor(async () => {
        const result = await observer.query(
          "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND starts_with(application_name,'telemetry:maintenance-admin:')",
          [pid],
        );
        expect(result.rowCount).toBe(1);
      });
      await observer.query('SELECT pg_sleep(0.65)');
    } finally {
      await blocker.query('ROLLBACK');
      await pending;
    }
    expect(await pending).toMatchObject({ acquired: true });
  } finally {
    await Promise.allSettled([blocker.end(), observer.end()]);
    await database.stop();
  }
});

it('regression: a rare span name must not scan thousands of unrelated spans under query RLS', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const projectId = randomUUID();
  try {
    await migrate(database.url);
    await admin.connect();
    await admin.query(
      `INSERT INTO telemetry.trace_spans
       (project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,
        name,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes)
       SELECT $1,'test',lpad(to_hex(n),32,'0'),repeat('1',16),CASE WHEN n=2 THEN 'private' ELSE 'api' END,
        now(),now()+interval '1 day','1',CASE WHEN n<=2 THEN 'refund' ELSE 'checkout' END,
        1,1,'',1,2,1,1,'{}',2 FROM generate_series(1,12000) AS n`,
      [projectId],
    );
    await admin.query('ANALYZE telemetry.trace_spans');
    await admin.query('BEGIN');
    await admin.query('SET LOCAL ROLE telemetry_query');
    await admin.query(
      "SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment','test',true),set_config('telemetry.services','{api}',true),set_config('telemetry.kinds','{span}',true)",
      [projectId],
    );
    const result = await admin.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT trace_id,span_id,safe_payload FROM telemetry.trace_spans
       WHERE project_id=$1 AND environment='test' AND service=ANY($2::text[])
         AND received_at >= now()-interval '1 hour' AND received_at < now()+interval '1 minute'
         AND retain_until > now() AND name='refund'
       ORDER BY received_at DESC,trace_id DESC,span_id DESC LIMIT 101`,
      [projectId, ['api', 'private']],
    );
    const plan = result.rows[0]['QUERY PLAN'][0].Plan;
    expect(plan['Actual Rows']).toBe(1);
    expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(100);
    await admin.query('ROLLBACK');
  } finally {
    await admin.end();
    await database.stop();
  }
});

it('regression: context filter indexes remain usable under telemetry_query RLS instead of sequential scan', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const projectId = randomUUID();
  try {
    await migrate(database.url);
    await admin.connect();
    await admin.query(
      `WITH g AS (
        SELECT gen_random_uuid()::text AS eid,
               now() - (i || ' milliseconds')::interval AS ts,
               'u_' || (i % 5000) AS uid,
               'd_' || (i % 5000) AS did,
               's_' || (i % 5000) AS sid,
               'r_' || (i % 5000) AS rid,
               lpad(to_hex(i % 5000), 32, '0') AS tid,
               (ARRAY['US','CN','DE','JP','GB','FR','SG','BR'])[1 + (i % 8)] AS ctry
        FROM generate_series(1, 20000) AS i
      ), r AS (
        INSERT INTO telemetry.ingest_receipts
         (project_id,environment,service,source,event_id,kind,payload_digest,first_received_at,retain_until,tombstone_until,first_operation_id,confirmation_nonce,policy_version)
        SELECT $1,'test','api','server',eid,'event',repeat('a',64),ts,ts + interval '30 days',ts + interval '37 days',gen_random_uuid(),gen_random_uuid(),'1'
        FROM g
      )
      INSERT INTO telemetry.telemetry_events
       (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
      SELECT $1,'test','api','server',ts,eid,'event',ts,'v1','b1','ev','{}'::jsonb,
             jsonb_build_object('user_id',uid,'device_id',did,'session_id',sid,'request_id',rid,'trace_id',tid,'country',ctry),
             '1',ts + interval '30 days'
      FROM g`,
      [projectId],
    );
    await admin.query('ANALYZE telemetry.telemetry_events');

    const activePartition = (
      await admin.query(
        `SELECT c.relname FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'telemetry.telemetry_events'::regclass
           AND c.reltuples > 1000
         ORDER BY c.reltuples DESC LIMIT 1`,
      )
    ).rows[0].relname as string;

    await admin.query('BEGIN');
    await admin.query('SET LOCAL ROLE telemetry_query');
    await admin.query(
      "SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment','test',true),set_config('telemetry.services','{api}',true),set_config('telemetry.kinds','{event,error}',true)",
      [projectId],
    );

    const hasCtxUserCol = await admin.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema='telemetry' AND table_name='telemetry_events' AND column_name='ctx_user_id'`,
    );
    expect(hasCtxUserCol.rowCount).toBe(1);

    const userFilterPlan = await admin.query(
      `EXPLAIN (FORMAT JSON)
       SELECT event_id FROM telemetry.telemetry_events
       WHERE project_id=$1 AND environment='test' AND service=ANY($2::text[])
         AND received_at >= now() - interval '1 day' AND received_at < now() + interval '1 minute'
         AND ctx_user_id='u_42'
       ORDER BY received_at DESC LIMIT 100`,
      [projectId, ['api']],
    );
    const userNodes = planNodeTypes(userFilterPlan.rows[0]['QUERY PLAN'][0].Plan);
    expect(
      userNodes.some((n) => n.startsWith('Index Scan') || n.startsWith('Bitmap Index Scan')),
    ).toBe(true);
    expect(userNodes).not.toContain(`Seq Scan:${activePartition}`);

    const timelinePlan = await admin.query(
      `EXPLAIN (FORMAT JSON)
       SELECT event_id FROM telemetry.telemetry_events
       WHERE project_id=$1 AND environment='test' AND service=ANY($2::text[])
         AND received_at >= now() - interval '30 days' AND received_at < now() + interval '1 minute'
         AND ((ctx_user_id IS NOT NULL AND ctx_user_id=$3)
           OR (ctx_device_id IS NOT NULL AND ctx_device_id=ANY($4::text[])))
       ORDER BY occurred_at DESC, received_at DESC LIMIT 100`,
      [projectId, ['api'], 'u_42', ['d_42', 'u_42']],
    );
    const timelineNodes = planNodeTypes(timelinePlan.rows[0]['QUERY PLAN'][0].Plan);
    expect(
      timelineNodes.some((n) => n.startsWith('Bitmap Index Scan') || n.startsWith('Index Scan')),
    ).toBe(true);
    expect(timelineNodes).not.toContain(`Seq Scan:${activePartition}`);
    await admin.query('ROLLBACK');
  } finally {
    await admin.end();
    await database.stop();
  }
});

it('regression: hot write tables avoid redundant FK and duplicate receipt unique indexes while preserving exact session windows, the name index, and SQL funnel and interval evaluators', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const writer = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'stage2-write',
    nodeId: 'local',
  });
  const reader = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'query',
    instanceId: 'stage2-query',
    nodeId: 'local',
  });
  const projectId = randomUUID();
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 5000,
  });
  try {
    await migrate(database.url);
    await admin.connect();

    const fks = await admin.query(
      `SELECT c.relname, con.conname
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'telemetry'
         AND c.relname IN ('telemetry_events', 'trace_spans')
         AND con.contype = 'f'`,
    );
    expect(fks.rowCount).toBe(0);

    const spanReceiptUnique = await admin.query(
      `SELECT con.conname
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'telemetry' AND c.relname = 'span_receipts' AND con.contype = 'u'`,
    );
    expect(spanReceiptUnique.rowCount).toBe(0);

    const nameIdx = await admin.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'telemetry' AND c.relname = 'telemetry_name_idx'`,
    );
    expect(nameIdx.rowCount).toBe(1);

    const funcs = await admin.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'telemetry' AND p.proname IN ('eval_funnel_stream', 'eval_interval_stream', 'eval_path_stream')
       ORDER BY p.proname`,
    );
    expect(funcs.rows.map((r) => r.proname)).toEqual([
      'eval_funnel_stream',
      'eval_interval_stream',
      'eval_path_stream',
    ]);

    const t0 = Date.now() - 10_000;
    await writer.writer.appendBatch(
      {
        scope: {
          projectId,
          environment: 'test',
          service: 'web',
          source: 'browser',
          release: 'v2',
          buildId: 'b2',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          {
            digest: '1'.repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date(t0).toISOString(),
              kind: 'event',
              name: 'page_viewed',
              properties: { order_id: 'o1' },
              context: {
                user_id: 'u1',
                device_id: 'd1',
                session_id: 'sess-a',
                country: 'US',
                platform: 'web',
              },
            },
          },
          {
            digest: '2'.repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date(t0 + 4000).toISOString(),
              kind: 'event',
              name: 'order_paid',
              properties: { order_id: 'o1', amount: 42 },
              context: {
                user_id: 'u1',
                device_id: 'd1',
                session_id: 'sess-a',
                country: 'US',
                platform: 'web',
              },
            },
          },
        ],
      },
      operation(),
    );

    const access = {
      projectId,
      environment: 'test',
      allowedServices: ['web'],
      actorKeyId: 'reader',
      requestId: randomUUID(),
      queryDigest: '0'.repeat(64),
      auditRetentionDays: 90,
    };
    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();

    const sessions = await reader.analytics!.sessions(
      { from, to, group_by: 'country', limit: 10 },
      access,
      operation(),
    );
    expect(sessions.summary.total_sessions).toBe(1);
    expect(sessions.summary.avg_duration_ms).toBe(4000);
    expect(sessions.groups?.[0]?.value).toBe('US');

    await forAllAsync(
      arb.record({ gap: arb.int(10, 4000), country: arb.constantFrom('DE', 'SG', 'BR') }),
      async ({ gap, country }) => {
        const projectId = randomUUID();
        const sessionId = randomUUID();
        const append = (occurredAt: number, country: string, retentionDays: number) =>
          writer.writer.appendBatch(
            {
              scope: {
                projectId,
                environment: 'test',
                service: 'web',
                source: 'browser',
                release: 'r',
                buildId: 'b',
                policyVersion: '1',
                retentionDays,
                receiptDays: 7,
              },
              events: [
                {
                  digest: 'a'.repeat(64),
                  payload: {
                    id: randomUUID(),
                    kind: 'event',
                    name: 'page_viewed',
                    properties: {},
                    occurred_at: new Date(occurredAt).toISOString(),
                    context: { session_id: sessionId, country },
                  },
                },
              ],
            },
            operation(),
          );
        const [outside] = (await append(t0, 'US', 1)).acknowledged;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const [inside] = (await append(t0 + gap, country, 30)).acknowledged;
        const expected = {
          total_sessions: 1,
          avg_events_per_session: 1,
          avg_duration_ms: 0,
          avg_page_views_per_session: 1,
        };
        const querySessions = (rangeFrom: string, rangeTo = to) =>
          reader.analytics!.sessions(
            { from: rangeFrom, to: rangeTo, group_by: 'country', limit: 10 },
            { ...access, projectId },
            operation(),
          );
        const narrowed = await querySessions(inside!.received_at);
        expect(narrowed.summary).toMatchObject(expected);
        expect(narrowed.groups).toMatchObject([{ value: country, ...expected }]);
        const upper = await querySessions(from, inside!.received_at);
        expect(upper.groups).toMatchObject([{ value: 'US', ...expected }]);
        await admin.query(
          'UPDATE telemetry.telemetry_events SET retain_until=statement_timestamp() WHERE project_id=$1 AND event_id=$2',
          [projectId, outside!.id],
        );
        const retained = await querySessions(from);
        expect(retained.groups).toMatchObject([{ value: country, ...expected }]);
      },
      { seed: 601, runs: 6 },
    );

    const funnel = await reader.analytics!.funnel(
      {
        from,
        to,
        window_seconds: 60,
        join_property: 'order_id',
        group_by: 'ctx.country',
        steps: [{ name: 'page_viewed' }, { name: 'order_paid' }],
      },
      access,
      operation(),
    );
    expect(funnel.steps.map((s) => s.users)).toEqual([1, 1]);
    expect(funnel.groups?.[0]?.value).toBe('US');

    const interval = await reader.analytics!.interval(
      {
        from,
        to,
        start_event: 'page_viewed',
        end_event: 'order_paid',
        join_property: 'order_id',
        window_seconds: 60,
      },
      access,
      operation(),
    );
    expect(interval.matched_pairs).toBe(1);
    expect(interval.p50_ms).toBe(4000);

    const path = await reader.analytics!.path(
      {
        from,
        to,
        direction: 'forward',
        mode: 'event',
        anchor_event: 'page_viewed',
        max_steps: 4,
        session_gap_seconds: 1800,
        limit: 10,
      },
      access,
      operation(),
    );
    expect(path.total_actors).toBe(1);
    expect(path.top_paths[0]?.path).toEqual(['page_viewed', 'order_paid']);

    const dist = await reader.analytics!.distribution(
      {
        from,
        to,
        event_name: 'order_paid',
        mode: 'property',
        property: 'amount',
      },
      access,
      operation(),
    );
    expect(dist.total_samples).toBe(1);
    expect(dist.min).toBe(42);
    expect(dist.max).toBe(42);
    expect(dist.buckets[0]?.count).toBe(1);

    const emptyQuery = await reader.analytics!.query(
      {
        from,
        to,
        event_name: 'nonexistent_event',
        metric: 'count',
        limit: 10,
      },
      access,
      operation(),
    );
    expect(emptyQuery.rows).toEqual([{ group: {}, value: 0, event_count: 0, unique_users: 0 }]);
  } finally {
    await Promise.allSettled([writer.close(operation()), reader.close(operation())]);
    await admin.end();
    await database.stop();
  }
});

it('property: every path depth preserves the ordered edges without JIT timeouts or inflated planner costs', async () => {
  const database = await startPostgres();
  const admin = new Client({ connectionString: database.url });
  const writer = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'jit-write',
    nodeId: 'local',
  });
  const reader = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role: 'query',
    instanceId: 'jit-query',
    nodeId: 'local',
  });
  const queryPool = createConnections({
    connectionString: database.url,
    profile: 'development',
    role: 'query',
    instanceId: 'jit-pool',
    nodeId: 'local',
  });
  const projectId = randomUUID();
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 5000,
  });
  try {
    await migrate(database.url);
    await admin.connect();

    const prorows = await admin.query(
      `SELECT p.proname, p.prorows::int AS prorows
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'telemetry'
         AND p.proname IN ('eval_funnel_stream', 'eval_interval_stream', 'eval_path_stream')
       ORDER BY p.proname`,
    );
    expect(prorows.rows).toEqual([
      { proname: 'eval_funnel_stream', prorows: 1 },
      { proname: 'eval_interval_stream', prorows: 2 },
      { proname: 'eval_path_stream', prorows: 2 },
    ]);

    const connBudget = budget(operation());
    const conn = await queryPool.acquire(connBudget);
    try {
      const jitRes = await queryPool.query(conn, 'SHOW jit', undefined, connBudget);
      expect(jitRes.rows[0]?.jit).toBe('off');
    } finally {
      queryPool.release(conn);
    }

    const nowMs = Date.now();
    await writer.writer.appendBatch(
      {
        scope: {
          projectId,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1.0.0',
          buildId: 'b1',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          {
            digest: '0'.repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date(nowMs - 12000).toISOString(),
              kind: 'event',
              name: 'page_viewed',
              properties: {},
              context: { user_id: 'u1', session_id: 's1', route: '/home', platform: 'web' },
            },
          },
          {
            digest: '1'.repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date(nowMs - 8000).toISOString(),
              kind: 'event',
              name: 'view_cart',
              properties: {},
              context: { user_id: 'u1', session_id: 's1', route: '/cart', platform: 'web' },
            },
          },
          {
            digest: '2'.repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date(nowMs - 3000).toISOString(),
              kind: 'event',
              name: 'order_paid',
              properties: {},
              context: { user_id: 'u1', session_id: 's1', route: '/paid', platform: 'web' },
            },
          },
        ],
      },
      operation(),
    );

    const from = new Date(nowMs - 7 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    const pathAccess = {
      projectId,
      environment: 'production',
      allowedServices: ['web'],
      actorKeyId: 'reader',
      requestId: randomUUID(),
      queryDigest: '0'.repeat(64),
      auditRetentionDays: 30,
    };
    for (const mode of ['event', 'route'] as const) {
      const labels =
        mode === 'event' ? ['page_viewed', 'view_cart', 'order_paid'] : ['/home', '/cart', '/paid'];
      for (const direction of ['forward', 'backward'] as const) {
        const anchor_event = direction === 'forward' ? 'page_viewed' : 'order_paid';
        for (let max_steps = 2; max_steps <= 8; max_steps++) {
          const input = {
            from,
            to,
            direction,
            mode,
            anchor_event,
            max_steps,
            session_gap_seconds: 1800,
            limit: 20,
          };
          const result = await reader.analytics!.path(input, pathAccess, operation());
          const path =
            direction === 'forward' ? labels.slice(0, max_steps) : labels.slice(-max_steps);
          const edges = path.slice(1).map((to, i) => ({
            step: i + 1,
            from: path[i],
            to,
            count: 1,
            unique_users: 1,
          }));
          const scenario = JSON.stringify({ mode, direction, max_steps });
          expect(result.edges, scenario).toEqual(edges);
          expect(result.top_paths, scenario).toEqual([{ path, count: 1, unique_users: 1 }]);
          expect(result.total_actors, scenario).toBe(1);
        }
      }
    }

    await forAllAsync(
      arb.record({
        width: arb.int(3, 10),
        depth: arb.int(2, 8),
        reverse: arb.boolean(),
        gap: arb.int(1, 60),
      }),
      async ({ width, depth, reverse, gap }) => {
        const tag = 'path_' + randomUUID().replaceAll('-', '');
        const names = Array.from({ length: width }, (_, i) => tag + '_' + i);
        await writer.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'production',
              service: 'web',
              source: 'browser',
              release: '1.0.0',
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 30,
              receiptDays: 7,
            },
            events: names.map((name, i) => ({
              digest: 'a'.repeat(64),
              payload: {
                id: randomUUID(),
                occurred_at: new Date(nowMs - (width - i) * gap * 1000).toISOString(),
                kind: 'event' as const,
                name,
                properties: {},
                context: { user_id: tag, session_id: tag, route: '/r' + i },
              },
            })),
          },
          operation(),
        );
        for (const mode of ['event', 'route'] as const) {
          const result = await reader.analytics!.path(
            {
              from,
              to,
              direction: reverse ? 'backward' : 'forward',
              mode,
              anchor_event: reverse ? names.at(-1)! : names[0]!,
              max_steps: depth,
              session_gap_seconds: 1800,
              limit: 20,
            },
            pathAccess,
            operation(),
          );
          const labels = mode === 'event' ? names : names.map((_, i) => '/r' + i);
          const path = reverse ? labels.slice(-depth) : labels.slice(0, depth);
          expect(result.top_paths).toEqual([{ path, count: 1, unique_users: 1 }]);
          expect(result.edges).toEqual(
            path
              .slice(1)
              .map((to, i) => ({ step: i + 1, from: path[i], to, count: 1, unique_users: 1 })),
          );
        }
      },
      { seed: 42682, runs: 7 },
    );

    await admin.query('BEGIN');
    await admin.query('SET LOCAL ROLE telemetry_query');
    await admin.query(
      "SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment','production',true),set_config('telemetry.services','{web}',true),set_config('telemetry.kinds','{event,error}',true)",
      [projectId],
    );
    const planRes = await admin.query(
      `EXPLAIN (FORMAT JSON)
       WITH actor_streams AS (
        SELECT 'u1'::text AS actor, ARRAY['view_cart','order_paid']::text[] AS names,
               NULL::text[] AS routes, ARRAY[1.0, 2.0]::double precision[] AS ts_arr
       ),
       paths AS MATERIALIZED (
        SELECT s.actor, p.seq
        FROM actor_streams s
        CROSS JOIN LATERAL telemetry.eval_path_stream('forward', false, 'view_cart', NULL, 5, 1800000, s.names, s.routes, s.ts_arr) AS p(seq)
       ),
       edge_rows AS (
        SELECT g.step, p.seq[g.step] AS from_node, p.seq[g.step + 1] AS to_node,
               count(*)::bigint AS cnt, count(DISTINCT p.actor)::bigint AS unique_users
        FROM paths p
        CROSS JOIN generate_series(1, 4) AS g(step)
        WHERE g.step < COALESCE(array_length(p.seq, 1), 0)
        GROUP BY 1, 2, 3
        ORDER BY g.step ASC, cnt DESC, from_node ASC
        LIMIT 80
       )
       SELECT count(*) FROM edge_rows`,
    );
    await admin.query('ROLLBACK');
    const totalCost = Number(planRes.rows[0]['QUERY PLAN'][0].Plan['Total Cost']);
    expect(totalCost).toBeLessThan(1000);
  } finally {
    await Promise.allSettled([
      writer.close(operation()),
      reader.close(operation()),
      queryPool.close(operation()),
    ]);
    await admin.end();
    await database.stop();
  }
});
