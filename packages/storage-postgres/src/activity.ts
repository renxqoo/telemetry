import type { ReplayLocation } from '../../protocol/src/replay.js';
import {
  StoreError,
  type ActivityItem,
  type ActivityQuery,
  type OperationOptions,
  type ProductAccess,
} from '../../storage-contract/src/index.js';
import { accountIdSql, resolvedUserSql } from './accounts-sql.js';
import { identityBindingsSql, identityJoinSql } from './product-analytics.js';
import type { ProductStoreRuntime } from './product.js';

const recordingUser = `COALESCE(r.user_id,(SELECT l.user_id FROM ${identityBindingsSql} l
 WHERE l.project_id=r.project_id AND l.environment=r.environment AND l.device_id=r.device_id
 AND l.identity_epoch=r.identity_epoch))`;
export const replayAccountSql = resolvedUserSql(recordingUser);

async function activityRows(
  runtime: ProductStoreRuntime,
  access: ProductAccess,
  op: OperationOptions,
  service: string | undefined,
  kinds: string[],
  sql: string,
  args: unknown[],
) {
  if (
    runtime.role !== 'query' ||
    !access.projectId ||
    !access.environment ||
    !access.requestId ||
    !access.actorKeyId ||
    !access.queryDigest ||
    !access.allowedServices.length ||
    (service && !access.allowedServices.includes(service)) ||
    !kinds.length ||
    kinds.some((kind) =>
      kind === 'replay'
        ? !access.readReplays
        : kind === 'log'
          ? !access.readLogs
          : (kind !== 'event' && kind !== 'error' && kind !== 'span') ||
            !access.allowedKinds?.includes(kind),
    )
  )
    throw new StoreError('forbidden');
  const services = service ? [service] : access.allowedServices;
  const scope = [access.projectId, access.environment, services, kinds];
  return runtime.transaction(op, 'telemetry_events', async (c, b) => {
    await runtime.query(
      c,
      `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),
    set_config('telemetry.services',$3::text[]::text,true),set_config('telemetry.kinds',$4::text[]::text,true)`,
      scope,
      b,
    );
    const { rows } = await runtime.query(c, sql, [...scope.slice(0, 3), ...args], b);
    const audit = await runtime.query(
      c,
      `INSERT INTO telemetry.query_audit
    (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,allowed_kinds,as_of,row_count,created_at,retain_until)
    VALUES(gen_random_uuid(),$1,$2,$3,$4,'activity',$5,$6,$7::text[],transaction_timestamp(),$8,statement_timestamp(),statement_timestamp()+$9::int*interval '24 hours')`,
      [
        access.projectId,
        access.environment,
        access.actorKeyId,
        access.requestId,
        access.queryDigest,
        runtime.hashAllowedServices(services),
        kinds,
        rows.length,
        access.auditRetentionDays,
      ],
      b,
    );
    if (audit.rowCount !== 1) throw new StoreError('audit_unavailable');
    return { verified: false, result: rows };
  });
}

