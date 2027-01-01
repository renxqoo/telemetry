import { businessTraffic } from './traffic.js';
import { analysisPredicate } from './analysis-scope.js';
import type {
  AnalyticsRetentionQuery,
  AnalyticsTimeseriesQuery,
  AnalyticsTopQuery,
  ProductAccess,
} from '../../storage-contract/src/index.js';
import { traceHistogramBoundsMs, traceHistogramCounts } from './product-schema.js';
import { actorExprSql, identityJoinSql } from './product-analytics.js';

const hourMs = 3600000;
const histogramSums = Array.from(
  { length: traceHistogramBoundsMs.length + 1 },
  (_, index) => `sum(hist_buckets[${index + 1}])::bigint`,
).join(', ');

type Signal = 'events' | 'users' | 'spans';

function rollupSamples(
  access: ProductAccess,
  signal: Signal,
  kinds: readonly string[],
  service: string | undefined,
  from: number,
  to: number,
  names?: string[],
  selection?: AnalyticsTimeseriesQuery | AnalyticsTopQuery,
) {
  const first = Math.ceil(from / hourMs) * hourMs;
  const end = Math.floor(to / hourMs) * hourMs;
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    service ?? null,
  ];
  const spans = signal === 'spans';
  const users = signal === 'users';
  const parts: string[] = [];
  const ranges: string[] = [];
  function param(value: unknown) {
    return `$${params.push(value)}`;
  }
  function instant(value: number) {
    return param(new Date(value).toISOString()) + '::timestamptz';
  }
  const scope = `e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
 AND ($4::text IS NULL OR e.service=$4) AND e.retain_until > transaction_timestamp()`;
  const filter = spans
    ? ''
    : users
      ? " AND e.kind='event'"
      : ` AND e.kind=ANY(${param(kinds)}::text[])`;
  const nameFilter = names ? `=ANY(${param(names)}::text[])` : '';
  const common = scope + filter;
  const where = common + (nameFilter ? ' AND e.name' + nameFilter : '');
  let prefix = '';
  if (first < end && !selection?.audience) {
    const hourFilter = `e.bucket_hour >= ${instant(first)} AND e.bucket_hour < ${instant(end)}`;
    const rollups = spans ? 'trace_rollups_hourly' : 'event_rollups_hourly';
    const recheck = users
      ? `((e.has_anonymous_device AND EXISTS (SELECT 1 FROM telemetry.identity_links WHERE project_id=$1 AND environment=$2))
 OR EXISTS(SELECT 1 FROM telemetry.account_aliases WHERE project_id=$1 AND environment=$2 AND namespace='user' AND account_id IS NOT NULL)
 OR EXISTS(SELECT 1 FROM telemetry.account_erasure WHERE project_id=$1 AND environment=$2 AND (completed_at IS NULL OR completed_at>=e.bucket_hour)))`
      : `COALESCE(e.first_expiry,e.bucket_hour+interval '24 hours') <= transaction_timestamp()`;
    const excludedHours = spans
      ? ''
      : `UNION
 SELECT DISTINCT date_trunc('hour',e.received_at,'UTC')
 FROM telemetry.telemetry_events e ${access.trafficExclusions?.user_ids?.length ? identityJoinSql : ''}
 WHERE ${where} AND e.received_at >= ${instant(first)} AND e.received_at < ${instant(end)}
 AND NOT (${businessTraffic(access, params)})`;
    prefix = `WITH recheck AS MATERIALIZED (
 SELECT DISTINCT e.bucket_hour FROM telemetry.${rollups} e
 WHERE ${where} AND ${hourFilter} AND ${recheck}
 ${excludedHours}
)`;
    const columns = spans
      ? 'name, service, span_count, error_count, duration_max_ns, hist_buckets'
      : users
        ? 'user_hash,event_name'
        : 'name, service, kind, event_count';
    const table = users ? 'hourly_active_users' : rollups;
    const fullWhere = users ? common + (nameFilter ? ' AND e.event_name' + nameFilter : '') : where;
    parts.push(`SELECT bucket_hour, ${columns} FROM telemetry.${table} e
 WHERE ${fullWhere} AND ${hourFilter} AND bucket_hour NOT IN (SELECT bucket_hour FROM recheck)`);
    ranges.push("SELECT bucket_hour AS lo,bucket_hour + interval '1 hour' AS hi FROM recheck");
    if (from < first) ranges.push(`SELECT ${instant(from)},${instant(first)}`);
    if (end < to) ranges.push(`SELECT ${instant(end)},${instant(to)}`);
  } else {
    ranges.push(`SELECT ${instant(from)} AS lo, ${instant(to)} AS hi`);
  }
  const bucket = "date_trunc('hour',e.received_at,'UTC') AS bucket_hour";
  const bounded = `${where} AND e.received_at >= bounds.lo AND e.received_at < bounds.hi${spans ? '' : selection ? analysisPredicate(selection, access, params) : ' AND ' + businessTraffic(access, params)}`;
  let raw: string;
  if (spans) {
    raw = `SELECT ${bucket}, name, service, count(*) AS span_count,
 count(*) FILTER (WHERE status_code=2) AS error_count, max(duration_ns) AS duration_max_ns,
 ARRAY[${traceHistogramCounts('duration_ns')}] AS hist_buckets
 FROM telemetry.trace_spans e WHERE ${bounded} GROUP BY 1,2,3`;
  } else if (users) {
    raw = `SELECT ${bucket}, md5(${actorExprSql}) AS user_hash,e.name AS event_name
 FROM telemetry.telemetry_events e ${identityJoinSql}
 WHERE ${bounded} AND ${actorExprSql} IS NOT NULL`;
  } else {
    raw = `SELECT ${bucket}, e.name, e.service, e.kind, count(*) AS event_count
 FROM telemetry.telemetry_events e ${selection?.audience || access.trafficExclusions?.user_ids?.length ? identityJoinSql : ''} WHERE ${bounded} GROUP BY 1,2,3,4`;
  }
  parts.push(
    `SELECT rows.* FROM (${ranges.join(' UNION ALL ')}) bounds CROSS JOIN LATERAL (${raw}) rows`,
  );
  return { samples: `${prefix} ${parts.join('\nUNION ALL\n')}`, params };
}

