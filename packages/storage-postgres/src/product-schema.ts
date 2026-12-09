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
CREATE INDEX IF NOT EXISTS trace_rollups_bucket_idx ON telemetry.trace_rollups_hourly
 (project_id, environment, bucket_hour, service);
CREATE INDEX IF NOT EXISTS trace_rollups_retain_idx ON telemetry.trace_rollups_hourly USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.daily_active_users (
 project_id text NOT NULL,
 environment text NOT NULL,
 day date NOT NULL,
 service text NOT NULL,
 event_name text NOT NULL,
 user_hash text NOT NULL,
 retain_until timestamptz NOT NULL,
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
 kind text NOT NULL CHECK (kind IN ('new_issue','issue_regression','error_threshold','trace_latency','event_threshold','event_drop')),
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
DO $$ DECLARE c record; BEGIN
 FOR c IN
  SELECT conname FROM pg_constraint
  WHERE conrelid='telemetry.alert_rules'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%kind IN%'
 LOOP
  EXECUTE format('ALTER TABLE telemetry.alert_rules DROP CONSTRAINT %I', c.conname);
 END LOOP;
 IF NOT EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid='telemetry.alert_rules'::regclass AND conname='alert_rules_kind_check'
 ) THEN
  ALTER TABLE telemetry.alert_rules
   ADD CONSTRAINT alert_rules_kind_check
   CHECK (kind IN ('new_issue','issue_regression','error_threshold','trace_latency','event_threshold','event_drop'));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS alert_rules_scope_idx ON telemetry.alert_rules
 (project_id, environment, enabled, kind);

CREATE TABLE IF NOT EXISTS telemetry.alert_outbox (
 id uuid PRIMARY KEY,
 project_id text NOT NULL,
 environment text NOT NULL,
 service text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('new_issue','issue_regression','test')),
 fingerprint text,
 rule_id uuid,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL,
 processed_at timestamptz
);
CREATE INDEX IF NOT EXISTS alert_outbox_pending_idx ON telemetry.alert_outbox
 (created_at) WHERE processed_at IS NULL;

CREATE TABLE IF NOT EXISTS telemetry.alert_deliveries (
 id uuid PRIMARY KEY,
 rule_id uuid NOT NULL,
 project_id text NOT NULL,
 environment text NOT NULL,
 dedupe_key text NOT NULL,
 channel_type text NOT NULL CHECK (channel_type IN ('webhook','feishu','dingtalk','slack')),
 status text NOT NULL CHECK (status IN ('pending','sent','failed','suppressed')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 last_http_status integer,
 last_error text,
 payload jsonb NOT NULL,
 cooldown_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL,
 sent_at timestamptz,
 retain_until timestamptz NOT NULL CHECK (retain_until > created_at)
);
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
 user_id text NOT NULL,
 first_linked_at timestamptz NOT NULL,
 last_linked_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, device_id)
);
CREATE INDEX IF NOT EXISTS identity_links_user_idx ON telemetry.identity_links
 (project_id, environment, user_id);

CREATE TABLE IF NOT EXISTS telemetry.hourly_active_users (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 event_name text NOT NULL,
 user_hash text NOT NULL,
 retain_until timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, bucket_hour, service, event_name, user_hash)
);
CREATE INDEX IF NOT EXISTS hau_bucket_idx ON telemetry.hourly_active_users
 (project_id, environment, bucket_hour, service, event_name);
