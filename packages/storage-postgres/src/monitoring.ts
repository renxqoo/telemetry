import type { ProductAccess } from '../../storage-contract/src/index.js';
import type { MonitorQuery, Report } from '../../storage-contract/src/console.js';
import { logLevels } from '../../protocol/src/types.js';
import type { Execute } from './console.js';
import { estimateQuantileMs, deliveryFilter } from './product.js';
import { traceHistogramBoundsMs, traceHistogramCounts } from './product-schema.js';

type Row = Record<string, any>;
const events = `count(*) FILTER(WHERE kind='event')::float8 AS event_count`;
const errors = `count(*) FILTER(WHERE kind='error')::float8 AS error_count,
 count(DISTINCT nullif(ctx_user_id,'')) FILTER(WHERE kind='error')::float8 AS affected_users,
 count(*) FILTER(WHERE kind='error' AND nullif(ctx_user_id,'') IS NULL)::float8 AS anonymous_errors`;
const spans = `count(*)::float8 AS span_count,count(*) FILTER(WHERE status_code=2)::float8 AS span_error_count,
 array[${traceHistogramCounts('duration_ns')}] AS buckets,max(duration_ns)::float8/1000000 AS max_ms`;
const levels = logLevels
  .map((level) => `count(*) FILTER(WHERE level='${level}')::float8 AS "${level}"`)
  .join(',');