export async function locateReplay(
  runtime: ProductStoreRuntime,
  input: { service: string; kind: 'event' | 'error'; id: string },
  access: ProductAccess,
  op: OperationOptions,
): Promise<ReplayLocation> {
  const rows = await activityRows(
    runtime,
    access,
    op,
    input.service,
    [input.kind, 'replay'],
    `
 WITH fault AS (
 SELECT e.ctx_session_id AS session_id,e.ctx_device_id AS device_id,${accountIdSql} AS account_id,e.occurred_at
 FROM telemetry.telemetry_events e ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[]) AND e.event_id=$4
 AND e.source='browser' AND e.kind=$5 AND e.retain_until>transaction_timestamp()
 ), recordings AS (
 SELECT f.session_id,r.replay_id,r.started_at,r.duration_ms,
 round(extract(epoch from (f.occurred_at-r.started_at))*1000)::bigint AS offset_ms
 FROM fault f LEFT JOIN telemetry.replay_recordings r ON
 r.project_id=$1 AND r.environment=$2 AND r.service=ANY($3::text[]) AND r.expires_at>transaction_timestamp()
 AND r.session_id=CASE WHEN f.session_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN f.session_id::uuid END AND (f.device_id IS NULL OR r.device_id IS NULL OR f.device_id=r.device_id)
 AND ${replayAccountSql} IS NOT DISTINCT FROM f.account_id
 )
 SELECT * FROM recordings ORDER BY (offset_ms BETWEEN 0 AND duration_ms) DESC NULLS LAST, replay_id LIMIT 2`,
    [input.id, input.kind],
  );
  const row = rows[0];
  if (!row) throw new StoreError('not_found');
  if (!row.session_id) return { status: 'unavailable', reason: 'missing_session' };
  if (!row.replay_id) return { status: 'unavailable', reason: 'no_recording' };
  if (!row.started_at) return { status: 'unavailable', reason: 'missing_start' };
  const within = (r: Record<string, any>) =>
    r.offset_ms != null && Number(r.offset_ms) >= 0 && Number(r.offset_ms) <= r.duration_ms;
  if (!within(row)) return { status: 'unavailable', reason: 'outside_recording' };
  if (rows[1] && within(rows[1])) return { status: 'unavailable', reason: 'ambiguous' };
  return {
    status: 'matched',
    basis: 'client_clock',
    offset_ms: Number(row.offset_ms),
    replay_id: row.replay_id,
    session_id: row.session_id,
    started_at: row.started_at.toISOString(),
  };
}

