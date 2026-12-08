import { Client } from 'pg';
import { traceSchema } from './trace-schema.js';
import { StoreError } from '../../storage-contract/src/index.js';
import {
  budget,
  createConnections,
  remaining,
  validateConnectionString,
  type Connection,
} from './connections.js';
import {
  positiveInteger,
  type MaintenanceOptions,
  type MaintenanceResult,
  type MigrationOptions,
} from './options.js';

const roles = [
  'telemetry_owner',
  'telemetry_collector',
  'telemetry_query',
  'telemetry_maintainer',
  'telemetry_cleanup',
];

const schema = `
CREATE SCHEMA IF NOT EXISTS telemetry AUTHORIZATION telemetry_owner;
REVOKE ALL ON SCHEMA telemetry FROM PUBLIC;
GRANT USAGE ON SCHEMA telemetry TO telemetry_collector, telemetry_query, telemetry_maintainer;
SET LOCAL ROLE telemetry_owner;
CREATE OR REPLACE FUNCTION telemetry.sync_replica_available() RETURNS boolean
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum'))
 $$;
REVOKE ALL ON FUNCTION telemetry.sync_replica_available() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.sync_replica_available() TO telemetry_collector,telemetry_query;
CREATE TABLE IF NOT EXISTS telemetry.schema_version (version integer PRIMARY KEY CHECK (version = 2));
INSERT INTO telemetry.schema_version VALUES (2) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS telemetry.ingest_receipts (
 project_id text NOT NULL, environment text NOT NULL, service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')), event_id text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('event','error')), payload_digest text NOT NULL,
 first_received_at timestamptz NOT NULL, retain_until timestamptz NOT NULL, tombstone_until timestamptz NOT NULL,
 first_operation_id uuid NOT NULL, confirmation_nonce uuid NOT NULL, policy_version text NOT NULL,
 PRIMARY KEY (project_id,environment,service,source,event_id),
 UNIQUE (project_id,environment,service,source,event_id,kind),
 CHECK (retain_until > first_received_at AND tombstone_until > retain_until)
);
CREATE TABLE IF NOT EXISTS telemetry.telemetry_events (
 project_id text NOT NULL, environment text NOT NULL, service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')), received_at timestamptz NOT NULL, event_id text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('event','error')), occurred_at timestamptz NOT NULL,
 release text NOT NULL, build_id text NOT NULL, name text NOT NULL, properties jsonb NOT NULL,
 context jsonb, error jsonb, fingerprint text, truncated boolean, sample_rate double precision,
 policy_version text NOT NULL, retain_until timestamptz NOT NULL,
 PRIMARY KEY (project_id,environment,service,source,received_at,event_id),
 FOREIGN KEY (project_id,environment,service,source,event_id,kind)
 REFERENCES telemetry.ingest_receipts (project_id,environment,service,source,event_id,kind),
 CHECK (retain_until > received_at)
) PARTITION BY RANGE (received_at);
CREATE INDEX IF NOT EXISTS telemetry_page_idx ON telemetry.telemetry_events
 (project_id,environment,received_at DESC,service DESC,source DESC,event_id DESC);
CREATE INDEX IF NOT EXISTS telemetry_detail_idx ON telemetry.telemetry_events
 (project_id,environment,service,source,event_id);
CREATE INDEX IF NOT EXISTS telemetry_request_idx ON telemetry.telemetry_events
 (project_id,environment,(context->>'request_id'),received_at DESC) WHERE context->>'request_id' IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_release_idx ON telemetry.telemetry_events
 (project_id,environment,service,release,received_at DESC);
CREATE INDEX IF NOT EXISTS telemetry_fingerprint_idx ON telemetry.telemetry_events
 (project_id,environment,fingerprint,received_at DESC) WHERE kind='error';
CREATE INDEX IF NOT EXISTS telemetry_errors_page_idx ON telemetry.telemetry_events
 (project_id,environment,received_at DESC,service DESC,source DESC,event_id DESC) WHERE kind='error';
CREATE INDEX IF NOT EXISTS telemetry_retain_idx ON telemetry.telemetry_events (retain_until);
CREATE INDEX IF NOT EXISTS receipts_expiry_idx ON telemetry.ingest_receipts (tombstone_until);
CREATE TABLE IF NOT EXISTS telemetry.query_audit (
 audit_id uuid PRIMARY KEY, project_id text NOT NULL, environment text NOT NULL,
 actor_key_id text NOT NULL, request_id text NOT NULL, query_kind text NOT NULL CHECK (query_kind IN ('events','errors','event','error')),
 query_digest text NOT NULL, services_digest text NOT NULL, allowed_kinds text[] NOT NULL,
 as_of timestamptz NOT NULL, row_count integer NOT NULL CHECK (row_count >= 0),
 created_at timestamptz NOT NULL, retain_until timestamptz NOT NULL CHECK (retain_until > created_at)
);
CREATE INDEX IF NOT EXISTS audit_expiry_idx ON telemetry.query_audit (retain_until);
DO $$ DECLARE relation text; BEGIN
 FOREACH relation IN ARRAY ARRAY['ingest_receipts','telemetry_events','query_audit'] LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='telemetry' AND c.relname=relation AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
   EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',relation);
   EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',relation);
  END IF;
 END LOOP;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_collector') THEN
  CREATE POLICY receipt_collector ON telemetry.ingest_receipts TO telemetry_collector
   USING (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[])))
   WITH CHECK (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[])));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_collector') THEN
  CREATE POLICY event_collector ON telemetry.telemetry_events TO telemetry_collector
   USING (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[])))
   WITH CHECK (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[])));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_query') THEN
  CREATE POLICY receipt_query ON telemetry.ingest_receipts FOR SELECT TO telemetry_query
   USING (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))
   AND kind=ANY(COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[])));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_query') THEN
  CREATE POLICY event_query ON telemetry.telemetry_events FOR SELECT TO telemetry_query
   USING (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND service=ANY(COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))
   AND kind=ANY(COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[])));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.query_audit'::regclass AND polname='audit_query') THEN
  CREATE POLICY audit_query ON telemetry.query_audit FOR INSERT TO telemetry_query
   WITH CHECK (project_id=current_setting('telemetry.project_id',true) AND environment=current_setting('telemetry.environment',true)
   AND cardinality(allowed_kinds)>0 AND allowed_kinds<@COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_maintenance') THEN
  CREATE POLICY receipt_maintenance ON telemetry.ingest_receipts TO telemetry_owner USING (true) WITH CHECK (true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_maintenance') THEN
  CREATE POLICY event_maintenance ON telemetry.telemetry_events TO telemetry_owner USING (true) WITH CHECK (true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.query_audit'::regclass AND polname='audit_maintenance') THEN
  CREATE POLICY audit_maintenance ON telemetry.query_audit TO telemetry_owner USING (true) WITH CHECK (true);
 END IF;
END $$;
REVOKE ALL ON telemetry.schema_version, telemetry.ingest_receipts, telemetry.telemetry_events, telemetry.query_audit FROM PUBLIC;
GRANT SELECT ON telemetry.schema_version TO telemetry_collector, telemetry_query;
GRANT SELECT,INSERT ON telemetry.ingest_receipts TO telemetry_collector;
GRANT UPDATE (confirmation_nonce) ON telemetry.ingest_receipts TO telemetry_collector;
GRANT SELECT,INSERT ON telemetry.telemetry_events TO telemetry_collector;
GRANT SELECT ON telemetry.ingest_receipts, telemetry.telemetry_events TO telemetry_query;
GRANT INSERT ON telemetry.query_audit TO telemetry_query;
${traceSchema}
RESET ROLE;
GRANT telemetry_owner, telemetry_cleanup TO telemetry_maintainer;
GRANT pg_read_all_stats TO telemetry_owner;
GRANT pg_read_all_stats, pg_signal_backend TO telemetry_cleanup;
`;

