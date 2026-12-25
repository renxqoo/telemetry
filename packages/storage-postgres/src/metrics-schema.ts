export const metricsSchema = `
CREATE TABLE IF NOT EXISTS telemetry.metric_receipts (
 project_id text NOT NULL,
 environment text NOT NULL,
 service text NOT NULL,
 point_id text NOT NULL,
 payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
 first_received_at timestamptz NOT NULL,
 retain_until timestamptz NOT NULL,
 tombstone_until timestamptz NOT NULL,
 PRIMARY KEY (project_id, environment, service, point_id),
 CHECK (retain_until > first_received_at AND tombstone_until > retain_until)
);
CREATE INDEX IF NOT EXISTS metric_receipts_expiry_idx ON telemetry.metric_receipts USING brin (tombstone_until);

CREATE TABLE IF NOT EXISTS telemetry.metric_points (
 project_id text NOT NULL,
 environment text NOT NULL,
 service text NOT NULL,
 point_id text NOT NULL,
 received_at timestamptz NOT NULL,
 retain_until timestamptz NOT NULL,
 metric_name text NOT NULL,
 metric_kind text NOT NULL CHECK (metric_kind IN ('sum','gauge','histogram')),
 unit text NOT NULL DEFAULT '',
 time_ns numeric(20,0) NOT NULL CHECK (time_ns > 0),
 value_double double precision NOT NULL,
 sample_count bigint NOT NULL CHECK (sample_count >= 0),
 sum_value double precision NOT NULL,
 bucket_counts bigint[] NOT NULL DEFAULT ARRAY[]::bigint[],
 explicit_bounds double precision[] NOT NULL DEFAULT ARRAY[]::double precision[],
 attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
 PRIMARY KEY (project_id, environment, service, point_id),
 CHECK (retain_until > received_at)
);
CREATE INDEX IF NOT EXISTS metric_points_query_idx ON telemetry.metric_points
 (project_id, environment, service, metric_name, received_at DESC);
CREATE INDEX IF NOT EXISTS metric_points_retain_idx ON telemetry.metric_points USING brin (retain_until);

DO $$ DECLARE relation text; BEGIN
 FOREACH relation IN ARRAY ARRAY['metric_receipts','metric_points'] LOOP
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
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='collector_scope') THEN
   EXECUTE format('CREATE POLICY collector_scope ON telemetry.%I TO telemetry_collector USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='query_scope') THEN
   EXECUTE format('CREATE POLICY query_scope ON telemetry.%I FOR SELECT TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
 END LOOP;
END $$;

REVOKE ALL ON telemetry.metric_receipts, telemetry.metric_points FROM PUBLIC;
GRANT SELECT, INSERT ON telemetry.metric_receipts, telemetry.metric_points TO telemetry_collector;
GRANT SELECT ON telemetry.metric_receipts, telemetry.metric_points TO telemetry_query;
`;
