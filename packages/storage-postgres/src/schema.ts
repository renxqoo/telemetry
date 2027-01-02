import { businessTrafficSql } from './traffic.js';
import { identityJoinSql, storedIdentityEpochSql } from './product-analytics.js';
import { replaySchema, replayCleanupBatch } from './replay-schema.js';
import { accountSchema, accountMaintenance, accountViews } from './accounts-schema.js';
import { Client } from 'pg';
import { tierPlan, movePartition, validateTiers } from './tiers.js';
import { consoleSchema } from './console-schema.js';
import { jobsSchema } from './jobs-schema.js';
import { traceSchema } from './trace-schema.js';
import { metricsSchema } from './metrics-schema.js';
import { identityEpochSql, productSchema } from './product-schema.js';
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
  'telemetry_sql_reader',
  'telemetry_worker',
  'telemetry_maintainer',
  'telemetry_cleanup',
];

const schema = `
CREATE SCHEMA IF NOT EXISTS telemetry AUTHORIZATION telemetry_owner;
REVOKE ALL ON SCHEMA telemetry FROM PUBLIC;
GRANT USAGE ON SCHEMA telemetry TO telemetry_collector, telemetry_query, telemetry_sql_reader, telemetry_maintainer;
SET LOCAL ROLE telemetry_owner;
CREATE OR REPLACE FUNCTION telemetry.sync_replica_available() RETURNS boolean
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum'))
 $$;
REVOKE ALL ON FUNCTION telemetry.sync_replica_available() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.sync_replica_available() TO telemetry_collector,telemetry_query;
CREATE OR REPLACE FUNCTION telemetry.assert_safe_session(p_require_ha boolean) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_sync text;
 v_msg text;
 v_fsync text;
 v_fpw text;
 v_standbys text;
 v_recovery boolean;
 v_sync_avail boolean;
BEGIN
 SELECT current_setting('synchronous_commit'),current_setting('client_min_messages'),pg_is_in_recovery()
 INTO v_sync,v_msg,v_recovery;
 IF v_recovery THEN RAISE EXCEPTION 'storage_in_recovery'; END IF;
 IF v_msg <> 'warning' OR v_sync <> 'on' THEN RAISE EXCEPTION 'storage_unsafe_session'; END IF;
 IF p_require_ha THEN
  SELECT current_setting('fsync'),current_setting('full_page_writes'),
         current_setting('synchronous_standby_names'),telemetry.sync_replica_available()
  INTO v_fsync,v_fpw,v_standbys,v_sync_avail;
  IF v_fsync <> 'on' OR v_fpw <> 'on' OR v_standbys = '' OR NOT v_sync_avail THEN
   RAISE EXCEPTION 'storage_unavailable';
  END IF;
 END IF;
END $$;
REVOKE ALL ON FUNCTION telemetry.assert_safe_session(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.assert_safe_session(boolean) TO telemetry_collector,telemetry_query;
CREATE TABLE IF NOT EXISTS telemetry.schema_version (version integer PRIMARY KEY CHECK (version = 2));
INSERT INTO telemetry.schema_version VALUES (2) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS telemetry.ingest_receipts (
 project_id text NOT NULL, environment text NOT NULL, service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')), event_id text NOT NULL,
 kind text NOT NULL, payload_digest text NOT NULL,
 first_received_at timestamptz NOT NULL, retain_until timestamptz NOT NULL, tombstone_until timestamptz NOT NULL,
 first_operation_id uuid NOT NULL, confirmation_nonce uuid NOT NULL, policy_version text NOT NULL,
 PRIMARY KEY (project_id,environment,service,source,event_id),
 CHECK (retain_until > first_received_at AND tombstone_until > retain_until)
);
ALTER TABLE telemetry.ingest_receipts ADD COLUMN IF NOT EXISTS credential_ref text;
CREATE INDEX IF NOT EXISTS ingest_receipts_activity ON telemetry.ingest_receipts(project_id,environment,first_received_at DESC) WHERE credential_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS telemetry.telemetry_events (
 project_id text NOT NULL, environment text NOT NULL, service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')), received_at timestamptz NOT NULL, event_id text NOT NULL,
 kind text NOT NULL, occurred_at timestamptz NOT NULL,
 release text NOT NULL, build_id text NOT NULL, name text NOT NULL, properties jsonb NOT NULL,
 context jsonb, error jsonb, fingerprint text, truncated boolean, sample_rate double precision,
 policy_version text NOT NULL, retain_until timestamptz NOT NULL,
 ctx_request_id text GENERATED ALWAYS AS (context->>'request_id') STORED,
 ctx_trace_id text GENERATED ALWAYS AS (context->>'trace_id') STORED,
 ctx_user_id text GENERATED ALWAYS AS (context->>'user_id') STORED,
 ctx_device_id text GENERATED ALWAYS AS (context->>'device_id') STORED,
 ctx_session_id text GENERATED ALWAYS AS (context->>'session_id') STORED,
 ctx_country text GENERATED ALWAYS AS (context->>'country') STORED,
 PRIMARY KEY (project_id,environment,received_at,service,source,event_id),
 CHECK (retain_until > received_at)
) PARTITION BY RANGE (received_at);
ALTER TABLE telemetry.telemetry_events
 ADD COLUMN IF NOT EXISTS ctx_request_id text GENERATED ALWAYS AS (context->>'request_id') STORED,
 ADD COLUMN IF NOT EXISTS ctx_trace_id text GENERATED ALWAYS AS (context->>'trace_id') STORED,
 ADD COLUMN IF NOT EXISTS ctx_user_id text GENERATED ALWAYS AS (context->>'user_id') STORED,
 ADD COLUMN IF NOT EXISTS ctx_device_id text GENERATED ALWAYS AS (context->>'device_id') STORED,
 ADD COLUMN IF NOT EXISTS ctx_session_id text GENERATED ALWAYS AS (context->>'session_id') STORED,
 ADD COLUMN IF NOT EXISTS ctx_country text GENERATED ALWAYS AS (context->>'country') STORED,
 ADD COLUMN IF NOT EXISTS level text,
 ADD COLUMN IF NOT EXISTS identity_epoch bigint;
DO $$ DECLARE idx_name text; idx_def text; constraint_name text; BEGIN
 FOR constraint_name IN
  SELECT conname FROM pg_constraint
  WHERE conrelid='telemetry.telemetry_events'::regclass AND contype='f'
 LOOP
  EXECUTE format('ALTER TABLE telemetry.telemetry_events DROP CONSTRAINT IF EXISTS %I', constraint_name);
 END LOOP;
 FOR constraint_name IN
  SELECT c.conname FROM pg_constraint c JOIN pg_index i ON i.indexrelid=c.conindid
  WHERE c.conrelid='telemetry.ingest_receipts'::regclass AND c.contype='u'
   AND i.indnatts=i.indnkeyatts
   AND ARRAY(
    SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(attnum,pos)
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
    ORDER BY k.pos
   )=ARRAY['project_id','environment','service','source','event_id','kind']::name[]
 LOOP
  EXECUTE format('ALTER TABLE telemetry.ingest_receipts DROP CONSTRAINT %I', constraint_name);
 END LOOP;
 FOREACH idx_name IN ARRAY ARRAY[
  'telemetry_request_idx','telemetry_trace_idx','telemetry_user_idx',
  'telemetry_device_idx','telemetry_session_idx','telemetry_country_idx'
 ] LOOP
  SELECT pg_get_indexdef(c.oid) INTO idx_def
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='telemetry' AND c.relname=idx_name AND c.relkind IN ('i','I');
  IF idx_def IS NOT NULL AND position('ctx_' in idx_def) = 0 THEN
   EXECUTE format('DROP INDEX IF EXISTS telemetry.%I', idx_name);
  END IF;
 END LOOP;
END $$;
CREATE INDEX IF NOT EXISTS telemetry_early_occurrence_idx ON telemetry.telemetry_events
 (project_id,environment,service,source,occurred_at) WHERE occurred_at>received_at;
CREATE INDEX IF NOT EXISTS telemetry_name_idx ON telemetry.telemetry_events
 (project_id,environment,name,received_at DESC);
CREATE INDEX IF NOT EXISTS telemetry_request_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_request_id,received_at DESC) WHERE ctx_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_trace_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_trace_id,received_at DESC) WHERE ctx_trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_user_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_user_id,received_at DESC) WHERE ctx_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_device_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_device_id,received_at DESC) WHERE ctx_device_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_session_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_session_id,received_at DESC) WHERE ctx_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_country_idx ON telemetry.telemetry_events
 (project_id,environment,ctx_country,received_at DESC) WHERE ctx_country IS NOT NULL;
CREATE INDEX IF NOT EXISTS telemetry_release_idx ON telemetry.telemetry_events
 (project_id,environment,service,release,received_at DESC);
CREATE INDEX IF NOT EXISTS telemetry_fingerprint_idx ON telemetry.telemetry_events
 (project_id,environment,fingerprint,received_at DESC) WHERE kind='error';
CREATE INDEX IF NOT EXISTS telemetry_errors_page_idx ON telemetry.telemetry_events
 (project_id,environment,received_at DESC,service DESC,source DESC,event_id DESC) WHERE kind='error';
CREATE INDEX IF NOT EXISTS telemetry_logs_page_idx ON telemetry.telemetry_events
 (project_id,environment,received_at DESC,service DESC,source DESC,event_id DESC) WHERE kind='log';
CREATE INDEX IF NOT EXISTS telemetry_logs_level_idx ON telemetry.telemetry_events
 (project_id,environment,level,received_at DESC,service DESC,source DESC,event_id DESC) WHERE kind='log';
CREATE INDEX IF NOT EXISTS telemetry_retain_idx ON telemetry.telemetry_events USING brin (retain_until);
CREATE INDEX IF NOT EXISTS receipts_expiry_idx ON telemetry.ingest_receipts USING brin (tombstone_until);
CREATE TABLE IF NOT EXISTS telemetry.query_audit (
 audit_id uuid PRIMARY KEY, project_id text NOT NULL, environment text NOT NULL,
 actor_key_id text NOT NULL, request_id text NOT NULL, query_kind text NOT NULL,
 query_digest text NOT NULL, services_digest text NOT NULL, allowed_kinds text[] NOT NULL,
 as_of timestamptz NOT NULL, row_count integer NOT NULL CHECK (row_count >= 0),
 created_at timestamptz NOT NULL, retain_until timestamptz NOT NULL CHECK (retain_until > created_at)
);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.ingest_receipts'::regclass AND conname='ingest_receipts_signal_check') THEN
  ALTER TABLE telemetry.ingest_receipts
   DROP CONSTRAINT IF EXISTS ingest_receipts_kind_check,
   ADD CONSTRAINT ingest_receipts_signal_check CHECK (kind IN ('event','error','log'));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.telemetry_events'::regclass AND conname='telemetry_events_signal_check') THEN
  ALTER TABLE telemetry.telemetry_events
   DROP CONSTRAINT IF EXISTS telemetry_events_kind_check,
   ADD CONSTRAINT telemetry_events_signal_check CHECK (
    (kind IN ('event','error') AND level IS NULL) OR
    (kind='log' AND level IS NOT NULL AND level IN ('TRACE','DEBUG','INFO','WARN','ERROR','FATAL')
     AND error IS NULL AND fingerprint IS NULL));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.query_audit'::regclass AND conname='query_audit_signal_check' AND pg_get_constraintdef(oid) LIKE '%activity%') THEN
  ALTER TABLE telemetry.query_audit
   DROP CONSTRAINT IF EXISTS query_audit_query_kind_check,
   DROP CONSTRAINT IF EXISTS query_audit_signal_check,
   ADD CONSTRAINT query_audit_signal_check CHECK (
    (query_kind IN ('events','errors','event','error') AND NOT allowed_kinds && ARRAY['log','replay']) OR
    (query_kind IN ('replay_list','replay','replay_delete') AND allowed_kinds=ARRAY['replay']) OR
    (query_kind='activity' AND allowed_kinds<@ARRAY['event','error','log','span','replay']) OR
    (query_kind IN ('logs','log') AND allowed_kinds=ARRAY['log']));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS audit_expiry_idx ON telemetry.query_audit USING brin (retain_until);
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
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY receipt_collector ON telemetry.ingest_receipts
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_collector') THEN
  CREATE POLICY event_collector ON telemetry.telemetry_events TO telemetry_collector
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY event_collector ON telemetry.telemetry_events
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_query') THEN
  CREATE POLICY receipt_query ON telemetry.ingest_receipts FOR SELECT TO telemetry_query
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY receipt_query ON telemetry.ingest_receipts
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_query') THEN
  CREATE POLICY event_query ON telemetry.telemetry_events FOR SELECT TO telemetry_query
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY event_query ON telemetry.telemetry_events
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_sql_reader') THEN
  CREATE POLICY event_sql_reader ON telemetry.telemetry_events FOR SELECT TO telemetry_sql_reader
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind <> 'log' AND retain_until > statement_timestamp());
 ELSE
  ALTER POLICY event_sql_reader ON telemetry.telemetry_events
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind <> 'log' AND retain_until > statement_timestamp());
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.query_audit'::regclass AND polname='audit_query') THEN
  CREATE POLICY audit_query ON telemetry.query_audit FOR INSERT TO telemetry_query
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND cardinality(allowed_kinds)>0 AND allowed_kinds<@(SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[])));
 ELSE
  ALTER POLICY audit_query ON telemetry.query_audit
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND cardinality(allowed_kinds)>0 AND allowed_kinds<@(SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[])));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.ingest_receipts'::regclass AND polname='receipt_maintenance') THEN
  CREATE POLICY receipt_maintenance ON telemetry.ingest_receipts TO telemetry_owner USING (true) WITH CHECK (true);
 ELSE
  ALTER POLICY receipt_maintenance ON telemetry.ingest_receipts USING (true) WITH CHECK (true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.telemetry_events'::regclass AND polname='event_maintenance') THEN
  CREATE POLICY event_maintenance ON telemetry.telemetry_events TO telemetry_owner USING (true) WITH CHECK (true);
 ELSE
  ALTER POLICY event_maintenance ON telemetry.telemetry_events USING (true) WITH CHECK (true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.query_audit'::regclass AND polname='audit_maintenance') THEN
  CREATE POLICY audit_maintenance ON telemetry.query_audit TO telemetry_owner USING (true) WITH CHECK (true);
 ELSE
  ALTER POLICY audit_maintenance ON telemetry.query_audit USING (true) WITH CHECK (true);
 END IF;
END $$;
DROP FUNCTION IF EXISTS telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean);
DROP FUNCTION IF EXISTS telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean,text[]);
CREATE OR REPLACE FUNCTION telemetry.append_events_tx(
 p_project_id text,
 p_environment text,
 p_service text,
 p_source text,
 p_release text,
 p_build_id text,
 p_policy_version text,
 p_retention_days integer,
 p_receipt_days integer,
 p_operation_id uuid,
 p_nonce uuid,
 p_ids text[],
 p_kinds text[],
 p_digests text[],
 p_occurred_ats timestamptz[],
 p_names text[],
 p_properties jsonb[],
 p_contexts jsonb[],
 p_errors jsonb[],
 p_fingerprints text[],
 p_truncateds boolean[],
 p_sample_rates double precision[],
 p_require_ha boolean,
 p_levels text[],
 p_credential_ref text
) RETURNS TABLE(fast boolean, received_at timestamptz, retain_until timestamptz)
 LANGUAGE plpgsql SECURITY INVOKER ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_now timestamptz;
 v_retain timestamptz;
 v_tombstone timestamptz;
 v_total integer;
 v_ins integer;
 v_ev integer;
 v_epochs jsonb;
 v_sync text;
 v_msg text;
 v_fsync text;
 v_fpw text;
 v_standbys text;
 v_recovery boolean;
 v_sync_avail boolean;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project_id,true),
         set_config('telemetry.environment',p_environment,true),
         set_config('telemetry.services',ARRAY[p_service]::text,true),
         set_config('telemetry.kinds','{"event","error","log"}',true);
 IF 'log'=ANY(p_kinds) AND NOT 'log'=ALL(p_kinds) THEN
  RAISE EXCEPTION 'storage_integrity_error';
 END IF;
 v_total := COALESCE(array_length(p_ids,1),0);
 v_now := date_trunc('milliseconds',clock_timestamp());
 v_retain := v_now + (p_retention_days * interval '24 hours');
 v_tombstone := v_now + ((p_retention_days + p_receipt_days) * interval '24 hours');
 WITH ins AS (
  INSERT INTO telemetry.ingest_receipts
   (project_id,environment,service,source,event_id,kind,payload_digest,first_received_at,retain_until,tombstone_until,first_operation_id,confirmation_nonce,policy_version,credential_ref)
  SELECT p_project_id,p_environment,p_service,p_source,u.id,u.kind,u.digest,v_now,v_retain,v_tombstone,p_operation_id,p_nonce,p_policy_version,p_credential_ref
  FROM unnest(p_ids,p_kinds,p_digests) AS u(id,kind,digest)
  ON CONFLICT DO NOTHING
  RETURNING 1
 ) SELECT count(*) INTO v_ins FROM ins;
 IF v_ins = v_total THEN
  IF p_kinds[1] <> 'log' THEN
   v_epochs := telemetry.record_event_aggregates(
    p_project_id,p_environment,p_service,p_source,p_release,v_now,v_retain,
    p_ids,p_kinds,p_names,p_contexts,p_errors,p_fingerprints
   );
  END IF;
  INSERT INTO telemetry.telemetry_events
   (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,error,fingerprint,truncated,sample_rate,policy_version,retain_until,level,identity_epoch)
  SELECT p_project_id,p_environment,p_service,p_source,v_now,u.id,u.kind,u.occurred_at,
         p_release,p_build_id,u.name,u.properties,u.context,u.error,u.fingerprint,u.truncated,u.sample_rate,
         p_policy_version,v_retain,u.level,${identityEpochSql('v_epochs', 'u.kind', 'p_project_id', 'p_environment')}
  FROM unnest(p_ids,p_kinds,p_occurred_ats,p_names,p_properties,p_contexts,p_errors,p_fingerprints,p_truncateds,p_sample_rates,p_levels)
    AS u(id,kind,occurred_at,name,properties,context,error,fingerprint,truncated,sample_rate,level);
  GET DIAGNOSTICS v_ev = ROW_COUNT;
  IF v_ev <> v_total THEN RAISE EXCEPTION 'storage_integrity_error'; END IF;
  PERFORM telemetry.assert_safe_session(p_require_ha);
  RETURN QUERY SELECT true,v_now,v_retain;
  RETURN;
 END IF;
 RETURN QUERY SELECT false,v_now,v_retain;
END $$;
REVOKE ALL ON FUNCTION telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean,text[],text) TO telemetry_collector;
DROP FUNCTION IF EXISTS telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text,text,timestamptz,text[],text[]);
CREATE OR REPLACE FUNCTION telemetry.find_events_tx(
 p_project_id text,
 p_environment text,
 p_allowed_services text[],
 p_allowed_kinds text[],
 p_from timestamptz,
 p_to timestamptz,
 p_limit integer,
 p_service text,
 p_source text,
 p_name text,
 p_release text,
 p_request_id_filter text,
 p_trace_id text,
 p_span_id text,
 p_user_id text,
 p_code text,
 p_fingerprint text,
 p_after_received_at timestamptz,
 p_after_service text,
 p_after_source text,
 p_after_id text,
 p_actor_key_id text,
 p_audit_request_id text,
 p_query_kind text,
 p_query_digest text,
 p_services_digest text,
 p_audit_days integer,
 p_require_ha boolean,
 p_device_id text,
 p_platform text,
 p_device_type text,
 p_os text,
 p_browser text,
 p_session_id text,
 p_country text,
 p_region text,
 p_city text,
 p_level text,
 p_report_from timestamptz,
 p_report_accounts text[],
 p_report_devices text[],
 p_report_evidence jsonb
) RETURNS TABLE(
 items_json text,
 row_count integer,
 has_more boolean,
 last_received_at timestamptz,
 last_service text,
 last_source text,
 last_id text
) LANGUAGE plpgsql SECURITY INVOKER ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_as_of timestamptz;
 v_where text;
 v_sql text;
 v_source text := 'telemetry.telemetry_events';
 v_items_json text;
 v_count integer := 0;
 v_has_more boolean := false;
 v_lr timestamptz;
 v_ls text;
 v_lsrc text;
 v_lid text;
 v_now timestamptz;
 v_sync text;
 v_msg text;
 v_fsync text;
 v_fpw text;
 v_standbys text;
 v_recovery boolean;
 v_sync_avail boolean;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project_id,true),
         set_config('telemetry.environment',p_environment,true),
         set_config('telemetry.services',p_allowed_services::text,true),
         set_config('telemetry.kinds',p_allowed_kinds::text,true);
 v_as_of := clock_timestamp();
 IF p_report_from IS NULL AND p_query_kind <> 'logs' AND p_service IS NULL AND p_source IS NULL AND p_name IS NULL AND p_release IS NULL
  AND p_request_id_filter IS NULL AND p_trace_id IS NULL AND p_span_id IS NULL
  AND p_user_id IS NULL AND p_code IS NULL AND p_fingerprint IS NULL
  AND p_device_id IS NULL AND p_platform IS NULL AND p_device_type IS NULL
  AND p_os IS NULL AND p_browser IS NULL AND p_session_id IS NULL
  AND p_country IS NULL AND p_region IS NULL AND p_city IS NULL THEN
  IF p_query_kind = 'errors' AND p_after_received_at IS NULL THEN
   WITH raw AS (
    SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
    FROM telemetry.telemetry_events
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services) AND kind='error'
      AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
    ORDER BY received_at DESC,service DESC,source DESC,event_id DESC LIMIT p_limit + 1
   ), numbered AS (SELECT *,row_number() OVER () AS rn FROM raw)
   SELECT '[' || COALESCE(string_agg(
    left(json_build_object(
     'project_id',project_id,'environment',environment,'service',service,'source',source,'id',event_id,
     'occurred_at',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'kind',kind,'name',name,'properties',properties,'release',release,'build_id',build_id,
     'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'policy_version',policy_version,
     'clock_skew_ms',round(EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000)::bigint
    )::text,-1)
    || CASE WHEN context IS NOT NULL THEN ',"context":' || context::text ELSE '' END
    || CASE WHEN error IS NOT NULL THEN ',"error":' || error::text ELSE '' END
    || CASE WHEN fingerprint IS NOT NULL THEN ',"fingerprint":' || to_json(fingerprint)::text ELSE '' END
    || CASE WHEN truncated IS NOT NULL THEN ',"truncated":' || CASE WHEN truncated THEN 'true' ELSE 'false' END ELSE '' END
    || CASE WHEN sample_rate IS NOT NULL THEN ',"sample_rate":' || to_json(sample_rate)::text ELSE '' END
    || '}',',' ORDER BY rn) FILTER (WHERE rn <= p_limit),'') || ']',
    (count(*) FILTER (WHERE rn <= p_limit))::integer,
    (count(*) > p_limit),
    max(received_at) FILTER (WHERE rn = p_limit),
    max(service) FILTER (WHERE rn = p_limit),
    max(source) FILTER (WHERE rn = p_limit),
    max(event_id) FILTER (WHERE rn = p_limit)
   INTO v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid FROM numbered;
  ELSIF p_query_kind <> 'errors' AND p_after_received_at IS NULL THEN
   WITH raw AS (
    SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
    FROM telemetry.telemetry_events
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services) AND kind=ANY(p_allowed_kinds)
      AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
    ORDER BY received_at DESC,service DESC,source DESC,event_id DESC LIMIT p_limit + 1
   ), numbered AS (SELECT *,row_number() OVER () AS rn FROM raw)
   SELECT '[' || COALESCE(string_agg(
    left(json_build_object(
     'project_id',project_id,'environment',environment,'service',service,'source',source,'id',event_id,
     'occurred_at',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'kind',kind,'name',name,'properties',properties,'release',release,'build_id',build_id,
     'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'policy_version',policy_version,
     'clock_skew_ms',round(EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000)::bigint
    )::text,-1)
    || CASE WHEN context IS NOT NULL THEN ',"context":' || context::text ELSE '' END
    || CASE WHEN error IS NOT NULL THEN ',"error":' || error::text ELSE '' END
    || CASE WHEN fingerprint IS NOT NULL THEN ',"fingerprint":' || to_json(fingerprint)::text ELSE '' END
    || CASE WHEN truncated IS NOT NULL THEN ',"truncated":' || CASE WHEN truncated THEN 'true' ELSE 'false' END ELSE '' END
    || CASE WHEN sample_rate IS NOT NULL THEN ',"sample_rate":' || to_json(sample_rate)::text ELSE '' END
    || '}',',' ORDER BY rn) FILTER (WHERE rn <= p_limit),'') || ']',
    (count(*) FILTER (WHERE rn <= p_limit))::integer,
    (count(*) > p_limit),
    max(received_at) FILTER (WHERE rn = p_limit),
    max(service) FILTER (WHERE rn = p_limit),
    max(source) FILTER (WHERE rn = p_limit),
    max(event_id) FILTER (WHERE rn = p_limit)
   INTO v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid FROM numbered;
  ELSIF p_query_kind <> 'errors' AND p_after_received_at IS NOT NULL THEN
   WITH raw AS (
    SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
    FROM telemetry.telemetry_events
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services) AND kind=ANY(p_allowed_kinds)
      AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
      AND (received_at,service,source,event_id)<(p_after_received_at,p_after_service,p_after_source,p_after_id)
    ORDER BY received_at DESC,service DESC,source DESC,event_id DESC LIMIT p_limit + 1
   ), numbered AS (SELECT *,row_number() OVER () AS rn FROM raw)
   SELECT '[' || COALESCE(string_agg(
    left(json_build_object(
     'project_id',project_id,'environment',environment,'service',service,'source',source,'id',event_id,
     'occurred_at',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'kind',kind,'name',name,'properties',properties,'release',release,'build_id',build_id,
     'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'policy_version',policy_version,
     'clock_skew_ms',round(EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000)::bigint
    )::text,-1)
    || CASE WHEN context IS NOT NULL THEN ',"context":' || context::text ELSE '' END
    || CASE WHEN error IS NOT NULL THEN ',"error":' || error::text ELSE '' END
    || CASE WHEN fingerprint IS NOT NULL THEN ',"fingerprint":' || to_json(fingerprint)::text ELSE '' END
    || CASE WHEN truncated IS NOT NULL THEN ',"truncated":' || CASE WHEN truncated THEN 'true' ELSE 'false' END ELSE '' END
    || CASE WHEN sample_rate IS NOT NULL THEN ',"sample_rate":' || to_json(sample_rate)::text ELSE '' END
    || '}',',' ORDER BY rn) FILTER (WHERE rn <= p_limit),'') || ']',
    (count(*) FILTER (WHERE rn <= p_limit))::integer,
    (count(*) > p_limit),
    max(received_at) FILTER (WHERE rn = p_limit),
    max(service) FILTER (WHERE rn = p_limit),
    max(source) FILTER (WHERE rn = p_limit),
    max(event_id) FILTER (WHERE rn = p_limit)
   INTO v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid FROM numbered;
  ELSE
   WITH raw AS (
    SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
    FROM telemetry.telemetry_events
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services) AND kind='error'
      AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
      AND (received_at,service,source,event_id)<(p_after_received_at,p_after_service,p_after_source,p_after_id)
    ORDER BY received_at DESC,service DESC,source DESC,event_id DESC LIMIT p_limit + 1
   ), numbered AS (SELECT *,row_number() OVER () AS rn FROM raw)
   SELECT '[' || COALESCE(string_agg(
    left(json_build_object(
     'project_id',project_id,'environment',environment,'service',service,'source',source,'id',event_id,
     'occurred_at',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'kind',kind,'name',name,'properties',properties,'release',release,'build_id',build_id,
     'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'policy_version',policy_version,
     'clock_skew_ms',round(EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000)::bigint
    )::text,-1)
    || CASE WHEN context IS NOT NULL THEN ',"context":' || context::text ELSE '' END
    || CASE WHEN error IS NOT NULL THEN ',"error":' || error::text ELSE '' END
    || CASE WHEN fingerprint IS NOT NULL THEN ',"fingerprint":' || to_json(fingerprint)::text ELSE '' END
    || CASE WHEN truncated IS NOT NULL THEN ',"truncated":' || CASE WHEN truncated THEN 'true' ELSE 'false' END ELSE '' END
    || CASE WHEN sample_rate IS NOT NULL THEN ',"sample_rate":' || to_json(sample_rate)::text ELSE '' END
    || '}',',' ORDER BY rn) FILTER (WHERE rn <= p_limit),'') || ']',
    (count(*) FILTER (WHERE rn <= p_limit))::integer,
    (count(*) > p_limit),
    max(received_at) FILTER (WHERE rn = p_limit),
    max(service) FILTER (WHERE rn = p_limit),
    max(source) FILTER (WHERE rn = p_limit),
    max(event_id) FILTER (WHERE rn = p_limit)
   INTO v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid FROM numbered;
  END IF;
 ELSE
  v_where := 'project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND kind=ANY($4::text[]) AND received_at<$6::timestamptz AND retain_until>$7::timestamptz';
  IF p_report_from IS NULL THEN
   v_where := v_where || ' AND received_at>=$5::timestamptz';
  ELSIF p_report_accounts IS NULL THEN
   v_where := v_where || ' AND (received_at>=$5::timestamptz OR occurred_at>=$34::timestamptz)';
  ELSE
   IF cardinality(p_report_accounts)>0 THEN
    v_source := $src$(SELECT e.*, ${businessTrafficSql('$35', '$36')} AS included FROM telemetry.telemetry_events e ${identityJoinSql}) candidates$src$;
   ELSE
    v_source := $src$(SELECT e.*, ${businessTrafficSql(undefined, '$36')} AS included FROM telemetry.telemetry_events e) candidates$src$;
   END IF;
   v_where := v_where || ' AND received_at<$5::timestamptz AND occurred_at<$34::timestamptz AND (NOT included OR ($37 -> ''events'' -> service) ? event_id OR EXISTS (
      SELECT 1 FROM jsonb_each($37 -> ''fields'' -> name) AS pair(field, wanted)
      WHERE pair.wanted ? (CASE WHEN pair.field=''context.user_id'' THEN ctx_user_id ELSE properties->>pair.field END)
    ))';
  END IF;
  IF p_query_kind = 'errors' THEN v_where := v_where || ' AND kind=''error'''; END IF;
  IF p_query_kind = 'logs' THEN v_where := v_where || ' AND kind=''log'''; END IF;
  IF p_level IS NOT NULL THEN v_where := v_where || ' AND level=$33'; END IF;
  IF p_service IS NOT NULL THEN v_where := v_where || ' AND service=$8'; END IF;
  IF p_source IS NOT NULL THEN v_where := v_where || ' AND source=$9'; END IF;
  IF p_name IS NOT NULL THEN v_where := v_where || ' AND name=$10'; END IF;
  IF p_release IS NOT NULL THEN v_where := v_where || ' AND release=$11'; END IF;
  IF p_request_id_filter IS NOT NULL THEN v_where := v_where || ' AND ctx_request_id=$12'; END IF;
  IF p_trace_id IS NOT NULL THEN v_where := v_where || ' AND ctx_trace_id=$13'; END IF;
  IF p_span_id IS NOT NULL THEN v_where := v_where || ' AND context->>''span_id''=$14'; END IF;
  IF p_user_id IS NOT NULL THEN v_where := v_where || ' AND ctx_user_id=$15'; END IF;
  IF p_code IS NOT NULL THEN v_where := v_where || ' AND error->>''code''=$16'; END IF;
  IF p_fingerprint IS NOT NULL THEN v_where := v_where || ' AND fingerprint=$17'; END IF;
  IF p_device_id IS NOT NULL THEN v_where := v_where || ' AND ctx_device_id=$24'; END IF;
  IF p_platform IS NOT NULL THEN v_where := v_where || ' AND context->>''platform''=$25'; END IF;
  IF p_device_type IS NOT NULL THEN v_where := v_where || ' AND context->>''device_type''=$26'; END IF;
  IF p_os IS NOT NULL THEN v_where := v_where || ' AND (context->>''os''=$27 OR split_part(context->>''os'','' '',1)=$27)'; END IF;
  IF p_browser IS NOT NULL THEN v_where := v_where || ' AND (context->>''browser''=$28 OR split_part(context->>''browser'','' '',1)=$28)'; END IF;
  IF p_session_id IS NOT NULL THEN v_where := v_where || ' AND ctx_session_id=$29'; END IF;
  IF p_country IS NOT NULL THEN v_where := v_where || ' AND ctx_country=$30'; END IF;
  IF p_region IS NOT NULL THEN v_where := v_where || ' AND context->>''region''=$31'; END IF;
  IF p_city IS NOT NULL THEN v_where := v_where || ' AND context->>''city''=$32'; END IF;
  IF p_after_received_at IS NOT NULL THEN
   v_where := v_where || ' AND (received_at,service,source,event_id)<($18::timestamptz,$19,$20,$21)';
  END IF;
  v_sql := 'WITH raw AS ('
   || ' SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version,level'
   || ' FROM ' || v_source || ' WHERE ' || v_where
   || ' ORDER BY received_at DESC,service DESC,source DESC,event_id DESC LIMIT $23'
   || '), numbered AS (SELECT *,row_number() OVER () AS rn FROM raw)'
   || ' SELECT ''['' || COALESCE(string_agg('
   || '  left(json_build_object('
   || '   ''project_id'',project_id,''environment'',environment,''service'',service,''source'',source,''id'',event_id,'
   || '   ''occurred_at'',to_char(occurred_at AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''),'
   || '   ''kind'',kind,''name'',name,''properties'',properties,''release'',release,''build_id'',build_id,'
   || '   ''received_at'',to_char(received_at AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''),'
   || '   ''retain_until'',to_char(retain_until AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''),'
   || '   ''policy_version'',policy_version,'
   || '   ''clock_skew_ms'',round(EXTRACT(EPOCH FROM (received_at - occurred_at)) * 1000)::bigint'
   || '  )::text,-1)'
   || '  || CASE WHEN level IS NOT NULL THEN '',"level":'' || to_json(level)::text ELSE '''' END'
   || '  || CASE WHEN context IS NOT NULL THEN '',"context":'' || context::text ELSE '''' END'
   || '  || CASE WHEN error IS NOT NULL THEN '',"error":'' || error::text ELSE '''' END'
   || '  || CASE WHEN fingerprint IS NOT NULL THEN '',"fingerprint":'' || to_json(fingerprint)::text ELSE '''' END'
   || '  || CASE WHEN truncated IS NOT NULL THEN '',"truncated":'' || CASE WHEN truncated THEN ''true'' ELSE ''false'' END ELSE '''' END'
   || '  || CASE WHEN sample_rate IS NOT NULL THEN '',"sample_rate":'' || to_json(sample_rate)::text ELSE '''' END'
   || '  || ''}'','','' ORDER BY rn) FILTER (WHERE rn <= $22),'''') || '']'','
   || ' (count(*) FILTER (WHERE rn <= $22))::integer,'
   || ' (count(*) > $22),'
   || ' max(received_at) FILTER (WHERE rn = $22),'
   || ' max(service) FILTER (WHERE rn = $22),'
   || ' max(source) FILTER (WHERE rn = $22),'
   || ' max(event_id) FILTER (WHERE rn = $22)'
   || ' FROM numbered';
  EXECUTE v_sql
   INTO v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid
   USING p_project_id,p_environment,p_allowed_services,p_allowed_kinds,p_from,p_to,v_as_of,
         p_service,p_source,p_name,p_release,p_request_id_filter,p_trace_id,p_span_id,p_user_id,p_code,p_fingerprint,
         p_after_received_at,p_after_service,p_after_source,p_after_id,p_limit,p_limit + 1,
         p_device_id,p_platform,p_device_type,p_os,p_browser,p_session_id,p_country,p_region,p_city,p_level,p_report_from,p_report_accounts,p_report_devices,p_report_evidence;
 END IF;
 BEGIN
  v_now := clock_timestamp();
  INSERT INTO telemetry.query_audit
   (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,allowed_kinds,as_of,row_count,created_at,retain_until)
  VALUES (gen_random_uuid(),p_project_id,p_environment,p_actor_key_id,p_audit_request_id,p_query_kind,p_query_digest,p_services_digest,p_allowed_kinds,v_as_of,v_count,v_now,v_now + (p_audit_days * interval '24 hours'));
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE IN ('40P01','40001','25006','57P01','57P02','57P03') OR left(SQLSTATE,2)='08' THEN RAISE; END IF;
  RAISE EXCEPTION 'audit_unavailable';
 END;
 PERFORM telemetry.assert_safe_session(p_require_ha);
 RETURN QUERY SELECT v_items_json,v_count,v_has_more,v_lr,v_ls,v_lsrc,v_lid;
END $$;
REVOKE ALL ON FUNCTION telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text,text,timestamptz,text[],text[],jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text,text,timestamptz,text[],text[],jsonb) TO telemetry_query;
CREATE OR REPLACE FUNCTION telemetry.get_event_tx(
 p_project_id text,
 p_environment text,
 p_allowed_services text[],
 p_allowed_kinds text[],
 p_key_environment text,
 p_key_service text,
 p_key_source text,
 p_key_id text,
 p_actor_key_id text,
 p_audit_request_id text,
 p_query_kind text,
 p_query_digest text,
 p_services_digest text,
 p_audit_days integer,
 p_require_ha boolean
) RETURNS TABLE(status text, event_json text)
 LANGUAGE plpgsql SECURITY INVOKER ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_as_of timestamptz;
 v_status text := 'absent';
 v_event text := NULL;
 v_count integer := 0;
 v_rcpt record;
 v_ev record;
 v_now timestamptz;
 v_sync text;
 v_msg text;
 v_fsync text;
 v_fpw text;
 v_standbys text;
 v_recovery boolean;
 v_sync_avail boolean;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project_id,true),
         set_config('telemetry.environment',p_environment,true),
         set_config('telemetry.services',p_allowed_services::text,true),
         set_config('telemetry.kinds',p_allowed_kinds::text,true);
 v_as_of := clock_timestamp();
 IF p_key_environment = p_environment AND p_key_service = ANY(p_allowed_services) THEN
  SELECT first_received_at,retain_until,kind INTO v_rcpt
  FROM telemetry.ingest_receipts
  WHERE project_id=p_project_id AND environment=p_environment AND service=p_key_service
    AND source=p_key_source AND event_id=p_key_id AND kind=ANY(p_allowed_kinds);
  IF FOUND THEN
   IF v_rcpt.retain_until <= v_as_of THEN
    v_status := 'expired';
   ELSE
    SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version,level
    INTO v_ev
    FROM telemetry.telemetry_events
    WHERE project_id=p_project_id AND environment=p_environment AND service=p_key_service
      AND source=p_key_source AND event_id=p_key_id AND kind=ANY(p_allowed_kinds)
      AND received_at=v_rcpt.first_received_at AND retain_until>v_as_of;
    IF NOT FOUND OR v_ev.kind <> v_rcpt.kind THEN
     RAISE EXCEPTION 'storage_integrity_error';
    END IF;
    v_status := 'found';
    v_count := 1;
    v_event := left(json_build_object(
     'project_id',v_ev.project_id,'environment',v_ev.environment,'service',v_ev.service,'source',v_ev.source,'id',v_ev.event_id,
     'occurred_at',to_char(v_ev.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'kind',v_ev.kind,'name',v_ev.name,'properties',v_ev.properties,'release',v_ev.release,'build_id',v_ev.build_id,
     'received_at',to_char(v_ev.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'retain_until',to_char(v_ev.retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
     'policy_version',v_ev.policy_version,
     'clock_skew_ms',round(EXTRACT(EPOCH FROM (v_ev.received_at - v_ev.occurred_at)) * 1000)::bigint
    )::text,-1);
    IF v_ev.level IS NOT NULL THEN v_event := v_event || ',"level":' || to_json(v_ev.level)::text; END IF;
    IF v_ev.context IS NOT NULL THEN v_event := v_event || ',"context":' || v_ev.context::text; END IF;
    IF v_ev.error IS NOT NULL THEN v_event := v_event || ',"error":' || v_ev.error::text; END IF;
    IF v_ev.fingerprint IS NOT NULL THEN v_event := v_event || ',"fingerprint":' || to_json(v_ev.fingerprint)::text; END IF;
    IF v_ev.truncated IS NOT NULL THEN v_event := v_event || ',"truncated":' || CASE WHEN v_ev.truncated THEN 'true' ELSE 'false' END; END IF;
    IF v_ev.sample_rate IS NOT NULL THEN v_event := v_event || ',"sample_rate":' || to_json(v_ev.sample_rate)::text; END IF;
    v_event := v_event || '}';
   END IF;
  END IF;
 END IF;
 BEGIN
  v_now := clock_timestamp();
  INSERT INTO telemetry.query_audit
   (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,allowed_kinds,as_of,row_count,created_at,retain_until)
  VALUES (gen_random_uuid(),p_project_id,p_environment,p_actor_key_id,p_audit_request_id,p_query_kind,p_query_digest,p_services_digest,p_allowed_kinds,v_as_of,v_count,v_now,v_now + (p_audit_days * interval '24 hours'));
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE IN ('40P01','40001','25006','57P01','57P02','57P03') OR left(SQLSTATE,2)='08' THEN RAISE; END IF;
  RAISE EXCEPTION 'audit_unavailable';
 END;
 PERFORM telemetry.assert_safe_session(p_require_ha);
 RETURN QUERY SELECT v_status,v_event;
END $$;
REVOKE ALL ON FUNCTION telemetry.get_event_tx(text,text,text[],text[],text,text,text,text,text,text,text,text,text,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.get_event_tx(text,text,text[],text[],text,text,text,text,text,text,text,text,text,integer,boolean) TO telemetry_query;
REVOKE ALL ON telemetry.schema_version, telemetry.ingest_receipts, telemetry.telemetry_events, telemetry.query_audit FROM PUBLIC;
GRANT SELECT ON telemetry.schema_version TO telemetry_collector, telemetry_query;
GRANT SELECT,INSERT ON telemetry.ingest_receipts TO telemetry_collector;
GRANT UPDATE (confirmation_nonce) ON telemetry.ingest_receipts TO telemetry_collector;
GRANT SELECT,INSERT ON telemetry.telemetry_events TO telemetry_collector;
GRANT SELECT ON telemetry.ingest_receipts, telemetry.telemetry_events TO telemetry_query;
GRANT SELECT ON telemetry.telemetry_events TO telemetry_sql_reader;
GRANT INSERT ON telemetry.query_audit TO telemetry_query;
${traceSchema}
${metricsSchema}
${jobsSchema}
${accountSchema}
${productSchema}
${accountViews}
${replaySchema}
${accountMaintenance}
${consoleSchema}
RESET ROLE;
GRANT telemetry_sql_reader TO telemetry_query WITH INHERIT FALSE, SET TRUE;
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
  await maintain(connectionString, {
    prebuildDays: 7,
    requireTls: options.requireTls,
    initialPoolWaitMs: options.initialPoolWaitMs,
  });
}

export async function maintain(
  connectionString: string,
  options: MaintenanceOptions = {},
): Promise<MaintenanceResult> {
  const tiers = options.partitionTiers;
  if (tiers !== undefined) validateTiers(tiers);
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
      initialPoolWaitMs: options.initialPoolWaitMs,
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
    rollupsCompacted: 0,
    rollupsDeleted: 0,
    identityHistoryDeleted: 0,
    sourceMapsDeleted: 0,
    alertDeliveriesDeleted: 0,
  };
  let connection: Connection | undefined;
  let begun = false;
  let commitStarted = false;
  let ended = false;
  function hasTime(reserveMs = 0): boolean {
    return !value.options.signal.aborted && value.expires - performance.now() > reserveMs;
  }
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
      await connections.commit(connection!, value, () => {
        commitStarted = true;
      });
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
          if (!hasTime()) throw new Error('Maintenance deadline exceeded');
          const start = new Date(day.getTime() + offset * 86400000);
          const end = new Date(start.getTime() + 86400000);
          const name = `${prefix}_${start.toISOString().slice(0, 10).replaceAll('-', '')}`;
          const exists = await client.query(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='telemetry' AND c.relname=$1",
            [name],
          );
          if (!exists.rowCount) {
            await client.query(
              `CREATE TABLE telemetry.${name} (LIKE telemetry.${parent} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED)`,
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
          if (!hasTime()) throw new Error('Maintenance deadline exceeded');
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
      if (!hasTime()) throw new Error('Maintenance deadline exceeded');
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
      if (!hasTime()) break;
      deletedInPass = 0;
      const acquired = await runPhase(async (now) => {
        const removedJobs = await client.query(
          'DELETE FROM telemetry.analytics_jobs WHERE id IN (SELECT id FROM telemetry.analytics_jobs WHERE expires_at<=$1 ORDER BY expires_at LIMIT $2)',
          [now, batchSize],
        );
        const history = await client.query(
          `WITH horizon AS MATERIALIZED (
 SELECT pg_snapshot_xmin(pg_current_snapshot()) AS oldest, pg_current_xact_id() AS next_id
), candidates AS MATERIALIZED (
 SELECT h.ctid, h.project_id, h.environment, h.device_id, h.identity_epoch,
        COALESCE(h.drain_before,next_id) AS barrier, oldest
 FROM telemetry.identity_history h CROSS JOIN horizon
 WHERE h.recheck_at <= $1 AND (h.drain_before IS NULL OR h.drain_before <= oldest)
 ORDER BY h.recheck_at LIMIT $2
), expiry AS MATERIALIZED (
 SELECT c.ctid, c.barrier, c.barrier>c.oldest AS pending,
  CASE WHEN c.barrier<=c.oldest THEN greatest((
   SELECT max(e.retain_until) FROM telemetry.telemetry_events e
   WHERE e.project_id=c.project_id AND e.environment=c.environment AND e.ctx_device_id=c.device_id
     AND NULLIF(e.ctx_user_id,'') IS NULL
     AND ${storedIdentityEpochSql}=c.identity_epoch AND e.retain_until > $1
  ),(
   SELECT max(r.expires_at) FROM telemetry.replay_recordings r
   WHERE r.project_id=c.project_id AND r.environment=c.environment AND r.device_id=c.device_id
     AND r.user_id IS NULL AND r.identity_epoch=c.identity_epoch AND r.expires_at>$1
  )) END AS until
 FROM candidates c
), scheduled AS (
 UPDATE telemetry.identity_history h SET drain_before=x.barrier, recheck_at=COALESCE(x.until,h.recheck_at)
 FROM expiry x WHERE h.ctid=x.ctid AND (x.pending OR x.until IS NOT NULL)
 RETURNING 1
), removed AS (
 DELETE FROM telemetry.identity_history h USING expiry x
 WHERE h.ctid=x.ctid AND NOT x.pending AND x.until IS NULL RETURNING 1
)
SELECT (SELECT count(*)::int FROM scheduled) AS scheduled, count(*)::int AS deleted FROM removed`,
          [now, batchSize],
        );
        const historyCount = Number(history.rows[0].deleted);
        result.identityHistoryDeleted = (result.identityHistoryDeleted ?? 0) + historyCount;
        const replays = await client.query(
          `${replayCleanupBatch('r.expires_at<=$1', '$2', true)}
           DELETE FROM telemetry.replay_recordings r USING affected e WHERE r.ctid=e.ctid`,
          [now, batchSize],
        );
        result.replaysDeleted = (result.replaysDeleted ?? 0) + (replays.rowCount ?? 0);
        const accounts = await client.query(
          'SELECT telemetry.process_account_erasure($1) AS changed',
          [batchSize],
        );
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
        const removedEventRollups = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.event_rollups_hourly WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.event_rollups_hourly r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const removedTraceRollups = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.trace_rollups_hourly WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.trace_rollups_hourly r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const removedLlmRollups = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.llm_rollups_hourly WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.llm_rollups_hourly r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const removedDau = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.daily_active_users WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.daily_active_users u USING doomed d WHERE u.ctid=d.ctid',
          [now, batchSize],
        );
        const removedHau = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.hourly_active_users WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.hourly_active_users u USING doomed d WHERE u.ctid=d.ctid',
          [now, batchSize],
        );
        const removedRejections = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.ingest_rejections WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.ingest_rejections r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const removedMetricPoints = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.metric_points WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.metric_points r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const removedMetricReceipts = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.metric_receipts WHERE tombstone_until<=$1 LIMIT $2) DELETE FROM telemetry.metric_receipts r USING doomed d WHERE r.ctid=d.ctid',
          [now, batchSize],
        );
        const rollupsCount =
          (removedEventRollups.rowCount ?? 0) +
          (removedTraceRollups.rowCount ?? 0) +
          (removedLlmRollups.rowCount ?? 0) +
          (removedDau.rowCount ?? 0) +
          (removedHau.rowCount ?? 0) +
          (removedRejections.rowCount ?? 0) +
          (removedMetricPoints.rowCount ?? 0) +
          (removedMetricReceipts.rowCount ?? 0);
        result.rollupsDeleted = (result.rollupsDeleted ?? 0) + rollupsCount;
        const removedMaps = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.source_maps WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.source_maps m USING doomed d WHERE m.ctid=d.ctid',
          [now, batchSize],
        );
        const mapsCount = removedMaps.rowCount ?? 0;
        result.sourceMapsDeleted = (result.sourceMapsDeleted ?? 0) + mapsCount;
        const removedDeliveries = await client.query(
          'WITH doomed AS (SELECT ctid FROM telemetry.alert_deliveries WHERE retain_until<=$1 LIMIT $2) DELETE FROM telemetry.alert_deliveries a USING doomed d WHERE a.ctid=d.ctid',
          [now, batchSize],
        );
        const removedOutbox = await client.query(
          "WITH doomed AS (SELECT ctid FROM telemetry.alert_outbox WHERE processed_at IS NOT NULL AND processed_at<=$1::timestamptz - interval '168 hours' LIMIT $2) DELETE FROM telemetry.alert_outbox o USING doomed d WHERE o.ctid=d.ctid",
          [now, batchSize],
        );
        const deliveriesCount = (removedDeliveries.rowCount ?? 0) + (removedOutbox.rowCount ?? 0);
        result.alertDeliveriesDeleted = (result.alertDeliveriesDeleted ?? 0) + deliveriesCount;
        const expiredSessions = await client.query(
          'DELETE FROM telemetry.console_sessions WHERE digest IN (SELECT digest FROM telemetry.console_sessions WHERE expires_at<=$1 LIMIT $2)',
          [now, batchSize],
        );
        const expiredConsole = await client.query(
          'DELETE FROM telemetry.console_audit WHERE id IN (SELECT id FROM telemetry.console_audit WHERE retain_until<=$1 LIMIT $2)',
          [now, batchSize],
        );
        deletedInPass =
          (expiredSessions.rowCount ?? 0) +
          (expiredConsole.rowCount ?? 0) +
          Number(accounts.rows[0].changed) +
          (replays.rowCount ?? 0) +
          spansCount +
          spanReceiptsCount +
          eventsCount +
          (removedJobs.rowCount ?? 0) +
          historyCount +
          Number(history.rows[0].scheduled) +
          receiptsCount +
          traceAuditsCount +
          auditsCount +
          rollupsCount +
          mapsCount +
          deliveriesCount;
        return deletedInPass > 0;
      });
      if (!acquired) break;
      if (!hasTime(1500)) break;
    }
    if (hasTime(1500)) {
      await runPhase(async (now) => {
        const compactedEvents = await client.query(
          `WITH closed AS (
 SELECT project_id,environment,bucket_hour,service,source,kind,name
 FROM telemetry.event_rollups_hourly
 WHERE bucket_hour < (date_trunc('hour',$1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '2 hours' AND shard_id > 0
 GROUP BY 1,2,3,4,5,6,7
 LIMIT 200
),
removed AS (
 DELETE FROM telemetry.event_rollups_hourly r
 USING closed c
 WHERE r.project_id=c.project_id AND r.environment=c.environment AND r.bucket_hour=c.bucket_hour
   AND r.service=c.service AND r.source=c.source AND r.kind=c.kind AND r.name=c.name AND r.shard_id > 0
 RETURNING r.project_id,r.environment,r.bucket_hour,r.service,r.source,r.kind,r.name,r.event_count,r.retain_until,r.first_expiry,r.has_anonymous_device
)
INSERT INTO telemetry.event_rollups_hourly
 (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until,first_expiry,has_anonymous_device)
SELECT project_id,environment,bucket_hour,service,source,kind,name,0,sum(event_count)::bigint,max(retain_until),
       min(COALESCE(first_expiry,bucket_hour+interval '24 hours')),bool_or(has_anonymous_device)
FROM removed
GROUP BY 1,2,3,4,5,6,7
ON CONFLICT (project_id,environment,bucket_hour,service,source,kind,name,shard_id)
DO UPDATE SET event_count=telemetry.event_rollups_hourly.event_count + EXCLUDED.event_count,
              first_expiry=LEAST(COALESCE(telemetry.event_rollups_hourly.first_expiry,EXCLUDED.bucket_hour+interval '24 hours'),EXCLUDED.first_expiry),
              has_anonymous_device=telemetry.event_rollups_hourly.has_anonymous_device OR EXCLUDED.has_anonymous_device,
              retain_until=GREATEST(telemetry.event_rollups_hourly.retain_until, EXCLUDED.retain_until)`,
          [now],
        );
        const compactedTraces = await client.query(
          `WITH closed AS (
 SELECT project_id,environment,bucket_hour,service,name,status_code
 FROM telemetry.trace_rollups_hourly
 WHERE bucket_hour < (date_trunc('hour',$1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '2 hours' AND shard_id > 0
 GROUP BY 1,2,3,4,5,6
 LIMIT 200
),
removed AS (
 DELETE FROM telemetry.trace_rollups_hourly r
 USING closed c
 WHERE r.project_id=c.project_id AND r.environment=c.environment AND r.bucket_hour=c.bucket_hour
   AND r.service=c.service AND r.name=c.name AND r.status_code=c.status_code AND r.shard_id > 0
 RETURNING r.project_id,r.environment,r.bucket_hour,r.service,r.name,r.status_code,
           r.span_count,r.error_count,r.duration_sum_ns,r.duration_max_ns,r.hist_buckets,r.retain_until,r.first_expiry
)
INSERT INTO telemetry.trace_rollups_hourly
 (project_id,environment,bucket_hour,service,name,status_code,shard_id,span_count,error_count,duration_sum_ns,duration_max_ns,hist_buckets,retain_until,first_expiry)
SELECT project_id,environment,bucket_hour,service,name,status_code,0,
       sum(span_count)::bigint,sum(error_count)::bigint,sum(duration_sum_ns)::numeric(30,0),max(duration_max_ns)::numeric(20,0),
       ARRAY[
        COALESCE(sum(hist_buckets[1]),0)::bigint,COALESCE(sum(hist_buckets[2]),0)::bigint,COALESCE(sum(hist_buckets[3]),0)::bigint,
        COALESCE(sum(hist_buckets[4]),0)::bigint,COALESCE(sum(hist_buckets[5]),0)::bigint,COALESCE(sum(hist_buckets[6]),0)::bigint,
        COALESCE(sum(hist_buckets[7]),0)::bigint,COALESCE(sum(hist_buckets[8]),0)::bigint,COALESCE(sum(hist_buckets[9]),0)::bigint,
        COALESCE(sum(hist_buckets[10]),0)::bigint,COALESCE(sum(hist_buckets[11]),0)::bigint,COALESCE(sum(hist_buckets[12]),0)::bigint
       ],
       max(retain_until),min(COALESCE(first_expiry,bucket_hour+interval '24 hours'))
FROM removed
GROUP BY 1,2,3,4,5,6
ON CONFLICT (project_id,environment,bucket_hour,service,name,status_code,shard_id)
DO UPDATE SET span_count=telemetry.trace_rollups_hourly.span_count + EXCLUDED.span_count,
              error_count=telemetry.trace_rollups_hourly.error_count + EXCLUDED.error_count,
              duration_sum_ns=telemetry.trace_rollups_hourly.duration_sum_ns + EXCLUDED.duration_sum_ns,
              duration_max_ns=GREATEST(telemetry.trace_rollups_hourly.duration_max_ns, EXCLUDED.duration_max_ns),
              hist_buckets=ARRAY[
               telemetry.trace_rollups_hourly.hist_buckets[1]+EXCLUDED.hist_buckets[1],
               telemetry.trace_rollups_hourly.hist_buckets[2]+EXCLUDED.hist_buckets[2],
               telemetry.trace_rollups_hourly.hist_buckets[3]+EXCLUDED.hist_buckets[3],
               telemetry.trace_rollups_hourly.hist_buckets[4]+EXCLUDED.hist_buckets[4],
               telemetry.trace_rollups_hourly.hist_buckets[5]+EXCLUDED.hist_buckets[5],
               telemetry.trace_rollups_hourly.hist_buckets[6]+EXCLUDED.hist_buckets[6],
               telemetry.trace_rollups_hourly.hist_buckets[7]+EXCLUDED.hist_buckets[7],
               telemetry.trace_rollups_hourly.hist_buckets[8]+EXCLUDED.hist_buckets[8],
               telemetry.trace_rollups_hourly.hist_buckets[9]+EXCLUDED.hist_buckets[9],
               telemetry.trace_rollups_hourly.hist_buckets[10]+EXCLUDED.hist_buckets[10],
               telemetry.trace_rollups_hourly.hist_buckets[11]+EXCLUDED.hist_buckets[11],
               telemetry.trace_rollups_hourly.hist_buckets[12]+EXCLUDED.hist_buckets[12]
              ],
              first_expiry=LEAST(COALESCE(telemetry.trace_rollups_hourly.first_expiry,EXCLUDED.bucket_hour+interval '24 hours'),EXCLUDED.first_expiry),
              retain_until=GREATEST(telemetry.trace_rollups_hourly.retain_until, EXCLUDED.retain_until)`,
          [now],
        );
        const compactedCount = (compactedEvents.rowCount ?? 0) + (compactedTraces.rowCount ?? 0);
        result.rollupsCompacted = (result.rollupsCompacted ?? 0) + compactedCount;
        return compactedCount > 0;
      });
    }
    if (dropLockError) throw dropLockError;
    if (tiers) {
      let moves: Awaited<ReturnType<typeof tierPlan>> = [];
      const planned = await runPhase(async (_now, day) => {
        moves = await tierPlan(client.query, tiers, day);
        return false;
      });
      if (!planned) return result;
      result.tiers = { candidates: moves.length, moved: [] };
      if (tiers.mode !== 'preview') {
        for (const move of moves.slice(0, tiers.maxPartitions)) {
          if (!hasTime(1500)) break;
          if (
            !(await runPhase(async () => {
              await movePartition(client.query, move);
            }))
          )
            break;
          result.tiers.moved.push(move.name);
        }
      }
    }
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
