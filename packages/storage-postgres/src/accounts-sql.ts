export const accountJoinSql = `LEFT JOIN telemetry.account_aliases account_link
 ON account_link.project_id=e.project_id AND account_link.environment=e.environment
 AND account_link.namespace='user' AND account_link.external_id=COALESCE(NULLIF(e.ctx_user_id,''),il.user_id)`;
export const accountIdSql = "COALESCE(account_link.account_id,NULLIF(e.ctx_user_id,''),il.user_id)";
export const liveProfilesSql = 'telemetry.account_profiles';
export const memberSql = `SELECT $3::text AS user_id UNION ALL
 SELECT external_id FROM telemetry.account_aliases WHERE project_id=$1 AND environment=$2
 AND namespace='user' AND account_id=$3`;
export function resolvedUserSql(user: string) {
  return `COALESCE((SELECT account_id FROM telemetry.account_aliases
 WHERE project_id=$1 AND environment=$2 AND namespace='user' AND external_id=${user}),${user}::text)`;
}
export const resolveSql = `SELECT ${resolvedUserSql('$3')} AS user_id`;
export const readCurrentProfileSql = `SELECT project_id, environment, $3::text AS user_id, properties, first_seen_at, last_seen_at, updated_at,version,collections
 FROM telemetry.user_profiles p
 WHERE project_id=$1 AND environment=$2 AND p.user_id IN (${memberSql})
 ORDER BY (p.user_id=$3) DESC, p.updated_at DESC,p.user_id LIMIT 1`;
