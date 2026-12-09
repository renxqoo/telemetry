import { expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { createPostgresStore, migrate } from '../index.js';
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

it('regression: batch writes touch at most one rollup shard per event or span name to prevent multi-shard lock convoy', async () => {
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
  const projectId = randomUUID();
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 5000,
  });
  try {
    await migrate(database.url);
    await admin.connect();
    const events = Array.from({ length: 20 }, (_, i) => ({
      digest: 'b'.repeat(64),
      fingerprint: i < 5 ? 'fp-convoy-test' : undefined,
      payload: {
        id: randomUUID(),
        occurred_at: new Date().toISOString(),
        kind: (i < 5 ? 'error' : 'event') as 'error' | 'event',
        name: i < 5 ? 'convoy.error' : 'convoy_event',
        properties: { idx: i },
        context: { user_id: 'u_same', device_id: 'd_same' },
        ...(i < 5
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
        spans: Array.from({ length: 50 }, (_, i) => ({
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
    expect(evShards.rows[0]).toEqual({ shards: 1, total: 15 });

    const issueShards = await admin.query(
      "SELECT count(*)::int AS shards, sum(event_count)::int AS total FROM telemetry.issue_shards WHERE project_id=$1 AND fingerprint='fp-convoy-test'",
      [projectId],
    );
    expect(issueShards.rows[0]).toEqual({ shards: 1, total: 5 });

    const traceShards = await admin.query(
      "SELECT count(*)::int AS shards, sum(span_count)::int AS total FROM telemetry.trace_rollups_hourly WHERE project_id=$1 AND name='convoy.span'",
      [projectId],
    );
    expect(traceShards.rows[0]).toEqual({ shards: 1, total: 50 });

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
  } finally {
    await writer.close(operation());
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
