import { adaptiveAlertSchema } from './adaptive-alert-schema.js';
import { actorExprSql, analyticsActorSql, identityJoinSql } from './product-analytics.js';

const batchUser = "COALESCE(NULLIF(u.ctx->>'user_id',''), v_users->>(u.ctx->>'device_id'))";
const batchDevice = "NULLIF(u.ctx->>'device_id','')";
const batchSession = "NULLIF(u.ctx->>'session_id','')";
const batchAnalyticsActorSql = analyticsActorSql(batchUser, batchDevice, batchSession);
const batchActorSql = `COALESCE(${batchUser},${batchDevice},${batchSession})`;

export function identityEpochSql(
  epochs: string,
  kind: string,
  project: string,
  environment: string,
) {
  return `CASE WHEN NULLIF(u.context->>'user_id','') IS NULL AND NULLIF(u.context->>'device_id','') IS NOT NULL
 THEN CASE WHEN ${kind}='log' THEN COALESCE((
  SELECT l.identity_epoch FROM telemetry.identity_links l
  WHERE l.project_id=${project} AND l.environment=${environment} AND l.device_id=u.context->>'device_id'
 ),0) ELSE (${epochs}->>(u.context->>'device_id'))::bigint END END`;
}

export const traceHistogramBoundsMs = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

export function traceHistogramCounts(duration: string): string {
  const ns = traceHistogramBoundsMs.map((ms) => ms * 1e6);
  const ranges = ns.map((max, index) =>
    index === 0
      ? `${duration} <= ${max}`
      : `${duration} > ${ns[index - 1]} AND ${duration} <= ${max}`,
  );
  ranges.push(`${duration} > ${ns.at(-1)}`);
  return ranges.map((range) => `count(*) FILTER (WHERE ${range})`).join(', ');
}

const alertWindowBounds = `
WITH rule_window AS (
 SELECT project_id,environment,service,source,kind,event_name,
        p_as_of - make_interval(secs => window_seconds) AS lower_bound
 FROM telemetry.alert_rules WHERE id=p_rule_id AND enabled
), bounds AS (
 SELECT *, date_trunc('hour',lower_bound,'UTC') + interval '1 hour' AS lower_full,
           date_trunc('hour',p_as_of,'UTC') AS upper_full
 FROM rule_window
)`;

