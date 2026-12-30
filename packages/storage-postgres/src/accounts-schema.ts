import { storedIdentityEpochSql } from './product-analytics.js';
import { clearReplayFields, replayCleanupBatch } from './replay-schema.js';
export const accountSchema = `
CREATE TABLE IF NOT EXISTS telemetry.account_aliases(
 project_id text NOT NULL,environment text NOT NULL,namespace text NOT NULL,external_id text NOT NULL,
 account_id text,change_id uuid NOT NULL,PRIMARY KEY(project_id,environment,namespace,external_id)
);
CREATE INDEX IF NOT EXISTS account_alias_target ON telemetry.account_aliases(project_id,environment,account_id);
CREATE TABLE IF NOT EXISTS telemetry.account_changes(
 project_id text NOT NULL,environment text NOT NULL,namespace text NOT NULL,external_id text NOT NULL,
 previous_id text,account_id text,change_id uuid NOT NULL,actor text NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),revision bigint GENERATED ALWAYS AS IDENTITY,
 PRIMARY KEY(project_id,environment,change_id,namespace,external_id)
);
ALTER TABLE telemetry.account_changes ADD COLUMN IF NOT EXISTS project_count smallint CHECK(project_count>0),
 ADD COLUMN IF NOT EXISTS link_count smallint CHECK(link_count>0);
CREATE INDEX IF NOT EXISTS account_changes_lookup ON telemetry.account_changes(project_id,environment,namespace,external_id,revision DESC);
CREATE TABLE IF NOT EXISTS telemetry.organizations(
 project_id text NOT NULL,environment text NOT NULL,organization_id text NOT NULL,
 properties jsonb NOT NULL,members text[] NOT NULL,version integer NOT NULL, actor text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(project_id,environment,organization_id)
);
CREATE TABLE IF NOT EXISTS telemetry.account_erasure(
 project_id text NOT NULL,environment text NOT NULL,id uuid PRIMARY KEY,
 actor text NOT NULL,users text[] NOT NULL,status text NOT NULL CHECK(status IN ('queued','complete')),
 drain_before xid8,changed bigint NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS account_erasure_pending ON telemetry.account_erasure(created_at) WHERE status='queued';
CREATE TABLE IF NOT EXISTS telemetry.profile_receipts(
 project_id text NOT NULL,environment text NOT NULL,key text NOT NULL,
 digest text NOT NULL,users text[] NOT NULL,response jsonb,retain_until timestamptz NOT NULL,
 PRIMARY KEY(project_id,environment,key)
);
CREATE INDEX IF NOT EXISTS profile_receipt_expiry ON telemetry.profile_receipts(retain_until);
CREATE TABLE IF NOT EXISTS telemetry.profile_history(
 project_id text NOT NULL,environment text NOT NULL,user_id text NOT NULL,version integer NOT NULL,
 actor text NOT NULL,properties jsonb NOT NULL,collections jsonb NOT NULL,expires jsonb NOT NULL,changed_at timestamptz NOT NULL,
 PRIMARY KEY(project_id,environment,user_id,version)
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['account_aliases','account_changes','organizations','account_erasure','profile_receipts','profile_history'] LOOP
  EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON telemetry.%I FROM PUBLIC',t);
  EXECUTE format('DROP POLICY IF EXISTS account_scope ON telemetry.%I',t);
  EXECUTE format('CREATE POLICY account_scope ON telemetry.%I TO telemetry_query,telemetry_collector USING
   (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)))',t);
  EXECUTE format('DROP POLICY IF EXISTS owner_all ON telemetry.%I',t);
  EXECUTE format('CREATE POLICY owner_all ON telemetry.%I TO telemetry_owner USING (true)',t);
 END LOOP;
 IF to_regclass('telemetry.profile_records') IS NULL AND to_regclass('telemetry.user_profiles') IS NOT NULL THEN
  ALTER TABLE telemetry.user_profiles RENAME TO profile_records;
 END IF;
END $$;
GRANT SELECT,INSERT,UPDATE ON telemetry.account_aliases,telemetry.organizations TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.account_changes,telemetry.account_erasure TO telemetry_query;
GRANT SELECT ON telemetry.profile_history TO telemetry_query;
GRANT INSERT ON telemetry.profile_history TO telemetry_collector;
GRANT SELECT,INSERT ON telemetry.profile_receipts TO telemetry_collector;
GRANT UPDATE(response) ON telemetry.profile_receipts TO telemetry_collector;
`;

