import type { AudienceQuery, ProductAccess } from '../../storage-contract/src/index.js';
import { identityJoinSql } from './product-analytics.js';

export const audienceAccountSql = "COALESCE(NULLIF(e.ctx_user_id,''),il.user_id)";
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
  function bind(value: unknown) {
    params.push(value);
    return '$' + params.length;
  }
  const time = input.time_field === 'occurred_at' ? 'e.occurred_at' : 'e.received_at';
  const activityDay = `(${time} AT TIME ZONE ${bind(input.time_zone ?? 'UTC')}::text)::date`;
  const user = input.user_id === undefined ? undefined : bind(input.user_id);
  const counts: string[] = [];
  const tags = input.definition.tags.map((tag, index) => {
    const label = bind(tag.name) + '::text';
    if (tag.kind === 'profile') {
      const value = bind(JSON.stringify({ [tag.property]: tag.value }));
      return `CASE WHEN profile.properties @> ${value}::jsonb THEN ${label} END`;
    }
    const conditions = [`e.name=${bind(tag.event_name)}`];
    if (tag.source) conditions.push(`e.source=${bind(tag.source)}`);
    if (tag.service) conditions.push(`e.service=${bind(tag.service)}`);
    if (tag.properties)
      conditions.push(`e.properties @> ${bind(JSON.stringify(tag.properties))}::jsonb`);
    const argument = tag.metric === 'active_days' ? 'DISTINCT ' + activityDay : '*';
    counts.push(`count(${argument}) FILTER (WHERE ${conditions.join(' AND ')}) AS n${index}`);
    const metric = `COALESCE(activity.n${index},0)`;
    const tests: string[] = [];
    if (tag.min !== undefined) tests.push(`${metric} >= ${bind(tag.min)}::bigint`);
    if (tag.max !== undefined) tests.push(`${metric} <= ${bind(tag.max)}::bigint`);
    return `CASE WHEN ${tests.join(' AND ')} THEN ${label} END`;
  });
  const segments = input.definition.segments.map((segment) => {
    const tests: string[] = [];
    if (segment.all) tests.push(`tags @> ${bind(segment.all)}::text[]`);
    if (segment.any) tests.push(`tags && ${bind(segment.any)}::text[]`);
    if (segment.none) tests.push(`NOT (tags && ${bind(segment.none)}::text[])`);
    return `CASE WHEN ${tests.join(' AND ')} THEN ${bind(segment.name)}::text END`;
  });
  const filters: string[] = [];
  if (input.tag) filters.push(`${bind(input.tag)}=ANY(tags)`);
  if (input.segment) filters.push(`${bind(input.segment)}=ANY(segments)`);
  const sql = `WITH activity AS (
 SELECT ${audienceAccountSql} AS user_id,
        count(*) AS event_count,
        count(DISTINCT ${activityDay}) AS active_days,
        min(${time}) AS first_activity_at,
        max(${time}) AS last_activity_at
        ${counts.length ? ', ' + counts.join(', ') : ''}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.kind='event' AND e.retain_until>statement_timestamp()
   AND ${time} >= $4::timestamptz AND ${time} < $5::timestamptz
   AND ${audienceAccountSql} ${user ? '= ' + user : 'IS NOT NULL'}
 GROUP BY 1
), profile AS (
 SELECT user_id,properties FROM telemetry.user_profiles
 WHERE project_id=$1 AND environment=$2 AND first_seen_at < $5::timestamptz
 ${user ? 'AND user_id=' + user : ''}
), labeled AS (
 SELECT user_id,COALESCE(activity.event_count,0) AS event_count,COALESCE(activity.active_days,0) AS active_days,
        activity.first_activity_at,activity.last_activity_at,
        array_remove(ARRAY[${tags.join(',')}]::text[],NULL) AS tags
 FROM activity FULL JOIN profile USING (user_id)
), classified AS (
 SELECT labeled.*,array_remove(ARRAY[${segments.join(',')}]::text[],NULL) AS segments FROM labeled
) SELECT * FROM classified ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}`;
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