CREATE INDEX IF NOT EXISTS hau_retain_idx ON telemetry.hourly_active_users USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.session_summaries (
 project_id text NOT NULL,
 environment text NOT NULL,
 bucket_hour timestamptz NOT NULL,
 service text NOT NULL,
 source text NOT NULL CHECK (source IN ('browser','server')),
 session_id text NOT NULL,
 actor_key text NOT NULL,
 user_id text,
 device_id text,
 first_received_at timestamptz NOT NULL,
 last_received_at timestamptz NOT NULL,
 min_occurred_at timestamptz NOT NULL,
 max_occurred_at timestamptz NOT NULL,
 event_count bigint NOT NULL DEFAULT 0 CHECK (event_count >= 0),
 page_view_count bigint NOT NULL DEFAULT 0 CHECK (page_view_count >= 0),
 non_leave_event_count bigint NOT NULL DEFAULT 0 CHECK (non_leave_event_count >= 0),
 has_error boolean NOT NULL DEFAULT false,
 page_leave_duration_ms double precision NOT NULL DEFAULT 0,
 platform text,
 device_type text,
 os text,
 browser text,
 utm_source text,
 release text,
 country text,
 region text,
 retain_until timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, bucket_hour, service, source, session_id, actor_key)
);
CREATE INDEX IF NOT EXISTS session_summaries_retain_idx ON telemetry.session_summaries USING brin (retain_until);

CREATE TABLE IF NOT EXISTS telemetry.user_profiles (
 project_id text NOT NULL,
 environment text NOT NULL,
 user_id text NOT NULL,
 properties jsonb NOT NULL DEFAULT '{}'::jsonb,
 first_seen_at timestamptz NOT NULL,
 last_seen_at timestamptz NOT NULL,
 updated_at timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, user_id)
);
CREATE INDEX IF NOT EXISTS user_profiles_updated_idx ON telemetry.user_profiles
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
  'event_rollups_hourly','trace_rollups_hourly','issue_shards','identity_links','user_profiles','session_summaries'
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
  'event_rollups_hourly','trace_rollups_hourly','daily_active_users','hourly_active_users','session_summaries',
  'source_maps','alert_rules','alert_outbox','alert_deliveries',
  'control_settings','control_audit','identity_links','user_profiles','ingest_rejections'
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
  'event_rollups_hourly','trace_rollups_hourly','daily_active_users','hourly_active_users','session_summaries','alert_outbox','ingest_rejections'
 ] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='collector_scope') THEN
   EXECUTE format('CREATE POLICY collector_scope ON telemetry.%I TO telemetry_collector USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY collector_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;

 FOREACH relation IN ARRAY ARRAY[
  'error_issues','issue_shards','issue_affected_users',
  'event_rollups_hourly','trace_rollups_hourly','daily_active_users','hourly_active_users','session_summaries','ingest_rejections'
 ] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='query_scope') THEN
   EXECUTE format('CREATE POLICY query_scope ON telemetry.%I TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY query_scope ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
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

 FOREACH relation IN ARRAY ARRAY['identity_links','user_profiles'] LOOP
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

DROP FUNCTION IF EXISTS telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]);
CREATE OR REPLACE FUNCTION telemetry.record_event_aggregates(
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
 p_occurred_ats timestamptz[],
 p_properties jsonb[],
 p_contexts jsonb[],
 p_errors jsonb[],
 p_fingerprints text[]
) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_bucket timestamptz;
 v_day date;
 v_shard smallint;
 v_triggers integer := 0;
 v_has_identity boolean := false;
 v_has_actor boolean := false;
 v_has_session boolean := false;