export const accountViews = `
ALTER TABLE telemetry.profile_records ADD COLUMN IF NOT EXISTS expires jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN IF NOT EXISTS collections jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0;
CREATE OR REPLACE FUNCTION telemetry.live_fields(data jsonb,expiry jsonb,at_time timestamptz)
 RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
 SELECT CASE WHEN expiry='{}' THEN data ELSE data-ARRAY(SELECT key FROM jsonb_each_text(expiry) WHERE value::timestamptz<=at_time) END
$$;
REVOKE ALL ON FUNCTION telemetry.live_fields(jsonb,jsonb,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.live_fields(jsonb,jsonb,timestamptz) TO telemetry_query,telemetry_collector,telemetry_sql_reader;
CREATE OR REPLACE VIEW telemetry.user_profiles WITH (security_invoker=true) AS
 SELECT project_id,environment,user_id,telemetry.live_fields(properties,expires,statement_timestamp()) AS properties,
 first_seen_at,last_seen_at,updated_at,version,telemetry.live_fields(collections,expires,statement_timestamp()) AS collections
 FROM telemetry.profile_records;
GRANT SELECT ON telemetry.user_profiles TO telemetry_query,telemetry_collector,telemetry_sql_reader;
CREATE OR REPLACE VIEW telemetry.account_profiles WITH (security_invoker=true) AS
 SELECT DISTINCT ON (p.project_id,p.environment,COALESCE(a.account_id,p.user_id))
 p.project_id,p.environment,COALESCE(a.account_id,p.user_id) AS user_id,p.properties,p.first_seen_at,p.last_seen_at,p.updated_at,p.version,p.collections
 FROM telemetry.user_profiles p LEFT JOIN telemetry.account_aliases a ON a.project_id=p.project_id AND a.environment=p.environment
 AND a.namespace='user' AND a.external_id=p.user_id
 ORDER BY p.project_id,p.environment,COALESCE(a.account_id,p.user_id), (a.account_id IS NULL) DESC,p.updated_at DESC,p.user_id;
GRANT SELECT ON telemetry.account_profiles TO telemetry_query;
`;

