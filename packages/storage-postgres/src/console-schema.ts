export const consoleSchema = `
CREATE TABLE IF NOT EXISTS telemetry.console_members(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), login text UNIQUE NOT NULL, display_name text NOT NULL,
 platform boolean NOT NULL, grants jsonb NOT NULL, disabled boolean NOT NULL,
 digest text NOT NULL, must_change boolean NOT NULL, version integer NOT NULL DEFAULT 1
);
ALTER TABLE telemetry.console_members ADD COLUMN IF NOT EXISTS can_audit boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS telemetry.console_sessions(
 digest text PRIMARY KEY, member_id uuid NOT NULL REFERENCES telemetry.console_members(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS console_session_expiry ON telemetry.console_sessions(expires_at);
CREATE INDEX IF NOT EXISTS console_session_member ON telemetry.console_sessions(member_id,created_at);
CREATE TABLE IF NOT EXISTS telemetry.console_audit(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor text NOT NULL, action text NOT NULL,
 project_id text, result text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), retain_until timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS console_audit_order ON telemetry.console_audit(created_at DESC,id);
CREATE INDEX IF NOT EXISTS console_audit_expiry ON telemetry.console_audit(retain_until);
CREATE TABLE IF NOT EXISTS telemetry.console_boards(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),project_id text NOT NULL,owner text NOT NULL,
 version int NOT NULL DEFAULT 1, definition jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS console_board_project ON telemetry.console_boards(project_id,updated_at DESC);
CREATE TABLE IF NOT EXISTS telemetry.console_board_favorites(
 board_id uuid NOT NULL REFERENCES telemetry.console_boards(id) ON DELETE CASCADE,
 actor text NOT NULL, PRIMARY KEY(board_id,actor)
);
CREATE TABLE IF NOT EXISTS telemetry.console_totp(
 member_id uuid PRIMARY KEY REFERENCES telemetry.console_members(id) ON DELETE CASCADE,
 secret text NOT NULL,
 enabled boolean NOT NULL DEFAULT false,
 recovery_hashes text[] NOT NULL DEFAULT ARRAY[]::text[],
 last_used_step bigint
);
CREATE TABLE IF NOT EXISTS telemetry.console_identities(
 provider text NOT NULL,
 subject text NOT NULL,
 member_id uuid NOT NULL REFERENCES telemetry.console_members(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(provider,subject)
);
CREATE TABLE IF NOT EXISTS telemetry.console_oidc_states(
 state_hash text PRIMARY KEY,
 provider text NOT NULL,
 nonce text NOT NULL,
 code_verifier text NOT NULL,
 redirect_uri text NOT NULL,
 expires_at timestamptz NOT NULL,
 consumed boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS console_oidc_expiry ON telemetry.console_oidc_states(expires_at);
CREATE TABLE IF NOT EXISTS telemetry.platform_metrics_samples(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 probe_name text NOT NULL,
 role text NOT NULL CHECK (role IN ('collector','query','worker')),
 sampled_at timestamptz NOT NULL,
 live boolean NOT NULL,
 ready boolean NOT NULL,
 revision bigint,
 metrics jsonb NOT NULL,
 retain_until timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_metrics_samples_order ON telemetry.platform_metrics_samples(probe_name,sampled_at DESC);
CREATE INDEX IF NOT EXISTS platform_metrics_samples_retain ON telemetry.platform_metrics_samples USING brin(retain_until);
DO $$ DECLARE tbl text; BEGIN
 FOREACH tbl IN ARRAY ARRAY['console_members','console_sessions','console_audit','console_boards','console_board_favorites','console_totp','console_identities','console_oidc_states','platform_metrics_samples'] LOOP
  EXECUTE format('ALTER TABLE telemetry.%I ENABLE ROW LEVEL SECURITY',tbl);
  EXECUTE format('ALTER TABLE telemetry.%I FORCE ROW LEVEL SECURITY',tbl);
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',tbl)::regclass AND polname='console_owner') THEN
   EXECUTE format('CREATE POLICY console_owner ON telemetry.%I TO telemetry_owner USING(true) WITH CHECK(true)',tbl);
   EXECUTE format('CREATE POLICY console_backend ON telemetry.%I TO telemetry_query USING(current_setting(''telemetry.console'',true)=''true'') WITH CHECK(current_setting(''telemetry.console'',true)=''true'')',tbl);
  END IF;
  EXECUTE format('REVOKE ALL ON telemetry.%I FROM PUBLIC',tbl);
 END LOOP;
 FOREACH tbl IN ARRAY ARRAY['query_audit','trace_query_audit'] LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=format('telemetry.%I',tbl)::regclass AND polname='console_auditor') THEN
   EXECUTE format('CREATE POLICY console_auditor ON telemetry.%I FOR SELECT TO telemetry_query USING(current_setting(''telemetry.audit_reader'',true)=''true'')',tbl);
  END IF;
 END LOOP;
END $$;
GRANT SELECT ON telemetry.query_audit,telemetry.trace_query_audit TO telemetry_query;
GRANT SELECT,INSERT,UPDATE ON telemetry.console_members TO telemetry_query;
GRANT SELECT,INSERT,DELETE ON telemetry.console_sessions TO telemetry_query;
GRANT SELECT,INSERT ON telemetry.console_audit TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.console_boards TO telemetry_query;
GRANT SELECT,INSERT,DELETE ON telemetry.console_board_favorites TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.console_totp TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.console_identities TO telemetry_query;
GRANT SELECT,INSERT,UPDATE,DELETE ON telemetry.console_oidc_states TO telemetry_query;
GRANT SELECT,INSERT,DELETE ON telemetry.platform_metrics_samples TO telemetry_query;
ALTER TABLE telemetry.alert_deliveries ADD COLUMN IF NOT EXISTS is_test boolean;
CREATE INDEX IF NOT EXISTS delivery_inspect ON telemetry.alert_deliveries(project_id,environment,created_at DESC,id DESC);
`;