function finish(row: Row) {
  if (row.buckets) {
    row.buckets = row.buckets.map(Number);
    for (const p of [50, 95, 99])
      row['p' + p + '_ms'] = estimateQuantileMs(row.buckets, p / 100, row.max_ms);
  }
  if (row.event_count !== undefined && row.error_count !== undefined)
    row.error_rate =
      row.event_count + row.error_count
        ? row.error_count / (row.event_count + row.error_count)
        : null;
  return row;
}
export async function monitorReport(
  exec: Execute,
  type: Report,
  q: MonitorQuery,
  access: ProductAccess,
) {
  const from = Date.parse(q.from),
    to = Date.parse(q.to);
  const width = { '1m': 60000, '5m': 300000, '1h': 3600000 }[q.step];
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    q.from,
    q.to,
  ];
  function param(value: unknown) {
    params.push(value);
    return '$' + params.length;
  }
  const where = `project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND received_at>=$4::timestamptz AND received_at<$5::timestamptz AND retain_until>transaction_timestamp()`;
  const filter = q.service && type !== 'dependencies' ? ' AND service=' + param(q.service) : '';
  const bin = `floor(extract(epoch FROM (received_at-$4::timestamptz))*1000/${width})::integer AS slot`;
  const limit = ` LIMIT ${q.limit + 1} OFFSET ${q.offset}`;
  if (type === 'dependencies') {
    const service = q.service ? param(q.service) : null;
    const rows = await exec(
      `WITH s AS (SELECT trace_id,span_id,parent_span_id,service,status_code FROM telemetry.trace_spans WHERE ${where}),
 links AS (SELECT p.service AS caller,c.service AS callee,c.trace_id,c.status_code FROM s c LEFT JOIN s p ON p.trace_id=c.trace_id AND p.span_id=c.parent_span_id
 WHERE c.parent_span_id IS NOT NULL AND c.parent_span_id<>'' AND p.service IS DISTINCT FROM c.service ${service ? ' AND (p.service=' + service + ' OR c.service=' + service + ')' : ''})
,edges AS (SELECT caller,callee,count(*)::float8 AS span_count,count(*) FILTER(WHERE status_code=2)::float8 AS span_error_count,min(trace_id) AS trace_id
 FROM links WHERE caller IS NOT NULL GROUP BY caller,callee ORDER BY span_count DESC,caller,callee ${limit})
 SELECT (SELECT count(*)::float8 FROM links WHERE caller IS NULL) AS missing_parents,
 coalesce((SELECT json_agg(edges ORDER BY span_count DESC,caller,callee) FROM edges),'[]') AS items`,
      params,
    );
    const items = rows[0]!.items;
    return { items, missing_parents: rows[0]!.missing_parents, truncated: items.length > q.limit };
  }
  const predicates: Record<string, string> = {
    source: 'source',
    fingerprint: 'fingerprint',
    release: 'release',
    code: "error->>'code'",
    name: 'name',
    level: 'level',
    request_id: 'ctx_request_id',
    trace_id: 'ctx_trace_id',
    span_id: "context->>'span_id'",
    status_code: 'status_code',
  };
  const exact = Object.entries(predicates)
    .map(([key, col]) =>
      q[key as keyof MonitorQuery] !== undefined
        ? ' AND ' + col + '=' + param(q[key as keyof MonitorQuery])
        : '',
    )
    .join('');
  function source(trace: boolean) {
    const kinds = q.signals.filter((v) => v !== 'span');
    return `FROM telemetry.${trace ? 'trace_spans' : 'telemetry_events'} WHERE ${where}${filter}${exact}${trace ? '' : ' AND kind=ANY(' + param(kinds) + '::text[])'}`;
  }
  if (type === 'facets') {
    const field =
      q.field === 'error_code' ? "error->>'code'" : q.field === 'release' ? 'release' : 'name';
    const sql = `SELECT ${field} AS value,count(*)::float8 AS count ${source(q.signals.includes('span'))} AND ${field} IS NOT NULL AND starts_with(${field},${param(q.prefix ?? '')}) GROUP BY 1 ORDER BY count DESC,value${limit}`;
    const items = await exec(sql, params);
    return { items, truncated: items.length > q.limit };
  }
  const event = q.signals.includes('event'),
    error = q.signals.includes('error'),
    span = q.signals.includes('span');
  const zero: Row = {
    ...(event && { event_count: 0 }),
    ...(error && { error_count: 0, affected_users: 0, anonymous_errors: 0 }),
    ...(span && { span_count: 0, span_error_count: 0, p50_ms: null, p95_ms: null, p99_ms: null }),
  };
  const totals: Row = {},
    services = new Map<string, Row>();
  const series = Array.from({ length: Math.ceil((to - from) / width) }, (_, i): Row => ({
    ...zero,
    from: new Date(from + i * width).toISOString(),
    to: new Date(Math.min(to, from + (i + 1) * width)).toISOString(),
  }));
  function apply(rows: Row[]) {
    for (const { slot, service, last_received_at, ...values } of rows) {
      const target =
        slot != null
          ? series[slot]
          : service
            ? (services.get(service) ?? { service, ...zero })
            : totals;
      if (service) services.set(service, target);
      if (
        last_received_at &&
        (!target.last_received_at || target.last_received_at < last_received_at)
      )
        target.last_received_at = last_received_at;
      Object.assign(target, finish(values));
    }
  }
  const data: Row = { totals, series };
  if (type === 'overview') {
    const parts = [...(event || error ? [false] : []), ...(span ? [true] : [])];
    const queries = parts.map((trace) => {
      const values = trace ? spans : [event && events, error && errors].filter(Boolean).join(',');
      return `SELECT to_jsonb(a) AS stats FROM (SELECT service,slot,max(received_at) AS last_received_at,${values} FROM (SELECT *,${bin} ${source(trace)}) s GROUP BY GROUPING SETS((),(slot),(service))) a`;
    });
    apply((await exec(queries.join(' UNION ALL '), params)).map((row) => row.stats));
    data.services = Array.from(services.values(), finish).sort(
      (a, b) =>
        b.error_count - a.error_count ||
        b.span_count - a.span_count ||
        b.event_count - a.event_count ||
        a.service.localeCompare(b.service),
    );
    if (q.previous) {
      const previous = await monitorReport(
        exec,
        type,
        { ...q, previous: false, from: new Date(from - (to - from)).toISOString(), to: q.from },
        access,
      );
      data.previous = previous.totals;
      data.previous_series = previous.series;
    }
  } else if (type === 'deliveries') {
    const d = deliveryFilter(q, access);
    const rows = await exec(
      `SELECT floor(extract(epoch FROM (d.created_at-${d.from}::timestamptz))*1000/${width})::integer AS slot,
 d.status,d.channel_type,count(*)::float8 AS n ${d.sql} GROUP BY 1,2,3 ORDER BY 1,2,3`,
      d.values,
    );
    const channels = new Map<string, Row>();
    for (const row of rows) {
      const channel = channels.get(row.channel_type) ?? { channel_type: row.channel_type };
      channels.set(row.channel_type, channel);
      for (const target of [channel, series[row.slot], totals])
        target[row.status] = (target[row.status] ?? 0) + row.n;
    }
    for (const row of [...channels.values(), ...series, totals]) {
      for (const key of ['pending', 'failed', 'sent', 'suppressed']) row[key] ??= 0;
      row.completed = row.sent + row.failed;
      row.success_rate = row.completed ? row.sent / row.completed : null;
    }
    data.channels = [...channels.values()];
  } else {
    const raw = `SELECT *,${bin} ${source(span)}`;
    const base =
      type === 'issues'
        ? `WITH entries AS (SELECT e.*,i.error_type,i.first_seen_at,i.regression_count,coalesce(i.status,'open') AS status FROM (${raw}) e LEFT JOIN telemetry.error_issues i USING(project_id,environment,service,fingerprint) ${q.status ? "WHERE coalesce(i.status,'open')=" + param(q.status) : ''})`
        : `WITH entries AS (${raw})`;
    const values = span
      ? spans
      : type === 'logs'
        ? levels + ',count(*)::float8 AS log_count'
        : errors;
    apply(
      await exec(
        `${base} SELECT slot,${values} FROM entries GROUP BY GROUPING SETS((),(slot))`,
        params,
      ),
    );
    if (type === 'logs') {
      for (const row of series) for (const key of [...logLevels, 'log_count']) row[key] ??= 0;
      data.items = await exec(
        `${base} SELECT name,count(*)::float8 AS log_count FROM entries GROUP BY name ORDER BY log_count DESC,name${limit}`,
        params,
      );
    } else if (span) {
      const sort =
        q.sort === 'error_count' ? 'span_error_count' : q.sort === 'p95_ms' ? 'p95' : 'span_count';
      data.items = (
        await exec(
          `${base} SELECT service,name,${spans},percentile_disc(0.95) WITHIN GROUP(ORDER BY duration_ns) AS p95 FROM entries GROUP BY service,name ORDER BY ${sort} DESC,service,name${limit}`,
          params,
        )
      ).map((row) => {
        delete row.p95;
        return finish(row);
      });
      data.bounds_ms = traceHistogramBoundsMs;
    } else {
      const sort =
        q.sort === 'affected_users'
          ? 'affected_users'
          : q.sort === 'last_seen_at'
            ? 'last_seen_at'
            : 'error_count';
      data.items = await exec(
        `${base} SELECT service,fingerprint,status,max(name) AS name,max(error_type) AS error_type,max(error->>'code') AS code,min(first_seen_at) AS first_seen_at,max(regression_count) AS regression_count,max(received_at) AS last_seen_at,${errors} FROM entries GROUP BY service,fingerprint,status ORDER BY ${sort} DESC,service,fingerprint${limit}`,
        params,
      );
      if (q.fingerprint)
        data.releases = await exec(
          `${base} SELECT release,${errors} FROM entries GROUP BY release ORDER BY error_count DESC,release LIMIT 30`,
          params,
        );
    }
  }
  finish(totals);
  for (const row of series) finish(row);
  return data;
}
