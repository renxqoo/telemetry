export const jobsSchema = `
CREATE TABLE IF NOT EXISTS telemetry.analytics_jobs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),project_id text NOT NULL,environment text NOT NULL,scope text NOT NULL,
 name text,kind text NOT NULL,payload jsonb NOT NULL,state text NOT NULL DEFAULT 'queued',
 interval_seconds integer,attempts integer NOT NULL DEFAULT 0,ticket uuid,next_run timestamptz NOT NULL DEFAULT statement_timestamp(),
 error text,result jsonb,version int NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 expires_at timestamptz NOT NULL,
 UNIQUE(id,scope)
);
ALTER TABLE telemetry.analytics_jobs ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE telemetry.analytics_jobs ADD COLUMN IF NOT EXISTS read_version int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS analytics_due ON telemetry.analytics_jobs(next_run) WHERE state IN ('queued','running','scheduled');
CREATE INDEX IF NOT EXISTS analytics_expiry ON telemetry.analytics_jobs(expires_at);
CREATE INDEX IF NOT EXISTS analytics_domain ON telemetry.analytics_jobs(project_id,environment);
CREATE INDEX IF NOT EXISTS analytics_owner ON telemetry.analytics_jobs(scope,environment);
CREATE TABLE IF NOT EXISTS telemetry.analytics_history(
 job_id uuid NOT NULL,scope text NOT NULL,version integer NOT NULL,kind text NOT NULL,
 result jsonb NOT NULL, criteria jsonb NOT NULL, rollback_task jsonb, archived_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(job_id,version), FOREIGN KEY(job_id,scope) REFERENCES telemetry.analytics_jobs(id,scope) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS telemetry.analytics_versions(
 job_id uuid NOT NULL,scope text NOT NULL,version integer NOT NULL,created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 total integer NOT NULL,joined integer NOT NULL,departed integer NOT NULL,from_time timestamptz NOT NULL,to_time timestamptz NOT NULL,
 PRIMARY KEY(job_id,version), FOREIGN KEY(job_id,scope) REFERENCES telemetry.analytics_jobs(id,scope) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS telemetry.analytics_members(
 job_id uuid NOT NULL,scope text NOT NULL,user_id text NOT NULL,entered integer NOT NULL,departed integer,
 PRIMARY KEY(job_id,user_id,entered), FOREIGN KEY(job_id,scope) REFERENCES telemetry.analytics_jobs(id,scope) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS analytics_active ON telemetry.analytics_members(job_id,user_id) WHERE departed IS NULL;
DO $$ DECLARE relation text;
BEGIN
 FOREACH relation IN ARRAY ARRAY['analytics_jobs','analytics_versions','analytics_members','analytics_history'] LOOP
  EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',relation);
  EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',relation);
  EXECUTE format('REVOKE ALL ON telemetry.%I FROM PUBLIC',relation);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON telemetry.%I TO telemetry_query',relation);
  IF NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='analysis_owner') THEN
   EXECUTE format('CREATE POLICY analysis_owner ON telemetry.%I TO telemetry_owner USING(true) WITH CHECK(true)',relation);
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='analysis_actor') THEN
   EXECUTE format('CREATE POLICY analysis_actor ON telemetry.%I TO telemetry_query USING(scope=current_setting(''telemetry.analytics_scope'',true)) WITH CHECK(scope=current_setting(''telemetry.analytics_scope'',true))',relation);
  END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION telemetry.claim_analytics_job() RETURNS TABLE(id uuid,ticket uuid,payload jsonb,interval_seconds int)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH abandoned AS (
  UPDATE telemetry.analytics_jobs j SET state='failed',error='lease_expired',ticket=NULL
   WHERE j.id IN (SELECT a.id FROM telemetry.analytics_jobs a WHERE a.state='running' AND a.next_run<=statement_timestamp() AND a.attempts>=3 ORDER BY a.next_run LIMIT 32 FOR UPDATE SKIP LOCKED)
 ), due AS (
 SELECT j.id FROM telemetry.analytics_jobs j
 WHERE j.attempts<3 AND j.state IN ('queued','scheduled','running') AND j.next_run<=statement_timestamp() AND j.expires_at>statement_timestamp()
 ORDER BY j.next_run,j.id LIMIT 1 FOR UPDATE SKIP LOCKED
 )
 UPDATE telemetry.analytics_jobs j SET ticket=gen_random_uuid(),state='running',attempts=attempts+1,next_run=statement_timestamp()+interval '90 seconds'
 FROM due WHERE j.id=due.id RETURNING j.id,j.ticket,j.payload,j.interval_seconds
$$;
REVOKE ALL ON FUNCTION telemetry.claim_analytics_job() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.claim_analytics_job() TO telemetry_query;
`;