export async function migrate(
  connectionString: string,
  options: MigrationOptions = {},
): Promise<void> {
  validateConnectionString(connectionString, options.requireTls, Boolean(options.requireTls));
  const client = new Client({
    connectionString,
    application_name: 'telemetry:migrate',
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    if (options.requireTls) {
      const tls = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
      if (!tls.rows[0]?.ssl) throw new Error('Verified TLS connection required');
    }
    await client.query('BEGIN');
    await client.query(
      "SET LOCAL synchronous_commit=on; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'",
    );
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('telemetry:migrate:v1',0))");
    for (const role of roles) {
      const found = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
      if (!found.rowCount)
        await client.query(
          `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
        );
      const actual = await client.query(
        'SELECT rolsuper,rolbypassrls,rolcanlogin,rolcreatedb,rolcreaterole,rolreplication FROM pg_roles WHERE rolname=$1',
        [role],
      );
      if (
        actual.rows[0].rolsuper ||
        actual.rows[0].rolbypassrls ||
        actual.rows[0].rolcanlogin ||
        actual.rows[0].rolcreatedb ||
        actual.rows[0].rolcreaterole ||
        actual.rows[0].rolreplication
      )
        throw new Error(`Unsafe role ${role}`);
    }
    await client.query(schema);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
  await maintain(connectionString, { prebuildDays: 7, requireTls: options.requireTls });
}

export async function maintain(
  connectionString: string,
  options: MaintenanceOptions = {},
): Promise<MaintenanceResult> {
  const prebuildDays = positiveInteger(options.prebuildDays ?? 7, 'prebuildDays', 366);
  if (prebuildDays < 7) throw new Error('At least seven future partitions required');
  const batchSize = positiveInteger(options.batchSize ?? 1000, 'batchSize', 10000);
  const lockTimeout = positiveInteger(options.lockTimeoutMs ?? 200, 'lockTimeoutMs', 10000);
  const deadline = Math.floor(options.deadlineAtMs ?? Date.now() + 30000);
  if (!Number.isFinite(deadline) || deadline <= Date.now())
    throw new Error('Maintenance deadline exceeded');
  const operation = { signal: new AbortController().signal, deadlineAtMs: deadline };
  const value = budget(operation);
  const connections = createConnections(
    {
      connectionString,
      profile: 'development',
      role: 'collector',
      instanceId: 'maintain',
      nodeId: 'maintenance',
      lockTimeoutMs: lockTimeout,
      requireTls: options.requireTls,
    },
    'maintenance',
  );
  const result: MaintenanceResult = {
    acquired: false,
    partitionsCreated: 0,
    partitionsDropped: 0,
    eventsDeleted: 0,
    spansDeleted: 0,
    spanReceiptsDeleted: 0,
    receiptsDeleted: 0,
    auditsDeleted: 0,
    traceAuditsDeleted: 0,
  };
  let connection: Connection | undefined;
  let begun = false;
  let commitStarted = false;
  let ended = false;
  try {
    connection = await connections.acquire(value);
    const client = {
      query: (text: string, values?: unknown[]) =>
        connections.query(connection!, text, values, value),
    };
    async function runPhase(
      work: (now: string, day: Date) => Promise<boolean | void>,
    ): Promise<boolean> {
      begun = false;
      commitStarted = false;
      ended = false;
      await client.query('BEGIN');
      begun = true;
      await client.query('SET LOCAL synchronous_commit=on; SET LOCAL client_min_messages=warning');
      await client.query(
        "SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true)",
        [String(lockTimeout), String(remaining(value))],
      );
      const lock = await client.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('telemetry:maintain:v1',0)) AS acquired",
      );
      if (!lock.rows[0].acquired) {
        await client.query('ROLLBACK');
        ended = true;
        return false;
      }
      result.acquired = true;
      const nowRow = await client.query('SELECT clock_timestamp() AS now');
      const now = new Date(nowRow.rows[0].now).toISOString();
      const day = new Date(now);
      day.setUTCHours(0, 0, 0, 0);
      const mutated = await work(now, day);
      if (mutated === false) {
        await client.query('ROLLBACK');
        ended = true;
        return true;
      }
      const safe = await client.query(
        "SELECT current_setting('synchronous_commit') AS sync,current_setting('client_min_messages') AS messages",
      );
      if (safe.rows[0].sync !== 'on' || safe.rows[0].messages !== 'warning')
        throw new StoreError('storage_unavailable');
      if (remaining(value) <= connections.settings.responseReserveMs)
        throw new StoreError('storage_unavailable');
      commitStarted = true;
      await connections.commit(connection!, value);
      ended = true;
      return true;
    }
    const candidatesToDrop: string[] = [];
    let phase1Acquired = false;
    for (const [prefix, parent] of [
      ['events', 'telemetry_events'],
      ['spans', 'trace_spans'],
    ]) {
      const acquired = await runPhase(async (_now, day) => {
        let created = 0;
        for (let offset = -1; offset <= prebuildDays; offset++) {
          if (Date.now() >= deadline) throw new Error('Maintenance deadline exceeded');
          const start = new Date(day.getTime() + offset * 86400000);
          const end = new Date(start.getTime() + 86400000);
          const name = `${prefix}_${start.toISOString().slice(0, 10).replaceAll('-', '')}`;
          const exists = await client.query(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='telemetry' AND c.relname=$1",
            [name],
          );
          if (!exists.rowCount) {
            await client.query(
              `CREATE TABLE telemetry.${name} (LIKE telemetry.${parent} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
            );
            await client.query(
              `ALTER TABLE telemetry.${name} ENABLE ROW LEVEL SECURITY; ALTER TABLE telemetry.${name} FORCE ROW LEVEL SECURITY; CREATE POLICY maintenance ON telemetry.${name} TO telemetry_owner USING (true) WITH CHECK (true); REVOKE ALL ON telemetry.${name} FROM PUBLIC`,
            );
            await client.query(
              `ALTER TABLE telemetry.${parent} ATTACH PARTITION telemetry.${name} FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
            );
            created++;
          }
        }
        result.partitionsCreated += created;
        return created > 0;
      });
      if (!acquired) return result;
      phase1Acquired = true;
    }
    if (!phase1Acquired) return result;
    const scanned = await runPhase(async (now, day) => {
      for (const parent of ['telemetry_events', 'trace_spans']) {
        const parts = await client.query(
          'SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid WHERE i.inhparent=$1::regclass',
          [`telemetry.${parent}`],
        );
        for (const part of parts.rows) {
          if (!/^(?:events|spans)_[0-9]{8}$/.test(part.relname))
            throw new Error('Unexpected partition name');
          if (Date.now() >= deadline) throw new Error('Maintenance deadline exceeded');
          const stamp = String(part.relname).split('_')[1];
          const partitionDate = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
          if (new Date(`${partitionDate}T00:00:00Z`).getTime() < day.getTime() - 86400000) {
            const empty = await client.query(
              `SELECT NOT EXISTS (SELECT 1 FROM telemetry.${part.relname} WHERE retain_until>$1 LIMIT 1) AS expired`,
              [now],
            );
            if (empty.rows[0].expired) candidatesToDrop.push(String(part.relname));
          }
        }
      }
      return false;
    });
    if (!scanned) return result;
    let dropLockError: unknown;
    for (const partName of candidatesToDrop) {
      if (Date.now() >= deadline) throw new Error('Maintenance deadline exceeded');
      let dropped = false;
      try {
        const acquired = await runPhase(async (now) => {
          const exists = await client.query(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='telemetry' AND c.relname=$1",
            [partName],
          );
          if (!exists.rowCount) return false;
          const empty = await client.query(
            `SELECT NOT EXISTS (SELECT 1 FROM telemetry.${partName} WHERE retain_until>$1 LIMIT 1) AS expired`,
            [now],
          );
          if (!empty.rows[0].expired) return false;
          await client.query(`DROP TABLE IF EXISTS telemetry.${partName}`);
          dropped = true;
          return true;
        });
        if (!acquired) return result;
        if (dropped) result.partitionsDropped++;
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : '';
        if (code === '55P03' && !commitStarted && !connection.broken) {
          await connections.query(connection, 'ROLLBACK', undefined, value);
          ended = true;
          dropLockError ??= error;
          continue;
        }
        throw error;
      }
    }
    let deletedInPass = 1;
    while (deletedInPass > 0) {
      if (Date.now() >= deadline) break;
      deletedInPass = 0;
      const acquired = await runPhase(async (now) => {
        const removedSpans = await client.query(
          'WITH doomed AS (SELECT tableoid,ctid FROM telemetry.trace_spans WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.trace_spans s USING doomed d WHERE s.tableoid=d.tableoid AND s.ctid=d.ctid',
          [now, batchSize],
        );
        const spansCount = removedSpans.rowCount ?? 0;
        result.spansDeleted += spansCount;
        const removedReceipts = await client.query(
          'WITH doomed AS (SELECT r.ctid FROM telemetry.span_receipts r WHERE tombstone_until<=$1 AND NOT EXISTS (SELECT 1 FROM telemetry.trace_spans s WHERE s.project_id=r.project_id AND s.environment=r.environment AND s.received_at=r.first_received_at AND s.trace_id=r.trace_id AND s.span_id=r.span_id) LIMIT $2) DELETE FROM telemetry.span_receipts r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const spanReceiptsCount = removedReceipts.rowCount ?? 0;
        result.spanReceiptsDeleted += spanReceiptsCount;
        const events = await client.query(
          'WITH doomed AS (SELECT tableoid,ctid FROM telemetry.telemetry_events WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.telemetry_events e USING doomed d WHERE e.tableoid=d.tableoid AND e.ctid=d.ctid',
          [now, batchSize],
        );
        const eventsCount = events.rowCount ?? 0;
        result.eventsDeleted += eventsCount;
        const receipts = await client.query(
          'WITH doomed AS (SELECT r.ctid FROM telemetry.ingest_receipts r WHERE tombstone_until<=$1 AND NOT EXISTS (SELECT 1 FROM telemetry.telemetry_events e WHERE e.project_id=r.project_id AND e.environment=r.environment AND e.service=r.service AND e.source=r.source AND e.received_at=r.first_received_at AND e.event_id=r.event_id) LIMIT $2) DELETE FROM telemetry.ingest_receipts r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const receiptsCount = receipts.rowCount ?? 0;
        result.receiptsDeleted += receiptsCount;
        const traceAudits = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.trace_query_audit WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.trace_query_audit a USING doomed d WHERE a.ctid=d.ctid',
          [now, batchSize],
        );
        const traceAuditsCount = traceAudits.rowCount ?? 0;
        result.traceAuditsDeleted += traceAuditsCount;
        const audits = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.query_audit WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.query_audit a USING doomed d WHERE a.ctid=d.ctid',
          [now, batchSize],
        );
        const auditsCount = audits.rowCount ?? 0;
        result.auditsDeleted += auditsCount;
        deletedInPass =
          spansCount +
          spanReceiptsCount +
          eventsCount +
          receiptsCount +
          traceAuditsCount +
          auditsCount;
        return deletedInPass > 0;
      });
      if (!acquired) break;
      if (Date.now() + 1500 >= deadline) break;
    }
    if (dropLockError) throw dropLockError;
    return result;
  } catch (error) {
    if (!connection && error instanceof StoreError && error.code === 'overloaded') return result;
    if (connection && begun && !commitStarted && !connection.broken) {
      try {
        await connections.query(connection, 'ROLLBACK', undefined, value);
        ended = true;
      } catch {
        connections.discard(connection);
      }
    }
    throw error;
  } finally {
    if (connection) {
      if (begun && !ended) connections.discard(connection);
      connections.release(connection);
    }
    await connections.close(operation);
  }
}
