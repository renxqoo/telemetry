import { replayLimits } from '../../protocol/src/replay.js';

const scope = `project_id=(SELECT current_setting('telemetry.project_id',true))
 AND environment=(SELECT current_setting('telemetry.environment',true))
 AND service=(SELECT current_setting('telemetry.replay_service',true))
 AND (SELECT current_setting('telemetry.kinds',true))='{replay}'`;

export const clearReplayFields = `session_id=NULL,device_id=NULL,user_id=NULL,identity_epoch=NULL,received_at=NULL,started_at=NULL,
 duration_ms=0,chunk_count=0,frame_count=0,ended=false`;

export function replayCleanupBatch(match: string, limit: string, skipLocked: boolean) {
  return `WITH candidates AS MATERIALIZED (
  SELECT r.ctid,r.chunk_count+1 AS cost FROM telemetry.replay_recordings r
  WHERE ${match} ${skipLocked ? 'ORDER BY r.expires_at' : ''} LIMIT ${limit} FOR UPDATE ${skipLocked ? 'SKIP LOCKED' : ''}
 ), costs AS (
  SELECT ctid,cost,sum(cost) OVER (ROWS UNBOUNDED PRECEDING) AS total FROM candidates
 ), affected AS (
  SELECT ctid FROM costs WHERE total<=${limit} OR total=cost
 )`;
}