export const productSchema = `
CREATE TABLE IF NOT EXISTS telemetry.error_issues (
 project_id text NOT NULL,
 environment text NOT NULL,
 fingerprint text NOT NULL,
 service text NOT NULL,
 error_type text NOT NULL,
 error_code text,
 safe_message text,
 top_frame jsonb,
 status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','ignored')),
 resolved_at timestamptz,
 resolved_in_release text,
 regression_count integer NOT NULL DEFAULT 0 CHECK (regression_count >= 0),
 first_seen_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL,
 last_event_id text NOT NULL,
 last_release text NOT NULL,
 last_source text NOT NULL CHECK (last_source IN ('browser','server')),
 updated_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, fingerprint)
);
CREATE INDEX IF NOT EXISTS error_issues_list_idx ON telemetry.error_issues
 (project_id, environment, status, last_seen_at DESC, fingerprint DESC);
CREATE INDEX IF NOT EXISTS error_issues_service_idx ON telemetry.error_issues
 (project_id, environment, service, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS telemetry.issue_shards (
 project_id text NOT NULL,
 environment text NOT NULL,
 fingerprint text NOT NULL,
 shard_id smallint NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
 service text NOT NULL,
 event_count bigint NOT NULL DEFAULT 0 CHECK (event_count >= 0),
 last_seen_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, fingerprint, shard_id)
);

CREATE TABLE IF NOT EXISTS telemetry.issue_affected_users (
 project_id text NOT NULL,
 environment text NOT NULL,
 fingerprint text NOT NULL,
 user_hash text NOT NULL,
 service text NOT NULL,
 first_seen_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, fingerprint, user_hash)
);

CREATE TABLE IF NOT EXISTS telemetry.event_rollups_hourly (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')),
 kind text NOT NULL CHECK (kind IN ('event','error')),
 name text NOT NULL,
 shard_id smallint NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
 event_count bigint NOT NULL DEFAULT 0 CHECK (event_count >= 0),
 retain_until timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, bucket_hour, service, source, kind, name, shard_id)
);
CREATE INDEX IF NOT EXISTS event_rollups_bucket_idx ON telemetry.event_rollups_hourly
 (project_id, environment, bucket_hour, service, kind);
CREATE INDEX IF NOT EXISTS event_rollups_retain_idx ON telemetry.event_rollups_hourly USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.trace_rollups_hourly (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 name text NOT NULL,
 status_code integer NOT NULL,
 shard_id smallint NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
 span_count bigint NOT NULL DEFAULT 0 CHECK (span_count >= 0),
 error_count bigint NOT NULL DEFAULT 0 CHECK (error_count >= 0),
 duration_sum_ns numeric(30,0) NOT NULL DEFAULT 0,
 duration_max_ns numeric(20,0) NOT NULL DEFAULT 0,
 hist_buckets bigint[] NOT NULL CHECK (array_length(hist_buckets,1) = 12),
 retain_until timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, bucket_hour, service, name, status_code, shard_id)
);
ALTER TABLE telemetry.event_rollups_hourly
 ADD COLUMN IF NOT EXISTS first_expiry timestamptz,
 ADD COLUMN IF NOT EXISTS has_anonymous_device boolean NOT NULL DEFAULT true;
ALTER TABLE telemetry.trace_rollups_hourly ADD COLUMN IF NOT EXISTS first_expiry timestamptz;
CREATE INDEX IF NOT EXISTS trace_rollups_bucket_idx ON telemetry.trace_rollups_hourly
 (project_id, environment, bucket_hour, service);
CREATE INDEX IF NOT EXISTS trace_rollups_retain_idx ON telemetry.trace_rollups_hourly USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.llm_rollups_hourly (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 provider text NOT NULL,
 model text NOT NULL,
 api_key_id text NOT NULL,
 shard_id smallint NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
 request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
 error_count bigint NOT NULL DEFAULT 0 CHECK (error_count >= 0),
 fallback_count bigint NOT NULL DEFAULT 0 CHECK (fallback_count >= 0),
 input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
 cached_input_tokens bigint NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
 output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
 reasoning_tokens bigint NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
 total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
 cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
 ttft_count bigint NOT NULL DEFAULT 0 CHECK (ttft_count >= 0),
 ttft_buckets bigint[] NOT NULL CHECK (array_length(ttft_buckets,1) = 12),
 ttft_max_ms double precision NOT NULL DEFAULT 0,
 duration_buckets bigint[] NOT NULL CHECK (array_length(duration_buckets,1) = 12),
 duration_max_ns numeric(20,0) NOT NULL DEFAULT 0,
 retain_until timestamptz NOT NULL,
 first_expiry timestamptz,
 PRIMARY KEY (project_id, environment, bucket_hour, service, provider, model, api_key_id, shard_id)
);
CREATE INDEX IF NOT EXISTS llm_rollups_bucket_idx ON telemetry.llm_rollups_hourly
 (project_id, environment, bucket_hour, service, provider, model);
CREATE INDEX IF NOT EXISTS llm_rollups_retain_idx ON telemetry.llm_rollups_hourly USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.daily_active_users (
 project_id text NOT NULL,
 environment text NOT NULL,
 day date NOT NULL,
 service text NOT NULL,
 event_name text NOT NULL,
 user_hash text NOT NULL,
 retain_until timestamptz NOT NULL,
 kind text NOT NULL CHECK (kind = 'event'),
 PRIMARY KEY (project_id, environment, day, service, event_name, user_hash)
);
CREATE INDEX IF NOT EXISTS dau_cohort_idx ON telemetry.daily_active_users
 (project_id, environment, event_name, day, user_hash);
CREATE INDEX IF NOT EXISTS dau_retain_idx ON telemetry.daily_active_users USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.source_maps (
 project_id text NOT NULL,
 service text NOT NULL,
 release text NOT NULL,
 build_id text NOT NULL,
 file_path text NOT NULL,
 content_gzip bytea NOT NULL,
 byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 16777216),
 sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL,
 retain_until timestamptz NOT NULL CHECK (retain_until > created_at),
 PRIMARY KEY (project_id, service, release, build_id, file_path)
);
CREATE INDEX IF NOT EXISTS source_maps_retain_idx ON telemetry.source_maps USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.alert_rules (
 id uuid PRIMARY KEY,
 project_id text NOT NULL,
 environment text NOT NULL,
 name text NOT NULL,
 enabled boolean NOT NULL DEFAULT true,
 kind text NOT NULL,
 service text,
 event_name text,
 threshold_value double precision,
 window_seconds integer NOT NULL CHECK (window_seconds >= 60 AND window_seconds <= 86400),
 cooldown_seconds integer NOT NULL CHECK (cooldown_seconds >= 0 AND cooldown_seconds <= 86400),
 channels jsonb NOT NULL,
 created_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL
);
ALTER TABLE telemetry.alert_rules ADD COLUMN IF NOT EXISTS event_name text;
ALTER TABLE telemetry.alert_rules ADD COLUMN IF NOT EXISTS log_level text,
 ADD COLUMN IF NOT EXISTS log_match jsonb,
 ADD COLUMN IF NOT EXISTS baseline jsonb,
 ADD COLUMN IF NOT EXISTS correlation jsonb;
ALTER TABLE telemetry.alert_rules ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'server'
 CHECK (source IN ('server','browser','all') AND (kind <> 'trace_latency' OR source <> 'browser'));
CREATE INDEX IF NOT EXISTS alert_rules_scope_idx ON telemetry.alert_rules
 (project_id, environment, enabled, kind);

CREATE TABLE IF NOT EXISTS telemetry.alert_outbox (
 id uuid PRIMARY KEY,
 project_id text NOT NULL,
 environment text NOT NULL,
 service text NOT NULL,
 kind text NOT NULL,
 fingerprint text,
 rule_id uuid,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL,
 processed_at timestamptz,
 claim_token uuid,
 claim_until timestamptz
);
ALTER TABLE telemetry.alert_outbox ADD COLUMN IF NOT EXISTS claim_token uuid;
ALTER TABLE telemetry.alert_outbox ADD COLUMN IF NOT EXISTS claim_until timestamptz;
ALTER TABLE telemetry.alert_outbox ADD COLUMN IF NOT EXISTS source text
 CHECK (source IN ('server','browser'));
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.alert_rules'::regclass
 AND conname='alert_rules_kind_check' AND pg_get_constraintdef(oid) LIKE '%behavior_anomaly%') THEN
   ALTER TABLE telemetry.alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check,
   ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('new_issue','issue_regression','error_threshold','trace_latency','event_threshold','event_drop','audience_change','data_quality','log_threshold','behavior_anomaly'));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.alert_outbox'::regclass
 AND conname='alert_outbox_kind_check' AND pg_get_constraintdef(oid) LIKE '%audience_change%') THEN
   ALTER TABLE telemetry.alert_outbox DROP CONSTRAINT IF EXISTS alert_outbox_kind_check,
   ADD CONSTRAINT alert_outbox_kind_check CHECK (kind IN ('new_issue','issue_regression','test','audience_change','data_quality'));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='telemetry.alert_outbox'::regclass AND polname='collector_kinds') THEN
 CREATE POLICY collector_kinds ON telemetry.alert_outbox AS RESTRICTIVE FOR INSERT TO telemetry_collector
 WITH CHECK (kind NOT IN ('audience_change','data_quality'));
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS analysis_alert_version ON telemetry.alert_outbox
 (project_id,environment,rule_id,kind,(payload->>'job_id'),(payload->>'version'))
 WHERE kind IN ('audience_change','data_quality');
CREATE INDEX IF NOT EXISTS alert_outbox_pending_idx ON telemetry.alert_outbox
 (created_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS telemetry.worker_leases (
 name text PRIMARY KEY,
 token uuid NOT NULL,
 expires_at timestamptz NOT NULL
);
REVOKE ALL ON telemetry.worker_leases FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.worker_leases TO telemetry_worker;

CREATE TABLE IF NOT EXISTS telemetry.alert_deliveries (
 id uuid PRIMARY KEY,
 rule_id uuid NOT NULL,
 project_id text NOT NULL,
 environment text NOT NULL,
 dedupe_key text NOT NULL,
 channel_type text NOT NULL CHECK (channel_type IN ('webhook','feishu','dingtalk','slack','email')),
 status text NOT NULL CHECK (status IN ('pending','sent','failed','suppressed')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 last_http_status integer,
 last_error text,
 payload jsonb NOT NULL,
 cooldown_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL,
 sent_at timestamptz,
 outbox_id uuid,
 outbox_channel text,
 retain_until timestamptz NOT NULL CHECK (retain_until > created_at)
);
ALTER TABLE telemetry.alert_deliveries ADD COLUMN IF NOT EXISTS service text,
 ADD COLUMN IF NOT EXISTS correlation_digest text;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.alert_deliveries'::regclass
 AND conname='alert_deliveries_channel_type_check' AND pg_get_constraintdef(oid) LIKE '%email%') THEN
   ALTER TABLE telemetry.alert_deliveries DROP CONSTRAINT IF EXISTS alert_deliveries_channel_type_check,
   ADD CONSTRAINT alert_deliveries_channel_type_check CHECK (channel_type IN ('webhook','feishu','dingtalk','slack','email'));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS alert_delivery_group_recent ON telemetry.alert_deliveries
 (project_id,environment,correlation_digest,sent_at DESC) WHERE status='sent' AND correlation_digest IS NOT NULL;
ALTER TABLE telemetry.alert_deliveries ADD COLUMN IF NOT EXISTS outbox_id uuid;
ALTER TABLE telemetry.alert_deliveries ADD COLUMN IF NOT EXISTS outbox_channel text;
CREATE UNIQUE INDEX IF NOT EXISTS alert_deliveries_outbox_idx ON telemetry.alert_deliveries
 (rule_id, outbox_id, outbox_channel) WHERE outbox_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS alert_deliveries_cooldown_idx ON telemetry.alert_deliveries
 (rule_id, dedupe_key, cooldown_until DESC);
CREATE INDEX IF NOT EXISTS alert_deliveries_project_idx ON telemetry.alert_deliveries
 (project_id, environment, created_at DESC);
CREATE INDEX IF NOT EXISTS alert_deliveries_retain_idx ON telemetry.alert_deliveries USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.control_settings (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 revision bigint NOT NULL CHECK (revision >= 1),
 config_json jsonb NOT NULL,
 updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry.control_audit (
 id uuid PRIMARY KEY,
 actor_key_id text NOT NULL,
 action text NOT NULL,
 target text NOT NULL,
 revision bigint NOT NULL,
 created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry.identity_links (
 project_id text NOT NULL,
 environment text NOT NULL,
 device_id text NOT NULL,
 user_id text,
 identity_epoch bigint NOT NULL DEFAULT 0,
 first_linked_at timestamptz NOT NULL,
 last_linked_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, device_id)
);
CREATE INDEX IF NOT EXISTS identity_links_user_idx ON telemetry.identity_links
 (project_id, environment, user_id);

CREATE TABLE IF NOT EXISTS telemetry.identity_history (
 project_id text NOT NULL,
 environment text NOT NULL,
 device_id text NOT NULL,
 identity_epoch bigint NOT NULL,
 user_id text NOT NULL,
 first_linked_at timestamptz NOT NULL,
 closed_at timestamptz NOT NULL,
 drain_before xid8,
 recheck_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (project_id,environment,device_id,identity_epoch)
);
CREATE INDEX IF NOT EXISTS identity_history_user_idx ON telemetry.identity_history (project_id,environment,user_id);
CREATE INDEX IF NOT EXISTS identity_history_recheck_idx ON telemetry.identity_history (recheck_at);

CREATE OR REPLACE FUNCTION telemetry.archive_device_binding()
 RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
 IF OLD.user_id IS NOT NULL THEN
  INSERT INTO telemetry.identity_history (project_id,environment,device_id,identity_epoch,user_id,first_linked_at,closed_at)
  VALUES (OLD.project_id,OLD.environment,OLD.device_id,OLD.identity_epoch,OLD.user_id,OLD.first_linked_at,clock_timestamp());
 END IF;
 NEW.identity_epoch := OLD.identity_epoch + 1;
 NEW.first_linked_at := NEW.last_linked_at;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION telemetry.archive_device_binding() FROM PUBLIC;
CREATE OR REPLACE TRIGGER archive_device_binding BEFORE UPDATE OF user_id ON telemetry.identity_links
 FOR EACH ROW WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id)
 EXECUTE FUNCTION telemetry.archive_device_binding();

CREATE TABLE IF NOT EXISTS telemetry.hourly_active_users (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 event_name text NOT NULL,
 user_hash text NOT NULL,
 retain_until timestamptz NOT NULL,
 kind text NOT NULL CHECK (kind = 'event'),
 PRIMARY KEY (project_id, environment, bucket_hour, service, event_name, user_hash)
);
CREATE INDEX IF NOT EXISTS hau_bucket_idx ON telemetry.hourly_active_users
 (project_id, environment, bucket_hour, service, event_name);
CREATE INDEX IF NOT EXISTS hau_retain_idx ON telemetry.hourly_active_users USING brin (retain_until);

DO $$ BEGIN
 IF (SELECT count(*) FROM pg_attribute
      WHERE attrelid IN ('telemetry.daily_active_users'::regclass, 'telemetry.hourly_active_users'::regclass)
        AND attname='kind' AND NOT attisdropped) <> 2
 OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='telemetry.identity_links'::regclass
                 AND attname='identity_epoch' AND NOT attisdropped) THEN
  LOCK TABLE telemetry.telemetry_events IN SHARE MODE;
  ALTER TABLE telemetry.identity_links
   ALTER COLUMN user_id DROP NOT NULL,
   ADD COLUMN IF NOT EXISTS identity_epoch bigint NOT NULL DEFAULT 0;
  TRUNCATE telemetry.daily_active_users, telemetry.hourly_active_users;
  ALTER TABLE telemetry.daily_active_users ADD COLUMN IF NOT EXISTS kind text NOT NULL CHECK (kind='event');
  ALTER TABLE telemetry.hourly_active_users ADD COLUMN IF NOT EXISTS kind text NOT NULL CHECK (kind='event');
  WITH actors AS MATERIALIZED (
   SELECT e.project_id,e.environment,e.received_at,e.service,e.name,e.retain_until,
          md5(${actorExprSql}) AS user_hash
   FROM telemetry.telemetry_events e
   ${identityJoinSql}
   WHERE e.kind='event' AND e.retain_until > statement_timestamp()
  ), inserted_hourly AS (
   INSERT INTO telemetry.hourly_active_users (project_id,environment,bucket_hour,service,event_name,user_hash,retain_until,kind)
   SELECT project_id,environment,date_trunc('hour',received_at,'UTC'),service,name,user_hash,max(retain_until),'event'
   FROM actors WHERE user_hash IS NOT NULL GROUP BY 1,2,3,4,5,6
  )
  INSERT INTO telemetry.daily_active_users (project_id,environment,day,service,event_name,user_hash,retain_until,kind)
  SELECT project_id,environment,(received_at AT TIME ZONE 'UTC')::date,service,name,user_hash,max(retain_until),'event'
  FROM actors WHERE user_hash IS NOT NULL GROUP BY 1,2,3,4,5,6;
 END IF;
END $$;

DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.issue_affected_users'::regclass
                 AND conname='issue_actor_namespace') THEN
  LOCK TABLE telemetry.telemetry_events IN SHARE MODE;
  WITH old AS (
   DELETE FROM telemetry.issue_affected_users WHERE length(user_hash)=32 RETURNING *
  ), evidence AS (
   SELECT e.project_id,e.environment,e.fingerprint,e.service,
          CASE WHEN NULLIF(e.ctx_user_id,'') IS NOT NULL THEN 'u:' || md5(e.ctx_user_id)
               WHEN il.user_id IS NOT NULL AND il.first_linked_at<=e.received_at THEN 'u:' || md5(il.user_id)
               WHEN NULLIF(e.ctx_device_id,'') IS NOT NULL THEN 'd:' || md5(e.ctx_device_id)
               ELSE 's:' || md5(NULLIF(e.ctx_session_id,'')) END AS actor
   FROM telemetry.telemetry_events e
   LEFT JOIN (
     SELECT project_id,environment,device_id,identity_epoch,user_id,first_linked_at FROM telemetry.identity_links
     UNION ALL
     SELECT project_id,environment,device_id,identity_epoch,user_id,first_linked_at FROM telemetry.identity_history
   ) il ON il.project_id=e.project_id AND il.environment=e.environment AND il.device_id=e.ctx_device_id
     AND il.identity_epoch=COALESCE(e.identity_epoch,0)
   WHERE e.kind='error' AND e.fingerprint IS NOT NULL
     AND (COALESCE(e.identity_epoch,0)=0 OR il.user_id IS NOT NULL)
  )
  INSERT INTO telemetry.issue_affected_users(project_id,environment,fingerprint,service,user_hash,first_seen_at)
  SELECT o.project_id,o.environment,o.fingerprint,o.service,
         COALESCE(e.actor,'u:' || o.user_hash), o.first_seen_at
  FROM old o LEFT JOIN evidence e ON e.project_id=o.project_id AND e.environment=o.environment
   AND e.fingerprint=o.fingerprint AND e.service=o.service AND substr(e.actor,3)=o.user_hash
  GROUP BY o.project_id,o.environment,o.fingerprint,o.service,o.user_hash,o.first_seen_at,e.actor
  ON CONFLICT (project_id,environment,fingerprint,user_hash) DO UPDATE
  SET first_seen_at=LEAST(telemetry.issue_affected_users.first_seen_at,EXCLUDED.first_seen_at);
  ALTER TABLE telemetry.issue_affected_users ADD CONSTRAINT issue_actor_namespace
   CHECK (length(user_hash)=34 AND left(user_hash,2) IN ('u:','d:','s:'));
 END IF;
END $$;

DROP TABLE IF EXISTS telemetry.session_summaries;

CREATE TABLE IF NOT EXISTS telemetry.profile_records (
 project_id text NOT NULL,
 environment text NOT NULL,
 user_id text NOT NULL,
 properties jsonb NOT NULL DEFAULT '{}'::jsonb,
 first_seen_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, user_id)
);
CREATE INDEX IF NOT EXISTS user_profiles_updated_idx ON telemetry.profile_records
 (project_id, environment, updated_at DESC);

CREATE TABLE IF NOT EXISTS telemetry.ingest_rejections (
 id uuid PRIMARY KEY,
 project_id text NOT NULL,
 environment text NOT NULL,
 service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')),
 code text NOT NULL,
 reason text NOT NULL,
 event_name text,
 sample jsonb,
 occurred_at timestamptz NOT NULL,
 retain_until timestamptz NOT NULL CHECK (retain_until > occurred_at)
);
CREATE INDEX IF NOT EXISTS ingest_rejections_list_idx ON telemetry.ingest_rejections
 (project_id, environment, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ingest_rejections_retain_idx ON telemetry.ingest_rejections USING brin (retain_until);

 DO $$ DECLARE relation text; BEGIN
 FOREACH relation IN ARRAY ARRAY[
  'event_rollups_hourly','trace_rollups_hourly','llm_rollups_hourly','issue_shards','identity_links','profile_records'
 ] LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='telemetry' AND c.relname=relation
     AND 'fillfactor=70' = ANY(COALESCE(c.reloptions, ARRAY[]::text[]))
  ) THEN
   EXECUTE format('ALTER TABLE telemetry.%I SET (fillfactor = 70)', relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY[
  'error_issues','issue_shards','issue_affected_users',
  'event_rollups_hourly','trace_rollups_hourly','llm_rollups_hourly','daily_active_users','hourly_active_users',
  'source_maps','alert_rules','alert_outbox','alert_deliveries',
  'control_settings','control_audit','identity_links','identity_history','profile_records','ingest_rejections'
 ] LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='telemetry' AND c.relname=relation AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
   EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',relation);
   EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='owner_all') THEN
   EXECUTE format('CREATE POLICY owner_all ON telemetry.%I TO telemetry_owner USING (true) WITH CHECK (true)',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY[
  'error_issues','issue_shards','issue_affected_users',
  'event_rollups_hourly','trace_rollups_hourly','llm_rollups_hourly','daily_active_users','hourly_active_users','alert_outbox','ingest_rejections'
 ] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='collector_scope') THEN
   EXECUTE format('CREATE POLICY collector_scope ON telemetry.%I TO telemetry_collector USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY collector_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY[
  'error_issues','issue_shards','issue_affected_users',
  'trace_rollups_hourly','llm_rollups_hourly','daily_active_users','hourly_active_users','ingest_rejections'
 ] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='query_scope') THEN
   EXECUTE format('CREATE POLICY query_scope ON telemetry.%I TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY query_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;

 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.event_rollups_hourly'::regclass AND polname='query_scope') THEN
  CREATE POLICY query_scope ON telemetry.event_rollups_hourly TO telemetry_query
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY query_scope ON telemetry.event_rollups_hourly
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;

 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.event_rollups_hourly'::regclass AND polname='sql_reader_scope') THEN
  CREATE POLICY sql_reader_scope ON telemetry.event_rollups_hourly FOR SELECT TO telemetry_sql_reader
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND retain_until > statement_timestamp());
 ELSE
  ALTER POLICY sql_reader_scope ON telemetry.event_rollups_hourly
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND kind=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND retain_until > statement_timestamp());
 END IF;

 FOREACH relation IN ARRAY ARRAY['trace_rollups_hourly','llm_rollups_hourly'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='sql_reader_scope') THEN
   EXECUTE format('CREATE POLICY sql_reader_scope ON telemetry.%I FOR SELECT TO telemetry_sql_reader USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''span''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND retain_until > statement_timestamp())',relation);
  ELSE
   EXECUTE format('ALTER POLICY sql_reader_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''span''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND retain_until > statement_timestamp())',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY['error_issues','issue_shards'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='sql_reader_scope') THEN
   EXECUTE format('CREATE POLICY sql_reader_scope ON telemetry.%I FOR SELECT TO telemetry_sql_reader USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''error''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY sql_reader_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''error''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY['daily_active_users','hourly_active_users'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='sql_reader_scope') THEN
   EXECUTE format('CREATE POLICY sql_reader_scope ON telemetry.%I FOR SELECT TO telemetry_sql_reader USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''event''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND retain_until > statement_timestamp())',relation);
  ELSE
   EXECUTE format('ALTER POLICY sql_reader_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''event''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND retain_until > statement_timestamp())',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY['identity_links','profile_records'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='sql_reader_scope') THEN
   EXECUTE format('CREATE POLICY sql_reader_scope ON telemetry.%I FOR SELECT TO telemetry_sql_reader USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND ''event''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY sql_reader_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND ''event''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;

 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.source_maps'::regclass AND polname='query_scope') THEN
  CREATE POLICY query_scope ON telemetry.source_maps TO telemetry_query
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]))
   WITH CHECK (project_id=(SELECT current_setting('telemetry.project_id',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;

 FOREACH relation IN ARRAY ARRAY['alert_rules','alert_deliveries','alert_outbox'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='query_scope') THEN
   EXECUTE format('CREATE POLICY query_scope ON telemetry.%I TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true))) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)))',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY['identity_links','identity_history','profile_records'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='collector_env_scope') THEN
   EXECUTE format('CREATE POLICY collector_env_scope ON telemetry.%I TO telemetry_collector USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true))) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)))',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='query_env_scope') THEN
   EXECUTE format('CREATE POLICY query_env_scope ON telemetry.%I TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true))) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)))',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY['alert_rules','alert_outbox','alert_deliveries','event_rollups_hourly','trace_rollups_hourly','error_issues','issue_shards'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='worker_all') THEN
   EXECUTE format('CREATE POLICY worker_all ON telemetry.%I TO telemetry_worker USING (true) WITH CHECK (true)',relation);
  END IF;
 END LOOP;

 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.control_settings'::regclass AND polname='control_read') THEN
  CREATE POLICY control_read ON telemetry.control_settings FOR SELECT TO telemetry_collector, telemetry_query, telemetry_worker USING (true);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.control_settings'::regclass AND polname='control_admin') THEN
  CREATE POLICY control_admin ON telemetry.control_settings TO telemetry_query
   USING ((SELECT current_setting('telemetry.admin',true))='true')
   WITH CHECK ((SELECT current_setting('telemetry.admin',true))='true');
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.control_audit'::regclass AND polname='control_audit_admin') THEN
  CREATE POLICY control_audit_admin ON telemetry.control_audit TO telemetry_query
   USING ((SELECT current_setting('telemetry.admin',true))='true')
   WITH CHECK ((SELECT current_setting('telemetry.admin',true))='true');
 END IF;
END $$;

DROP FUNCTION IF EXISTS telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],timestamptz[],jsonb[],jsonb[],jsonb[],text[]);
DROP FUNCTION IF EXISTS telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]);
CREATE FUNCTION telemetry.record_event_aggregates(
 p_project_id text,
 p_environment text,
 p_service text,
 p_source text,
 p_release text,
 p_now timestamptz,
 p_retain timestamptz,
 p_ids text[],
 p_kinds text[],
 p_names text[],
 p_contexts jsonb[],
 p_errors jsonb[],
 p_fingerprints text[]
) RETURNS jsonb
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_bucket timestamptz;
 v_day date;
 v_shard smallint;
 v_has_identity boolean := false;
 v_has_anonymous boolean;
 v_users jsonb;
 v_epochs jsonb;
 v_has_actor boolean := false;
 v_new_fps text[] := ARRAY[]::text[];
 v_reg_fps text[] := ARRAY[]::text[];
BEGIN
 v_bucket := date_trunc('hour', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 v_day := (p_now AT TIME ZONE 'UTC')::date;
 v_shard := (abs(pg_backend_pid()) & 15)::smallint;

 INSERT INTO telemetry.event_rollups_hourly
  (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until,first_expiry,has_anonymous_device)
 SELECT p_project_id,p_environment,v_bucket,p_service,p_source,g.kind,g.name,v_shard,g.cnt,p_retain,p_retain,g.anonymous_device
 FROM (
  SELECT u.kind, u.name, count(*)::bigint AS cnt,
         bool_or(NULLIF(u.ctx->>'user_id','') IS NULL AND NULLIF(u.ctx->>'device_id','') IS NOT NULL) AS anonymous_device
  FROM unnest(p_kinds,p_names,p_contexts) AS u(kind,name,ctx)
  GROUP BY u.kind, u.name
  ORDER BY u.kind COLLATE "C", u.name COLLATE "C"
 ) g
 ON CONFLICT (project_id,environment,bucket_hour,service,source,kind,name,shard_id)
 DO UPDATE SET event_count = telemetry.event_rollups_hourly.event_count + EXCLUDED.event_count,
               first_expiry = LEAST(COALESCE(telemetry.event_rollups_hourly.first_expiry, v_bucket + interval '24 hours'), p_retain),
               has_anonymous_device = telemetry.event_rollups_hourly.has_anonymous_device OR EXCLUDED.has_anonymous_device,
               retain_until = GREATEST(telemetry.event_rollups_hourly.retain_until, EXCLUDED.retain_until);

 SELECT
  COALESCE(bool_or(NULLIF(u.ctx->>'device_id','') IS NOT NULL AND NULLIF(u.ctx->>'user_id','') IS NOT NULL), false),
  bool_or(NULLIF(u.ctx->>'device_id','') IS NOT NULL AND NULLIF(u.ctx->>'user_id','') IS NULL),
  COALESCE(bool_or(u.kind='event' AND COALESCE(NULLIF(u.ctx->>'user_id',''), NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id','')) IS NOT NULL), false)
 INTO v_has_identity, v_has_anonymous, v_has_actor
 FROM unnest(p_contexts,p_kinds) AS u(ctx,kind)
 WHERE u.ctx IS NOT NULL;

 IF v_has_anonymous THEN
  SELECT jsonb_object_agg(i.device_id,i.user_id),
         jsonb_object_agg(i.device_id,i.identity_epoch) FILTER (WHERE i.identity_epoch<>0)
  INTO v_users,v_epochs
  FROM telemetry.identity_links i
  WHERE i.project_id=p_project_id AND i.environment=p_environment
    AND i.device_id=ANY(ARRAY(
     SELECT DISTINCT NULLIF(ctx->>'device_id','') FROM unnest(p_contexts) AS u(ctx)
     WHERE NULLIF(ctx->>'user_id','') IS NULL AND NULLIF(ctx->>'device_id','') IS NOT NULL
    ));
 END IF;

 IF p_source = 'server' AND v_has_identity THEN
  WITH linked AS (
   INSERT INTO telemetry.identity_links
    (project_id,environment,device_id,user_id,first_linked_at,last_linked_at)
   SELECT p_project_id,p_environment,g.device_id,g.user_id,p_now,p_now
   FROM (
    SELECT u.ctx->>'device_id' AS device_id, min(u.ctx->>'user_id') AS user_id
    FROM unnest(p_contexts) AS u(ctx)
    WHERE NULLIF(u.ctx->>'device_id','') IS NOT NULL AND NULLIF(u.ctx->>'user_id','') IS NOT NULL
    GROUP BY u.ctx->>'device_id'
    HAVING min(u.ctx->>'user_id')=max(u.ctx->>'user_id')
   ) g
   ORDER BY g.device_id COLLATE "C"
   ON CONFLICT (project_id,environment,device_id)
   DO UPDATE SET user_id = EXCLUDED.user_id,
                 last_linked_at = GREATEST(telemetry.identity_links.last_linked_at, EXCLUDED.last_linked_at)
   WHERE telemetry.identity_links.user_id IS DISTINCT FROM EXCLUDED.user_id
      OR telemetry.identity_links.last_linked_at < EXCLUDED.last_linked_at - interval '5 minutes'
   RETURNING device_id,user_id,identity_epoch
  )
  SELECT COALESCE(v_users,'{}'::jsonb) || COALESCE(jsonb_object_agg(device_id,user_id),'{}'::jsonb)
  INTO v_users FROM linked WHERE v_has_anonymous AND identity_epoch=0;
 END IF;

 IF v_has_actor THEN
  WITH actors AS MATERIALIZED (
   SELECT DISTINCT u.name,
          md5(${batchAnalyticsActorSql}) AS user_hash
   FROM unnest(p_names,p_contexts,p_kinds) AS u(name,ctx,kind)
   WHERE u.kind='event' AND u.ctx IS NOT NULL
     AND ${batchActorSql} IS NOT NULL
  ),
  ins_dau AS (
   INSERT INTO telemetry.daily_active_users
    (project_id,environment,day,service,event_name,user_hash,retain_until,kind)
   SELECT p_project_id,p_environment,v_day,p_service,a.name,a.user_hash,p_retain,'event'
   FROM actors a
   ORDER BY a.name COLLATE "C", a.user_hash COLLATE "C"
   ON CONFLICT (project_id,environment,day,service,event_name,user_hash)
   DO UPDATE SET retain_until=EXCLUDED.retain_until
   WHERE telemetry.daily_active_users.retain_until < EXCLUDED.retain_until
  )
  INSERT INTO telemetry.hourly_active_users
   (project_id,environment,bucket_hour,service,event_name,user_hash,retain_until,kind)
  SELECT p_project_id,p_environment,v_bucket,p_service,a.name,a.user_hash,p_retain,'event'
  FROM actors a
  ORDER BY a.name COLLATE "C", a.user_hash COLLATE "C"
  ON CONFLICT (project_id,environment,bucket_hour,service,event_name,user_hash)
  DO UPDATE SET retain_until=EXCLUDED.retain_until
  WHERE telemetry.hourly_active_users.retain_until < EXCLUDED.retain_until;
 END IF;

 IF EXISTS (SELECT 1 FROM unnest(p_kinds,p_fingerprints) AS u(kind,fp) WHERE u.kind='error' AND u.fp IS NOT NULL) THEN
  INSERT INTO telemetry.issue_shards
   (project_id,environment,fingerprint,shard_id,service,event_count,last_seen_at)
  SELECT p_project_id,p_environment,g.fp,v_shard,p_service,g.cnt,p_now
  FROM (
   SELECT u.fp, count(*)::bigint AS cnt
   FROM unnest(p_kinds,p_fingerprints) AS u(kind,fp)
   WHERE u.kind='error' AND u.fp IS NOT NULL
   GROUP BY u.fp
   ORDER BY u.fp COLLATE "C"
  ) g
  ON CONFLICT (project_id,environment,fingerprint,shard_id)
  DO UPDATE SET event_count = telemetry.issue_shards.event_count + EXCLUDED.event_count,
                last_seen_at = GREATEST(telemetry.issue_shards.last_seen_at, EXCLUDED.last_seen_at);

  INSERT INTO telemetry.issue_affected_users
   (project_id,environment,fingerprint,user_hash,service,first_seen_at)
  SELECT DISTINCT p_project_id,p_environment,u.fp,
         COALESCE('u:' || md5(${batchUser}), 'd:' || md5(${batchDevice}), 's:' || md5(${batchSession})),
         p_service,p_now
  FROM unnest(p_kinds,p_fingerprints,p_contexts) AS u(kind,fp,ctx)
  WHERE u.kind='error' AND u.fp IS NOT NULL AND u.ctx IS NOT NULL
    AND ${batchActorSql} IS NOT NULL
  ON CONFLICT DO NOTHING;

  WITH dedup AS (
   SELECT DISTINCT ON (u.fp)
    u.fp,
    u.id,
    COALESCE(u.err->>'type','Error') AS err_type,
    NULLIF(u.err->>'code','') AS err_code,
    NULLIF(u.err->>'safe_message','') AS safe_msg,
    CASE WHEN jsonb_typeof(u.err->'frames')='array' AND jsonb_array_length(u.err->'frames')>0
         THEN u.err->'frames'->0 ELSE NULL END AS top_frame
   FROM unnest(p_ids,p_kinds,p_fingerprints,p_errors) AS u(id,kind,fp,err)
   WHERE u.kind='error' AND u.fp IS NOT NULL
   ORDER BY u.fp, u.id DESC
  ),
  inserted_new AS (
   INSERT INTO telemetry.error_issues
    (project_id,environment,fingerprint,service,error_type,error_code,safe_message,top_frame,status,regression_count,first_seen_at,last_seen_at,last_event_id,last_release,last_source,updated_at)
   SELECT p_project_id,p_environment,d.fp,p_service,d.err_type,d.err_code,d.safe_msg,d.top_frame,'open',0,p_now,p_now,d.id,p_release,p_source,p_now
   FROM dedup d
   ORDER BY d.fp COLLATE "C"
   ON CONFLICT (project_id,environment,fingerprint) DO NOTHING
   RETURNING fingerprint, error_type, error_code, safe_message, last_event_id, last_release, regression_count
  ),
  new_triggers AS (
   INSERT INTO telemetry.alert_outbox
    (id,project_id,environment,service,kind,source,fingerprint,payload,created_at)
   SELECT gen_random_uuid(), p_project_id, p_environment, p_service, 'new_issue', p_source, n.fingerprint,
          jsonb_build_object(
           'fingerprint', n.fingerprint,
           'service', p_service,
           'error_type', n.error_type,
           'error_code', n.error_code,
           'safe_message', n.safe_message,
           'event_id', n.last_event_id,
           'release', n.last_release,
           'regression_count', n.regression_count
          ),
          p_now
   FROM inserted_new n
   RETURNING fingerprint
  )
  SELECT COALESCE(array_agg(fingerprint), ARRAY[]::text[]) INTO v_new_fps FROM new_triggers;

  WITH dedup AS (
   SELECT DISTINCT ON (u.fp COLLATE "C")
    u.fp,
    u.id,
    NULLIF(u.err->>'safe_message','') AS safe_msg,
    CASE WHEN jsonb_typeof(u.err->'frames')='array' AND jsonb_array_length(u.err->'frames')>0
         THEN u.err->'frames'->0 ELSE NULL END AS top_frame
   FROM unnest(p_ids,p_kinds,p_fingerprints,p_errors) AS u(id,kind,fp,err)
   WHERE u.kind='error' AND u.fp IS NOT NULL AND NOT (u.fp = ANY(v_new_fps))
   ORDER BY u.fp COLLATE "C", u.id DESC
  ),
  regressed AS (
   UPDATE telemetry.error_issues i
   SET status = 'open',
       resolved_at = NULL,
       resolved_in_release = NULL,
       regression_count = i.regression_count + 1,
       safe_message = COALESCE(d.safe_msg, i.safe_message),
       top_frame = COALESCE(d.top_frame, i.top_frame),
       last_seen_at = GREATEST(i.last_seen_at, p_now),
       last_event_id = CASE WHEN p_now >= i.last_seen_at THEN d.id ELSE i.last_event_id END,
       last_release = CASE WHEN p_now >= i.last_seen_at THEN p_release ELSE i.last_release END,
       last_source = CASE WHEN p_now >= i.last_seen_at THEN p_source ELSE i.last_source END,
       updated_at = GREATEST(i.updated_at, p_now)
   FROM dedup d
   WHERE i.project_id = p_project_id
     AND i.environment = p_environment
     AND i.fingerprint = d.fp
     AND i.status = 'resolved'
     AND (
      i.resolved_in_release IS NULL
      OR p_release = i.resolved_in_release
      OR (p_release IS DISTINCT FROM i.last_release AND NOT EXISTS (
       SELECT 1 FROM telemetry.telemetry_events prior
       WHERE prior.project_id=p_project_id AND prior.environment=p_environment AND prior.service=p_service
        AND prior.kind='error' AND prior.fingerprint=d.fp AND prior.source=p_source AND prior.release=p_release
        AND prior.received_at <= i.resolved_at AND prior.retain_until > p_now AND prior.event_id <> ALL(p_ids)
      ))
     )
   RETURNING i.fingerprint, i.error_type, i.error_code, i.safe_message, i.last_event_id, i.last_release, i.regression_count
  ),
  reg_triggers AS (
   INSERT INTO telemetry.alert_outbox
    (id,project_id,environment,service,kind,source,fingerprint,payload,created_at)
   SELECT gen_random_uuid(), p_project_id, p_environment, p_service, 'issue_regression', p_source, r.fingerprint,
          jsonb_build_object(
           'fingerprint', r.fingerprint,
           'service', p_service,
           'error_type', r.error_type,
           'error_code', r.error_code,
           'safe_message', r.safe_message,
           'event_id', r.last_event_id,
           'release', r.last_release,
           'regression_count', r.regression_count
          ),
          p_now
   FROM regressed r
   RETURNING fingerprint
  )
  SELECT COALESCE(array_agg(fingerprint), ARRAY[]::text[]) INTO v_reg_fps FROM reg_triggers;

  WITH dedup AS (
   SELECT DISTINCT ON (u.fp COLLATE "C")
    u.fp,
    u.id,
    NULLIF(u.err->>'safe_message','') AS safe_msg,
    CASE WHEN jsonb_typeof(u.err->'frames')='array' AND jsonb_array_length(u.err->'frames')>0
         THEN u.err->'frames'->0 ELSE NULL END AS top_frame
   FROM unnest(p_ids,p_kinds,p_fingerprints,p_errors) AS u(id,kind,fp,err)
   WHERE u.kind='error' AND u.fp IS NOT NULL
     AND NOT (u.fp = ANY(v_new_fps))
     AND NOT (u.fp = ANY(v_reg_fps))
   ORDER BY u.fp COLLATE "C", u.id DESC
  )
  UPDATE telemetry.error_issues i
  SET safe_message = COALESCE(d.safe_msg, i.safe_message),
      top_frame = COALESCE(d.top_frame, i.top_frame),
      last_seen_at = GREATEST(i.last_seen_at, p_now),
      last_event_id = CASE WHEN i.status <> 'resolved' AND p_now >= i.last_seen_at THEN d.id ELSE i.last_event_id END,
      last_release = CASE WHEN i.status <> 'resolved' AND p_now >= i.last_seen_at THEN p_release ELSE i.last_release END,
      last_source = CASE WHEN i.status <> 'resolved' AND p_now >= i.last_seen_at THEN p_source ELSE i.last_source END,
      updated_at = GREATEST(i.updated_at, p_now)
  FROM dedup d
  WHERE i.project_id = p_project_id
    AND i.environment = p_environment
    AND i.fingerprint = d.fp
    AND i.last_seen_at <= p_now;
 END IF;
 RETURN v_epochs;
END $$;

CREATE OR REPLACE FUNCTION telemetry.record_trace_rollups(
 p_project_id text,
 p_environment text,
 p_now timestamptz,
 p_retain timestamptz,
 p_span_ids text[],
 p_services text[],
 p_names text[],
 p_status_codes integer[],
 p_duration_ns numeric[]
) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_bucket timestamptz;
 v_shard smallint;
BEGIN
 v_bucket := date_trunc('hour', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 v_shard := (abs(pg_backend_pid()) & 15)::smallint;
 INSERT INTO telemetry.trace_rollups_hourly
  (project_id,environment,bucket_hour,service,name,status_code,shard_id,span_count,error_count,duration_sum_ns,duration_max_ns,hist_buckets,retain_until,first_expiry)
 SELECT p_project_id,p_environment,v_bucket,g.service,g.name,g.status_code,v_shard,
        g.cnt,g.err_cnt,g.dur_sum,g.dur_max,
        g.hist_buckets,
        p_retain,p_retain
 FROM (
  SELECT
   u.service,
   u.name,
   u.status_code,
   count(*)::bigint AS cnt,
   (count(*) FILTER (WHERE u.status_code = 2))::bigint AS err_cnt,
   sum(u.dur)::numeric(30,0) AS dur_sum,
   max(u.dur)::numeric(20,0) AS dur_max,
   ARRAY[${traceHistogramCounts('u.dur')}] AS hist_buckets
  FROM unnest(p_services,p_names,p_status_codes,p_duration_ns) AS u(service,name,status_code,dur)
  GROUP BY u.service, u.name, u.status_code
  ORDER BY u.service COLLATE "C", u.name COLLATE "C", u.status_code
 ) g
 ON CONFLICT (project_id,environment,bucket_hour,service,name,status_code,shard_id)
 DO UPDATE SET
  span_count = telemetry.trace_rollups_hourly.span_count + EXCLUDED.span_count,
  error_count = telemetry.trace_rollups_hourly.error_count + EXCLUDED.error_count,
  duration_sum_ns = telemetry.trace_rollups_hourly.duration_sum_ns + EXCLUDED.duration_sum_ns,
  duration_max_ns = GREATEST(telemetry.trace_rollups_hourly.duration_max_ns, EXCLUDED.duration_max_ns),
  hist_buckets = ARRAY[
   telemetry.trace_rollups_hourly.hist_buckets[1] + EXCLUDED.hist_buckets[1],
   telemetry.trace_rollups_hourly.hist_buckets[2] + EXCLUDED.hist_buckets[2],
   telemetry.trace_rollups_hourly.hist_buckets[3] + EXCLUDED.hist_buckets[3],
   telemetry.trace_rollups_hourly.hist_buckets[4] + EXCLUDED.hist_buckets[4],
   telemetry.trace_rollups_hourly.hist_buckets[5] + EXCLUDED.hist_buckets[5],
   telemetry.trace_rollups_hourly.hist_buckets[6] + EXCLUDED.hist_buckets[6],
   telemetry.trace_rollups_hourly.hist_buckets[7] + EXCLUDED.hist_buckets[7],
   telemetry.trace_rollups_hourly.hist_buckets[8] + EXCLUDED.hist_buckets[8],
   telemetry.trace_rollups_hourly.hist_buckets[9] + EXCLUDED.hist_buckets[9],
   telemetry.trace_rollups_hourly.hist_buckets[10] + EXCLUDED.hist_buckets[10],
   telemetry.trace_rollups_hourly.hist_buckets[11] + EXCLUDED.hist_buckets[11],
   telemetry.trace_rollups_hourly.hist_buckets[12] + EXCLUDED.hist_buckets[12]
  ],
  first_expiry = LEAST(COALESCE(telemetry.trace_rollups_hourly.first_expiry, v_bucket + interval '24 hours'), p_retain),
  retain_until = GREATEST(telemetry.trace_rollups_hourly.retain_until, EXCLUDED.retain_until);
END $$;

CREATE OR REPLACE FUNCTION telemetry.record_llm_rollups(
 p_project_id text,
 p_environment text,
 p_now timestamptz,
 p_retain timestamptz,
 p_services text[],
 p_status_codes integer[],
 p_duration_ns numeric[],
 p_payloads jsonb[]
) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_bucket timestamptz;
 v_shard smallint;
BEGIN
 v_bucket := date_trunc('hour', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
 v_shard := (abs(pg_backend_pid()) & 15)::smallint;
 INSERT INTO telemetry.llm_rollups_hourly
  (project_id,environment,bucket_hour,service,provider,model,api_key_id,shard_id,
   request_count,error_count,fallback_count,input_tokens,cached_input_tokens,output_tokens,
   reasoning_tokens,total_tokens,cost_micro_usd,ttft_count,ttft_buckets,ttft_max_ms,
   duration_buckets,duration_max_ns,retain_until,first_expiry)
 SELECT p_project_id,p_environment,v_bucket,g.service,g.provider,g.model,g.api_key_id,v_shard,
        g.req_cnt,g.err_cnt,g.fb_cnt,g.in_tok,g.cached_tok,g.out_tok,g.reason_tok,g.tot_tok,
        g.cost_usd,g.ttft_cnt,g.ttft_buckets,g.ttft_max,g.dur_buckets,g.dur_max,p_retain,p_retain
 FROM (
  WITH parsed AS (
   SELECT
    u.service,
    u.status_code,
    u.dur,
    COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.provider' LIMIT 1), '') AS provider,
    COALESCE(
     (SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.response_model' LIMIT 1),
     (SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.model' LIMIT 1),
     (SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.request_model' LIMIT 1),
     ''
    ) AS model,
    COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.api_key_id' LIMIT 1), '') AS api_key_id,
    COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.fallback_from' LIMIT 1), '') AS fallback_from,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.input_tokens' LIMIT 1), 0) AS input_tokens,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.cached_input_tokens' LIMIT 1), 0) AS cached_input_tokens,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.output_tokens' LIMIT 1), 0) AS output_tokens,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.reasoning_tokens' LIMIT 1), 0) AS reasoning_tokens,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.total_tokens' LIMIT 1), 0) AS total_tokens,
    COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.cost_micro_usd' LIMIT 1), 0) AS cost_micro_usd,
    COALESCE(
     (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='llm.ttft_ms' LIMIT 1),
     (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(u.payload->'attributes') a WHERE a->>'key'='stream.first_chunk_ms' LIMIT 1)
    ) AS ttft_ms
   FROM unnest(p_services,p_status_codes,p_duration_ns,p_payloads) AS u(service,status_code,dur,payload)
  )
  SELECT
   service,provider,model,api_key_id,
   count(*)::bigint AS req_cnt,
   (count(*) FILTER (WHERE status_code = 2))::bigint AS err_cnt,
   (count(*) FILTER (WHERE fallback_from <> ''))::bigint AS fb_cnt,
   sum(input_tokens)::bigint AS in_tok,
   sum(cached_input_tokens)::bigint AS cached_tok,
   sum(output_tokens)::bigint AS out_tok,
   sum(reasoning_tokens)::bigint AS reason_tok,
   sum(total_tokens)::bigint AS tot_tok,
   sum(cost_micro_usd)::bigint AS cost_usd,
   (count(*) FILTER (WHERE ttft_ms IS NOT NULL))::bigint AS ttft_cnt,
   ARRAY[${traceHistogramCounts('(ttft_ms * 1000000.0)')}] AS ttft_buckets,
   COALESCE(max(ttft_ms), 0)::double precision AS ttft_max,
   ARRAY[${traceHistogramCounts('dur')}] AS dur_buckets,
   max(dur)::numeric(20,0) AS dur_max
  FROM parsed
  WHERE provider <> ''
  GROUP BY service,provider,model,api_key_id
  ORDER BY service COLLATE "C",provider COLLATE "C",model COLLATE "C",api_key_id COLLATE "C"
 ) g
 ON CONFLICT (project_id,environment,bucket_hour,service,provider,model,api_key_id,shard_id)
 DO UPDATE SET
  request_count = telemetry.llm_rollups_hourly.request_count + EXCLUDED.request_count,
  error_count = telemetry.llm_rollups_hourly.error_count + EXCLUDED.error_count,
  fallback_count = telemetry.llm_rollups_hourly.fallback_count + EXCLUDED.fallback_count,
  input_tokens = telemetry.llm_rollups_hourly.input_tokens + EXCLUDED.input_tokens,
  cached_input_tokens = telemetry.llm_rollups_hourly.cached_input_tokens + EXCLUDED.cached_input_tokens,
  output_tokens = telemetry.llm_rollups_hourly.output_tokens + EXCLUDED.output_tokens,
  reasoning_tokens = telemetry.llm_rollups_hourly.reasoning_tokens + EXCLUDED.reasoning_tokens,
  total_tokens = telemetry.llm_rollups_hourly.total_tokens + EXCLUDED.total_tokens,
  cost_micro_usd = telemetry.llm_rollups_hourly.cost_micro_usd + EXCLUDED.cost_micro_usd,
  ttft_count = telemetry.llm_rollups_hourly.ttft_count + EXCLUDED.ttft_count,
  ttft_buckets = ARRAY[
   telemetry.llm_rollups_hourly.ttft_buckets[1] + EXCLUDED.ttft_buckets[1],
   telemetry.llm_rollups_hourly.ttft_buckets[2] + EXCLUDED.ttft_buckets[2],
   telemetry.llm_rollups_hourly.ttft_buckets[3] + EXCLUDED.ttft_buckets[3],
   telemetry.llm_rollups_hourly.ttft_buckets[4] + EXCLUDED.ttft_buckets[4],
   telemetry.llm_rollups_hourly.ttft_buckets[5] + EXCLUDED.ttft_buckets[5],
   telemetry.llm_rollups_hourly.ttft_buckets[6] + EXCLUDED.ttft_buckets[6],
   telemetry.llm_rollups_hourly.ttft_buckets[7] + EXCLUDED.ttft_buckets[7],
   telemetry.llm_rollups_hourly.ttft_buckets[8] + EXCLUDED.ttft_buckets[8],
   telemetry.llm_rollups_hourly.ttft_buckets[9] + EXCLUDED.ttft_buckets[9],
   telemetry.llm_rollups_hourly.ttft_buckets[10] + EXCLUDED.ttft_buckets[10],
   telemetry.llm_rollups_hourly.ttft_buckets[11] + EXCLUDED.ttft_buckets[11],
   telemetry.llm_rollups_hourly.ttft_buckets[12] + EXCLUDED.ttft_buckets[12]
  ],
  ttft_max_ms = GREATEST(telemetry.llm_rollups_hourly.ttft_max_ms, EXCLUDED.ttft_max_ms),
  duration_buckets = ARRAY[
   telemetry.llm_rollups_hourly.duration_buckets[1] + EXCLUDED.duration_buckets[1],
   telemetry.llm_rollups_hourly.duration_buckets[2] + EXCLUDED.duration_buckets[2],
   telemetry.llm_rollups_hourly.duration_buckets[3] + EXCLUDED.duration_buckets[3],
   telemetry.llm_rollups_hourly.duration_buckets[4] + EXCLUDED.duration_buckets[4],
   telemetry.llm_rollups_hourly.duration_buckets[5] + EXCLUDED.duration_buckets[5],
   telemetry.llm_rollups_hourly.duration_buckets[6] + EXCLUDED.duration_buckets[6],
   telemetry.llm_rollups_hourly.duration_buckets[7] + EXCLUDED.duration_buckets[7],
   telemetry.llm_rollups_hourly.duration_buckets[8] + EXCLUDED.duration_buckets[8],
   telemetry.llm_rollups_hourly.duration_buckets[9] + EXCLUDED.duration_buckets[9],
   telemetry.llm_rollups_hourly.duration_buckets[10] + EXCLUDED.duration_buckets[10],
   telemetry.llm_rollups_hourly.duration_buckets[11] + EXCLUDED.duration_buckets[11],
   telemetry.llm_rollups_hourly.duration_buckets[12] + EXCLUDED.duration_buckets[12]
  ],
  duration_max_ns = GREATEST(telemetry.llm_rollups_hourly.duration_max_ns, EXCLUDED.duration_max_ns),
  first_expiry = LEAST(COALESCE(telemetry.llm_rollups_hourly.first_expiry, v_bucket + interval '24 hours'), p_retain),
  retain_until = GREATEST(telemetry.llm_rollups_hourly.retain_until, EXCLUDED.retain_until);
END $$;

DROP FUNCTION IF EXISTS telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz);
DROP FUNCTION IF EXISTS telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz,boolean);
DROP FUNCTION IF EXISTS telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz,boolean,boolean);
CREATE OR REPLACE FUNCTION telemetry.mutate_user_profile_tx(
 p_project_id text,
 p_environment text,
 p_user_id text,
 p_device_id text,
 p_set jsonb,
 p_set_once jsonb,
 p_increment jsonb,
 p_unset text[],
 p_now timestamptz,
 p_require_ha boolean,
 p_unlink boolean,
 p_meta jsonb DEFAULT '{}'
) RETURNS TABLE(
 out_project_id text,
 out_environment text,
 out_user_id text,
 out_properties jsonb,
 out_first_seen_at timestamptz,
 out_last_seen_at timestamptz,
 out_updated_at timestamptz
)
 LANGUAGE plpgsql SECURITY INVOKER ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_existing jsonb;
 v_expires jsonb;
 v_collections jsonb;
 v_set jsonb;
 v_version integer;
 v_next jsonb;
 v_key text;
 v_val jsonb;
 v_cur numeric;
 v_delta numeric;
 v_key_count integer;
 v_first timestamptz;
 v_last timestamptz;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project_id,true),
         set_config('telemetry.environment',p_environment,true);

 IF p_unlink THEN
  UPDATE telemetry.identity_links SET user_id=NULL, last_linked_at=GREATEST(last_linked_at,p_now)
  WHERE project_id=p_project_id AND environment=p_environment AND device_id=p_device_id AND user_id=p_user_id;
  IF NOT FOUND THEN
   PERFORM telemetry.assert_safe_session(p_require_ha);
   RETURN QUERY SELECT u.project_id,u.environment,u.user_id,u.properties,u.first_seen_at,u.last_seen_at,u.updated_at
   FROM telemetry.user_profiles u
   WHERE u.project_id=p_project_id AND u.environment=p_environment AND u.user_id=p_user_id;
   RETURN;
  END IF;
 ELSIF p_device_id IS NOT NULL AND p_device_id <> '' THEN
  INSERT INTO telemetry.identity_links
   (project_id,environment,device_id,user_id,first_linked_at,last_linked_at)
  VALUES (p_project_id,p_environment,p_device_id,p_user_id,p_now,p_now)
  ON CONFLICT (project_id,environment,device_id)
  DO UPDATE SET user_id = EXCLUDED.user_id,
                last_linked_at = GREATEST(telemetry.identity_links.last_linked_at, EXCLUDED.last_linked_at)
  WHERE CASE WHEN p_meta->>'initial_binding' = 'true'
   THEN telemetry.identity_links.identity_epoch = 0 AND telemetry.identity_links.user_id = EXCLUDED.user_id
   ELSE telemetry.identity_links.user_id IS DISTINCT FROM EXCLUDED.user_id
     OR telemetry.identity_links.last_linked_at < EXCLUDED.last_linked_at - interval '5 minutes' END;
  IF NOT FOUND AND p_meta->>'initial_binding' = 'true' THEN
   RAISE EXCEPTION 'device_binding_conflict';
  END IF;
 END IF;

 INSERT INTO telemetry.profile_records
  (project_id,environment,user_id,properties,first_seen_at,last_seen_at,updated_at)
 VALUES (p_project_id,p_environment,p_user_id,'{}'::jsonb,p_now,p_now,p_now)
 ON CONFLICT (project_id,environment,user_id) DO NOTHING;

 SELECT up.properties, up.first_seen_at, up.last_seen_at,up.expires,up.collections
 INTO v_existing, v_first, v_last,v_expires,v_collections
 FROM telemetry.profile_records up
 WHERE up.project_id=p_project_id AND up.environment=p_environment AND up.user_id=p_user_id
 FOR UPDATE;

 p_now:=clock_timestamp();
 v_next := telemetry.live_fields(v_existing,v_expires,p_now);
 v_collections:=telemetry.live_fields(v_collections,v_expires,p_now);
 v_expires:=telemetry.live_fields(v_expires,v_expires,p_now);

 IF p_set_once IS NOT NULL AND jsonb_typeof(p_set_once) = 'object' THEN
  FOR v_key, v_val IN SELECT * FROM jsonb_each(p_set_once) LOOP
   IF NOT (v_next ? v_key) THEN
    v_next := jsonb_set(v_next, ARRAY[v_key], v_val, true);
   END IF;
  END LOOP;
 END IF;

 IF p_set IS NOT NULL AND jsonb_typeof(p_set) = 'object' THEN
  v_next := v_next || p_set;
 END IF;

 IF p_increment IS NOT NULL AND jsonb_typeof(p_increment) = 'object' THEN
  FOR v_key, v_val IN SELECT * FROM jsonb_each(p_increment) LOOP
   IF jsonb_typeof(v_val) = 'number' THEN
    v_delta := (v_val::text)::numeric;
    IF (v_next ? v_key) AND jsonb_typeof(v_next->v_key) = 'number' THEN
     v_cur := ((v_next->v_key)::text)::numeric;
    ELSE
     v_cur := 0;
    END IF;
    v_next := jsonb_set(v_next, ARRAY[v_key], to_jsonb(v_cur + v_delta), true);
   END IF;
  END LOOP;
 END IF;

 IF p_unset IS NOT NULL AND array_length(p_unset, 1) > 0 THEN
  v_next := v_next - p_unset;
 END IF;

 IF p_unset IS NOT NULL THEN
  v_collections:=v_collections-p_unset;
  v_expires:=v_expires-p_unset;
 END IF;
 FOR v_key, v_val IN SELECT * FROM jsonb_each(p_meta->'add') LOOP
  SELECT jsonb_agg(DISTINCT item ORDER BY item) INTO v_set FROM jsonb_array_elements(COALESCE(v_collections->v_key,'[]'::jsonb)||v_val) AS members(item);
  IF jsonb_array_length(v_set)>64 THEN RAISE EXCEPTION 'profile_limit_exceeded'; END IF;
  v_collections:=jsonb_set(v_collections,ARRAY[v_key],v_set);
 END LOOP;
 FOR v_key, v_val IN SELECT * FROM jsonb_each(p_meta->'remove') LOOP
  IF v_collections?v_key THEN
   v_collections:=jsonb_set(v_collections,ARRAY[v_key],(v_collections->v_key)-ARRAY(SELECT jsonb_array_elements_text(v_val)));
  END IF;
 END LOOP;
 IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_collections) k WHERE v_next?k) OR EXISTS(
 SELECT 1 FROM jsonb_object_keys(p_meta->'expires') k WHERE NOT ((v_next||v_collections)?k)) THEN
  RAISE EXCEPTION 'profile_field_conflict';
 END IF;
 v_expires:=jsonb_strip_nulls(v_expires||COALESCE(p_meta->'expires','{}'));
 SELECT count(*)::integer INTO v_key_count FROM jsonb_object_keys(v_next||v_collections);
 IF v_key_count > 64 OR octet_length((v_next||v_collections)::text) > 8192 THEN
  RAISE EXCEPTION 'profile_limit_exceeded';
 END IF;

 UPDATE telemetry.profile_records up
 SET properties = v_next,collections=v_collections,expires=v_expires,version=up.version+1,
     last_seen_at = GREATEST(up.last_seen_at, p_now),
     updated_at = p_now
 WHERE up.project_id=p_project_id AND up.environment=p_environment AND up.user_id=p_user_id
 RETURNING up.project_id, up.environment, up.user_id, telemetry.live_fields(up.properties,up.expires,p_now), up.first_seen_at, up.last_seen_at, up.updated_at,up.version
 INTO out_project_id, out_environment, out_user_id, out_properties, out_first_seen_at, out_last_seen_at, out_updated_at,v_version;
 INSERT INTO telemetry.profile_history(project_id,environment,user_id,version,actor,properties,collections,expires,changed_at)
 VALUES(p_project_id,p_environment,p_user_id,v_version,COALESCE(p_meta->>'actor','storage'),v_next,v_collections,v_expires,date_trunc('milliseconds',p_now));

 PERFORM telemetry.assert_safe_session(p_require_ha);
 RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION telemetry.eval_funnel_stream(
 p_steps integer,
 p_window_ms double precision,
 p_masks integer[],
 p_ts double precision[],
 p_groups text[]
) RETURNS TABLE(max_step integer, first_group text)
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_len integer;
 v_i integer;
 v_s integer;
 v_mask integer;
 v_ts double precision;
 v_prev double precision;
 v_best double precision[];
 v_max integer := -1;
 v_group text := NULL;
BEGIN
 v_len := COALESCE(array_length(p_masks, 1), 0);
 IF v_len = 0 OR p_steps <= 0 THEN
  max_step := -1;
  first_group := NULL;
  RETURN NEXT;
  RETURN;
 END IF;
 v_best := array_fill(NULL::double precision, ARRAY[p_steps]);
 FOR v_i IN 1..v_len LOOP
  v_mask := p_masks[v_i];
  v_ts := p_ts[v_i];
  FOR v_s IN REVERSE (p_steps - 1)..0 LOOP
   IF (v_mask & (1 << v_s)) <> 0 THEN
    IF v_s = 0 THEN
     v_best[1] := v_ts;
     IF v_max < 0 THEN
      v_max := 0;
      IF p_groups IS NOT NULL THEN
       v_group := COALESCE(NULLIF(p_groups[v_i], ''), 'unknown');
      END IF;
     END IF;
    ELSE
     v_prev := v_best[v_s];
     IF v_prev IS NOT NULL AND v_ts >= v_prev AND (v_ts - v_prev) <= p_window_ms THEN
      v_best[v_s + 1] := v_prev;
      IF v_s > v_max THEN
       v_max := v_s;
      END IF;
     END IF;
    END IF;
   END IF;
  END LOOP;
 END LOOP;
 max_step := v_max;
 first_group := v_group;
 RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION telemetry.eval_interval_stream(
 p_window_ms double precision,
 p_starts boolean[],
 p_ends boolean[],
 p_ts double precision[]
) RETURNS SETOF double precision
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE ROWS 2 SET search_path=pg_catalog AS $$
DECLARE
 v_len integer;
 v_i integer;
 v_pending double precision := NULL;
 v_ts double precision;
 v_diff double precision;
BEGIN
 v_len := COALESCE(array_length(p_ts, 1), 0);
 FOR v_i IN 1..v_len LOOP
  v_ts := p_ts[v_i];
  IF v_pending IS NOT NULL AND p_ends[v_i] AND v_ts >= v_pending THEN
   v_diff := v_ts - v_pending;
   IF v_diff <= p_window_ms THEN
    RETURN NEXT v_diff;
    v_pending := CASE WHEN p_starts[v_i] THEN v_ts ELSE NULL END;
    CONTINUE;
   END IF;
   v_pending := NULL;
  END IF;
  IF p_starts[v_i] THEN
   v_pending := v_ts;
  END IF;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION telemetry.eval_path_stream(
 p_direction text,
 p_is_route boolean,
 p_anchor_event text,
 p_anchor_route text,
 p_max_steps integer,
 p_gap_ms double precision,
 p_names text[],
 p_routes text[],
 p_ts double precision[]
) RETURNS SETOF text[]
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE ROWS 2 SET search_path=pg_catalog AS $$
DECLARE
 v_len integer;
 v_start integer := 1;
 v_i integer;
 v_a integer;
 v_j integer;
 v_k integer;
 v_rlen integer;
 v_lbl text;
 v_last text;
 v_seq text[];
 v_rev text[];
BEGIN
 v_len := COALESCE(array_length(p_names, 1), 0);
 IF v_len = 0 THEN
  RETURN;
 END IF;
 FOR v_i IN 1..v_len LOOP
  IF v_i = v_len OR (p_ts[v_i + 1] - p_ts[v_i]) > p_gap_ms THEN
   FOR v_a IN v_start..v_i LOOP
    IF p_names[v_a] = p_anchor_event AND (p_anchor_route IS NULL OR (p_routes IS NOT NULL AND p_routes[v_a] = p_anchor_route)) THEN
     v_seq := ARRAY[]::text[];
     v_last := NULL;
     IF p_direction = 'forward' THEN
      v_j := v_a;
      WHILE v_j <= v_i AND COALESCE(array_length(v_seq, 1), 0) < p_max_steps LOOP
       v_lbl := CASE WHEN p_is_route AND p_routes IS NOT NULL THEN COALESCE(NULLIF(p_routes[v_j], ''), p_names[v_j]) ELSE p_names[v_j] END;
       IF NOT (p_is_route AND v_last IS NOT NULL AND v_last = v_lbl) THEN
        v_seq := array_append(v_seq, v_lbl);
        v_last := v_lbl;
       END IF;
       v_j := v_j + 1;
      END LOOP;
     ELSE
      v_rev := ARRAY[]::text[];
      v_j := v_a;
      WHILE v_j >= v_start AND COALESCE(array_length(v_rev, 1), 0) < p_max_steps LOOP
       v_lbl := CASE WHEN p_is_route AND p_routes IS NOT NULL THEN COALESCE(NULLIF(p_routes[v_j], ''), p_names[v_j]) ELSE p_names[v_j] END;
       IF NOT (p_is_route AND v_last IS NOT NULL AND v_last = v_lbl) THEN
        v_rev := array_append(v_rev, v_lbl);
        v_last := v_lbl;
       END IF;
       v_j := v_j - 1;
      END LOOP;
      v_rlen := COALESCE(array_length(v_rev, 1), 0);
      IF v_rlen > 0 THEN
       FOR v_k IN REVERSE v_rlen..1 LOOP
        v_seq := array_append(v_seq, v_rev[v_k]);
       END LOOP;
      END IF;
     END IF;
     RETURN NEXT v_seq;
     EXIT;
    END IF;
   END LOOP;
   v_start := v_i + 1;
  END IF;
 END LOOP;
END $$;

REVOKE ALL ON FUNCTION telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.record_trace_rollups(text,text,timestamptz,timestamptz,text[],text[],text[],integer[],numeric[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.record_trace_rollups(text,text,timestamptz,timestamptz,text[],text[],text[],integer[],numeric[]) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.record_llm_rollups(text,text,timestamptz,timestamptz,text[],integer[],numeric[],jsonb[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.record_llm_rollups(text,text,timestamptz,timestamptz,text[],integer[],numeric[],jsonb[]) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz,boolean,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz,boolean,boolean,jsonb) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.eval_funnel_stream(integer,double precision,integer[],double precision[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_funnel_stream(integer,double precision,integer[],double precision[],text[]) TO telemetry_query;
REVOKE ALL ON FUNCTION telemetry.eval_interval_stream(double precision,boolean[],boolean[],double precision[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_interval_stream(double precision,boolean[],boolean[],double precision[]) TO telemetry_query;
REVOKE ALL ON FUNCTION telemetry.eval_path_stream(text,boolean,text,text,integer,double precision,text[],text[],double precision[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_path_stream(text,boolean,text,text,integer,double precision,text[],text[],double precision[]) TO telemetry_query;

REVOKE ALL ON telemetry.error_issues,telemetry.issue_shards,telemetry.issue_affected_users,
 telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.llm_rollups_hourly,telemetry.daily_active_users,telemetry.hourly_active_users,
 telemetry.source_maps,telemetry.alert_rules,telemetry.alert_outbox,telemetry.alert_deliveries,
 telemetry.control_settings,telemetry.control_audit,telemetry.identity_links,telemetry.identity_history,telemetry.profile_records,telemetry.ingest_rejections FROM PUBLIC;

GRANT USAGE ON SCHEMA telemetry TO telemetry_worker;
${adaptiveAlertSchema}
CREATE OR REPLACE FUNCTION telemetry.count_alert_window(p_rule_id uuid, p_as_of timestamptz) RETURNS bigint
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 ${alertWindowBounds}
 SELECT COALESCE(sum(n),0)::bigint FROM (
  SELECT r.event_count AS n
  FROM bounds b JOIN telemetry.event_rollups_hourly r USING (project_id,environment)
  WHERE b.kind IN ('error_threshold','event_threshold')
    AND r.kind=CASE WHEN b.kind='error_threshold' THEN 'error' ELSE 'event' END
    AND (b.service IS NULL OR b.service=r.service)
    AND (b.source='all' OR b.source=r.source)
    AND (b.event_name IS NULL OR b.event_name=r.name)
    AND r.retain_until > p_as_of AND r.bucket_hour >= b.lower_full AND r.bucket_hour < b.upper_full
  UNION ALL
  SELECT count(*)
  FROM bounds b JOIN telemetry.telemetry_events e USING (project_id,environment)
  WHERE b.kind IN ('error_threshold','event_threshold')
    AND e.kind=CASE WHEN b.kind='error_threshold' THEN 'error' ELSE 'event' END
    AND (b.service IS NULL OR b.service=e.service)
    AND (b.source='all' OR b.source=e.source)
    AND (b.event_name IS NULL OR b.event_name=e.name)
    AND e.retain_until > p_as_of AND e.received_at >= b.lower_bound AND e.received_at < p_as_of
    AND (e.received_at < b.lower_full OR e.received_at >= b.upper_full)
 ) AS counts
 $$;
REVOKE ALL ON FUNCTION telemetry.count_alert_window(uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.count_alert_window(uuid,timestamptz) TO telemetry_worker;
CREATE OR REPLACE FUNCTION telemetry.event_drop_window(p_rule_id uuid, p_as_of timestamptz)
 RETURNS TABLE(observed numeric,breached boolean)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH bounds AS (
  SELECT project_id,environment,service,event_name,source,threshold_value::text::numeric AS threshold,
         date_trunc('hour',p_as_of,'UTC') AS upper_bound,
         make_interval(hours => (window_seconds + 3599) / 3600) AS width
  FROM telemetry.alert_rules WHERE id=p_rule_id AND kind='event_drop' AND enabled
 ), hourly AS (
  SELECT r.bucket_hour,sum(r.event_count) AS total,
         bool_or(COALESCE(r.first_expiry,r.bucket_hour+interval '24 hours') <= p_as_of) AS recheck
  FROM bounds b JOIN telemetry.event_rollups_hourly r USING (project_id,environment)
  WHERE r.kind='event' AND (b.service IS NULL OR b.service=r.service)
    AND (b.event_name IS NULL OR b.event_name=r.name) AND (b.source='all' OR b.source=r.source)
    AND r.retain_until > p_as_of AND r.bucket_hour >= b.upper_bound - 2*b.width AND r.bucket_hour < b.upper_bound
  GROUP BY r.bucket_hour
 ), samples AS (
  SELECT h.bucket_hour >= b.upper_bound - b.width AS recent,
         CASE WHEN h.recheck THEN (
           SELECT count(*) FROM telemetry.telemetry_events e
           WHERE e.project_id=b.project_id AND e.environment=b.environment AND e.kind='event'
             AND (b.service IS NULL OR b.service=e.service) AND (b.event_name IS NULL OR b.event_name=e.name)
             AND (b.source='all' OR b.source=e.source) AND e.retain_until > p_as_of
             AND e.received_at >= h.bucket_hour AND e.received_at < h.bucket_hour + interval '1 hour'
         ) ELSE h.total END AS n
  FROM hourly h CROSS JOIN bounds b
 ), totals AS (
  SELECT COALESCE(sum(n) FILTER (WHERE recent),0) AS current_count,
         COALESCE(sum(n) FILTER (WHERE NOT recent),0) AS previous_count
  FROM samples
 )
 SELECT CASE WHEN previous_count > current_count THEN (previous_count-current_count)*100 / previous_count ELSE 0 END,
        previous_count > current_count AND threshold > 0 AND (previous_count-current_count)*100 >= previous_count*threshold
 FROM totals CROSS JOIN bounds
 $$;
REVOKE ALL ON FUNCTION telemetry.event_drop_window(uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.event_drop_window(uuid,timestamptz) TO telemetry_worker;
CREATE OR REPLACE FUNCTION telemetry.trace_alert_window(p_rule_id uuid, p_as_of timestamptz)
 RETURNS TABLE(hist_buckets bigint[],max_ns numeric)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 ${alertWindowBounds}, parts AS (
  SELECT r.hist_buckets,r.duration_max_ns
  FROM bounds b JOIN telemetry.trace_rollups_hourly r USING (project_id,environment)
  WHERE b.kind='trace_latency' AND (b.service IS NULL OR b.service=r.service)
    AND r.retain_until > p_as_of AND r.bucket_hour >= b.lower_full AND r.bucket_hour < b.upper_full
  UNION ALL
  SELECT ARRAY[${traceHistogramCounts('s.duration_ns')}],max(s.duration_ns)
  FROM bounds b JOIN telemetry.trace_spans s USING (project_id,environment)
  WHERE b.kind='trace_latency' AND (b.service IS NULL OR b.service=s.service)
    AND s.retain_until > p_as_of AND s.received_at >= b.lower_bound AND s.received_at < p_as_of
    AND (s.received_at < b.lower_full OR s.received_at >= b.upper_full)
 )
 SELECT ARRAY[${Array.from({ length: traceHistogramBoundsMs.length + 1 }, (_, i) => `COALESCE(sum(parts.hist_buckets[${i + 1}]),0)::bigint`).join(', ')}],COALESCE(max(duration_max_ns),0)
 FROM parts
 $$;
REVOKE ALL ON FUNCTION telemetry.trace_alert_window(uuid,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.trace_alert_window(uuid,timestamptz) TO telemetry_worker;
GRANT EXECUTE ON FUNCTION telemetry.sync_replica_available() TO telemetry_worker;
GRANT SELECT ON telemetry.schema_version TO telemetry_worker;

GRANT INSERT ON telemetry.identity_history TO telemetry_collector;
GRANT SELECT ON telemetry.identity_history TO telemetry_query;
GRANT SELECT,INSERT,UPDATE ON telemetry.error_issues,telemetry.issue_shards,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.llm_rollups_hourly,telemetry.identity_links,telemetry.profile_records TO telemetry_collector;
GRANT SELECT,INSERT ON telemetry.issue_affected_users,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.alert_outbox,telemetry.ingest_rejections TO telemetry_collector;
GRANT UPDATE (retain_until) ON telemetry.daily_active_users,telemetry.hourly_active_users TO telemetry_collector;
GRANT SELECT ON telemetry.control_settings TO telemetry_collector, telemetry_worker;

GRANT SELECT,UPDATE ON telemetry.error_issues TO telemetry_query;
GRANT SELECT ON telemetry.issue_shards,telemetry.issue_affected_users,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.llm_rollups_hourly,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.identity_links,telemetry.profile_records,telemetry.ingest_rejections TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.source_maps,telemetry.alert_rules TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.alert_deliveries,telemetry.alert_outbox TO telemetry_query;
GRANT SELECT,INSERT,UPDATE ON telemetry.control_settings TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.control_audit TO telemetry_query;

GRANT SELECT ON telemetry.error_issues,telemetry.issue_shards,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.llm_rollups_hourly,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.identity_links,telemetry.profile_records TO telemetry_sql_reader;

GRANT SELECT ON telemetry.alert_rules,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.error_issues,telemetry.issue_shards TO telemetry_worker;
GRANT SELECT,UPDATE ON telemetry.alert_outbox TO telemetry_worker;
GRANT SELECT,INSERT,UPDATE ON telemetry.alert_deliveries TO telemetry_worker;
`;
