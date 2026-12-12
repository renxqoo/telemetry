import type {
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

export function rollupQuery(
  input: AnalyticsTimeseriesQuery | AnalyticsTopQuery,
  access: ProductAccess,
  signal: 'events' | 'users' | 'spans',
  kinds: readonly string[],
): { sql: string; params: unknown[] } {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const first = Math.ceil(from / hourMs) * hourMs;
  const end = Math.floor(to / hourMs) * hourMs;
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    input.service ?? null,
  ];
  const full = first < end;
  const parts: string[] = [];
  const top = 'kind' in input;
  const granularity = !top && input.granularity === 'day' ? 'day' : 'hour';
  const spans = signal === 'spans';
  const users = signal === 'users';

  function param(value: unknown) {
    params.push(value);
    return `$${params.length}`;
  }
  const name =
    !spans && !top && input.event_name !== undefined ? param(input.event_name) : undefined;
  const eventKinds = !spans && !users ? param(kinds) : undefined;
  function predicate(raw: boolean, lo: number, hi: number) {
    const timestamp = raw ? 'e.received_at' : 'e.bucket_hour';
    const field = users && !raw ? 'e.event_name' : 'e.name';
    return `e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
 AND ($4::text IS NULL OR e.service=$4) AND e.retain_until > transaction_timestamp()
 AND ${timestamp} >= ${param(new Date(lo).toISOString())}::timestamptz
 AND ${timestamp} < ${param(new Date(hi).toISOString())}::timestamptz
 ${name ? `AND ${field}=${name}` : ''}
 ${eventKinds ? `AND e.kind=ANY(${eventKinds}::text[])` : users ? "AND e.kind='event'" : ''}`;
  }

  if (full) {
    const columns = spans
      ? 'name, service, span_count, error_count, duration_max_ns, hist_buckets'
      : users
        ? 'user_hash'
        : 'name, service, kind, event_count';
    const table = spans
      ? 'trace_rollups_hourly'
      : users
        ? 'hourly_active_users'
        : 'event_rollups_hourly';
    parts.push(
      `SELECT bucket_hour, ${columns} FROM telemetry.${table} e WHERE ${predicate(false, first, end)}`,
    );
  }

  function addPartial(lo: number, hi: number) {
    if (lo >= hi) return;
    const where = predicate(true, lo, hi);
    const bucket = "date_trunc('hour',e.received_at,'UTC') AS bucket_hour";
    if (spans) {
      parts.push(`SELECT ${bucket}, name, service, count(*) AS span_count,
 count(*) FILTER (WHERE status_code=2) AS error_count, max(duration_ns) AS duration_max_ns,
 ARRAY[${traceHistogramCounts('duration_ns')}] AS hist_buckets
 FROM telemetry.trace_spans e WHERE ${where} GROUP BY 1,2,3`);
    } else if (users) {
      parts.push(`SELECT ${bucket}, md5(${actorExprSql}) AS user_hash
 FROM telemetry.telemetry_events e ${identityJoinSql}
 WHERE ${where} AND ${actorExprSql} IS NOT NULL`);
    } else {
      parts.push(`SELECT ${bucket}, name, service, kind, count(*) AS event_count
 FROM telemetry.telemetry_events e WHERE ${where} GROUP BY 1,2,3,4`);
    }
  }
  if (full) {
    addPartial(from, first);
    addPartial(end, to);
  } else {
    addPartial(from, to);
  }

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
    ? `GROUP BY 1,2 ORDER BY ${spans ? 'spans' : 'events'} DESC, 1, 2 LIMIT ${param(Math.min(100, Math.max(1, input.limit)))}`
    : 'GROUP BY 1';
  return {
    sql: `SELECT ${group}, ${metrics} FROM (${parts.join('\nUNION ALL\n')}) samples ${order}`,
    params,
  };
}