export const replaySchema = `
CREATE TABLE IF NOT EXISTS telemetry.replay_recordings (
 project_id text NOT NULL, environment text NOT NULL, service text NOT NULL, replay_id uuid NOT NULL,
 session_id uuid, device_id text, user_id text, identity_epoch bigint, received_at timestamptz,
 expires_at timestamptz NOT NULL, duration_ms integer NOT NULL DEFAULT 0 CHECK(duration_ms BETWEEN 0 AND ${replayLimits.durationMs}),
 chunk_count integer NOT NULL DEFAULT 0 CHECK(chunk_count BETWEEN 0 AND ${replayLimits.chunks}),
 frame_count integer NOT NULL DEFAULT 0 CHECK(frame_count BETWEEN 0 AND ${replayLimits.frames * replayLimits.chunks}),
 ended boolean NOT NULL DEFAULT false,
 PRIMARY KEY(project_id,environment,service,replay_id),
 CHECK ((session_id IS NOT NULL AND received_at IS NOT NULL AND expires_at>received_at
          AND expires_at<=received_at+interval '${replayLimits.retentionDays * 24} hours') OR
        (session_id IS NULL AND device_id IS NULL AND user_id IS NULL AND identity_epoch IS NULL
          AND received_at IS NULL AND chunk_count=0 AND frame_count=0 AND duration_ms=0 AND NOT ended))
);
ALTER TABLE telemetry.replay_recordings ADD COLUMN IF NOT EXISTS started_at timestamptz;
CREATE INDEX IF NOT EXISTS replay_expiry ON telemetry.replay_recordings(expires_at);
CREATE INDEX IF NOT EXISTS replay_recent ON telemetry.replay_recordings(project_id,environment,service,received_at DESC,replay_id DESC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS replay_sessions ON telemetry.replay_recordings(project_id,environment,service,session_id,received_at DESC,replay_id DESC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS replay_users ON telemetry.replay_recordings(project_id,environment,service,user_id,received_at DESC,replay_id DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS replay_generation ON telemetry.replay_recordings(project_id,environment,device_id,identity_epoch,expires_at) WHERE user_id IS NULL AND device_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS telemetry.replay_chunks (
 project_id text NOT NULL,environment text NOT NULL,service text NOT NULL,replay_id uuid NOT NULL,
 seq integer NOT NULL CHECK(seq>=0 AND seq<${replayLimits.chunks}),
 frames jsonb NOT NULL CHECK(jsonb_typeof(frames)='array' AND jsonb_array_length(frames) BETWEEN 1 AND ${replayLimits.frames}),
 PRIMARY KEY(project_id,environment,service,replay_id,seq),
 FOREIGN KEY(project_id,environment,service,replay_id) REFERENCES telemetry.replay_recordings ON DELETE CASCADE
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['replay_recordings','replay_chunks'] LOOP
  EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON telemetry.%I FROM PUBLIC, telemetry_sql_reader',t);
  EXECUTE format('DROP POLICY IF EXISTS replay_owner ON telemetry.%I',t);
  EXECUTE format('CREATE POLICY replay_owner ON telemetry.%I TO telemetry_owner USING (true)',t);
  EXECUTE format('DROP POLICY IF EXISTS replay_writer ON telemetry.%I',t);
  EXECUTE format($policy$CREATE POLICY replay_writer ON telemetry.%I TO telemetry_collector USING (${scope})$policy$,t);
  EXECUTE format('DROP POLICY IF EXISTS replay_reader ON telemetry.%I',t);
 END LOOP;
END $$;
DROP POLICY IF EXISTS replay_activity ON telemetry.replay_recordings;
CREATE POLICY replay_activity ON telemetry.replay_recordings FOR SELECT TO telemetry_query USING (
 project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
 AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
 AND 'replay'=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
 AND session_id IS NOT NULL AND expires_at>transaction_timestamp());
CREATE POLICY replay_reader ON telemetry.replay_recordings TO telemetry_query
 USING (${scope} AND expires_at>transaction_timestamp()) WITH CHECK (${scope} AND session_id IS NULL);
CREATE POLICY replay_reader ON telemetry.replay_chunks TO telemetry_query
 USING (${scope} AND EXISTS(SELECT 1 FROM telemetry.replay_recordings r
 WHERE r.project_id=replay_chunks.project_id AND r.environment=replay_chunks.environment
 AND r.service=replay_chunks.service AND r.replay_id=replay_chunks.replay_id));
GRANT SELECT,INSERT ON telemetry.replay_recordings,telemetry.replay_chunks TO telemetry_collector;
GRANT UPDATE(chunk_count,frame_count,duration_ms,ended) ON telemetry.replay_recordings TO telemetry_collector;
GRANT SELECT ON telemetry.replay_recordings,telemetry.replay_chunks TO telemetry_query;
GRANT UPDATE(session_id,started_at,user_id,device_id,identity_epoch,received_at,chunk_count,frame_count,duration_ms,ended) ON telemetry.replay_recordings TO telemetry_query;
GRANT DELETE ON telemetry.replay_chunks TO telemetry_query;

DROP FUNCTION IF EXISTS telemetry.append_replay_tx(text,text,text,uuid,uuid,text,text,integer,jsonb,integer,boolean);
CREATE OR REPLACE FUNCTION telemetry.append_replay_tx(
 p_project text,p_env text,p_service text,p_id uuid,p_session uuid,p_device text,p_user text,
 p_seq integer,p_frames jsonb,p_days integer,p_ha boolean,p_start timestamptz
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 rec telemetry.replay_recordings%ROWTYPE;
 v_epoch bigint;
 v_same boolean;
 v_result text;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project,true),set_config('telemetry.environment',p_env,true),
   set_config('telemetry.replay_service',p_service,true),set_config('telemetry.kinds','{replay}',true),pg_current_xact_id();
 IF p_device IS NOT NULL AND p_user IS NULL THEN
  SELECT COALESCE((SELECT identity_epoch FROM telemetry.identity_links
   WHERE project_id=p_project AND environment=p_env AND device_id=p_device),0) INTO v_epoch;
 END IF;
 IF p_seq=0 THEN
  INSERT INTO telemetry.replay_recordings(project_id,environment,service,replay_id,session_id,device_id,user_id,identity_epoch,started_at,received_at,expires_at)
  VALUES(p_project,p_env,p_service,p_id,p_session,p_device,p_user,v_epoch,p_start,statement_timestamp(),
    statement_timestamp()+least(p_days,${replayLimits.retentionDays})*interval '24 hours') ON CONFLICT DO NOTHING;
 END IF;
 SELECT * INTO rec FROM telemetry.replay_recordings WHERE project_id=p_project AND environment=p_env
  AND service=p_service AND replay_id=p_id FOR UPDATE;
 IF NOT FOUND THEN RETURN 'event_conflict'; END IF;
 IF rec.session_id IS NULL OR rec.expires_at<=clock_timestamp() THEN RETURN 'event_expired'; END IF;
 IF rec.session_id IS DISTINCT FROM p_session OR rec.device_id IS DISTINCT FROM p_device
  OR (p_seq=0 AND rec.started_at IS DISTINCT FROM p_start) OR rec.user_id IS DISTINCT FROM p_user OR p_seq>rec.chunk_count THEN RETURN 'event_conflict'; END IF;
 IF p_seq<rec.chunk_count THEN
  SELECT frames=p_frames INTO v_same FROM telemetry.replay_chunks WHERE project_id=p_project AND environment=p_env
   AND service=p_service AND replay_id=p_id AND seq=p_seq;
  IF NOT FOUND THEN RAISE EXCEPTION 'storage_integrity_error'; END IF;
  IF NOT v_same THEN RETURN 'event_conflict'; END IF;
  UPDATE telemetry.replay_recordings SET chunk_count=rec.chunk_count
   WHERE project_id=p_project AND environment=p_env AND service=p_service AND replay_id=p_id;
  v_result:='already_present';
 ELSE
  IF rec.ended OR rec.duration_ms>(p_frames->0->>'t')::int OR rec.identity_epoch IS DISTINCT FROM v_epoch THEN RETURN 'event_conflict'; END IF;
  INSERT INTO telemetry.replay_chunks(project_id,environment,service,replay_id,seq,frames)
   VALUES(p_project,p_env,p_service,p_id,p_seq,p_frames);
  UPDATE telemetry.replay_recordings SET chunk_count=rec.chunk_count+1,frame_count=rec.frame_count+jsonb_array_length(p_frames),
   ended=(p_frames->-1->>'type'='end'),duration_ms=(p_frames->-1->>'t')::integer
   WHERE project_id=p_project AND environment=p_env AND service=p_service AND replay_id=p_id;
  v_result:='stored';
 END IF;
 PERFORM telemetry.assert_safe_session(p_ha);
 RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION telemetry.append_replay_tx(text,text,text,uuid,uuid,text,text,integer,jsonb,integer,boolean,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.append_replay_tx(text,text,text,uuid,uuid,text,text,integer,jsonb,integer,boolean,timestamptz) TO telemetry_collector;
`;