export function rollupQuery(
  input: AnalyticsTimeseriesQuery | AnalyticsTopQuery,
  access: ProductAccess,
  signal: Signal,
  kinds: readonly string[],
): { sql: string; params: unknown[] } {
  const top = 'kind' in input;
  const granularity = !top && input.granularity === 'day' ? 'day' : 'hour';
  const spans = signal === 'spans';
  const users = signal === 'users';
  const { samples, params } = rollupSamples(
    access,
    signal,
    kinds,
    input.service,
    Date.parse(input.from),
    Date.parse(input.to),
    !spans && !top && input.event_name !== undefined ? [input.event_name] : undefined,
    input,
  );
  const group = top
    ? 'name AS key, service'
    : `date_trunc('${granularity}', bucket_hour, 'UTC') AS bucket`;
  const metrics = spans
    ? `sum(span_count)::bigint AS spans, sum(error_count)::bigint AS span_errors,
 ARRAY[${histogramSums}] AS hist_buckets, max(duration_max_ns) AS max_ns`
    : users
      ? 'count(DISTINCT user_hash)::bigint AS uv'
      : top
        ? 'sum(event_count)::bigint AS events'
        : `COALESCE(sum(event_count) FILTER (WHERE kind='event'),0)::bigint AS events,
 COALESCE(sum(event_count) FILTER (WHERE kind='error'),0)::bigint AS errors`;
  const order = top
    ? `GROUP BY 1,2 ORDER BY ${spans ? 'spans' : 'events'} DESC, 1, 2 LIMIT $${params.push(Math.min(100, Math.max(1, input.limit)))}`
    : 'GROUP BY 1';
  return {
    sql: `SELECT ${group}, ${metrics} FROM (${samples}) samples ${order}`,
    params,
  };
}

export function retentionQuery(
  input: AnalyticsRetentionQuery,
  access: ProductAccess,
  periods: number,
) {
  const dayMs = hourMs * 24;
  const firstDay = Math.floor(Date.parse(input.from) / dayMs) * dayMs;
  const endDay = Math.ceil(Date.parse(input.to) / dayMs) * dayMs;
  const { samples, params } = rollupSamples(
    access,
    'users',
    [],
    input.service,
    firstDay,
    endDay + periods * dayMs,
    [input.cohort_event, input.return_event],
  );
  const cohortName = '$' + params.push(input.cohort_event);
  const returnName = '$' + params.push(input.return_event);
  const end = '$' + params.push(new Date(endDay).toISOString());
  const offset = '$' + params.push(periods);
  const sql = `WITH activity AS MATERIALIZED (
 SELECT DISTINCT (bucket_hour AT TIME ZONE 'UTC')::date AS day,event_name,user_hash FROM (${samples}) hours
), cohort AS (
 SELECT day AS cohort_day,user_hash FROM activity
 WHERE event_name=${cohortName} AND day < (${end}::timestamptz AT TIME ZONE 'UTC')::date
), returns AS (
 SELECT day AS return_day,user_hash FROM activity WHERE event_name=${returnName}
), totals AS (
 SELECT cohort_day, count(*)::bigint AS total FROM cohort GROUP BY cohort_day
), retained AS (
 SELECT c.cohort_day, (r.return_day - c.cohort_day)::integer AS offset_day,
        count(*)::bigint AS users
 FROM cohort c JOIN returns r ON r.user_hash = c.user_hash
  AND r.return_day BETWEEN c.cohort_day AND c.cohort_day + ${offset}::integer
 GROUP BY 1, 2
)
SELECT t.cohort_day::text AS cohort_day,t.total,r.offset_day,r.users
FROM totals t LEFT JOIN retained r USING (cohort_day)
ORDER BY t.cohort_day ASC,r.offset_day ASC`;
  return { sql, params };
}
