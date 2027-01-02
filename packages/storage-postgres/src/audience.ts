import type { AudienceCondition, AudienceDefinition } from '../../protocol/src/types.js';
import type { AudienceQuery, ProductAccess } from '../../storage-contract/src/index.js';
import { businessTraffic, excludedAccounts } from './traffic.js';
import { StoreError } from '../../storage-contract/src/index.js';
import { identityJoinSql } from './product-analytics.js';

import { accountIdSql, liveProfilesSql, resolvedUserSql } from './accounts-sql.js';
export const audienceAccountSql = accountIdSql;
type Bind = (value: unknown) => string;

function conditionSql(data: string, condition: AudienceCondition, bind: Bind) {
  const key = bind(condition.property) + '::text';
  const item = `(${data}->${key})`;
  const text = `(${data}->>${key})`;
  const op = condition.op ?? 'eq';
  if (op === 'contains' || op === 'prefix') {
    const value = bind(condition.value);
    return `(jsonb_typeof(${item})='string' AND strpos(${text},${value}::text)${op === 'prefix' ? '=1' : '>0'})`;
  }
  if (op === 'eq' || op === 'neq')
    return `${item} ${op === 'eq' ? '=' : '<>'} ${bind(JSON.stringify(condition.value))}::jsonb`;
  const numeric = `(CASE WHEN jsonb_typeof(${item})='number' THEN (${text})::numeric END)`;
  if (condition.op === 'between')
    return `${numeric} BETWEEN ${bind(condition.value[0])}::numeric AND ${bind(condition.value[1])}::numeric`;
  const sign = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op as 'gt' | 'gte' | 'lt' | 'lte'];
  if (!sign) throw new StoreError('invalid_request');
  return `${numeric} ${sign} ${bind(condition.value)}::numeric`;
}

function segmentSql(definition: AudienceDefinition, bind: Bind) {
  const pending = new Map(definition.segments.map((s, i) => [s.name, { ...s, index: i }]));
  const references = new Map<string, string>();
  const clauses: string[] = [];
  while (pending.size) {
    const start = pending.size;
    for (const [name, { index, all = [], any = [], none = [] }] of pending) {
      if ([...all, ...any, ...none].some((ref) => ref.startsWith('@') && !references.has(ref)))
        continue;
      const has = (ref: string) => references.get(ref) ?? `${bind(ref)}=ANY(tags)`;
      const tests = [...all.map(has), ...none.map((ref) => `NOT (${has(ref)})`)];
      if (any.length) tests.push('(' + any.map(has).join(' OR ') + ')');
      const alias = 's' + index;
      clauses.push(
        `CROSS JOIN LATERAL (SELECT ${tests.join(' AND ')} AS matched OFFSET 0) ${alias}`,
      );
      references.set('@' + name, alias + '.matched');
      pending.delete(name);
    }
    if (start === pending.size) throw new StoreError('invalid_request');
  }
  const fields = definition.segments.map(
    (s) => `CASE WHEN ${references.get('@' + s.name)} THEN ${bind(s.name)}::text END`,
  );
  return `SELECT labeled.*,array_remove(ARRAY[${fields.join(',')}]::text[],NULL) AS segments FROM labeled ${clauses.join('\n')}`;
}