export const accountMaintenance = `
CREATE OR REPLACE FUNCTION telemetry.process_account_erasure(batch_size integer)
 RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE job telemetry.account_erasure%ROWTYPE; n integer; expired integer;
BEGIN
 WITH old AS (SELECT ctid FROM telemetry.profile_receipts WHERE retain_until<=statement_timestamp() LIMIT batch_size)
 DELETE FROM telemetry.profile_receipts r USING old WHERE r.ctid=old.ctid;
 GET DIAGNOSTICS expired=ROW_COUNT;
 SELECT * INTO job FROM telemetry.account_erasure WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE;
 IF NOT FOUND THEN RETURN expired; END IF;
 IF job.drain_before IS NULL THEN
  UPDATE telemetry.account_erasure SET drain_before=pg_snapshot_xmax(pg_current_snapshot()) WHERE id=job.id;
  RETURN expired+1;
 END IF;
 IF pg_snapshot_xmin(pg_current_snapshot())<job.drain_before THEN RETURN expired; END IF;
 ${replayCleanupBatch(
   `r.project_id=job.project_id AND r.environment=job.environment AND r.session_id IS NOT NULL
   AND (r.user_id=ANY(job.users) OR (r.user_id IS NULL AND r.device_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM (SELECT device_id,identity_epoch FROM telemetry.identity_links WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users)
     UNION ALL SELECT device_id,identity_epoch FROM telemetry.identity_history WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users)) links
    WHERE links.device_id=r.device_id AND links.identity_epoch=r.identity_epoch)))
  `,
   'batch_size',
   false,
 )}, erased AS (
  UPDATE telemetry.replay_recordings r SET ${clearReplayFields} FROM affected a WHERE r.ctid=a.ctid
  RETURNING r.project_id,r.environment,r.service,r.replay_id
 ), removed AS (
  DELETE FROM telemetry.replay_chunks c USING erased r WHERE c.project_id=r.project_id AND c.environment=r.environment
  AND c.service=r.service AND c.replay_id=r.replay_id
 )
 SELECT count(*) INTO n FROM erased;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH targets AS (
 SELECT e.tableoid,e.ctid FROM telemetry.telemetry_events e
 WHERE e.project_id=job.project_id AND e.environment=job.environment AND
 (e.ctx_user_id=ANY(job.users) OR (NULLIF(e.ctx_user_id,'') IS NULL AND e.ctx_device_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM (SELECT device_id,identity_epoch FROM telemetry.identity_links WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users)
  UNION ALL SELECT device_id,identity_epoch FROM telemetry.identity_history WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users)) links
  WHERE links.device_id=e.ctx_device_id AND links.identity_epoch=${storedIdentityEpochSql})))
 LIMIT batch_size
 )
 UPDATE telemetry.telemetry_events e SET context=NULL,identity_epoch=NULL,properties='{}'
 FROM targets WHERE e.tableoid=targets.tableoid AND e.ctid=targets.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN
  UPDATE telemetry.account_erasure SET changed=changed+n WHERE id=job.id;
  RETURN n+expired;
 END IF;
 WITH doomed AS (
  SELECT ctid FROM telemetry.daily_active_users WHERE project_id=job.project_id AND environment=job.environment
  AND user_hash IN (SELECT md5('u:'||u) FROM unnest(job.users) AS parsed(u)) LIMIT batch_size
 )
 DELETE FROM telemetry.daily_active_users t USING doomed d WHERE d.ctid=t.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH doomed AS (
  SELECT ctid FROM telemetry.hourly_active_users WHERE project_id=job.project_id AND environment=job.environment
  AND user_hash IN (SELECT md5('u:'||u) FROM unnest(job.users) AS parsed(u)) LIMIT batch_size
 )
 DELETE FROM telemetry.hourly_active_users t USING doomed d WHERE d.ctid=t.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH doomed AS (
  SELECT ctid FROM telemetry.issue_affected_users WHERE project_id=job.project_id AND environment=job.environment
  AND user_hash IN (SELECT 'u:' || md5(u) FROM unnest(job.users) AS parsed(u)) LIMIT batch_size
 )
 DELETE FROM telemetry.issue_affected_users t USING doomed d WHERE d.ctid=t.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 UPDATE telemetry.identity_links SET user_id=NULL WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users);
 DELETE FROM telemetry.identity_history WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users);
 DELETE FROM telemetry.profile_records WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users);
 WITH doomed AS (
  SELECT ctid FROM telemetry.profile_history WHERE project_id=job.project_id AND environment=job.environment AND user_id=ANY(job.users) LIMIT batch_size
 )
 DELETE FROM telemetry.profile_history h USING doomed d WHERE h.ctid=d.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH doomed AS (
  SELECT ctid FROM telemetry.profile_receipts WHERE project_id=job.project_id AND environment=job.environment AND users && job.users LIMIT batch_size
 )
 UPDATE telemetry.profile_receipts r SET users='{}',response='[]'::jsonb FROM doomed d WHERE r.ctid=d.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH doomed AS (
  SELECT a.ctid FROM telemetry.account_aliases a WHERE a.project_id=job.project_id AND a.environment=job.environment
  AND (a.account_id=ANY(job.users) OR (a.namespace='user' AND a.external_id=ANY(job.users))
   OR (a.account_id IS NULL AND EXISTS(SELECT 1 FROM telemetry.account_changes c
     WHERE c.project_id=a.project_id AND c.environment=a.environment AND c.change_id=a.change_id
       AND c.namespace=a.namespace AND c.external_id=a.external_id AND c.previous_id=ANY(job.users))))
  LIMIT batch_size
 )
 DELETE FROM telemetry.account_aliases a USING doomed d WHERE a.ctid=d.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH doomed AS (
  SELECT c.ctid FROM telemetry.account_changes c WHERE c.project_id=job.project_id AND c.environment=job.environment
  AND NOT EXISTS(SELECT 1 FROM telemetry.account_aliases a WHERE a.project_id=c.project_id AND a.environment=c.environment
    AND a.namespace=c.namespace AND a.external_id=c.external_id) LIMIT batch_size
 )
 DELETE FROM telemetry.account_changes c USING doomed d WHERE c.ctid=d.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 WITH affected AS (
  SELECT ctid FROM telemetry.account_changes WHERE project_id=job.project_id AND environment=job.environment
    AND (account_id=ANY(job.users) OR previous_id=ANY(job.users)) LIMIT batch_size
 )
 UPDATE telemetry.account_changes c SET project_count=NULL,
  account_id=CASE WHEN c.account_id=ANY(job.users) THEN NULL ELSE c.account_id END,
  previous_id=CASE WHEN c.previous_id=ANY(job.users) THEN NULL ELSE c.previous_id END
 FROM affected d WHERE c.ctid=d.ctid;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 UPDATE telemetry.organizations o SET members=ARRAY(SELECT item FROM unnest(o.members) item WHERE item<>ALL(job.users)),version=version+1,updated_at=clock_timestamp()
 WHERE project_id=job.project_id AND environment=job.environment AND members && job.users;
 UPDATE telemetry.analytics_jobs SET state='queued',ticket=NULL,next_run=statement_timestamp(),attempts=0
 WHERE project_id=job.project_id AND environment=job.environment AND state='running';
 WITH affected AS (
  SELECT j.id FROM telemetry.analytics_jobs j
  WHERE j.project_id=job.project_id AND j.environment=job.environment AND (
    EXISTS(SELECT 1 FROM telemetry.analytics_members m WHERE m.job_id=j.id AND m.user_id=ANY(job.users))
    OR EXISTS(SELECT 1 FROM telemetry.analytics_history h CROSS JOIN LATERAL jsonb_path_query(jsonb_build_array(h.result,h.criteria),'strict $.** ? (@.type() == "string")') u WHERE h.job_id=j.id AND u #>> '{}' =ANY(job.users))
    OR j.payload #>> '{task,input,user_id}'=ANY(job.users)
    OR EXISTS(SELECT 1 FROM jsonb_path_query(j.payload->'task','$.**.user_ids[*]') u WHERE u #>> '{}' =ANY(job.users))
    OR EXISTS(SELECT 1 FROM jsonb_path_query(j.result,'strict $.** ? (@.type() == "string")') u WHERE u #>> '{}' =ANY(job.users))
  ) LIMIT batch_size
 )
 DELETE FROM telemetry.analytics_jobs j USING affected d WHERE j.id=d.id;
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n>0 THEN RETURN expired+n; END IF;
 UPDATE telemetry.account_erasure SET status='complete',users='{}',completed_at=clock_timestamp() WHERE id=job.id;
 RETURN expired+1;
END $$;
REVOKE ALL ON FUNCTION telemetry.process_account_erasure(integer) FROM PUBLIC;
`;
