\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL search_path=pg_catalog;
SELECT format($restore$
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('telemetry:migrate:v1',0));
DO $check$
BEGIN
 IF current_database()<>%L OR (SELECT system_identifier FROM pg_control_system())<>%L
    OR NOT EXISTS (
     SELECT FROM pg_proc
     WHERE pronamespace='telemetry'::regnamespace AND proname='find_events_tx'
       AND proowner='telemetry_owner'::regrole AND proacl::text=%L
       AND oidvectortypes(proargtypes)=%L
       AND proargnames[39:42]=ARRAY['p_report_from','p_report_accounts','p_report_devices','p_report_evidence']
    ) THEN RAISE EXCEPTION 'Unexpected database, query signature or grants'; END IF;
END $check$;
SET LOCAL ROLE telemetry_owner;
DROP FUNCTION telemetry.find_events_tx;
%s;
REVOKE ALL ON FUNCTION telemetry.find_events_tx FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.find_events_tx TO telemetry_query;
DROP INDEX telemetry.telemetry_early_occurrence_idx;
COMMIT;
$restore$,current_database(),(SELECT system_identifier FROM pg_control_system()),proacl::text,
 oidvectortypes(proargtypes)||', timestamp with time zone, text[], text[], jsonb',pg_get_functiondef(oid)) AS undo
FROM pg_proc
WHERE pronamespace='telemetry'::regnamespace AND proname='find_events_tx'
 AND pronargs=38 AND proargnames[38]='p_level' AND proowner='telemetry_owner'::regrole
 AND proacl::text='{telemetry_owner=X/telemetry_owner,telemetry_query=X/telemetry_owner}'
 AND to_regclass('telemetry.telemetry_early_occurrence_idx') IS NULL
 AND NOT EXISTS (SELECT FROM pg_proc other WHERE other.pronamespace='telemetry'::regnamespace
   AND other.proname='find_events_tx' AND other.oid<>pg_proc.oid)
\gset
SELECT :'undo';
COMMIT;
