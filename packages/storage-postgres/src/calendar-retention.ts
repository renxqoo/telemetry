import {
  StoreError,
  type AnalyticsRetentionQuery,
  type ProductAccess,
} from '../../storage-contract/src/index.js';
import { actorExprSql, identityJoinSql } from './product-analytics.js';
import { audiencePredicate, memberPageSql } from './analysis-scope.js';

export function calendarRetention(
  input: AnalyticsRetentionQuery,
  access: ProductAccess,
  periods: number,
) {
  const unit = input.granularity ?? 'day';
  if (!['day', 'week', 'month'].includes(unit)) throw new StoreError('invalid_request');
  const time = input.time_field === 'occurred_at' ? 'e.occurred_at' : 'e.received_at';
  const first = input.cohort_mode === 'first';
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    input.from,
    input.to,
    input.service ?? null,
    input.cohort_event,
    input.return_event,
    input.time_zone ?? 'UTC',
    periods,
  ];
  const audience = audiencePredicate(input, access, params);
  const bucket = (instant: string) => `date_trunc('${unit}',${instant} AT TIME ZONE $9::text)`;
  const diff =
    unit === 'month'
      ? `(EXTRACT(YEAR FROM r.day)::int-EXTRACT(YEAR FROM c.day)::int)*12+EXTRACT(MONTH FROM r.day)::int-EXTRACT(MONTH FROM c.day)::int`
      : `(r.day-c.day)/${unit === 'week' ? 7 : 1}`;
  const drill = input.drilldown;
  let page = '';
  if (drill) {
    const date = '$' + params.push(drill.cohort_day) + '::date';
    const status =
      drill.status === 'cohort'
        ? ''
        : `AND ${drill.status === 'dropped' ? 'NOT ' : ''}EXISTS(SELECT 1 FROM activity r WHERE r.actor=c.actor AND r.name=$8 AND r.day=c.day+$${params.push(drill.period)}::int*interval '1 ${unit}')`;
    page = memberPageSql(
      drill,
      params,
      `SELECT substr(c.actor,3) AS user_id FROM cohort c WHERE c.actor LIKE 'u:%' AND c.day=${date} ${status}`,
    );
  }
  const sql = `WITH bounds AS (
 SELECT ${bucket('$4::timestamptz')} AS start_day, ${bucket("($5::timestamptz-interval '1 microsecond')")} AS last_day
), activity AS MATERIALIZED (
 SELECT DISTINCT ${bucket(time)}::date AS day, e.name, ${actorExprSql} AS actor
 FROM telemetry.telemetry_events e ${identityJoinSql} CROSS JOIN bounds
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[]) AND ($6::text IS NULL OR e.service=$6)
 AND e.kind='event' AND e.retain_until>statement_timestamp() AND ${actorExprSql} IS NOT NULL
 AND ((e.name=$7 AND ${time} < ((last_day+interval '1 ${unit}') AT TIME ZONE $9::text)
  ${first ? '' : `AND ${time} >= (start_day AT TIME ZONE $9::text)`})
 OR (e.name=$8 AND ${time} >= (start_day AT TIME ZONE $9::text)
 AND ${time}<((last_day+($10::int+1)*interval '1 ${unit}') AT TIME ZONE $9::text)))
 ${audience}
), starts AS (
 SELECT actor, ${first ? 'min(day)' : 'day'} AS day FROM activity WHERE name=$7 ${first ? 'GROUP BY actor' : ''}
), cohort AS (
 SELECT actor,day FROM starts CROSS JOIN bounds WHERE day BETWEEN start_day AND last_day
), totals AS (
 SELECT day,count(*) AS total FROM cohort GROUP BY day
), retained AS (
 SELECT c.day, ${diff} AS offset_day,count(*) AS users FROM cohort c JOIN activity r ON r.actor=c.actor AND r.name=$8
 AND r.day BETWEEN c.day AND c.day+$10::int*interval '1 ${unit}' GROUP BY 1,2
) SELECT t.day::text AS cohort_day,t.total,r.offset_day,r.users${page ? ',NULL::jsonb AS members' : ''}
 FROM totals t LEFT JOIN retained r ON t.day=r.day
 ${page ? 'UNION ALL SELECT NULL,NULL,NULL,NULL,' + page : ''}
 ORDER BY cohort_day, offset_day`;
  return { sql, params };
}
