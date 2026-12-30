import { analysisAlert, type AnalysisAlert } from '../../protocol/src/analysis-alert.js';
import { StoreError } from '../../storage-contract/src/index.js';

type Execute = (sql: string, args?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export async function enqueueAnalysisAlert(
  execute: Execute,
  access: { projectId: string; environment: string; jobScope?: string },
  input: AnalysisAlert,
) {
  if (!access.jobScope) throw new StoreError('forbidden');
  const parsed = analysisAlert.safeParse(input);
  if (!parsed.success) throw new StoreError('invalid_request');
  const signal = parsed.data;
  if (
    signal.kind === 'audience_change'
      ? signal.joined === 0 && signal.departed === 0
      : signal.alerts === 0 && !signal.recovered
  )
    return 0;
  const { rows } = await execute(
    `WITH allowed AS (
 SELECT current_user='telemetry_query' AND current_setting('telemetry.project_id',true)=$1
 AND current_setting('telemetry.environment',true)=$2 AND current_setting('telemetry.analytics_scope',true)=$3 AS ok
 ), inserted AS (
 INSERT INTO telemetry.alert_outbox(id,project_id,environment,service,kind,rule_id,payload,created_at)
 SELECT gen_random_uuid(),project_id,environment,'',kind,id,$5::jsonb,statement_timestamp()
 FROM telemetry.alert_rules WHERE (SELECT ok FROM allowed) AND project_id=$1 AND environment=$2
 AND kind=$4 AND enabled AND service IS NULL AND source='all'
 ON CONFLICT DO NOTHING RETURNING id
 )
 SELECT ok,(SELECT count(*)::int FROM inserted) AS count FROM allowed`,
    [access.projectId, access.environment, access.jobScope, signal.kind, JSON.stringify(signal)],
  );
  if (rows[0]?.ok !== true) throw new StoreError('forbidden');
  return Number(rows[0].count);
}
