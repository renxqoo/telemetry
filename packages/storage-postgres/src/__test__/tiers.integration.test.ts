import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { Client } from 'pg';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { maintain, migrate, createPostgresStore } from '../index.js';

it('moves old event and span partitions with indexes, keeps one live copy and allows rollback', async () => {
  const db = await startPostgres();
  const admin = new Client({ connectionString: db.url });
  const writer = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'collector',
    instanceId: 'tier',
    nodeId: 'local',
  });
  const reader = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'query',
    instanceId: 'tier-read',
    nodeId: 'local',
  });
  const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
  const id = randomUUID(),
    project = randomUUID();
  const policy = {
    hotTablespace: 'pg_default',
    coldTablespace: 'test_archive',
    hotDays: 1,
    mode: 'balance' as const,
    maxPartitions: 1,
  };
  try {
    await migrate(db.url);
    await admin.connect();
    const cold = join(db.directory, 'archive');
    await mkdir(cold);
    await admin.query(
      "CREATE TABLESPACE test_archive LOCATION '" + cold.replaceAll("'", "''") + "'",
    );
    await admin.query('GRANT CREATE ON TABLESPACE test_archive TO telemetry_owner');
    const start = new Date(Date.now() - 3 * 86400000);
    start.setUTCHours(0, 0, 0, 0);
    const suffix = start.toISOString().slice(0, 10).replaceAll('-', '');
    for (const [prefix, parent] of [
      ['events', 'telemetry_events'],
      ['spans', 'trace_spans'],
    ]) {
      const name = prefix + '_' + suffix;
      await admin.query(
        `CREATE TABLE telemetry.${name} PARTITION OF telemetry.${parent} FOR VALUES FROM ('${start.toISOString()}') TO ('${new Date(start.getTime() + 86400000).toISOString()}')`,
      );
      await admin.query('ALTER TABLE telemetry.' + name + ' OWNER TO telemetry_owner');
    }
    await admin.query(
      `INSERT INTO telemetry.trace_spans(project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,name,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes)
       VALUES($1,'test',repeat('a',32),repeat('b',16),'api',$2,$2::timestamptz+interval '30 days','1','checkout',1,1,'',1,3,1,2,'{}',2)`,
      [project, start],
    );
    const batch = {
      scope: {
        projectId: project,
        environment: 'test',
        service: 'api',
        source: 'server' as const,
        release: 'v1',
        buildId: 'v1',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: [
        {
          digest: '1'.repeat(64),
          payload: {
            id,
            occurred_at: start.toISOString(),
            kind: 'event' as const,
            name: 'purchase',
            context: { user_id: 'buyer' },
            properties: { units: 3 },
          },
        },
      ],
    };
    await writer.writer.appendBatch(batch, op());
    await admin.query('UPDATE telemetry.telemetry_events SET received_at=$1 WHERE event_id=$2', [
      start,
      id,
    ]);
    await admin.query(
      'UPDATE telemetry.ingest_receipts SET first_received_at=$1 WHERE event_id=$2',
      [start, id],
    );
    const space = async () =>
      (
        await admin.query(
          `SELECT DISTINCT coalesce(t.spcname,'pg_default') AS space FROM pg_class c LEFT JOIN pg_tablespace t ON t.oid=c.reltablespace
    WHERE c.oid=$1::regclass OR c.oid IN (SELECT indexrelid FROM pg_index WHERE indrelid=$1::regclass)`,
          ['telemetry.events_' + suffix],
        )
      ).rows;
    const read = async () =>
      (
        await admin.query('SELECT properties FROM telemetry.telemetry_events WHERE event_id=$1', [
          id,
        ])
      ).rows;
    const run = (
      changes: Partial<{
        mode: 'preview' | 'restore' | 'balance';
        maxPartitions: number;
        hotTablespace: string;
        coldTablespace: string;
      }> = {},
    ) => maintain(db.url, { partitionTiers: { ...policy, ...changes } });
    const custom = join(db.directory, 'hot');
    await mkdir(custom);
    await admin.query("CREATE TABLESPACE test_hot LOCATION '" + custom.replaceAll("'", "''") + "'");
    await admin.query('GRANT CREATE ON TABLESPACE test_hot TO telemetry_owner');
    await expect(run({ hotTablespace: 'test_hot', mode: 'preview' })).rejects.toThrow(
      /outside.*tablespace/,
    );
    await expect(run({ coldTablespace: 'missing' })).rejects.toThrow(/tablespace/);
    await expect(run({ coldTablespace: 'test_archive;' })).rejects.toThrow(/tier/);
    expect((await run({ mode: 'preview' })).tiers).toEqual({ candidates: 2, moved: [] });
    expect(await space()).toEqual([{ space: 'pg_default' }]);
    await admin.query('BEGIN');
    try {
      await admin.query('LOCK TABLE telemetry.events_' + suffix + ' IN ACCESS SHARE MODE');
      await expect(run()).rejects.toThrow();
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await run()).tiers).toEqual({ candidates: 2, moved: ['events_' + suffix] });
    expect(await space()).toEqual([{ space: 'test_archive' }]);
    expect(await read()).toEqual([{ properties: { units: 3 } }]);
    expect((await run()).tiers).toEqual({ candidates: 1, moved: ['spans_' + suffix] });
    expect(
      (
        await admin.query(
          'SELECT count(*)::int AS n FROM telemetry.trace_spans WHERE project_id=$1',
          [project],
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
    expect((await run()).tiers?.candidates).toBe(0);
    expect((await run({ mode: 'restore', maxPartitions: 2 })).tiers?.moved).toContain(
      'events_' + suffix,
    );
    expect(await space()).toEqual([{ space: 'pg_default' }]);
    expect(await read()).toEqual([{ properties: { units: 3 } }]);
    await run();
    const identity = async () =>
      (
        await admin.query(
          'SELECT context, properties FROM telemetry.telemetry_events WHERE event_id=$1',
          [id],
        )
      ).rows;
    expect(await identity()).toEqual([{ context: { user_id: 'buyer' }, properties: { units: 3 } }]);
    await reader.accounts!.manage(
      [{ projectId: project, environment: 'test' }],
      'operator',
      { action: 'forget', account_id: 'buyer' },
      op(),
    );
    await maintain(db.url);
    expect(await space()).toEqual([{ space: 'test_archive' }]);
    expect(await identity()).toEqual([{ context: null, properties: {} }]);
    expect((await run({ mode: 'restore' })).tiers?.moved).toEqual(['events_' + suffix]);
    expect(await identity()).toEqual([{ context: null, properties: {} }]);
    await run();
    await admin.query(
      "UPDATE telemetry.telemetry_events SET retain_until=received_at+interval '1 second' WHERE event_id=$1",
      [id],
    );
    await maintain(db.url);
    expect(await read()).toEqual([]);
  } finally {
    await Promise.all([reader.close(op()), writer.close(op())]);
    await admin.end();
    await db.stop();
  }
});