export async function accountActivity(
  runtime: ProductStoreRuntime,
  input: ActivityQuery,
  access: ProductAccess,
  op: OperationOptions,
) {
  const { signals, order, limit, after } = input;
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  if (!signals.length || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new StoreError('invalid_request');
  const kinds = new Set<string>(signals.map((s) => (s === 'trace' ? 'span' : s)));
  if (signals.includes('trace')) {
    kinds.add('event');
    if (access.allowedKinds?.includes('error')) kinds.add('error');
    if (access.readLogs) kinds.add('log');
  }
  const includeVisits = signals.includes('event');
  const parts: string[] = [];
  if (signals.some((s) => s === 'event' || s === 'error' || s === 'log')) {
    parts.push(`SELECT received_at,service,kind AS signal,event_id AS id,source,jsonb_strip_nulls(jsonb_build_object(
    'name',name,'occurred_at',occurred_at,'session_id',ctx_session_id,'level',level,'trace_id',ctx_trace_id)) AS details
    FROM evidence WHERE account_id=${resolvedUserSql('$4')} AND kind=ANY($7::text[])`);
  }
  if (signals.includes('trace'))
    parts.push(`SELECT s.received_at,s.service,'trace',s.trace_id||'/'||s.span_id,'',
    jsonb_build_object('trace_id',s.trace_id,'span_id',s.span_id,'duration_ms',s.duration_ns/1000000,'status_code',s.status_code)
    FROM telemetry.trace_spans s JOIN (
      SELECT ctx_trace_id FROM evidence WHERE ctx_trace_id IS NOT NULL GROUP BY ctx_trace_id
      HAVING count(DISTINCT account_id)=1 AND min(account_id)=${resolvedUserSql('$4')}
    ) l ON l.ctx_trace_id=s.trace_id
    WHERE s.project_id=$1 AND s.environment=$2 AND s.service=ANY($3::text[])
      AND s.received_at>=$5 AND s.received_at<$6 AND s.retain_until>transaction_timestamp()`);
  if (signals.includes('replay'))
    parts.push(`SELECT r.received_at,r.service,'replay',r.replay_id::text,'',
    jsonb_strip_nulls(jsonb_build_object('session_id',r.session_id,'duration_ms',r.duration_ms,'ended',r.ended,'started_at',r.started_at))
    FROM telemetry.replay_recordings r WHERE r.project_id=$1 AND r.environment=$2 AND r.service=ANY($3::text[])
    AND r.received_at>=$5 AND r.received_at<$6 AND r.session_id IS NOT NULL AND r.expires_at>transaction_timestamp()
    AND ${replayAccountSql}=${resolvedUserSql('$4')}`);
  if (!parts.length) throw new StoreError('invalid_request');
  const rows = await activityRows(
    runtime,
    access,
    op,
    input.service,
    [...kinds],
    `WITH evidence AS (
   SELECT e.received_at,e.service,e.kind,e.source,e.event_id,e.name,e.occurred_at,e.ctx_session_id,e.ctx_trace_id,e.level,${accountIdSql} AS account_id
   ${includeVisits ? `,e.ctx_country AS country,e.context->>'region' AS region,e.context->>'city' AS city` : ''}
   FROM telemetry.telemetry_events e ${identityJoinSql}
   WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[]) AND e.received_at>=$5::timestamptz
   AND e.received_at<$6::timestamptz AND e.retain_until>transaction_timestamp()
   AND (${signals.includes('trace') ? 'e.ctx_trace_id IS NOT NULL OR ' : ''}${accountIdSql}=${resolvedUserSql('$4')})
 )${
   includeVisits
     ? `, visits AS (
    SELECT occurred_at,received_at,service,event_id,country,region,city FROM evidence
    WHERE kind='event' AND source='browser' AND account_id=${resolvedUserSql('$4')}
 )`
     : ''
 }, activity(received_at,service,signal,id,source,details) AS (
   ${parts.join(' UNION ALL ')}
 ), ordered AS (
   SELECT *,jsonb_build_array(service,signal,id,source)::text COLLATE "C" AS activity_key FROM activity WHERE signal=ANY($7::text[])
 )
 SELECT *,to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS precise
 ${
   includeVisits
     ? `,(SELECT row_to_json(v) FROM (SELECT occurred_at,country,region,city FROM visits ORDER BY occurred_at,received_at,service,event_id LIMIT 1) v) AS first_visit,
 (SELECT row_to_json(v) FROM (SELECT occurred_at,country,region,city FROM visits ORDER BY occurred_at DESC,received_at DESC,service DESC,event_id DESC LIMIT 1) v) AS latest_visit`
     : ''
 }
 FROM ordered
 WHERE $8::timestamptz IS NULL OR (received_at,activity_key) ${order === 'asc' ? '>' : '<'} ($8::timestamptz,$9::text COLLATE "C")
 ORDER BY received_at ${dir},activity_key ${dir} LIMIT $10`,
    [
      input.actorId,
      input.from,
      input.to,
      signals,
      after?.received_at ?? null,
      after?.activity_key ?? null,
      limit + 1,
    ],
  );
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  const items: ActivityItem[] = rows.slice(0, limit).map((r) => ({
    signal: r.signal,
    received_at: r.received_at.toISOString(),
    service: r.service,
    id: r.id,
    ...(r.source ? { source: r.source } : {}),
    ...r.details,
    ...(r.details.occurred_at
      ? { occurred_at: new Date(r.details.occurred_at).toISOString() }
      : {}),
    ...(r.details.started_at ? { started_at: new Date(r.details.started_at).toISOString() } : {}),
  }));
  function visit(
    row: {
      occurred_at: string;
      country: string | null;
      region: string | null;
      city: string | null;
    } | null,
  ) {
    return row
      ? {
          occurred_at: new Date(row.occurred_at).toISOString(),
          ...(row.country && { country: row.country }),
          ...(row.region && { region: row.region }),
          ...(row.city && { city: row.city }),
        }
      : null;
  }
  return {
    items,
    ...(includeVisits && {
      geography: { first: visit(rows[0]?.first_visit), latest: visit(rows[0]?.latest_visit) },
    }),
    nextCursor: last
      ? { received_at: last.precise as string, activity_key: last.activity_key as string }
      : null,
  };
}