BEGIN
 v_bucket := date_trunc('hour', p_now);
 v_day := (p_now AT TIME ZONE 'UTC')::date;
 v_shard := (abs(pg_backend_pid()) & 15)::smallint;

 INSERT INTO telemetry.event_rollups_hourly
  (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until)
 SELECT p_project_id,p_environment,v_bucket,p_service,p_source,g.kind,g.name,v_shard,g.cnt,p_retain
 FROM (
  SELECT u.kind, u.name, count(*)::bigint AS cnt
  FROM unnest(p_kinds,p_names) AS u(kind,name)
  GROUP BY u.kind, u.name
  ORDER BY u.kind COLLATE "C", u.name COLLATE "C"
 ) g
 ON CONFLICT (project_id,environment,bucket_hour,service,source,kind,name,shard_id)
 DO UPDATE SET event_count = telemetry.event_rollups_hourly.event_count + EXCLUDED.event_count,
               retain_until = GREATEST(telemetry.event_rollups_hourly.retain_until, EXCLUDED.retain_until);

 SELECT
  COALESCE(bool_or(NULLIF(u.ctx->>'device_id','') IS NOT NULL AND NULLIF(u.ctx->>'user_id','') IS NOT NULL), false),
  COALESCE(bool_or(COALESCE(NULLIF(u.ctx->>'user_id',''), NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id','')) IS NOT NULL), false),
  COALESCE(bool_or(NULLIF(u.ctx->>'session_id','') IS NOT NULL), false)
 INTO v_has_identity, v_has_actor, v_has_session
 FROM unnest(p_contexts) AS u(ctx)
 WHERE u.ctx IS NOT NULL;

 IF v_has_identity THEN
  INSERT INTO telemetry.identity_links
   (project_id,environment,device_id,user_id,first_linked_at,last_linked_at)
  SELECT p_project_id,p_environment,g.device_id,g.user_id,p_now,p_now
  FROM (
   SELECT DISTINCT ON (NULLIF(u.ctx->>'device_id',''))
    NULLIF(u.ctx->>'device_id','') AS device_id,
    NULLIF(u.ctx->>'user_id','') AS user_id
   FROM unnest(p_ids,p_contexts) AS u(id,ctx)
   WHERE u.ctx IS NOT NULL
     AND NULLIF(u.ctx->>'device_id','') IS NOT NULL
     AND NULLIF(u.ctx->>'user_id','') IS NOT NULL
   ORDER BY NULLIF(u.ctx->>'device_id',''), u.id DESC
  ) g
  ORDER BY g.device_id COLLATE "C"
  ON CONFLICT (project_id,environment,device_id)
  DO UPDATE SET user_id = EXCLUDED.user_id,
                last_linked_at = GREATEST(telemetry.identity_links.last_linked_at, EXCLUDED.last_linked_at)
  WHERE telemetry.identity_links.user_id IS DISTINCT FROM EXCLUDED.user_id
     OR telemetry.identity_links.last_linked_at < EXCLUDED.last_linked_at - interval '5 minutes';
 END IF;

 IF v_has_actor THEN
  WITH actors AS MATERIALIZED (
   SELECT DISTINCT u.name,
          md5(COALESCE(NULLIF(u.ctx->>'user_id',''), il.user_id, NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id',''))) AS user_hash
   FROM unnest(p_names,p_contexts) AS u(name,ctx)
   LEFT JOIN telemetry.identity_links il
     ON il.project_id=p_project_id AND il.environment=p_environment
    AND NULLIF(u.ctx->>'user_id','') IS NULL
    AND il.device_id=NULLIF(u.ctx->>'device_id','')
   WHERE u.ctx IS NOT NULL
     AND COALESCE(NULLIF(u.ctx->>'user_id',''), il.user_id, NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id','')) IS NOT NULL
  ),
  ins_dau AS (
   INSERT INTO telemetry.daily_active_users
    (project_id,environment,day,service,event_name,user_hash,retain_until)
   SELECT p_project_id,p_environment,v_day,p_service,a.name,a.user_hash,p_retain
   FROM actors a
   ORDER BY a.name COLLATE "C", a.user_hash COLLATE "C"
   ON CONFLICT DO NOTHING
  )
  INSERT INTO telemetry.hourly_active_users
   (project_id,environment,bucket_hour,service,event_name,user_hash,retain_until)
  SELECT p_project_id,p_environment,v_bucket,p_service,a.name,a.user_hash,p_retain
  FROM actors a
  ORDER BY a.name COLLATE "C", a.user_hash COLLATE "C"
  ON CONFLICT DO NOTHING;
 END IF;

 IF v_has_session THEN
  WITH s_base AS MATERIALIZED (
   SELECT
    NULLIF(u.ctx->>'session_id','') AS session_id,
    COALESCE(NULLIF(u.ctx->>'user_id',''), il.user_id, NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id','')) AS actor_key,
    NULLIF(u.ctx->>'user_id','') AS user_id,
    NULLIF(u.ctx->>'device_id','') AS device_id,
    u.kind,
    u.name,
    u.occurred_at,
    u.props,
    u.ctx
   FROM unnest(p_kinds,p_names,p_occurred_ats,p_properties,p_contexts) AS u(kind,name,occurred_at,props,ctx)
   LEFT JOIN telemetry.identity_links il
     ON il.project_id=p_project_id AND il.environment=p_environment
    AND NULLIF(u.ctx->>'user_id','') IS NULL
    AND il.device_id=NULLIF(u.ctx->>'device_id','')
   WHERE u.ctx IS NOT NULL AND NULLIF(u.ctx->>'session_id','') IS NOT NULL
  ),
  s_first AS (
   SELECT DISTINCT ON (session_id, actor_key)
    session_id, actor_key, ctx
   FROM s_base
   ORDER BY session_id, actor_key, occurred_at ASC
  ),
  s_agg AS (
   SELECT
    session_id,
    actor_key,
    max(user_id) AS user_id,
    max(device_id) AS device_id,
    min(occurred_at) AS min_occ,
    max(occurred_at) AS max_occ,
    count(*)::bigint AS ev_cnt,
    (count(*) FILTER (WHERE name IN ('$pageview','page_view')))::bigint AS pv_cnt,
    (count(*) FILTER (WHERE kind = 'event' AND name <> 'page_leave'))::bigint AS non_leave_cnt,
    bool_or(kind = 'error') AS has_err,
    COALESCE(sum(CASE WHEN name = 'page_leave' AND (props->>'duration_ms') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (props->>'duration_ms')::double precision ELSE 0 END), 0)::double precision AS leave_ms,
    max(NULLIF(ctx->>'platform','')) AS fb_platform,
    max(NULLIF(ctx->>'device_type','')) AS fb_device_type,
    max(NULLIF(ctx->>'os','')) AS fb_os,
    max(NULLIF(ctx->>'browser','')) AS fb_browser,
    max(NULLIF(ctx->>'utm_source','')) AS fb_utm_source,
    max(NULLIF(ctx->>'country','')) AS fb_country,
    max(NULLIF(ctx->>'region','')) AS fb_region
   FROM s_base
   GROUP BY 1, 2
  )
  INSERT INTO telemetry.session_summaries
   (project_id,environment,bucket_hour,service,source,session_id,actor_key,user_id,device_id,
    first_received_at,last_received_at,min_occurred_at,max_occurred_at,
    event_count,page_view_count,non_leave_event_count,has_error,page_leave_duration_ms,
    platform,device_type,os,browser,utm_source,release,country,region,retain_until)
  SELECT p_project_id,p_environment,v_bucket,p_service,p_source,g.session_id,g.actor_key,g.user_id,g.device_id,
         p_now,p_now,g.min_occ,g.max_occ,
         g.ev_cnt,g.pv_cnt,g.non_leave_cnt,g.has_err,g.leave_ms,
         COALESCE(NULLIF(f.ctx->>'platform',''), g.fb_platform),
         COALESCE(NULLIF(f.ctx->>'device_type',''), g.fb_device_type),
         COALESCE(NULLIF(f.ctx->>'os',''), g.fb_os),
         COALESCE(NULLIF(f.ctx->>'browser',''), g.fb_browser),
         COALESCE(NULLIF(f.ctx->>'utm_source',''), g.fb_utm_source),
         NULLIF(p_release,''),
         COALESCE(NULLIF(f.ctx->>'country',''), g.fb_country),
         COALESCE(NULLIF(f.ctx->>'region',''), g.fb_region),
         p_retain
  FROM s_agg g
  JOIN s_first f ON f.session_id = g.session_id AND f.actor_key = g.actor_key
  ORDER BY g.session_id COLLATE "C", g.actor_key COLLATE "C"
  ON CONFLICT (project_id,environment,bucket_hour,service,source,session_id,actor_key)
  DO UPDATE SET
   user_id = COALESCE(telemetry.session_summaries.user_id, EXCLUDED.user_id),
   device_id = COALESCE(telemetry.session_summaries.device_id, EXCLUDED.device_id),
   first_received_at = LEAST(telemetry.session_summaries.first_received_at, EXCLUDED.first_received_at),
   last_received_at = GREATEST(telemetry.session_summaries.last_received_at, EXCLUDED.last_received_at),
   min_occurred_at = LEAST(telemetry.session_summaries.min_occurred_at, EXCLUDED.min_occurred_at),
   max_occurred_at = GREATEST(telemetry.session_summaries.max_occurred_at, EXCLUDED.max_occurred_at),
   event_count = telemetry.session_summaries.event_count + EXCLUDED.event_count,
   page_view_count = telemetry.session_summaries.page_view_count + EXCLUDED.page_view_count,
   non_leave_event_count = telemetry.session_summaries.non_leave_event_count + EXCLUDED.non_leave_event_count,
   has_error = telemetry.session_summaries.has_error OR EXCLUDED.has_error,
   page_leave_duration_ms = telemetry.session_summaries.page_leave_duration_ms + EXCLUDED.page_leave_duration_ms,
   platform = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.platform, telemetry.session_summaries.platform) ELSE COALESCE(telemetry.session_summaries.platform, EXCLUDED.platform) END,
   device_type = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.device_type, telemetry.session_summaries.device_type) ELSE COALESCE(telemetry.session_summaries.device_type, EXCLUDED.device_type) END,
   os = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.os, telemetry.session_summaries.os) ELSE COALESCE(telemetry.session_summaries.os, EXCLUDED.os) END,
   browser = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.browser, telemetry.session_summaries.browser) ELSE COALESCE(telemetry.session_summaries.browser, EXCLUDED.browser) END,
   utm_source = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.utm_source, telemetry.session_summaries.utm_source) ELSE COALESCE(telemetry.session_summaries.utm_source, EXCLUDED.utm_source) END,
   release = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.release, telemetry.session_summaries.release) ELSE COALESCE(telemetry.session_summaries.release, EXCLUDED.release) END,
   country = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.country, telemetry.session_summaries.country) ELSE COALESCE(telemetry.session_summaries.country, EXCLUDED.country) END,
   region = CASE WHEN EXCLUDED.min_occurred_at < telemetry.session_summaries.min_occurred_at THEN COALESCE(EXCLUDED.region, telemetry.session_summaries.region) ELSE COALESCE(telemetry.session_summaries.region, EXCLUDED.region) END,
   retain_until = GREATEST(telemetry.session_summaries.retain_until, EXCLUDED.retain_until);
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
         md5(COALESCE(NULLIF(u.ctx->>'user_id',''), il.user_id, NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id',''))),
         p_service,p_now
  FROM unnest(p_kinds,p_fingerprints,p_contexts) AS u(kind,fp,ctx)
  LEFT JOIN telemetry.identity_links il
    ON il.project_id=p_project_id AND il.environment=p_environment
   AND NULLIF(u.ctx->>'user_id','') IS NULL
   AND il.device_id=NULLIF(u.ctx->>'device_id','')
  WHERE u.kind='error' AND u.fp IS NOT NULL AND u.ctx IS NOT NULL
    AND COALESCE(NULLIF(u.ctx->>'user_id',''), il.user_id, NULLIF(u.ctx->>'device_id',''), NULLIF(u.ctx->>'session_id','')) IS NOT NULL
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
  existing_state AS (
   SELECT d.fp, i.status AS prev_status, i.last_seen_at AS prev_last_seen
   FROM dedup d
   LEFT JOIN telemetry.error_issues i
     ON i.project_id=p_project_id AND i.environment=p_environment AND i.fingerprint=d.fp
  ),
  upserted AS (
   INSERT INTO telemetry.error_issues
    (project_id,environment,fingerprint,service,error_type,error_code,safe_message,top_frame,status,regression_count,first_seen_at,last_seen_at,last_event_id,last_release,last_source,updated_at)
   SELECT p_project_id,p_environment,d.fp,p_service,d.err_type,d.err_code,d.safe_msg,d.top_frame,'open',0,p_now,p_now,d.id,p_release,p_source,p_now
   FROM dedup d
   JOIN existing_state es ON es.fp = d.fp
   WHERE es.prev_status IS NULL OR es.prev_status = 'resolved' OR es.prev_last_seen < p_now - interval '5 seconds'
   ORDER BY d.fp COLLATE "C"
   ON CONFLICT (project_id,environment,fingerprint)
   DO UPDATE SET
    status = CASE WHEN telemetry.error_issues.status = 'resolved' THEN 'open' ELSE telemetry.error_issues.status END,
    resolved_at = CASE WHEN telemetry.error_issues.status = 'resolved' THEN NULL ELSE telemetry.error_issues.resolved_at END,
    resolved_in_release = CASE WHEN telemetry.error_issues.status = 'resolved' THEN NULL ELSE telemetry.error_issues.resolved_in_release END,
    regression_count = CASE WHEN telemetry.error_issues.status = 'resolved' THEN telemetry.error_issues.regression_count + 1 ELSE telemetry.error_issues.regression_count END,
    safe_message = COALESCE(EXCLUDED.safe_message, telemetry.error_issues.safe_message),
    top_frame = COALESCE(EXCLUDED.top_frame, telemetry.error_issues.top_frame),
    last_seen_at = GREATEST(telemetry.error_issues.last_seen_at, EXCLUDED.last_seen_at),
    last_event_id = EXCLUDED.last_event_id,
    last_release = EXCLUDED.last_release,
    last_source = EXCLUDED.last_source,
    updated_at = EXCLUDED.updated_at
   RETURNING fingerprint, status, regression_count, error_type, error_code, safe_message, last_event_id, last_release
  ),
  triggers AS (
   INSERT INTO telemetry.alert_outbox
    (id,project_id,environment,service,kind,fingerprint,payload,created_at)
   SELECT gen_random_uuid(), p_project_id, p_environment, p_service,
          CASE WHEN es.prev_status IS NULL THEN 'new_issue' ELSE 'issue_regression' END,
          u.fingerprint,
          jsonb_build_object(
           'fingerprint', u.fingerprint,
           'service', p_service,
           'error_type', u.error_type,
           'error_code', u.error_code,
           'safe_message', u.safe_message,
           'event_id', u.last_event_id,
           'release', u.last_release,
           'regression_count', u.regression_count
          ),
          p_now
   FROM upserted u
   JOIN existing_state es ON es.fp = u.fingerprint
   WHERE es.prev_status IS NULL OR es.prev_status = 'resolved'
   RETURNING 1
  )
  SELECT count(*)::integer INTO v_triggers FROM triggers;
  IF v_triggers > 0 THEN
   PERFORM pg_notify('telemetry_alert_outbox', '');
  END IF;
 END IF;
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
 v_bucket := date_trunc('hour', p_now);
 v_shard := (abs(pg_backend_pid()) & 15)::smallint;
 INSERT INTO telemetry.trace_rollups_hourly
  (project_id,environment,bucket_hour,service,name,status_code,shard_id,span_count,error_count,duration_sum_ns,duration_max_ns,hist_buckets,retain_until)
 SELECT p_project_id,p_environment,v_bucket,g.service,g.name,g.status_code,v_shard,
        g.cnt,g.err_cnt,g.dur_sum,g.dur_max,
        ARRAY[g.b1,g.b2,g.b3,g.b4,g.b5,g.b6,g.b7,g.b8,g.b9,g.b10,g.b11,g.b12],
        p_retain
 FROM (
  SELECT
   u.service,
   u.name,
   u.status_code,
   count(*)::bigint AS cnt,
   (count(*) FILTER (WHERE u.status_code = 2))::bigint AS err_cnt,
   sum(u.dur)::numeric(30,0) AS dur_sum,
   max(u.dur)::numeric(20,0) AS dur_max,
   (count(*) FILTER (WHERE u.dur <= 5000000))::bigint AS b1,
   (count(*) FILTER (WHERE u.dur > 5000000 AND u.dur <= 10000000))::bigint AS b2,
   (count(*) FILTER (WHERE u.dur > 10000000 AND u.dur <= 25000000))::bigint AS b3,
   (count(*) FILTER (WHERE u.dur > 25000000 AND u.dur <= 50000000))::bigint AS b4,
   (count(*) FILTER (WHERE u.dur > 50000000 AND u.dur <= 100000000))::bigint AS b5,
   (count(*) FILTER (WHERE u.dur > 100000000 AND u.dur <= 250000000))::bigint AS b6,
   (count(*) FILTER (WHERE u.dur > 250000000 AND u.dur <= 500000000))::bigint AS b7,
   (count(*) FILTER (WHERE u.dur > 500000000 AND u.dur <= 1000000000))::bigint AS b8,
   (count(*) FILTER (WHERE u.dur > 1000000000 AND u.dur <= 2500000000))::bigint AS b9,
   (count(*) FILTER (WHERE u.dur > 2500000000 AND u.dur <= 5000000000))::bigint AS b10,
   (count(*) FILTER (WHERE u.dur > 5000000000 AND u.dur <= 10000000000))::bigint AS b11,
   (count(*) FILTER (WHERE u.dur > 10000000000))::bigint AS b12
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
  retain_until = GREATEST(telemetry.trace_rollups_hourly.retain_until, EXCLUDED.retain_until);
END $$;

DROP FUNCTION IF EXISTS telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz);
CREATE OR REPLACE FUNCTION telemetry.mutate_user_profile_tx(
 p_project_id text,
 p_environment text,
 p_user_id text,
 p_device_id text,
 p_set jsonb,
 p_set_once jsonb,
 p_increment jsonb,
 p_unset text[],
 p_now timestamptz
) RETURNS TABLE(
 out_project_id text,
 out_environment text,
 out_user_id text,
 out_properties jsonb,
 out_first_seen_at timestamptz,
 out_last_seen_at timestamptz,
 out_updated_at timestamptz
)
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_existing jsonb;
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

 IF p_device_id IS NOT NULL AND p_device_id <> '' THEN
  INSERT INTO telemetry.identity_links
   (project_id,environment,device_id,user_id,first_linked_at,last_linked_at)
  VALUES (p_project_id,p_environment,p_device_id,p_user_id,p_now,p_now)
  ON CONFLICT (project_id,environment,device_id)
  DO UPDATE SET user_id = EXCLUDED.user_id,
                last_linked_at = GREATEST(telemetry.identity_links.last_linked_at, EXCLUDED.last_linked_at)
  WHERE telemetry.identity_links.user_id IS DISTINCT FROM EXCLUDED.user_id
     OR telemetry.identity_links.last_linked_at < EXCLUDED.last_linked_at - interval '5 minutes';
 END IF;

 INSERT INTO telemetry.user_profiles
  (project_id,environment,user_id,properties,first_seen_at,last_seen_at,updated_at)
 VALUES (p_project_id,p_environment,p_user_id,'{}'::jsonb,p_now,p_now,p_now)
 ON CONFLICT (project_id,environment,user_id) DO NOTHING;

 SELECT up.properties, up.first_seen_at, up.last_seen_at
 INTO v_existing, v_first, v_last
 FROM telemetry.user_profiles up
 WHERE up.project_id=p_project_id AND up.environment=p_environment AND up.user_id=p_user_id
 FOR UPDATE;

 v_next := COALESCE(v_existing, '{}'::jsonb);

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

 SELECT count(*)::integer INTO v_key_count FROM jsonb_object_keys(v_next);
 IF v_key_count > 64 OR octet_length(v_next::text) > 8192 THEN
  RAISE EXCEPTION 'profile_limit_exceeded';
 END IF;

 UPDATE telemetry.user_profiles up
 SET properties = v_next,
     last_seen_at = GREATEST(up.last_seen_at, p_now),
     updated_at = p_now
 WHERE up.project_id=p_project_id AND up.environment=p_environment AND up.user_id=p_user_id
 RETURNING up.project_id, up.environment, up.user_id, up.properties, up.first_seen_at, up.last_seen_at, up.updated_at
 INTO out_project_id, out_environment, out_user_id, out_properties, out_first_seen_at, out_last_seen_at, out_updated_at;

 RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION telemetry.eval_funnel_stream(
 p_steps integer,
 p_window_ms double precision,
 p_masks integer[],
 p_ts double precision[],
 p_groups text[]
) RETURNS TABLE(max_step integer, first_group text)
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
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
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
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
    v_pending := NULL;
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
 LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog AS $$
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

REVOKE ALL ON FUNCTION telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],timestamptz[],jsonb[],jsonb[],jsonb[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],timestamptz[],jsonb[],jsonb[],jsonb[],text[]) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.record_trace_rollups(text,text,timestamptz,timestamptz,text[],text[],text[],integer[],numeric[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.record_trace_rollups(text,text,timestamptz,timestamptz,text[],text[],text[],integer[],numeric[]) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz) TO telemetry_collector;
REVOKE ALL ON FUNCTION telemetry.eval_funnel_stream(integer,double precision,integer[],double precision[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_funnel_stream(integer,double precision,integer[],double precision[],text[]) TO telemetry_query;
REVOKE ALL ON FUNCTION telemetry.eval_interval_stream(double precision,boolean[],boolean[],double precision[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_interval_stream(double precision,boolean[],boolean[],double precision[]) TO telemetry_query;
REVOKE ALL ON FUNCTION telemetry.eval_path_stream(text,boolean,text,text,integer,double precision,text[],text[],double precision[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.eval_path_stream(text,boolean,text,text,integer,double precision,text[],text[],double precision[]) TO telemetry_query;

REVOKE ALL ON telemetry.error_issues,telemetry.issue_shards,telemetry.issue_affected_users,
 telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.session_summaries,
 telemetry.source_maps,telemetry.alert_rules,telemetry.alert_outbox,telemetry.alert_deliveries,
 telemetry.control_settings,telemetry.control_audit,telemetry.identity_links,telemetry.user_profiles,telemetry.ingest_rejections FROM PUBLIC;

GRANT USAGE ON SCHEMA telemetry TO telemetry_worker;
GRANT EXECUTE ON FUNCTION telemetry.sync_replica_available() TO telemetry_worker;
GRANT SELECT ON telemetry.schema_version TO telemetry_worker;

GRANT SELECT,INSERT,UPDATE ON telemetry.error_issues,telemetry.issue_shards,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.session_summaries,telemetry.identity_links,telemetry.user_profiles TO telemetry_collector;
GRANT SELECT,INSERT ON telemetry.issue_affected_users,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.alert_outbox,telemetry.ingest_rejections TO telemetry_collector;
GRANT SELECT ON telemetry.control_settings TO telemetry_collector, telemetry_worker;

GRANT SELECT,UPDATE ON telemetry.error_issues TO telemetry_query;
GRANT SELECT ON telemetry.issue_shards,telemetry.issue_affected_users,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.daily_active_users,telemetry.hourly_active_users,telemetry.session_summaries,telemetry.identity_links,telemetry.user_profiles,telemetry.ingest_rejections TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.source_maps,telemetry.alert_rules TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.alert_deliveries,telemetry.alert_outbox TO telemetry_query;
GRANT SELECT,INSERT,UPDATE ON telemetry.control_settings TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.control_audit TO telemetry_query;

GRANT SELECT ON telemetry.alert_rules,telemetry.event_rollups_hourly,telemetry.trace_rollups_hourly,telemetry.error_issues,telemetry.issue_shards TO telemetry_worker;
GRANT SELECT,UPDATE ON telemetry.alert_outbox TO telemetry_worker;
GRANT SELECT,INSERT,UPDATE ON telemetry.alert_deliveries TO telemetry_worker;
`;
