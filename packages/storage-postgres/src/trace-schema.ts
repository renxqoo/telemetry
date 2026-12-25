import { traceBounds } from '../../protocol/src/traces/types.js';
const maxStoredSpanBytes = traceBounds.maxPageBytes;
export const traceSchema = `
CREATE TABLE IF NOT EXISTS telemetry.span_receipts (
 project_id text NOT NULL,environment text NOT NULL,trace_id text NOT NULL,span_id text NOT NULL,service text NOT NULL,
 canonicalization_version integer NOT NULL DEFAULT 1 CHECK(canonicalization_version=1),payload_digest text NOT NULL CHECK(payload_digest ~ '^[a-f0-9]{64}$'),first_received_at timestamptz NOT NULL,retain_until timestamptz NOT NULL,tombstone_until timestamptz NOT NULL,
 first_operation_id uuid NOT NULL,confirmation_nonce uuid NOT NULL,policy_version text NOT NULL,
 PRIMARY KEY(project_id,environment,trace_id,span_id),
 CHECK(trace_id ~ '^[a-f0-9]{32}$' AND trace_id <> repeat('0',32)),CHECK(span_id ~ '^[a-f0-9]{16}$' AND span_id <> repeat('0',16)),
 CHECK(retain_until>first_received_at AND tombstone_until>retain_until)
);
ALTER TABLE telemetry.span_receipts ADD COLUMN IF NOT EXISTS credential_ref text;
CREATE INDEX IF NOT EXISTS span_receipts_activity ON telemetry.span_receipts(project_id,environment,first_received_at DESC) WHERE credential_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS telemetry.trace_spans (
 project_id text NOT NULL,environment text NOT NULL,trace_id text NOT NULL,span_id text NOT NULL,service text NOT NULL,
 received_at timestamptz NOT NULL,retain_until timestamptz NOT NULL,policy_version text NOT NULL,name text NOT NULL,
 parent_span_id text,kind integer NOT NULL,flags bigint NOT NULL CHECK(flags>=0 AND flags<=4294967295),status_message text NOT NULL,
 start_ns numeric(20,0) NOT NULL CHECK(start_ns>0 AND start_ns<=18446744073709551615),end_ns numeric(20,0) NOT NULL CHECK(end_ns>=start_ns AND end_ns<=18446744073709551615),
 status_code integer NOT NULL,duration_ns numeric(20,0) NOT NULL CHECK(duration_ns>=0 AND duration_ns<=18446744073709551615),
 safe_payload jsonb NOT NULL,safe_payload_bytes integer NOT NULL CONSTRAINT trace_spans_safe_payload_bytes_check CHECK(safe_payload_bytes>0 AND safe_payload_bytes<=${maxStoredSpanBytes}),
 PRIMARY KEY(project_id,environment,received_at,trace_id,span_id),
 CHECK(retain_until>received_at),CHECK(duration_ns=end_ns-start_ns),CHECK(parent_span_id IS NULL OR (parent_span_id ~ '^[a-f0-9]{16}$' AND parent_span_id <> repeat('0',16) AND parent_span_id<>span_id))
) PARTITION BY RANGE(received_at);
DO $$ DECLARE v_con text; BEGIN
 FOR v_con IN
  SELECT conname FROM pg_constraint
  WHERE conrelid='telemetry.trace_spans'::regclass AND contype='f'
 LOOP
  EXECUTE format('ALTER TABLE telemetry.trace_spans DROP CONSTRAINT IF EXISTS %I', v_con);
 END LOOP;
 FOR v_con IN
  SELECT conname FROM pg_constraint
  WHERE conrelid='telemetry.span_receipts'::regclass AND contype='u'
 LOOP
  EXECUTE format('ALTER TABLE telemetry.span_receipts DROP CONSTRAINT IF EXISTS %I', v_con);
 END LOOP;
 SELECT conname INTO v_con FROM pg_constraint
 WHERE conrelid='telemetry.trace_spans'::regclass AND contype='c'
   AND pg_get_constraintdef(oid) LIKE '%safe_payload_bytes%'
   AND pg_get_constraintdef(oid) NOT LIKE '%${maxStoredSpanBytes}%'
 LIMIT 1;
 IF v_con IS NOT NULL THEN
  EXECUTE format('ALTER TABLE telemetry.trace_spans DROP CONSTRAINT %I',v_con);
  ALTER TABLE telemetry.trace_spans ADD CONSTRAINT trace_spans_safe_payload_bytes_check CHECK(safe_payload_bytes>0 AND safe_payload_bytes<=${maxStoredSpanBytes});
  UPDATE telemetry.trace_spans SET safe_payload_bytes=octet_length(safe_payload::text) WHERE safe_payload_bytes<>octet_length(safe_payload::text);
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS span_trace_idx ON telemetry.trace_spans(project_id,environment,trace_id,received_at DESC,span_id DESC);
CREATE INDEX IF NOT EXISTS span_service_idx ON telemetry.trace_spans(project_id,environment,service,received_at DESC,trace_id DESC,span_id DESC);
CREATE INDEX IF NOT EXISTS span_name_idx ON telemetry.trace_spans(project_id,environment,name,received_at DESC,trace_id DESC,span_id DESC);
CREATE INDEX IF NOT EXISTS span_retain_idx ON telemetry.trace_spans USING brin(retain_until);
CREATE INDEX IF NOT EXISTS span_expiry_idx ON telemetry.span_receipts USING brin(tombstone_until);
DO $$ DECLARE relation text; BEGIN
 FOREACH relation IN ARRAY ARRAY['span_receipts','trace_spans'] LOOP
  IF NOT EXISTS (
   SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='telemetry' AND c.relname=relation AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
   EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',relation);
   EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='span_collector') THEN
   EXECUTE format('CREATE POLICY span_collector ON telemetry.%I TO telemetry_collector USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY span_collector ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[])) WITH CHECK (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='span_query') THEN
   EXECUTE format('CREATE POLICY span_query ON telemetry.%I FOR SELECT TO telemetry_query USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''span''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  ELSE
   EXECUTE format('ALTER POLICY span_query ON telemetry.%I USING (project_id=(SELECT current_setting(''telemetry.project_id'',true)) AND environment=(SELECT current_setting(''telemetry.environment'',true)) AND service=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.services'',true),'''')::text[],ARRAY[]::text[]))::text[]) AND ''span''=ANY((SELECT COALESCE(NULLIF(current_setting(''telemetry.kinds'',true),'''')::text[],ARRAY[]::text[]))::text[]))',relation);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',relation)::regclass AND polname='span_maintenance') THEN
   EXECUTE format('CREATE POLICY span_maintenance ON telemetry.%I TO telemetry_owner USING(true) WITH CHECK(true)',relation);
  ELSE
   EXECUTE format('ALTER POLICY span_maintenance ON telemetry.%I USING(true) WITH CHECK(true)',relation);
  END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION telemetry.confirm_span_receipts(keys jsonb,nonce uuid) RETURNS integer
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 touched integer := 0;
 row_touched integer;
 expected integer;
 valid_count integer;
 v_project text;
 v_env text;
 rec record;
BEGIN
 v_project := NULLIF(current_setting('telemetry.project_id',true),'');
 v_env := NULLIF(current_setting('telemetry.environment',true),'');
 IF keys IS NULL OR nonce IS NULL OR jsonb_typeof(keys) IS DISTINCT FROM 'array'
  OR jsonb_array_length(keys)>${traceBounds.maxSpans}
  OR v_project IS NULL
  OR v_env IS NULL THEN
  RAISE EXCEPTION 'Invalid confirmation scope';
 END IF;
 expected := jsonb_array_length(keys);
 SELECT count(DISTINCT (k.trace_id,k.span_id)) INTO valid_count
  FROM jsonb_to_recordset(keys) AS k(trace_id text,span_id text)
  WHERE k.trace_id ~ '^[a-f0-9]{32}$' AND k.trace_id <> repeat('0',32)
  AND k.span_id ~ '^[a-f0-9]{16}$' AND k.span_id <> repeat('0',16);
 IF valid_count <> expected THEN RAISE EXCEPTION 'Invalid confirmation keys'; END IF;
 FOR rec IN
  SELECT k.trace_id,k.span_id
  FROM jsonb_to_recordset(keys) AS k(trace_id text,span_id text)
  ORDER BY k.trace_id COLLATE "C",k.span_id COLLATE "C"
 LOOP
  UPDATE telemetry.span_receipts r SET confirmation_nonce=nonce
  WHERE r.project_id=v_project AND r.environment=v_env AND r.trace_id=rec.trace_id AND r.span_id=rec.span_id;
  GET DIAGNOSTICS row_touched=ROW_COUNT;
  touched := touched + row_touched;
 END LOOP;
 RETURN touched;
END $$;
REVOKE ALL ON FUNCTION telemetry.confirm_span_receipts(jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.confirm_span_receipts(jsonb,uuid) TO telemetry_collector;
DROP FUNCTION IF EXISTS telemetry.append_spans_tx(text,text,text[],text,integer,integer,uuid,uuid,text[],text[],text[],text[],text[],text[],integer[],bigint[],text[],numeric[],numeric[],integer[],numeric[],jsonb[],boolean);
CREATE OR REPLACE FUNCTION telemetry.append_spans_tx(
 p_project_id text,
 p_environment text,
 p_allowed_services text[],
 p_policy_version text,
 p_retention_days integer,
 p_receipt_days integer,
 p_operation_id uuid,
 p_nonce uuid,
 p_trace_ids text[],
 p_span_ids text[],
 p_services text[],
 p_digests text[],
 p_names text[],
 p_parent_span_ids text[],
 p_kinds integer[],
 p_flags bigint[],
 p_status_messages text[],
 p_start_ns numeric[],
 p_end_ns numeric[],
 p_status_codes integer[],
 p_duration_ns numeric[],
 p_payloads jsonb[],
 p_require_ha boolean,
 p_credential_ref text
) RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
 v_now timestamptz;
 v_retain timestamptz;
 v_tombstone timestamptz;
 v_total integer;
 v_ins integer;
 v_spans integer;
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
         set_config('telemetry.kinds','{"span"}',true);
 v_total := COALESCE(array_length(p_trace_ids,1),0);
 IF v_total = 0 THEN RETURN true; END IF;
 v_now := date_trunc('milliseconds',clock_timestamp());
 v_retain := v_now + (p_retention_days * interval '24 hours');
 v_tombstone := v_now + ((p_retention_days + p_receipt_days) * interval '24 hours');
 WITH ins AS (
  INSERT INTO telemetry.span_receipts
   (project_id,environment,trace_id,span_id,service,payload_digest,first_received_at,retain_until,tombstone_until,first_operation_id,confirmation_nonce,policy_version,credential_ref)
  SELECT p_project_id,p_environment,u.trace_id,u.span_id,u.service,u.digest,v_now,v_retain,v_tombstone,p_operation_id,p_nonce,p_policy_version,p_credential_ref
  FROM unnest(p_trace_ids,p_span_ids,p_services,p_digests) AS u(trace_id,span_id,service,digest)
  ON CONFLICT DO NOTHING
  RETURNING 1
 ) SELECT count(*) INTO v_ins FROM ins;
 IF v_ins = v_total THEN
  INSERT INTO telemetry.trace_spans
   (project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,name,parent_span_id,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes)
  SELECT p_project_id,p_environment,u.trace_id,u.span_id,u.service,v_now,v_retain,p_policy_version,
         u.name,u.parent_span_id,u.kind,u.flags,u.status_message,u.start_ns,u.end_ns,u.status_code,u.duration_ns,
         u.payload,octet_length(u.payload::text)
  FROM unnest(p_trace_ids,p_span_ids,p_services,p_names,p_parent_span_ids,p_kinds,p_flags,p_status_messages,p_start_ns,p_end_ns,p_status_codes,p_duration_ns,p_payloads)
    AS u(trace_id,span_id,service,name,parent_span_id,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,payload);
  GET DIAGNOSTICS v_spans = ROW_COUNT;
  IF v_spans <> v_total THEN RAISE EXCEPTION 'storage_integrity_error'; END IF;
  PERFORM telemetry.record_trace_rollups(
   p_project_id,p_environment,v_now,v_retain,
   p_span_ids,p_services,p_names,p_status_codes,p_duration_ns
  );
  PERFORM telemetry.record_llm_rollups(
   p_project_id,p_environment,v_now,v_retain,
   p_services,p_status_codes,p_duration_ns,p_payloads
  );
  PERFORM telemetry.assert_safe_session(p_require_ha);
  RETURN true;
 END IF;
 RETURN false;
END $$;
REVOKE ALL ON FUNCTION telemetry.append_spans_tx(text,text,text[],text,integer,integer,uuid,uuid,text[],text[],text[],text[],text[],text[],integer[],bigint[],text[],numeric[],numeric[],integer[],numeric[],jsonb[],boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.append_spans_tx(text,text,text[],text,integer,integer,uuid,uuid,text[],text[],text[],text[],text[],text[],integer[],bigint[],text[],numeric[],numeric[],integer[],numeric[],jsonb[],boolean,text) TO telemetry_collector;
REVOKE ALL ON telemetry.span_receipts,telemetry.trace_spans FROM PUBLIC;
GRANT SELECT,INSERT ON telemetry.span_receipts,telemetry.trace_spans TO telemetry_collector;
GRANT SELECT ON telemetry.span_receipts,telemetry.trace_spans TO telemetry_query;
GRANT SELECT ON telemetry.trace_spans TO telemetry_sql_reader;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.trace_spans'::regclass AND polname='span_sql_reader') THEN
  CREATE POLICY span_sql_reader ON telemetry.trace_spans FOR SELECT TO telemetry_sql_reader
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND 'span'=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND retain_until > statement_timestamp());
 ELSE
  ALTER POLICY span_sql_reader ON telemetry.trace_spans
   USING (project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true))
   AND service=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.services',true),'')::text[],ARRAY[]::text[]))::text[])
   AND 'span'=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[])
   AND retain_until > statement_timestamp());
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS telemetry.trace_query_audit(
 audit_id uuid PRIMARY KEY,project_id text NOT NULL,environment text NOT NULL,actor_key_id text NOT NULL,request_id text NOT NULL,query_kind text NOT NULL CHECK(query_kind IN ('spans','trace')),
 query_digest text NOT NULL,services_digest text NOT NULL,as_of timestamptz NOT NULL,row_count integer NOT NULL CHECK(row_count>=0),created_at timestamptz NOT NULL,retain_until timestamptz NOT NULL CHECK(retain_until>created_at)
);
CREATE INDEX IF NOT EXISTS trace_audit_expiry_idx ON telemetry.trace_query_audit USING brin(retain_until);
DO $$ BEGIN
 IF NOT EXISTS (
  SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='telemetry' AND c.relname='trace_query_audit' AND c.relrowsecurity AND c.relforcerowsecurity
 ) THEN
  ALTER TABLE telemetry.trace_query_audit ENABLE ROW LEVEL SECURITY;
  ALTER TABLE telemetry.trace_query_audit FORCE ROW LEVEL SECURITY;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.trace_query_audit'::regclass AND polname='trace_audit_query') THEN
  CREATE POLICY trace_audit_query ON telemetry.trace_query_audit FOR INSERT TO telemetry_query WITH CHECK(project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true)) AND 'span'=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 ELSE
  ALTER POLICY trace_audit_query ON telemetry.trace_query_audit WITH CHECK(project_id=(SELECT current_setting('telemetry.project_id',true)) AND environment=(SELECT current_setting('telemetry.environment',true)) AND 'span'=ANY((SELECT COALESCE(NULLIF(current_setting('telemetry.kinds',true),'')::text[],ARRAY[]::text[]))::text[]));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid='telemetry.trace_query_audit'::regclass AND polname='trace_audit_maintenance') THEN
  CREATE POLICY trace_audit_maintenance ON telemetry.trace_query_audit TO telemetry_owner USING(true) WITH CHECK(true);
 ELSE
  ALTER POLICY trace_audit_maintenance ON telemetry.trace_query_audit USING(true) WITH CHECK(true);
 END IF;
END $$;
CREATE OR REPLACE FUNCTION telemetry.find_spans_tx(
 p_project_id text,
 p_environment text,
 p_allowed_services text[],
 p_from timestamptz,
 p_to timestamptz,
 p_limit integer,
 p_page_bytes integer,
 p_service text,
 p_trace_id text,
 p_span_id text,
 p_name text,
 p_status_code integer,
 p_min_duration_ns numeric,
 p_max_duration_ns numeric,
 p_after_received_at timestamptz,
 p_after_trace_id text,
 p_after_span_id text,
 p_actor_key_id text,
 p_request_id text,
 p_query_kind text,
 p_query_digest text,
 p_services_digest text,
 p_audit_days integer,
 p_require_ha boolean
) RETURNS TABLE(
 items_json text,
 row_count integer,
 has_more boolean,
 last_received_at timestamptz,
 last_trace_id text,
 last_span_id text
) LANGUAGE plpgsql SECURITY INVOKER ROWS 1 SET search_path=pg_catalog AS $$
DECLARE
 v_as_of timestamptz;
 v_sql text;
 v_where text;
 v_items_json text;
 v_total_found integer := 0;
 v_count integer := 0;
 v_bad_size boolean := false;
 v_bad_meta boolean := false;
 v_bad_integrity boolean := false;
 v_last_received_at timestamptz;
 v_last_trace_id text;
 v_last_span_id text;
 v_sync text;
 v_msg text;
 v_fsync text;
 v_fpw text;
 v_standbys text;
 v_recovery boolean;
 v_sync_avail boolean;
 v_now timestamptz;
BEGIN
 PERFORM set_config('telemetry.project_id',p_project_id,true),
         set_config('telemetry.environment',p_environment,true),
         set_config('telemetry.services',p_allowed_services::text,true),
         set_config('telemetry.kinds','{"span"}',true);
 v_as_of := clock_timestamp();
 IF p_service IS NULL AND p_span_id IS NULL AND p_name IS NULL AND p_status_code IS NULL
  AND p_min_duration_ns IS NULL AND p_max_duration_ns IS NULL AND p_after_received_at IS NULL THEN
  IF p_trace_id IS NULL THEN
   WITH raw AS (
    SELECT trace_id,span_id,safe_payload,safe_payload_bytes,project_id,environment,service,received_at,retain_until,policy_version
    FROM telemetry.trace_spans
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services)
      AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
    ORDER BY received_at DESC,trace_id DESC,span_id DESC LIMIT p_limit + 1
   ), numbered AS (
    SELECT row_number() OVER () AS rn,trace_id,span_id,safe_payload,safe_payload_bytes,received_at,
     safe_payload::text AS payload_text,
     json_build_object('project_id',project_id,'environment',environment,'service',service,
      'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'policy_version',policy_version)::text AS meta_text
    FROM raw
   ), measured AS (
    SELECT rn,trace_id,span_id,received_at,safe_payload_bytes,payload_text,meta_text,
     octet_length(payload_text) AS actual_bytes,octet_length(meta_text) AS meta_len,
     (safe_payload->>'trace_id' IS DISTINCT FROM trace_id OR safe_payload->>'span_id' IS DISTINCT FROM span_id) AS id_mismatch
    FROM numbered
   ), budgeted AS (
    SELECT *,8192::bigint + sum(safe_payload_bytes::bigint + meta_len::bigint + 4) OVER (ORDER BY rn) AS cum_bytes FROM measured
   ), kept AS MATERIALIZED (
    SELECT *,(rn <= p_limit AND cum_bytes <= p_page_bytes) AS keep,
     (rn <= p_limit AND (cum_bytes - (safe_payload_bytes::bigint + meta_len::bigint + 4)) <= p_page_bytes) AS reached
    FROM budgeted
   )
   SELECT '[' || COALESCE(string_agg(left(payload_text,-1) || ',' || substring(meta_text FROM 2),',' ORDER BY rn) FILTER (WHERE keep),'') || ']',
    (count(*) FILTER (WHERE keep))::integer,
    count(*)::integer,
    COALESCE(bool_or(safe_payload_bytes > ${maxStoredSpanBytes}) FILTER (WHERE reached),false),
    COALESCE(bool_or(meta_len > ${traceBounds.metadataBytes}) FILTER (WHERE reached),false),
    COALESCE(bool_or(actual_bytes <> safe_payload_bytes OR actual_bytes > ${maxStoredSpanBytes} OR left(payload_text,1) <> '{' OR right(payload_text,1) <> '}' OR id_mismatch) FILTER (WHERE keep),false),
    (SELECT k.received_at FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),
    (SELECT k.trace_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),
    (SELECT k.span_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1)
   INTO v_items_json,v_count,v_total_found,v_bad_size,v_bad_meta,v_bad_integrity,v_last_received_at,v_last_trace_id,v_last_span_id FROM kept;
  ELSE
   WITH raw AS (
    SELECT trace_id,span_id,safe_payload,safe_payload_bytes,project_id,environment,service,received_at,retain_until,policy_version
    FROM telemetry.trace_spans
    WHERE project_id=p_project_id AND environment=p_environment AND service=ANY(p_allowed_services)
      AND trace_id=p_trace_id AND received_at>=p_from AND received_at<p_to AND retain_until>v_as_of
    ORDER BY received_at DESC,trace_id DESC,span_id DESC LIMIT p_limit + 1
   ), numbered AS (
    SELECT row_number() OVER () AS rn,trace_id,span_id,safe_payload,safe_payload_bytes,received_at,
     safe_payload::text AS payload_text,
     json_build_object('project_id',project_id,'environment',environment,'service',service,
      'received_at',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'retain_until',to_char(retain_until AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'policy_version',policy_version)::text AS meta_text
    FROM raw
   ), measured AS (
    SELECT rn,trace_id,span_id,received_at,safe_payload_bytes,payload_text,meta_text,
     octet_length(payload_text) AS actual_bytes,octet_length(meta_text) AS meta_len,
     (safe_payload->>'trace_id' IS DISTINCT FROM trace_id OR safe_payload->>'span_id' IS DISTINCT FROM span_id) AS id_mismatch
    FROM numbered
   ), budgeted AS (
    SELECT *,8192::bigint + sum(safe_payload_bytes::bigint + meta_len::bigint + 4) OVER (ORDER BY rn) AS cum_bytes FROM measured
   ), kept AS MATERIALIZED (
    SELECT *,(rn <= p_limit AND cum_bytes <= p_page_bytes) AS keep,
     (rn <= p_limit AND (cum_bytes - (safe_payload_bytes::bigint + meta_len::bigint + 4)) <= p_page_bytes) AS reached
    FROM budgeted
   )
   SELECT '[' || COALESCE(string_agg(left(payload_text,-1) || ',' || substring(meta_text FROM 2),',' ORDER BY rn) FILTER (WHERE keep),'') || ']',
    (count(*) FILTER (WHERE keep))::integer,
    count(*)::integer,
    COALESCE(bool_or(safe_payload_bytes > ${maxStoredSpanBytes}) FILTER (WHERE reached),false),
    COALESCE(bool_or(meta_len > ${traceBounds.metadataBytes}) FILTER (WHERE reached),false),
    COALESCE(bool_or(actual_bytes <> safe_payload_bytes OR actual_bytes > ${maxStoredSpanBytes} OR left(payload_text,1) <> '{' OR right(payload_text,1) <> '}' OR id_mismatch) FILTER (WHERE keep),false),
    (SELECT k.received_at FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),
    (SELECT k.trace_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),
    (SELECT k.span_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1)
   INTO v_items_json,v_count,v_total_found,v_bad_size,v_bad_meta,v_bad_integrity,v_last_received_at,v_last_trace_id,v_last_span_id FROM kept;
  END IF;
 ELSE
  v_where := 'project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND received_at>=$4::timestamptz AND received_at<$5::timestamptz AND retain_until>$6::timestamptz';
  IF p_service IS NOT NULL THEN v_where := v_where || ' AND service=$7'; END IF;
  IF p_trace_id IS NOT NULL THEN v_where := v_where || ' AND trace_id=$8'; END IF;
  IF p_span_id IS NOT NULL THEN v_where := v_where || ' AND span_id=$9'; END IF;
  IF p_name IS NOT NULL THEN v_where := v_where || ' AND name=$10'; END IF;
  IF p_status_code IS NOT NULL THEN v_where := v_where || ' AND status_code=$11'; END IF;
  IF p_min_duration_ns IS NOT NULL THEN v_where := v_where || ' AND duration_ns>=$12'; END IF;
  IF p_max_duration_ns IS NOT NULL THEN v_where := v_where || ' AND duration_ns<=$13'; END IF;
  IF p_after_received_at IS NOT NULL THEN
   v_where := v_where || ' AND (received_at,trace_id,span_id)<($14::timestamptz,$15,$16)';
  END IF;
  v_sql := 'WITH raw AS ('
   || ' SELECT trace_id,span_id,safe_payload,safe_payload_bytes,project_id,environment,service,received_at,retain_until,policy_version'
   || ' FROM telemetry.trace_spans WHERE ' || v_where
   || ' ORDER BY received_at DESC,trace_id DESC,span_id DESC LIMIT $17'
   || '), numbered AS ('
   || ' SELECT row_number() OVER () AS rn,trace_id,span_id,safe_payload,safe_payload_bytes,received_at,'
   || '  safe_payload::text AS payload_text,'
   || '  json_build_object(''project_id'',project_id,''environment'',environment,''service'',service,'
   || '   ''received_at'',to_char(received_at AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''),'
   || '   ''retain_until'',to_char(retain_until AT TIME ZONE ''UTC'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"''),'
   || '   ''policy_version'',policy_version)::text AS meta_text'
   || ' FROM raw'
   || '), measured AS ('
   || ' SELECT rn,trace_id,span_id,received_at,safe_payload_bytes,payload_text,meta_text,'
   || '  octet_length(payload_text) AS actual_bytes,octet_length(meta_text) AS meta_len,'
   || '  (safe_payload->>''trace_id'' IS DISTINCT FROM trace_id OR safe_payload->>''span_id'' IS DISTINCT FROM span_id) AS id_mismatch'
   || ' FROM numbered'
   || '), budgeted AS ('
   || ' SELECT *,8192::bigint + sum(safe_payload_bytes::bigint + meta_len::bigint + 4) OVER (ORDER BY rn) AS cum_bytes FROM measured'
   || '), kept AS MATERIALIZED ('
   || ' SELECT *,(rn <= $18 AND cum_bytes <= $19) AS keep,'
   || '  (rn <= $18 AND (cum_bytes - (safe_payload_bytes::bigint + meta_len::bigint + 4)) <= $19) AS reached'
   || ' FROM budgeted'
   || ')'
   || ' SELECT ''['' || COALESCE(string_agg(left(payload_text,-1) || '','' || substring(meta_text FROM 2),'','' ORDER BY rn) FILTER (WHERE keep),'''') || '']'','
   || ' (count(*) FILTER (WHERE keep))::integer,'
   || ' count(*)::integer,'
   || ' COALESCE(bool_or(safe_payload_bytes > ${maxStoredSpanBytes}) FILTER (WHERE reached),false),'
   || ' COALESCE(bool_or(meta_len > ${traceBounds.metadataBytes}) FILTER (WHERE reached),false),'
   || ' COALESCE(bool_or(actual_bytes <> safe_payload_bytes OR actual_bytes > ${maxStoredSpanBytes} OR left(payload_text,1) <> ''{'' OR right(payload_text,1) <> ''}'' OR id_mismatch) FILTER (WHERE keep),false),'
   || ' (SELECT k.received_at FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),'
   || ' (SELECT k.trace_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1),'
   || ' (SELECT k.span_id FROM kept k WHERE k.keep ORDER BY k.rn DESC LIMIT 1)'
   || ' FROM kept';
  EXECUTE v_sql
   INTO v_items_json,v_count,v_total_found,v_bad_size,v_bad_meta,v_bad_integrity,v_last_received_at,v_last_trace_id,v_last_span_id
   USING p_project_id,p_environment,p_allowed_services,p_from,p_to,v_as_of,
    p_service,p_trace_id,p_span_id,p_name,p_status_code,p_min_duration_ns,p_max_duration_ns,
    p_after_received_at,p_after_trace_id,p_after_span_id,p_limit + 1,p_limit,p_page_bytes;
 END IF;
 IF v_bad_size THEN RAISE EXCEPTION 'storage_unavailable'; END IF;
 IF v_bad_meta OR v_bad_integrity THEN RAISE EXCEPTION 'storage_integrity_error'; END IF;
 IF v_total_found > 0 AND v_count = 0 THEN RAISE EXCEPTION 'storage_unavailable'; END IF;
 BEGIN
  v_now := clock_timestamp();
  INSERT INTO telemetry.trace_query_audit
   (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,as_of,row_count,created_at,retain_until)
  VALUES (gen_random_uuid(),p_project_id,p_environment,p_actor_key_id,p_request_id,p_query_kind,p_query_digest,p_services_digest,v_as_of,v_count,v_now,v_now + (p_audit_days * interval '24 hours'));
 EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE IN ('40P01','40001','25006','57P01','57P02','57P03') OR left(SQLSTATE,2)='08' THEN RAISE; END IF;
  RAISE EXCEPTION 'audit_unavailable';
 END;
 PERFORM telemetry.assert_safe_session(p_require_ha);
 RETURN QUERY SELECT v_items_json,v_count,(v_total_found > v_count),v_last_received_at,v_last_trace_id,v_last_span_id;
END $$;
REVOKE ALL ON FUNCTION telemetry.find_spans_tx(text,text,text[],timestamptz,timestamptz,integer,integer,text,text,text,text,integer,numeric,numeric,timestamptz,text,text,text,text,text,text,text,integer,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.find_spans_tx(text,text,text[],timestamptz,timestamptz,integer,integer,text,text,text,text,integer,numeric,numeric,timestamptz,text,text,text,text,text,text,text,integer,boolean) TO telemetry_query;
REVOKE ALL ON telemetry.trace_query_audit FROM PUBLIC;
GRANT INSERT ON telemetry.trace_query_audit TO telemetry_query;
`;