export function buildAudienceSet(
  input: Omit<AudienceQuery, 'limit' | 'after_user_id'>,
  access: ProductAccess,
) {
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    input.from,
    input.to,
  ];
  const bind: Bind = (value) => '$' + params.push(value);
  const time = input.time_field === 'occurred_at' ? 'e.occurred_at' : 'e.received_at';
  const day = `(observed AT TIME ZONE ${bind(input.time_zone ?? 'UTC')}::text)::date`;
  const user = input.user_id === undefined ? undefined : resolvedUserSql(bind(input.user_id));
  const accounts = excludedAccounts(access);
  const counts: string[] = [];
  const ids: string[] = [];
  const labels: string[] = [];
  let errors = false,
    traces = false;
  const tags = input.definition.tags.map((tag, index) => {
    const label = bind(tag.name) + '::text';
    const hit = (test: string) =>
      `CASE WHEN ${tag.expires_at ? bind(tag.expires_at) + '::timestamptz > $5::timestamptz AND ' : ''}(${test}) THEN ${label} END`;
    if (tag.kind === 'profile') return hit(conditionSql('profile.properties', tag, bind));
    if (tag.kind === 'list') {
      if (
        tag.environment !== access.environment ||
        (tag.expires_at && Date.parse(tag.expires_at) <= Date.parse(input.to))
      )
        return hit('false');
      ids.push(...tag.user_ids);
      for (const _ of tag.user_ids) labels.push(tag.name);
      return hit(`population.user_id IN (SELECT user_id FROM listed WHERE label=${label})`);
    }
    const conditions: string[] = [];
    if (tag.service) conditions.push('service=' + bind(tag.service));
    if (tag.window_seconds)
      conditions.push(
        'observed >= $5::timestamptz - ' + bind(tag.window_seconds) + "::int*interval '1 second'",
      );
    const column = 'n' + index;
    if (tag.kind === 'sequence') {
      const keys = new Map(
        [...new Set(tag.steps)].map((step, i) => [step, String.fromCharCode(65 + i)]),
      );
      const arms = [...keys].map(([step, code]) => `WHEN ${bind(step)} THEN '${code}'`);
      conditions.push("kind='event'");
      counts.push(
        `string_agg(CASE name ${arms.join(' ')} END,'' ORDER BY occurred_at,received_at,service COLLATE "C",source COLLATE "C",event_id COLLATE "C") FILTER (WHERE ${conditions.join(' AND ')}) AS ${column}`,
      );
      return hit(
        `activity.${column} LIKE ${bind('%' + tag.steps.map((step) => keys.get(step)).join('%') + '%')}`,
      );
    }
    let metric = 'count(*)';
    let emptyIsZero = true;
    if (tag.kind === 'trace') {
      traces = true;
      conditions.push("kind='span'");
      if (tag.span_name) conditions.push('name=' + bind(tag.span_name));
      if (tag.status_code !== undefined) conditions.push('status_code=' + bind(tag.status_code));
      if (tag.min_duration_ms !== undefined)
        conditions.push('duration_ns >= ' + bind(tag.min_duration_ms) + '::numeric*1000000');
    } else {
      if (tag.kind === 'error') errors = true;
      conditions.push(tag.kind === 'error' ? "kind='error'" : "kind='event'");
      if (tag.event_name) conditions.push('name=' + bind(tag.event_name));
      if (tag.source) conditions.push('source=' + bind(tag.source));
      if (tag.properties)
        conditions.push('properties @> ' + bind(JSON.stringify(tag.properties)) + '::jsonb');
      for (const predicate of tag.where ?? [])
        conditions.push(conditionSql('properties', predicate, bind));
      if (tag.metric === 'active_days') metric = 'count(DISTINCT ' + day + ')';
      if (tag.measure) {
        const prop = '(properties->' + bind(tag.measure) + '::text)';
        const fn = tag.metric;
        if (fn !== 'min' && fn !== 'max' && fn !== 'sum' && fn !== 'avg')
          throw new StoreError('invalid_request');
        metric = `${fn}(CASE WHEN jsonb_typeof(${prop})='number' THEN (${prop}#>>'{}')::numeric END)`;
        emptyIsZero = fn === 'sum';
      }
      if (tag.metric === 'first_age_seconds' || tag.metric === 'last_age_seconds') {
        metric = tag.metric === 'first_age_seconds' ? 'min(observed)' : 'max(observed)';
        emptyIsZero = false;
      }
    }
    let expression = metric + ' FILTER (WHERE ' + conditions.join(' AND ') + ')';
    if (metric.endsWith('(observed)'))
      expression = `floor(extract(epoch FROM ($5::timestamptz-(${expression}))))`;
    counts.push(expression + ' AS ' + column);
    const value = emptyIsZero ? `COALESCE(activity.${column},0)` : 'activity.' + column;
    const bounds: string[] = [];
    if (tag.min !== undefined) bounds.push(`${value} >= ${bind(tag.min)}::numeric`);
    if (tag.max !== undefined) bounds.push(`${value} <= ${bind(tag.max)}::numeric`);
    return hit(bounds.join(' AND '));
  });
  const filters: string[] = [];
  if (input.tag) filters.push(bind(input.tag) + '=ANY(tags)');
  if (input.segment) filters.push(bind(input.segment) + '=ANY(segments)');
  const listed = ids.length
    ? `listed AS (
   SELECT COALESCE(a.account_id,l.member) AS user_id,l.label
   FROM unnest(${bind(ids)}::text[],${bind(labels)}::text[]) l(member,label)
   LEFT JOIN telemetry.account_aliases a ON a.project_id=$1 AND a.environment=$2
   AND a.namespace='user' AND a.external_id=l.member
  ),`
    : '';
  const frozen = input.snapshot_id
    ? `frozen AS (
 SELECT COALESCE(a.account_id,m.user_id) AS user_id FROM telemetry.analytics_members m
 LEFT JOIN telemetry.account_aliases a ON a.project_id=$1 AND a.environment=$2
 AND a.namespace='user' AND a.external_id=m.user_id
 JOIN telemetry.analytics_jobs j ON j.id=m.job_id
 JOIN telemetry.analytics_versions v ON v.job_id=m.job_id AND v.version=coalesce(${bind(input.snapshot_version)}::int,j.version)
 WHERE j.project_id=$1 AND j.environment=$2 AND j.id=${bind(input.snapshot_id)}::uuid AND j.expires_at>statement_timestamp()
 AND m.entered<=v.version AND (m.departed IS NULL OR m.departed>v.version) ${user ? 'AND COALESCE(a.account_id,m.user_id)=' + user : ''}
 ),`
    : '';
  if (frozen) filters.push('(user_id IN (SELECT user_id FROM frozen)) IS TRUE');
  const spanTime =
    input.time_field === 'occurred_at'
      ? "to_timestamp(floor(s.start_ns/1000000000)::double precision)+mod(floor(s.start_ns/1000),1000000)::int * interval '1 microsecond'"
      : 's.received_at';
  const spanRows = traces
    ? `UNION ALL
 SELECT link.user_id,'span',s.name,s.service,NULL,NULL,${spanTime},s.received_at,s.received_at,s.span_id,s.trace_id,s.duration_ns,s.status_code
 FROM telemetry.trace_spans s JOIN (
   SELECT trace_id,min(user_id) AS user_id FROM evidence WHERE trace_id IS NOT NULL
   GROUP BY trace_id HAVING count(DISTINCT user_id)=1
 ) link ON link.trace_id=s.trace_id
 WHERE s.project_id=$1 AND s.environment=$2 AND s.service=ANY($3::text[]) AND s.retain_until>statement_timestamp()
 AND ${input.time_field === 'occurred_at' ? 's.start_ns>=extract(epoch from $4::timestamptz)*1000000000 AND s.start_ns<extract(epoch from $5::timestamptz)*1000000000' : 's.received_at>=$4::timestamptz AND s.received_at<$5::timestamptz'}`
    : '';
  const sql = `WITH ${listed} ${frozen} evidence AS (
 SELECT ${audienceAccountSql} AS user_id,e.kind,e.name,e.service,e.source,e.properties,${time} AS observed,
 e.occurred_at,e.received_at,e.event_id,e.ctx_trace_id AS trace_id,NULL::numeric AS duration_ns,NULL::integer AS status_code
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
 AND ${errors ? "e.kind IN ('event','error')" : "e.kind='event'"} AND e.retain_until>statement_timestamp()
 AND ${time} >= $4::timestamptz AND ${time} < $5::timestamptz
 AND ${businessTraffic(access, params)}
 AND ${audienceAccountSql} ${user && !traces ? '=' + user : 'IS NOT NULL'}
), activity AS (
 SELECT user_id,count(*) FILTER (WHERE kind='event') AS event_count,
 count(DISTINCT ${day}) FILTER (WHERE kind='event') AS active_days,
 min(observed) FILTER (WHERE kind='event') AS first_activity_at,
 max(observed) FILTER (WHERE kind='event') AS last_activity_at
 ${counts.length ? ', ' + counts.join(', ') : ''}
 FROM (SELECT * FROM evidence ${spanRows}) signals ${user ? 'WHERE user_id=' + user : ''} GROUP BY user_id
), profile AS (
 SELECT user_id,properties FROM ${liveProfilesSql}
 WHERE project_id=$1 AND environment=$2 ${user ? 'AND user_id=' + user : ''}
), population AS (
 SELECT user_id FROM activity
 UNION
 SELECT COALESCE(a.account_id,p.user_id) FROM telemetry.user_profiles p
 LEFT JOIN telemetry.account_aliases a ON a.project_id=p.project_id AND a.environment=p.environment
 AND a.namespace='user' AND a.external_id=p.user_id
 WHERE p.project_id=$1 AND p.environment=$2 AND p.first_seen_at<$5::timestamptz
 ${user ? 'AND COALESCE(a.account_id,p.user_id)=' + user : ''}
 ${frozen ? 'UNION SELECT user_id FROM frozen' : ''}
 ${ids.length ? 'UNION SELECT user_id FROM listed ' + (user ? ' WHERE user_id=' + user : '') : ''}
), labeled AS (
 SELECT population.user_id,COALESCE(activity.event_count,0) AS event_count,COALESCE(activity.active_days,0) AS active_days,
 activity.first_activity_at,activity.last_activity_at,
 array_remove(ARRAY[${tags.join(',')}]::text[],NULL) AS tags
 FROM population LEFT JOIN activity USING(user_id) LEFT JOIN profile USING(user_id)
 ${accounts.length ? 'WHERE NOT (population.user_id=ANY(' + bind(accounts) + '::text[]))' : ''}
), classified AS (${segmentSql(input.definition, bind)})
 SELECT * FROM classified ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}`;
  return { sql, params };
}

export function buildAudienceQuery(input: AudienceQuery, access: ProductAccess) {
  const { sql: members, params } = buildAudienceSet(input, access);
  const sql = `WITH matched AS MATERIALIZED (${members}), page AS (
 SELECT * FROM matched
 ${input.after_user_id === undefined ? '' : 'WHERE user_id COLLATE "C" > ' + '$' + params.push(input.after_user_id)}
 ORDER BY user_id COLLATE "C"
 LIMIT $${params.push(input.limit + 1)}
)
SELECT (SELECT count(*) FROM matched) AS total,
       COALESCE(jsonb_agg(page ORDER BY user_id COLLATE "C"),'[]'::jsonb) AS items FROM page`;
  return { sql, params };
}
