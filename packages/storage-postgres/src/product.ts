import { randomUUID } from 'node:crypto';
import type {
  AlertChannel,
  AlertDelivery,
  AlertRule,
  AlertRuleKind,
  AnalyticsBreakdownResponse,
  AnalyticsDistributionBucket,
  AnalyticsDistributionResponse,
  AnalyticsFunnelGroupResult,
  AnalyticsFunnelResponse,
  AnalyticsFunnelStep,
  AnalyticsFunnelStepResult,
  AnalyticsIntervalBucket,
  AnalyticsIntervalResponse,
  AnalyticsPathEdge,
  AnalyticsPathResponse,
  AnalyticsPathSequence,
  AnalyticsQueryResponse,
  AnalyticsQueryRow,
  AnalyticsRetentionResponse,
  AnalyticsSessionGroup,
  AnalyticsSessionsResponse,
  AnalyticsSessionSummary,
  AnalyticsSqlResponse,
  AnalyticsTimeseriesPoint,
  AnalyticsTimeseriesResponse,
  AnalyticsTopItem,
  ErrorFrame,
  ErrorIssue,
  IngestRejectionsResponse,
  IssueDetail,
  Properties,
  Source,
  SourceMapMeta,
  StoredEvent,
  UserProfile,
  UserTimelineResponse,
  UserTimelineSession,
} from '../../protocol/src/types.js';
import {
  StoreError,
  type AlertDeliveryRecordInput,
  type AlertOutboxItem,
  type ClaimedAlertOutboxItem,
  type AlertRuleCreateInput,
  type AlertRuleUpdateInput,
  type AlertStore,
  type AnalyticsBreakdownQuery,
  type AnalyticsDistributionQuery,
  type AnalyticsFunnelQuery,
  type AnalyticsGenericQuery,
  type AnalyticsIntervalQuery,
  type AnalyticsPathQuery,
  type AnalyticsRetentionQuery,
  type AnalyticsSessionsQuery,
  type AnalyticsSqlQuery,
  type AnalyticsStore,
  type AnalyticsTimeseriesQuery,
  type AnalyticsTopQuery,
  type ControlSnapshot,
  type ControlStore,
  type DiagnosticsStore,
  type IngestRejectionRecordInput,
  type IssueListResult,
  type IssueQuery,
  type IssueStore,
  type IssueUpdateInput,
  type OperationOptions,
  type ProductAccess,
  type ProfileMutationInput,
  type ProfileStore,
  type SourceMapStore,
  type SourceMapUploadInput,
  type ThresholdRuleEvaluation,
  type UserTimelineQuery,
} from '../../storage-contract/src/index.js';
import type { Budget, Connection } from './connections.js';
import {
  buildFilterClauses,
  resolveFieldExpr,
  safeNumericSqlExpr,
  validateReadOnlySelectSql,
} from './product-analytics.js';

export interface ProductStoreRuntime {
  role: 'collector' | 'query' | 'worker';
  requireHa: boolean;
  transaction<T>(
    this: void,
    operation: OperationOptions,
    readTarget: 'telemetry_events' | 'trace_spans' | null,
    work: (connection: Connection, value: Budget) => Promise<{ result: T; verified: boolean }>,
    onCommitStart?: () => void,
  ): Promise<T>;
  query(
    this: void,
    connection: Connection,
    text: string,
    values: unknown[] | undefined,
    value: Budget,
    name?: string,
  ): Promise<{
    rows: Record<string, any>[];
    rowCount: number | null;
    fields?: Array<{ name: string }>;
  }>;
}

const bucketBoundsMs = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const defaultIntervalBucketsMs = [0, 1000, 10000, 60000, 300000, 3600000, 86400000];
const defaultFrequencyBuckets = [1, 2, 3, 6, 11, 26, 51];
const histBucketSelectSql = `COALESCE(sum(hist_buckets[1]),0)::bigint AS b1, COALESCE(sum(hist_buckets[2]),0)::bigint AS b2,
  COALESCE(sum(hist_buckets[3]),0)::bigint AS b3, COALESCE(sum(hist_buckets[4]),0)::bigint AS b4,
  COALESCE(sum(hist_buckets[5]),0)::bigint AS b5, COALESCE(sum(hist_buckets[6]),0)::bigint AS b6,
  COALESCE(sum(hist_buckets[7]),0)::bigint AS b7, COALESCE(sum(hist_buckets[8]),0)::bigint AS b8,
  COALESCE(sum(hist_buckets[9]),0)::bigint AS b9, COALESCE(sum(hist_buckets[10]),0)::bigint AS b10,
  COALESCE(sum(hist_buckets[11]),0)::bigint AS b11, COALESCE(sum(hist_buckets[12]),0)::bigint AS b12,
  COALESCE(max(duration_max_ns),0)::numeric AS max_ns`;
const actorExprSql =
  "COALESCE(NULLIF(e.ctx_user_id,''), il.user_id, NULLIF(e.ctx_device_id,''), NULLIF(e.ctx_session_id,''))";
const identityJoinSql =
  "LEFT JOIN telemetry.identity_links il ON il.project_id=e.project_id AND il.environment=e.environment AND NULLIF(e.ctx_user_id,'') IS NULL AND e.ctx_device_id IS NOT NULL AND il.device_id=NULLIF(e.ctx_device_id,'')";
const profileJoinSql =
  "LEFT JOIN telemetry.user_profiles up ON up.project_id=e.project_id AND up.environment=e.environment AND up.user_id=COALESCE(NULLIF(e.ctx_user_id,''), il.user_id)";

function extractHistogramBuckets(row: Record<string, any> | undefined): number[] {
  return [
    Number(row?.b1 ?? 0),
    Number(row?.b2 ?? 0),
    Number(row?.b3 ?? 0),
    Number(row?.b4 ?? 0),
    Number(row?.b5 ?? 0),
    Number(row?.b6 ?? 0),
    Number(row?.b7 ?? 0),
    Number(row?.b8 ?? 0),
    Number(row?.b9 ?? 0),
    Number(row?.b10 ?? 0),
    Number(row?.b11 ?? 0),
    Number(row?.b12 ?? 0),
  ];
}

function resolveAllowedKinds(
  access: ProductAccess,
  requested: readonly ('event' | 'error' | 'span')[],
): ('event' | 'error' | 'span')[] {
  const allowed = access.allowedKinds;
  const resolved = allowed ? requested.filter((kind) => allowed.includes(kind)) : [...requested];
  if (resolved.length === 0) throw new StoreError('forbidden');
  return resolved;
}

function alertServicePredicate(prefix: string, access: ProductAccess, params: unknown[]): string {
  params.push(access.allowedServices);
  const svcIdx = params.length;
  params.push(Boolean(access.allowWildcardService));
  const wcIdx = params.length;
  return `(${prefix}service=ANY($${svcIdx}::text[]) OR ($${wcIdx}::boolean AND ${prefix}service IS NULL))`;
}

function mapUserProfileRow(row: Record<string, any>, linkedDeviceIds: string[]): UserProfile {
  return {
    project_id: String(row.project_id),
    environment: String(row.environment),
    user_id: String(row.user_id),
    properties: (row.properties ?? {}) as Properties,
    linked_device_ids: linkedDeviceIds,
    first_seen_at: new Date(row.first_seen_at).toISOString(),
    last_seen_at: new Date(row.last_seen_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function buildFunnelStepResults(
  steps: AnalyticsFunnelStep[],
  counts: number[],
): AnalyticsFunnelStepResult[] {
  const startCount = counts[0] ?? 0;
  return steps.map((step, index) => {
    const users = counts[index] ?? 0;
    const prevUsers = index === 0 ? users : (counts[index - 1] ?? 0);
    return {
      step: index + 1,
      name: step.name,
      users,
      conversion_from_previous: prevUsers > 0 ? round4(users / prevUsers) : 0,
      conversion_from_start: startCount > 0 ? round4(users / startCount) : 0,
    };
  });
}

export function estimateQuantileMs(
  buckets: number[],
  quantile: number,
  maxDurationMs: number,
): number | null {
  let total = 0;
  for (let i = 0; i < buckets.length; i++) total += buckets[i]!;
  if (total <= 0) return null;
  const target = total * quantile;
  let cumulative = 0;
  for (let i = 0; i < bucketBoundsMs.length; i++) {
    const count = buckets[i] ?? 0;
    const prev = cumulative;
    cumulative += count;
    if (cumulative >= target && count > 0) {
      const lower = i === 0 ? 0 : bucketBoundsMs[i - 1]!;
      const upper = bucketBoundsMs[i]!;
      const fraction = Math.min(1, Math.max(0, (target - prev) / count));
      return Math.round((lower + (upper - lower) * fraction) * 100) / 100;
    }
  }
  return Math.round(Math.max(10000, maxDurationMs) * 100) / 100;
}

function setScopeSql(access: ProductAccess, kinds: string[]) {
  return {
    sql: `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',$3::text[]::text,true),set_config('telemetry.kinds',$4::text[]::text,true)`,
    params: [access.projectId, access.environment, access.allowedServices, kinds],
  };
}

function mapIssueRow(row: Record<string, any>): ErrorIssue {
  return {
    project_id: String(row.project_id),
    environment: String(row.environment),
    fingerprint: String(row.fingerprint),
    service: String(row.service),
    error_type: String(row.error_type),
    ...(row.error_code ? { error_code: String(row.error_code) } : {}),
    ...(row.safe_message ? { safe_message: String(row.safe_message) } : {}),
    ...(row.top_frame ? { top_frame: row.top_frame as ErrorFrame } : {}),
    status: row.status as ErrorIssue['status'],
    ...(row.resolved_at ? { resolved_at: new Date(row.resolved_at).toISOString() } : {}),
    ...(row.resolved_in_release ? { resolved_in_release: String(row.resolved_in_release) } : {}),
    regression_count: Number(row.regression_count ?? 0),
    event_count: Number(row.event_count ?? 0),
    affected_users: Number(row.affected_users ?? 0),
    first_seen_at: new Date(row.first_seen_at).toISOString(),
    last_seen_at: new Date(row.effective_last_seen ?? row.last_seen_at).toISOString(),
    last_event_id: String(row.last_event_id),
    last_release: String(row.last_release),
    last_source: row.last_source as Source,
  };
}

function mapAlertRuleRow(row: Record<string, any>): AlertRule {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    environment: String(row.environment),
    name: String(row.name),
    enabled: Boolean(row.enabled),
    kind: row.kind as AlertRuleKind,
    source: row.source as AlertRule['source'],
    ...(row.service ? { service: String(row.service) } : {}),
    ...(row.event_name ? { event_name: String(row.event_name) } : {}),
    ...(row.threshold_value !== null && row.threshold_value !== undefined
      ? { threshold_value: Number(row.threshold_value) }
      : {}),
    window_seconds: Number(row.window_seconds),
    cooldown_seconds: Number(row.cooldown_seconds),
    channels: (row.channels ?? []) as AlertChannel[],
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

function normalizeSqlCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (typeof value === 'bigint')
    return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  return value;
}

function mapSessionSummaryRow(row: Record<string, any> | undefined): AnalyticsSessionSummary {
  const totalSessions = Number(row?.total_sessions ?? 0);
  const uniqueUsers = Number(row?.unique_users ?? 0);
  return {
    total_sessions: totalSessions,
    unique_users: uniqueUsers,
    sessions_per_user:
      uniqueUsers > 0 ? Math.round((totalSessions / uniqueUsers) * 10000) / 10000 : 0,
    avg_duration_ms:
      totalSessions > 0 ? Math.round(Number(row?.avg_duration_ms ?? 0) * 100) / 100 : 0,
    p50_duration_ms:
      totalSessions > 0 && row?.p50_duration_ms !== null && row?.p50_duration_ms !== undefined
        ? Math.round(Number(row.p50_duration_ms) * 100) / 100
        : 0,
    p95_duration_ms:
      totalSessions > 0 && row?.p95_duration_ms !== null && row?.p95_duration_ms !== undefined
        ? Math.round(Number(row.p95_duration_ms) * 100) / 100
        : 0,
    avg_events_per_session:
      totalSessions > 0 ? Math.round(Number(row?.avg_events ?? 0) * 10000) / 10000 : 0,
    avg_page_views_per_session:
      totalSessions > 0 ? Math.round(Number(row?.avg_page_views ?? 0) * 10000) / 10000 : 0,
    bounce_rate: totalSessions > 0 ? Math.round(Number(row?.bounce_rate ?? 0) * 10000) / 10000 : 0,
    error_session_rate:
      totalSessions > 0 ? Math.round(Number(row?.error_session_rate ?? 0) * 10000) / 10000 : 0,
  };
}

function mapDeliveryRow(row: Record<string, any>): AlertDelivery {
  return {
    id: String(row.id),
    rule_id: String(row.rule_id),
    project_id: String(row.project_id),
    environment: String(row.environment),
    dedupe_key: String(row.dedupe_key),
    channel_type: row.channel_type as AlertChannel['type'],
    status: row.status as AlertDelivery['status'],
    attempts: Number(row.attempts ?? 0),
    ...(row.last_http_status !== null && row.last_http_status !== undefined
      ? { last_http_status: Number(row.last_http_status) }
      : {}),
    ...(row.last_error ? { last_error: String(row.last_error) } : {}),
    payload: (row.payload ?? {}) as Record<string, unknown>,
    created_at: new Date(row.created_at).toISOString(),
    ...(row.sent_at ? { sent_at: new Date(row.sent_at).toISOString() } : {}),
  };
}

function mapSourceMapRow(row: Record<string, any>): SourceMapMeta {
  return {
    project_id: String(row.project_id),
    service: String(row.service),
    release: String(row.release),
    build_id: String(row.build_id),
    file_path: String(row.file_path),
    byte_size: Number(row.byte_size),
    sha256: String(row.sha256),
    created_at: new Date(row.created_at).toISOString(),
    retain_until: new Date(row.retain_until).toISOString(),
  };
}

function mapStoredEventRow(r: Record<string, any>): StoredEvent {
  return {
    project_id: String(r.project_id),
    environment: String(r.environment),
    service: String(r.service),
    source: r.source as Source,
    id: String(r.event_id),
    occurred_at: new Date(r.occurred_at).toISOString(),
    kind: r.kind as 'event' | 'error',
    name: String(r.name),
    properties: (r.properties ?? {}) as Properties,
    ...(r.context ? { context: r.context } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.fingerprint ? { fingerprint: String(r.fingerprint) } : {}),
    ...(r.truncated !== null && r.truncated !== undefined
      ? { truncated: Boolean(r.truncated) }
      : {}),
    ...(r.sample_rate !== null && r.sample_rate !== undefined
      ? { sample_rate: Number(r.sample_rate) }
      : {}),
    release: String(r.release),
    build_id: String(r.build_id),
    received_at: new Date(r.received_at).toISOString(),
    retain_until: new Date(r.retain_until).toISOString(),
    policy_version: String(r.policy_version),
    clock_skew_ms: Math.round(
      new Date(r.received_at).getTime() - new Date(r.occurred_at).getTime(),
    ),
  };
}

export function createProductStores(runtime: ProductStoreRuntime): {
  issues: IssueStore;
  alerts: AlertStore;
  analytics: AnalyticsStore;
  sourcemaps: SourceMapStore;
  control: ControlStore;
  profiles: ProfileStore;
  diagnostics: DiagnosticsStore;
} {
  const { query, transaction } = runtime;

  const issues: IssueStore = {
    async findIssues(
      input: IssueQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<IssueListResult> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      resolveAllowedKinds(access, ['error']);
      const limit = Math.min(200, Math.max(1, input.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [access.projectId, access.environment, access.allowedServices];
        const where: string[] = [
          'i.project_id=$1',
          'i.environment=$2',
          'i.service=ANY($3::text[])',
        ];
        if (input.service) {
          params.push(input.service);
          where.push(`i.service=$${params.length}`);
        }
        if (input.status) {
          params.push(input.status);
          where.push(`i.status=$${params.length}`);
        }
        if (input.release) {
          params.push(input.release);
          where.push(`i.last_release=$${params.length}`);
        }
        if (input.code) {
          params.push(input.code);
          where.push(`i.error_code=$${params.length}`);
        }
        if (input.from) {
          params.push(input.from);
          where.push(
            `GREATEST(i.last_seen_at, COALESCE(s.last_seen_at, i.last_seen_at))>=$${params.length}::timestamptz`,
          );
        }
        if (input.to) {
          params.push(input.to);
          where.push(
            `GREATEST(i.last_seen_at, COALESCE(s.last_seen_at, i.last_seen_at))<$${params.length}::timestamptz`,
          );
        }

        let orderExpr = 'effective_last_seen DESC, fingerprint DESC';
        let cursorPredicate = '';
        if (input.sort === 'count') {
          orderExpr = 'event_count DESC, fingerprint DESC';
          if (input.after) {
            params.push(Number(input.after.sort_value), input.after.fingerprint);
            cursorPredicate = ` AND (event_count, fingerprint) < ($${params.length - 1}::bigint, $${params.length})`;
          }
        } else if (input.sort === 'first_seen') {
          orderExpr = 'first_seen_at DESC, fingerprint DESC';
          if (input.after) {
            params.push(input.after.sort_value, input.after.fingerprint);
            cursorPredicate = ` AND (first_seen_at, fingerprint) < ($${params.length - 1}::timestamptz, $${params.length})`;
          }
        } else if (input.after) {
          params.push(input.after.sort_value, input.after.fingerprint);
          cursorPredicate = ` AND (effective_last_seen, fingerprint) < ($${params.length - 1}::timestamptz, $${params.length})`;
        }

        params.push(limit + 1);
        const sql = `WITH shard_agg AS (
 SELECT fingerprint, COALESCE(sum(event_count),0)::bigint AS event_count, max(last_seen_at) AS last_seen_at
 FROM telemetry.issue_shards
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
 GROUP BY fingerprint
),
user_agg AS (
 SELECT fingerprint, count(*)::bigint AS affected_users
 FROM telemetry.issue_affected_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
 GROUP BY fingerprint
),
joined AS (
 SELECT i.*, COALESCE(s.event_count, 0)::bigint AS event_count,
        COALESCE(u.affected_users, 0)::bigint AS affected_users,
        GREATEST(i.last_seen_at, COALESCE(s.last_seen_at, i.last_seen_at)) AS effective_last_seen
 FROM telemetry.error_issues i
 LEFT JOIN shard_agg s ON s.fingerprint = i.fingerprint
 LEFT JOIN user_agg u ON u.fingerprint = i.fingerprint
 WHERE ${where.join(' AND ')}
)
SELECT * FROM joined WHERE true${cursorPredicate} ORDER BY ${orderExpr} LIMIT $${params.length}`;

        const res = await query(connection, sql, params, value);
        const hasMore = res.rows.length > limit;
        const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
        const items = pageRows.map(mapIssueRow);
        const last = items.at(-1);
        const nextCursor =
          hasMore && last
            ? {
                sort_value:
                  input.sort === 'count'
                    ? String(last.event_count)
                    : input.sort === 'first_seen'
                      ? last.first_seen_at
                      : last.last_seen_at,
                fingerprint: last.fingerprint,
              }
            : null;
        return {
          verified: false,
          result: { items, nextCursor, queryId: randomUUID() },
        };
      });
    },

    async getIssue(
      fingerprint: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<IssueDetail | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      resolveAllowedKinds(access, ['error']);
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `SELECT i.*,
  COALESCE((SELECT sum(s.event_count) FROM telemetry.issue_shards s WHERE s.project_id=i.project_id AND s.environment=i.environment AND s.fingerprint=i.fingerprint),0)::bigint AS event_count,
  COALESCE((SELECT max(s.last_seen_at) FROM telemetry.issue_shards s WHERE s.project_id=i.project_id AND s.environment=i.environment AND s.fingerprint=i.fingerprint),i.last_seen_at) AS effective_last_seen,
  COALESCE((SELECT count(*) FROM telemetry.issue_affected_users u WHERE u.project_id=i.project_id AND u.environment=i.environment AND u.fingerprint=i.fingerprint),0)::bigint AS affected_users
 FROM telemetry.error_issues i
 WHERE i.project_id=$1 AND i.environment=$2 AND i.fingerprint=$3 AND i.service=ANY($4::text[])`,
          [access.projectId, access.environment, fingerprint, access.allowedServices],
          value,
        );
        if (!res.rows.length) return { verified: false, result: null };
        const issue = mapIssueRow(res.rows[0]!);
        const recent = await query(
          connection,
          `SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
 FROM telemetry.telemetry_events
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND kind='error' AND fingerprint=$4 AND retain_until>clock_timestamp()
 ORDER BY received_at DESC LIMIT 10`,
          [access.projectId, access.environment, access.allowedServices, fingerprint],
          value,
        );
        return {
          verified: false,
          result: { issue, recent_events: recent.rows.map(mapStoredEventRow) },
        };
      });
    },

    async updateIssue(
      fingerprint: string,
      update: IssueUpdateInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<ErrorIssue | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      resolveAllowedKinds(access, ['error']);
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `UPDATE telemetry.error_issues
 SET status=$1,
     resolved_at=CASE WHEN $1='resolved' THEN clock_timestamp() ELSE NULL END,
     resolved_in_release=CASE WHEN $1='resolved' THEN $2 ELSE NULL END,
     updated_at=clock_timestamp()
 WHERE project_id=$3 AND environment=$4 AND fingerprint=$5 AND service=ANY($6::text[])
 RETURNING *,
  COALESCE((SELECT sum(s.event_count) FROM telemetry.issue_shards s WHERE s.project_id=telemetry.error_issues.project_id AND s.environment=telemetry.error_issues.environment AND s.fingerprint=telemetry.error_issues.fingerprint),0)::bigint AS event_count,
  COALESCE((SELECT max(s.last_seen_at) FROM telemetry.issue_shards s WHERE s.project_id=telemetry.error_issues.project_id AND s.environment=telemetry.error_issues.environment AND s.fingerprint=telemetry.error_issues.fingerprint),telemetry.error_issues.last_seen_at) AS effective_last_seen,
  COALESCE((SELECT count(*) FROM telemetry.issue_affected_users u WHERE u.project_id=telemetry.error_issues.project_id AND u.environment=telemetry.error_issues.environment AND u.fingerprint=telemetry.error_issues.fingerprint),0)::bigint AS affected_users`,
          [
            update.status,
            update.resolved_in_release ?? null,
            access.projectId,
            access.environment,
            fingerprint,
            access.allowedServices,
          ],
          value,
        );
        if (!res.rows.length) return { verified: false, result: null };
        return { verified: false, result: mapIssueRow(res.rows[0]!) };
      });
    },
  };

  const alerts: AlertStore = {
    async listRules(access: ProductAccess, operation: OperationOptions): Promise<AlertRule[]> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [access.projectId, access.environment];
        const svcClause = alertServicePredicate('', access, params);
        const res = await query(
          connection,
          `SELECT * FROM telemetry.alert_rules WHERE project_id=$1 AND environment=$2 AND ${svcClause} ORDER BY created_at DESC`,
          params,
          value,
        );
        return { verified: false, result: res.rows.map(mapAlertRuleRow) };
      });
    },

    async getRule(
      ruleId: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AlertRule | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [ruleId, access.projectId, access.environment];
        const svcClause = alertServicePredicate('', access, params);
        const res = await query(
          connection,
          `SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3 AND ${svcClause}`,
          params,
          value,
        );
        return { verified: false, result: res.rows.length ? mapAlertRuleRow(res.rows[0]!) : null };
      });
    },

    async createRule(
      input: AlertRuleCreateInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AlertRule> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      if (input.kind === 'trace_latency' && input.source === 'browser')
        throw new StoreError('invalid_request');
      if (input.service !== undefined) {
        if (!access.allowedServices.includes(input.service)) throw new StoreError('forbidden');
      } else if (!access.allowWildcardService) {
        throw new StoreError('forbidden');
      }
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const id = randomUUID();
        const res = await query(
          connection,
          `INSERT INTO telemetry.alert_rules
 (id,project_id,environment,name,enabled,kind,service,event_name,threshold_value,window_seconds,cooldown_seconds,channels,source,created_at,updated_at)
 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,clock_timestamp(),clock_timestamp())
 RETURNING *`,
          [
            id,
            access.projectId,
            access.environment,
            input.name,
            input.enabled,
            input.kind,
            input.service ?? null,
            input.event_name ?? null,
            input.threshold_value ?? null,
            input.window_seconds,
            input.cooldown_seconds,
            JSON.stringify(input.channels),
            input.source ?? 'server',
          ],
          value,
        );
        return { verified: false, result: mapAlertRuleRow(res.rows[0]!) };
      });
    },

    async updateRule(
      ruleId: string,
      input: AlertRuleUpdateInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AlertRule | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      if (input.service === null) {
        if (!access.allowWildcardService) throw new StoreError('forbidden');
      } else if (input.service !== undefined && !access.allowedServices.includes(input.service)) {
        throw new StoreError('forbidden');
      }
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const selectParams: unknown[] = [ruleId, access.projectId, access.environment];
        const selectSvc = alertServicePredicate('', access, selectParams);
        const existing = await query(
          connection,
          `SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3 AND ${selectSvc} FOR UPDATE`,
          selectParams,
          value,
        );
        if (!existing.rows.length) return { verified: false, result: null };
        const current = mapAlertRuleRow(existing.rows[0]!);
        if (current.kind === 'trace_latency' && input.source === 'browser')
          throw new StoreError('invalid_request');
        const updateParams: unknown[] = [
          input.name ?? current.name,
          input.enabled ?? current.enabled,
          input.service === undefined ? (current.service ?? null) : input.service,
          input.event_name === undefined ? (current.event_name ?? null) : input.event_name,
          input.threshold_value === undefined
            ? (current.threshold_value ?? null)
            : input.threshold_value,
          input.window_seconds ?? current.window_seconds,
          input.cooldown_seconds ?? current.cooldown_seconds,
          JSON.stringify(input.channels ?? current.channels),
          input.source ?? current.source,
          ruleId,
          access.projectId,
          access.environment,
        ];
        const updateSvc = alertServicePredicate('', access, updateParams);
        const res = await query(
          connection,
          `UPDATE telemetry.alert_rules
 SET name=$1, enabled=$2, service=$3, event_name=$4, threshold_value=$5, window_seconds=$6, cooldown_seconds=$7, channels=$8::jsonb, source=$9, updated_at=clock_timestamp()
 WHERE id=$10::uuid AND project_id=$11 AND environment=$12 AND ${updateSvc}
 RETURNING *`,
          updateParams,
          value,
        );
        return { verified: false, result: res.rows.length ? mapAlertRuleRow(res.rows[0]!) : null };
      });
    },

    async deleteRule(
      ruleId: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<boolean> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [ruleId, access.projectId, access.environment];
        const svcClause = alertServicePredicate('', access, params);
        const res = await query(
          connection,
          `DELETE FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3 AND ${svcClause}`,
          params,
          value,
        );
        return { verified: false, result: (res.rowCount ?? 0) > 0 };
      });
    },

    async listDeliveries(
      access: ProductAccess,
      filter: { rule_id?: string; limit: number },
      operation: OperationOptions,
    ): Promise<AlertDelivery[]> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const limit = Math.min(200, Math.max(1, filter.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [
          access.projectId,
          access.environment,
          access.allowedServices,
          Boolean(access.allowWildcardService),
        ];
        let extra = '';
        if (filter.rule_id) {
          params.push(filter.rule_id);
          extra = ` AND d.rule_id=$${params.length}::uuid`;
        }
        params.push(limit);
        const res = await query(
          connection,
          `SELECT d.* FROM telemetry.alert_deliveries d
 LEFT JOIN telemetry.alert_rules r
   ON r.id=d.rule_id AND r.project_id=d.project_id AND r.environment=d.environment
 WHERE d.project_id=$1 AND d.environment=$2
   AND (r.service=ANY($3::text[]) OR ($4::boolean AND (r.service IS NULL OR r.id IS NULL)))${extra}
 ORDER BY d.created_at DESC LIMIT $${params.length}`,
          params,
          value,
        );
        return { verified: false, result: res.rows.map(mapDeliveryRow) };
      });
    },

    async enqueueTest(
      ruleId: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AlertOutboxItem | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const ruleParams: unknown[] = [ruleId, access.projectId, access.environment];
        const svcClause = alertServicePredicate('', access, ruleParams);
        const ruleRes = await query(
          connection,
          `SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3 AND ${svcClause}`,
          ruleParams,
          value,
        );
        if (!ruleRes.rows.length) return { verified: false, result: null };
        const rule = mapAlertRuleRow(ruleRes.rows[0]!);
        const outboxId = randomUUID();
        const payload = {
          test: true,
          rule_id: rule.id,
          rule_name: rule.name,
          kind: rule.kind,
          actor: access.actorKeyId,
        };
        const ins = await query(
          connection,
          `INSERT INTO telemetry.alert_outbox (id,project_id,environment,service,kind,rule_id,payload,created_at)
 VALUES ($1::uuid,$2,$3,$4,'test',$5::uuid,$6::jsonb,clock_timestamp())
 RETURNING *`,
          [
            outboxId,
            access.projectId,
            access.environment,
            rule.service ?? access.allowedServices[0] ?? 'all',
            rule.id,
            JSON.stringify(payload),
          ],
          value,
        );
        const row = ins.rows[0]!;
        return {
          verified: false,
          result: {
            id: String(row.id),
            project_id: String(row.project_id),
            environment: String(row.environment),
            service: String(row.service),
            kind: 'test',
            rule_id: String(row.rule_id),
            payload: row.payload as Record<string, unknown>,
            created_at: new Date(row.created_at).toISOString(),
          },
        };
      });
    },

    async claimOutbox(
      limit: number,
      operation: OperationOptions,
    ): Promise<ClaimedAlertOutboxItem[]> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      const cap = Math.min(100, Math.max(1, limit));
      const leaseMs = operation.deadlineAtMs - Date.now();
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          `WITH claimed AS (
 SELECT id FROM telemetry.alert_outbox
 WHERE processed_at IS NULL AND (claim_until IS NULL OR claim_until <= statement_timestamp())
 ORDER BY created_at ASC, id ASC
 LIMIT $1
 FOR UPDATE SKIP LOCKED
)
UPDATE telemetry.alert_outbox o SET claim_token=gen_random_uuid(),
 claim_until=statement_timestamp() + $2::double precision * interval '1 millisecond'
FROM claimed c WHERE o.id = c.id
RETURNING o.*`,
          [cap, leaseMs],
          value,
        );
        return {
          verified: false,
          result: res.rows.map((row) => ({
            id: String(row.id),
            project_id: String(row.project_id),
            environment: String(row.environment),
            service: String(row.service),
            kind: row.kind as AlertOutboxItem['kind'],
            ...(row.source ? { source: row.source as AlertOutboxItem['source'] } : {}),
            ...(row.fingerprint ? { fingerprint: String(row.fingerprint) } : {}),
            ...(row.rule_id ? { rule_id: String(row.rule_id) } : {}),
            payload: (row.payload ?? {}) as Record<string, unknown>,
            created_at: new Date(row.created_at).toISOString(),
            claim_token: String(row.claim_token),
          })),
        };
      });
    },

    async renewOutbox(
      item: Pick<ClaimedAlertOutboxItem, 'id' | 'claim_token'>,
      nextDeadlineAtMs: number,
      operation: OperationOptions,
    ): Promise<boolean> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      const leaseMs = nextDeadlineAtMs - Date.now();
      if (leaseMs <= 0) return false;
      return transaction(operation, null, async (connection, value) => {
        const renewed = await query(
          connection,
          `UPDATE telemetry.alert_outbox
 SET claim_until=statement_timestamp() + $3::double precision * interval '1 millisecond'
 WHERE id=$1::uuid AND claim_token=$2::uuid AND claim_until > statement_timestamp() AND processed_at IS NULL`,
          [item.id, item.claim_token, leaseMs],
          value,
        );
        return { verified: false, result: renewed.rowCount === 1 };
      });
    },

    async completeOutbox(
      item: Pick<ClaimedAlertOutboxItem, 'id' | 'claim_token'>,
      operation: OperationOptions,
    ): Promise<boolean> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const completed = await query(
          connection,
          `UPDATE telemetry.alert_outbox SET processed_at=statement_timestamp(), claim_token=NULL, claim_until=NULL
 WHERE id=$1::uuid AND claim_token=$2::uuid AND claim_until > statement_timestamp() AND processed_at IS NULL`,
          [item.id, item.claim_token],
          value,
        );
        return { verified: false, result: completed.rowCount === 1 };
      });
    },

    async listMatchingRulesForWorker(
      projectId: string,
      environment: string,
      service: string,
      kind: AlertRuleKind,
      operation: OperationOptions,
    ): Promise<AlertRule[]> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          `SELECT * FROM telemetry.alert_rules
 WHERE project_id=$1 AND environment=$2 AND enabled=true AND kind=$3 AND (service IS NULL OR service=$4)`,
          [projectId, environment, kind, service],
          value,
        );
        return { verified: false, result: res.rows.map(mapAlertRuleRow) };
      });
    },

    async getRuleByIdForWorker(
      ruleId: string,
      operation: OperationOptions,
    ): Promise<AlertRule | null> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          'SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid',
          [ruleId],
          value,
        );
        return { verified: false, result: res.rows.length ? mapAlertRuleRow(res.rows[0]!) : null };
      });
    },

    async listEnabledThresholdRules(operation: OperationOptions): Promise<AlertRule[]> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          "SELECT * FROM telemetry.alert_rules WHERE enabled=true AND kind IN ('error_threshold','trace_latency','event_threshold','event_drop')",
          undefined,
          value,
        );
        return { verified: false, result: res.rows.map(mapAlertRuleRow) };
      });
    },

    async evaluateThresholdRule(
      rule: AlertRule,
      operation: OperationOptions,
    ): Promise<ThresholdRuleEvaluation> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const threshold = rule.threshold_value ?? 0;
        if (rule.kind === 'error_threshold' || rule.kind === 'event_threshold') {
          const targetKind = rule.kind === 'error_threshold' ? 'error' : 'event';
          const res = await query(
            connection,
            `SELECT COALESCE(sum(event_count),0)::bigint AS total
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND kind=$3
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', (clock_timestamp() - make_interval(secs => $4)) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
   AND ($5::text IS NULL OR service=$5)
   AND ($6::text IS NULL OR name=$6)
   AND ($7::text='all' OR source=$7)`,
            [
              rule.project_id,
              rule.environment,
              targetKind,
              rule.window_seconds,
              rule.service ?? null,
              rule.event_name ?? null,
              rule.source,
            ],
            value,
          );
          const observed = Number(res.rows[0]?.total ?? 0);
          return {
            verified: false,
            result: {
              rule,
              observed_value: observed,
              breached: observed >= threshold && threshold > 0,
            },
          };
        }
        if (rule.kind === 'event_drop') {
          const hours = Math.max(1, Math.ceil(rule.window_seconds / 3600));
          const res = await query(
            connection,
            `WITH cur AS (
 SELECT date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS cur_hour
)
SELECT
  COALESCE(sum(r.event_count) FILTER (
    WHERE r.bucket_hour >= cur.cur_hour - make_interval(hours => $3)
      AND r.bucket_hour < cur.cur_hour
  ), 0)::bigint AS curr_cnt,
  COALESCE(sum(r.event_count) FILTER (
    WHERE r.bucket_hour >= cur.cur_hour - make_interval(hours => $3 * 2)
      AND r.bucket_hour < cur.cur_hour - make_interval(hours => $3)
  ), 0)::bigint AS prev_cnt
 FROM telemetry.event_rollups_hourly r
 CROSS JOIN cur
 WHERE r.project_id=$1 AND r.environment=$2 AND r.kind='event'
   AND r.retain_until > statement_timestamp()
   AND r.bucket_hour >= cur.cur_hour - make_interval(hours => $3 * 2)
   AND r.bucket_hour < cur.cur_hour
   AND ($4::text IS NULL OR r.service=$4)
   AND ($5::text IS NULL OR r.name=$5)
   AND ($6::text='all' OR r.source=$6)`,
            [
              rule.project_id,
              rule.environment,
              hours,
              rule.service ?? null,
              rule.event_name ?? null,
              rule.source,
            ],
            value,
          );
          const currCnt = Number(res.rows[0]?.curr_cnt ?? 0);
          const prevCnt = Number(res.rows[0]?.prev_cnt ?? 0);
          const dropPct =
            prevCnt > 0 && currCnt < prevCnt
              ? Math.round(((prevCnt - currCnt) / prevCnt) * 10000) / 100
              : 0;
          return {
            verified: false,
            result: {
              rule,
              observed_value: dropPct,
              breached: prevCnt > 0 && dropPct >= threshold && threshold > 0,
            },
          };
        }
        const res = await query(
          connection,
          `SELECT ${histBucketSelectSql}
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$1 AND environment=$2
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', (clock_timestamp() - make_interval(secs => $3)) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
   AND ($4::text IS NULL OR service=$4)`,
          [rule.project_id, rule.environment, rule.window_seconds, rule.service ?? null],
          value,
        );
        const row = res.rows[0] ?? {};
        const p95 =
          estimateQuantileMs(extractHistogramBuckets(row), 0.95, Number(row.max_ns ?? 0) / 1e6) ??
          0;
        return {
          verified: false,
          result: { rule, observed_value: p95, breached: p95 >= threshold && threshold > 0 },
        };
      });
    },

    async getDeliveryState(
      ruleId: string,
      dedupeKey: string,
      outboxId: string | undefined,
      operation: OperationOptions,
    ): Promise<{ cooling: boolean; completedChannels: string[] }> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          `SELECT
 EXISTS (SELECT 1 FROM telemetry.alert_deliveries
  WHERE rule_id=$1::uuid AND dedupe_key=$2 AND status='sent' AND cooldown_until > statement_timestamp()
  AND ($3::uuid IS NULL OR outbox_id IS DISTINCT FROM $3::uuid)) AS cooling,
 ARRAY(SELECT outbox_channel FROM telemetry.alert_deliveries
  WHERE rule_id=$1::uuid AND outbox_id=$3::uuid) AS completed_channels`,
          [ruleId, dedupeKey, outboxId ?? null],
          value,
        );
        const state = res.rows[0]!;
        return {
          verified: false,
          result: { cooling: Boolean(state.cooling), completedChannels: state.completed_channels },
        };
      });
    },

    async recordDelivery(
      input: AlertDeliveryRecordInput,
      operation: OperationOptions,
    ): Promise<AlertDelivery> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const id = randomUUID();
        const res = await query(
          connection,
          `WITH now_ts AS (SELECT clock_timestamp() AS ts)
 INSERT INTO telemetry.alert_deliveries
 (id,rule_id,project_id,environment,dedupe_key,channel_type,status,attempts,last_http_status,last_error,payload,cooldown_until,created_at,sent_at,retain_until,outbox_id,outbox_channel)
 SELECT
  $1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,
  now_ts.ts + make_interval(secs => $12),
  now_ts.ts,
  CASE WHEN $7='sent' THEN now_ts.ts ELSE NULL END,
  now_ts.ts + ($13::integer * interval '24 hours'), $14::uuid, $15
 FROM now_ts
 WHERE $14::uuid IS NULL OR EXISTS (
  SELECT 1 FROM telemetry.alert_outbox
  WHERE id=$14::uuid AND claim_token=$16::uuid AND claim_until > statement_timestamp() AND processed_at IS NULL
  FOR UPDATE
 )
 ON CONFLICT (rule_id,outbox_id,outbox_channel) WHERE outbox_id IS NOT NULL
 DO UPDATE SET outbox_channel=EXCLUDED.outbox_channel
 RETURNING *`,
          [
            id,
            input.rule_id,
            input.project_id,
            input.environment,
            input.dedupe_key,
            input.channel_type,
            input.status,
            input.attempts,
            input.last_http_status ?? null,
            input.last_error ?? null,
            JSON.stringify(input.payload),
            input.cooldown_seconds,
            Math.max(1, input.retention_days),
            input.outbox?.id ?? null,
            input.outbox?.channel ?? null,
            input.outbox?.token ?? null,
          ],
          value,
        );
        if (!res.rows[0]) throw new StoreError('storage_unavailable');
        return { verified: false, result: mapDeliveryRow(res.rows[0]!) };
      });
    },

    async withLeaderLease<T>(
      lockName: string,
      work: (
        renew: (next: OperationOptions, active: OperationOptions) => Promise<boolean>,
      ) => Promise<T>,
      operation: OperationOptions,
    ): Promise<{ acquired: boolean; result?: T }> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      const token = randomUUID();
      const leaseMs = operation.deadlineAtMs - Date.now();
      const acquired = await transaction(operation, null, async (connection, value) => {
        const lock = await query(
          connection,
          `INSERT INTO telemetry.worker_leases (name, token, expires_at)
 VALUES ($1, $2::uuid, statement_timestamp() + $3::double precision * interval '1 millisecond')
 ON CONFLICT (name) DO UPDATE SET token=EXCLUDED.token, expires_at=EXCLUDED.expires_at
 WHERE telemetry.worker_leases.expires_at <= statement_timestamp()
 RETURNING name`,
          [lockName, token, leaseMs],
          value,
        );
        return { verified: false, result: lock.rowCount === 1 };
      });
      if (!acquired) return { acquired: false };
      let current = operation;
      async function renew(next: OperationOptions, active: OperationOptions): Promise<boolean> {
        const leaseMs = next.deadlineAtMs - Date.now();
        if (leaseMs <= 0) return false;
        const success = await transaction(active, null, async (connection, value) => {
          const renewed = await query(
            connection,
            `UPDATE telemetry.worker_leases
 SET expires_at=statement_timestamp() + $3::double precision * interval '1 millisecond'
 WHERE name=$1 AND token=$2::uuid AND expires_at > statement_timestamp()`,
            [lockName, token, leaseMs],
            value,
          );
          return { verified: false, result: renewed.rowCount === 1 };
        });
        if (success) current = next;
        return success;
      }
      try {
        operation.signal.throwIfAborted();
        if (Date.now() >= operation.deadlineAtMs) throw new StoreError('storage_unavailable');
        return { acquired: true, result: await work(renew) };
      } finally {
        if (!current.signal.aborted && Date.now() < current.deadlineAtMs) {
          const releaseOp: OperationOptions = {
            signal: new AbortController().signal,
            deadlineAtMs: Math.min(current.deadlineAtMs, Date.now() + 1000),
          };
          try {
            await transaction(releaseOp, null, async (connection, value) => {
              await query(
                connection,
                'DELETE FROM telemetry.worker_leases WHERE name=$1 AND token=$2::uuid',
                [lockName, token],
                value,
              );
              return { verified: false, result: undefined };
            });
          } catch {}
        }
      }
    },
  };

  const analytics: AnalyticsStore = {
    async timeseries(
      input: AnalyticsTimeseriesQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsTimeseriesResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error', 'span']);
      const eventErrorKinds = allowedKinds.filter((k) => k === 'event' || k === 'error');
      const canReadSpans = allowedKinds.includes('span');
      const canReadEvents = allowedKinds.includes('event');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const trunc = input.granularity === 'day' ? 'day' : 'hour';
        const eventRes = eventErrorKinds.length
          ? await query(
              connection,
              `SELECT date_trunc($1, bucket_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket,
  COALESCE(sum(event_count) FILTER (WHERE kind='event'),0)::bigint AS events,
  COALESCE(sum(event_count) FILTER (WHERE kind='error'),0)::bigint AS errors
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$2 AND environment=$3 AND service=ANY($4::text[]) AND kind=ANY($9::text[])
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', $5::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND bucket_hour < $6::timestamptz
   AND ($7::text IS NULL OR service=$7)
   AND ($8::text IS NULL OR name=$8)
 GROUP BY 1 ORDER BY 1 ASC`,
              [
                trunc,
                access.projectId,
                access.environment,
                access.allowedServices,
                input.from,
                input.to,
                input.service ?? null,
                input.event_name ?? null,
                eventErrorKinds,
              ],
              value,
            )
          : { rows: [] as Record<string, any>[] };
        const traceRes = canReadSpans
          ? await query(
              connection,
              `SELECT date_trunc($1, bucket_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket,
  COALESCE(sum(span_count),0)::bigint AS spans,
  COALESCE(sum(error_count),0)::bigint AS span_errors,
  ${histBucketSelectSql}
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$2 AND environment=$3 AND service=ANY($4::text[])
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', $5::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND bucket_hour < $6::timestamptz
   AND ($7::text IS NULL OR service=$7)
 GROUP BY 1 ORDER BY 1 ASC`,
              [
                trunc,
                access.projectId,
                access.environment,
                access.allowedServices,
                input.from,
                input.to,
                input.service ?? null,
              ],
              value,
            )
          : { rows: [] as Record<string, any>[] };
        const uvRes = !canReadEvents
          ? { rows: [] as Record<string, any>[] }
          : input.granularity === 'hour'
            ? await query(
                connection,
                `SELECT bucket_hour AS bucket, count(DISTINCT user_hash)::bigint AS uv
 FROM telemetry.hourly_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', $4::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND bucket_hour < $5::timestamptz
   AND ($6::text IS NULL OR service=$6)
   AND ($7::text IS NULL OR event_name=$7)
 GROUP BY 1 ORDER BY 1 ASC`,
                [
                  access.projectId,
                  access.environment,
                  access.allowedServices,
                  input.from,
                  input.to,
                  input.service ?? null,
                  input.event_name ?? null,
                ],
                value,
              )
            : await query(
                connection,
                `SELECT (day::timestamp AT TIME ZONE 'UTC') AS bucket, count(DISTINCT user_hash)::bigint AS uv
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND day >= ($4::timestamptz AT TIME ZONE 'UTC')::date AND day <= (($5::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date
   AND ($6::text IS NULL OR service=$6)
   AND ($7::text IS NULL OR event_name=$7)
 GROUP BY 1 ORDER BY 1 ASC`,
                [
                  access.projectId,
                  access.environment,
                  access.allowedServices,
                  input.from,
                  input.to,
                  input.service ?? null,
                  input.event_name ?? null,
                ],
                value,
              );

        const merged = new Map<string, AnalyticsTimeseriesPoint>();
        const ensureBucket = (iso: string): AnalyticsTimeseriesPoint => {
          let item = merged.get(iso);
          if (!item) {
            item = {
              bucket: iso,
              event_count: 0,
              error_count: 0,
              error_rate: 0,
              unique_users: 0,
              span_count: 0,
              span_error_count: 0,
              p50_ms: null,
              p95_ms: null,
              p99_ms: null,
            };
            merged.set(iso, item);
          }
          return item;
        };
        for (const r of eventRes.rows) {
          const item = ensureBucket(new Date(r.bucket).toISOString());
          item.event_count = Number(r.events ?? 0);
          item.error_count = Number(r.errors ?? 0);
          const denom = item.event_count + item.error_count;
          item.error_rate = denom > 0 ? Math.round((item.error_count / denom) * 10000) / 10000 : 0;
        }
        for (const r of traceRes.rows) {
          const item = ensureBucket(new Date(r.bucket).toISOString());
          item.span_count = Number(r.spans ?? 0);
          item.span_error_count = Number(r.span_errors ?? 0);
          const buckets = extractHistogramBuckets(r);
          const maxMs = Number(r.max_ns ?? 0) / 1e6;
          item.p50_ms = estimateQuantileMs(buckets, 0.5, maxMs);
          item.p95_ms = estimateQuantileMs(buckets, 0.95, maxMs);
          item.p99_ms = estimateQuantileMs(buckets, 0.99, maxMs);
        }
        for (const r of uvRes.rows) {
          ensureBucket(new Date(r.bucket).toISOString()).unique_users = Number(r.uv ?? 0);
        }
        const points = [...merged.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
        return {
          verified: false,
          result: {
            granularity: input.granularity,
            range: { from: input.from, to: input.to },
            points,
          },
        };
      });
    },

    async top(
      input: AnalyticsTopQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsTopItem[]> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const requiredKind =
        input.kind === 'spans' ? 'span' : input.kind === 'errors' ? 'error' : 'event';
      const allowedKinds = resolveAllowedKinds(access, [requiredKind]);
      const limit = Math.min(100, Math.max(1, input.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        if (input.kind === 'spans') {
          const res = await query(
            connection,
            `SELECT name AS key, service, sum(span_count)::bigint AS cnt, sum(error_count)::bigint AS err_cnt,
  ${histBucketSelectSql}
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', $4::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND bucket_hour < $5::timestamptz
   AND ($6::text IS NULL OR service=$6)
 GROUP BY name, service ORDER BY cnt DESC LIMIT $7`,
            [
              access.projectId,
              access.environment,
              access.allowedServices,
              input.from,
              input.to,
              input.service ?? null,
              limit,
            ],
            value,
          );
          return {
            verified: false,
            result: res.rows.map((r) => ({
              key: String(r.key),
              service: String(r.service),
              count: Number(r.cnt ?? 0),
              error_count: Number(r.err_cnt ?? 0),
              p95_ms: estimateQuantileMs(
                extractHistogramBuckets(r),
                0.95,
                Number(r.max_ns ?? 0) / 1e6,
              ),
            })),
          };
        }
        const targetKind = input.kind === 'errors' ? 'error' : 'event';
        const res = await query(
          connection,
          `SELECT name AS key, service, sum(event_count)::bigint AS cnt
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND kind=$4
   AND retain_until > statement_timestamp()
   AND bucket_hour >= date_trunc('hour', $5::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AND bucket_hour < $6::timestamptz
   AND ($7::text IS NULL OR service=$7)
 GROUP BY name, service ORDER BY cnt DESC LIMIT $8`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            targetKind,
            input.from,
            input.to,
            input.service ?? null,
            limit,
          ],
          value,
        );
        return {
          verified: false,
          result: res.rows.map((r) => ({
            key: String(r.key),
            service: String(r.service),
            count: Number(r.cnt ?? 0),
          })),
        };
      });
    },

    async funnel(
      input: AnalyticsFunnelQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsFunnelResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      if (input.steps.length === 0 || input.steps.length > 30)
        throw new StoreError('invalid_request');
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const names = [...new Set(input.steps.map((s) => s.name))];
        const params: unknown[] = [
          access.projectId,
          access.environment,
          access.allowedServices,
          input.from,
          input.to,
          names,
        ];
        const globalFilters = buildFilterClauses(input.filters, params);
        let needsProfile = globalFilters.needsProfile;
        const stepConds: string[] = [];
        const bitTerms: string[] = [];
        for (let i = 0; i < input.steps.length; i += 1) {
          const step = input.steps[i]!;
          const conds: string[] = [];
          params.push(step.name);
          conds.push(`e.name=$${params.length}`);
          if (step.service) {
            params.push(step.service);
            conds.push(`e.service=$${params.length}`);
          }
          if (step.filters?.length) {
            const built = buildFilterClauses(step.filters, params);
            needsProfile ||= built.needsProfile;
            conds.push(...built.clauses);
          }
          const combined = conds.join(' AND ');
          stepConds.push(`(${combined})`);
          bitTerms.push(`CASE WHEN ${combined} THEN ${1 << i} ELSE 0 END`);
        }
        let joinExpr: string | null = null;
        if (input.join_property) {
          const jField = input.join_property.includes('.')
            ? input.join_property
            : `prop.${input.join_property}`;
          const resolvedJoin = resolveFieldExpr(jField, params);
          joinExpr = resolvedJoin.expr;
          needsProfile ||= resolvedJoin.needsProfile;
        }
        let groupExpr: string | null = null;
        if (input.group_by) {
          const resolvedGroup = resolveFieldExpr(input.group_by, params);
          groupExpr = resolvedGroup.expr;
          needsProfile ||= resolvedGroup.needsProfile;
        }
        params.push(input.steps.length);
        const stepsIdx = params.length;
        params.push(input.window_seconds * 1000);
        const windowIdx = params.length;

        const profileJoin = needsProfile ? profileJoinSql : '';
        const extraWhere = globalFilters.clauses.length
          ? ` AND ${globalFilters.clauses.join(' AND ')}`
          : '';
        const joinWhere = joinExpr ? ` AND NULLIF(${joinExpr},'') IS NOT NULL` : '';
        const grpAgg = groupExpr
          ? 'array_agg(group_val ORDER BY ts_ms ASC, recv_ts ASC, eid ASC)'
          : 'NULL::text[]';
        const stepCountCols = input.steps
          .map((_, idx) => `count(*) FILTER (WHERE max_step >= ${idx})::bigint AS s_${idx}`)
          .join(', ');

        const perActorCte = joinExpr
          ? `per_stream AS (
  SELECT s.actor, s.join_val, s.first_ts, ev.max_step, ev.first_group
  FROM (
   SELECT actor, join_val, min(ts_ms) AS first_ts,
          array_agg(step_mask ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS masks,
          array_agg(ts_ms ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS ts_arr,
          ${grpAgg} AS grp_arr
   FROM matched
   GROUP BY actor, join_val
  ) s
  CROSS JOIN LATERAL telemetry.eval_funnel_stream($${stepsIdx}::integer, $${windowIdx}::double precision, s.masks, s.ts_arr, s.grp_arr) AS ev
  WHERE ev.max_step >= 0
 ),
 per_actor AS ${groupExpr ? 'MATERIALIZED ' : ''}(
  SELECT actor,
         max(max_step)::integer AS max_step,
         ${
           groupExpr
             ? "COALESCE((array_agg(first_group ORDER BY first_ts ASC, join_val ASC) FILTER (WHERE first_group IS NOT NULL))[1], 'unknown')"
             : 'NULL::text'
         } AS actor_group
  FROM per_stream
  GROUP BY actor
 )`
          : `per_actor AS ${groupExpr ? 'MATERIALIZED ' : ''}(
  SELECT s.actor, ev.max_step, COALESCE(ev.first_group, 'unknown') AS actor_group
  FROM (
   SELECT actor,
          array_agg(step_mask ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS masks,
          array_agg(ts_ms ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS ts_arr,
          ${grpAgg} AS grp_arr
   FROM matched
   GROUP BY actor
  ) s
  CROSS JOIN LATERAL telemetry.eval_funnel_stream($${stepsIdx}::integer, $${windowIdx}::double precision, s.masks, s.ts_arr, s.grp_arr) AS ev
  WHERE ev.max_step >= 0
 )`;

        const finalSql = groupExpr
          ? `,
 overall AS (
  SELECT true AS is_overall, NULL::text AS grp, ${stepCountCols} FROM per_actor
 ),
 grouped AS (
  SELECT false AS is_overall, actor_group AS grp, ${stepCountCols}
  FROM per_actor
  GROUP BY actor_group
  ORDER BY s_0 DESC, grp ASC
  LIMIT 50
 )
 SELECT * FROM overall
 UNION ALL
 SELECT * FROM grouped`
          : `
 SELECT true AS is_overall, NULL::text AS grp, ${stepCountCols} FROM per_actor`;

        const res = await query(
          connection,
          `WITH matched AS (
 SELECT ${actorExprSql} AS actor,
        (${bitTerms.join(' | ')})::integer AS step_mask,
        (EXTRACT(EPOCH FROM e.occurred_at) * 1000)::double precision AS ts_ms,
        e.received_at AS recv_ts,
        e.event_id AS eid${joinExpr ? `, NULLIF(${joinExpr},'') AS join_val` : ''}${groupExpr ? `, NULLIF(${groupExpr},'') AS group_val` : ''}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > statement_timestamp()
   AND e.name = ANY($6::text[])
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL
   AND (${stepConds.join(' OR ')})${joinWhere}${extraWhere}
 LIMIT 200000
),
${perActorCte}${finalSql}`,
          params,
          value,
        );
        const readCounts = (row: Record<string, any> | undefined): number[] =>
          input.steps.map((_, idx) => Number(row?.[`s_${idx}`] ?? 0));
        const overallRow = res.rows.find((r) => Boolean(r.is_overall));
        const overallSteps = buildFunnelStepResults(input.steps, readCounts(overallRow));
        const groups: AnalyticsFunnelGroupResult[] | undefined = groupExpr
          ? res.rows
              .filter((r) => !r.is_overall)
              .map((r) => ({
                value: String(r.grp ?? 'unknown'),
                steps: buildFunnelStepResults(input.steps, readCounts(r)),
              }))
          : undefined;
        return {
          verified: false,
          result: {
            range: { from: input.from, to: input.to },
            window_seconds: input.window_seconds,
            steps: overallSteps,
            ...(groups ? { groups } : {}),
          },
        };
      });
    },

    async retention(
      input: AnalyticsRetentionQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsRetentionResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event']);
      const periods = Math.min(30, Math.max(1, input.periods));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `WITH cohort AS (
 SELECT DISTINCT day AS cohort_day, user_hash
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND event_name=$4
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= (($6::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date
   AND ($7::text IS NULL OR service=$7)
),
returns AS (
 SELECT DISTINCT day AS return_day, user_hash
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND event_name=$8
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= ((($6::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date + $9::integer)
   AND ($7::text IS NULL OR service=$7)
)
SELECT c.cohort_day::text AS cohort_day,
 (r.return_day - c.cohort_day)::integer AS offset_day,
 count(DISTINCT c.user_hash)::bigint AS users
FROM cohort c
LEFT JOIN returns r ON r.user_hash = c.user_hash AND r.return_day >= c.cohort_day AND r.return_day <= c.cohort_day + $9::integer
GROUP BY 1, 2
ORDER BY 1 ASC, 2 ASC`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.cohort_event,
            input.from,
            input.to,
            input.service ?? null,
            input.return_event,
            periods,
          ],
          value,
        );
        const cohortTotals = await query(
          connection,
          `SELECT day::text AS cohort_day, count(DISTINCT user_hash)::bigint AS total
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND retain_until > statement_timestamp()
   AND event_name=$4
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= (($6::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date
   AND ($7::text IS NULL OR service=$7)
 GROUP BY 1 ORDER BY 1 ASC`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.cohort_event,
            input.from,
            input.to,
            input.service ?? null,
          ],
          value,
        );
        const map = new Map<string, { size: number; retained: number[] }>();
        for (const r of cohortTotals.rows) {
          map.set(String(r.cohort_day), {
            size: Number(r.total ?? 0),
            retained: Array.from({ length: periods + 1 }, () => 0),
          });
        }
        for (const r of res.rows) {
          const entry = map.get(String(r.cohort_day));
          if (!entry || r.offset_day === null || r.offset_day === undefined) continue;
          const offset = Number(r.offset_day);
          if (offset >= 0 && offset <= periods) entry.retained[offset] = Number(r.users ?? 0);
        }
        const cohorts = [...map.entries()].map(([cohort_day, data]) => ({
          cohort_day,
          cohort_size: data.size,
          retained: data.retained,
          rates: data.retained.map((n) =>
            data.size > 0 ? Math.round((n / data.size) * 10000) / 10000 : 0,
          ),
        }));
        return {
          verified: false,
          result: {
            cohort_event: input.cohort_event,
            return_event: input.return_event,
            periods,
            cohorts,
          },
        };
      });
    },

    async breakdown(
      input: AnalyticsBreakdownQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsBreakdownResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const exprMap: Record<AnalyticsBreakdownQuery['dimension'], string> = {
        release: "NULLIF(e.release,'')",
        platform: "NULLIF(e.context->>'platform','')",
        device_type: "NULLIF(e.context->>'device_type','')",
        os: "NULLIF(e.context->>'os','')",
        browser: "NULLIF(e.context->>'browser','')",
        route: "NULLIF(e.context->>'route','')",
        country: "NULLIF(e.ctx_country,'')",
        region: "NULLIF(e.context->>'region','')",
        city: "NULLIF(e.context->>'city','')",
      };
      const dimExpr = exprMap[input.dimension];
      if (!dimExpr) throw new StoreError('invalid_request');
      const limit = Math.min(100, Math.max(1, input.limit));
      const allowedKinds = resolveAllowedKinds(
        access,
        input.kind ? [input.kind] : ['event', 'error'],
      );
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `WITH raw_agg AS (
 SELECT COALESCE(${dimExpr}, 'unknown') AS dim_value,
  e.ctx_user_id,
  e.ctx_device_id,
  CASE WHEN NULLIF(e.ctx_user_id,'') IS NULL AND NULLIF(e.ctx_device_id,'') IS NULL THEN NULLIF(e.ctx_session_id,'') ELSE NULL END AS sid,
  count(*) FILTER (WHERE e.kind='event')::bigint AS event_count,
  count(*) FILTER (WHERE e.kind='error')::bigint AS error_count,
  count(*)::bigint AS total_count
 FROM telemetry.telemetry_events e
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > statement_timestamp()
   AND ($6::text IS NULL OR e.service=$6)
   AND ($7::text IS NULL OR e.source=$7)
   AND ($8::text IS NULL OR e.kind=$8)
   AND ($9::text IS NULL OR e.name=$9)
 GROUP BY 1, 2, 3, 4
)
SELECT r.dim_value,
  sum(r.event_count)::bigint AS event_count,
  sum(r.error_count)::bigint AS error_count,
  count(DISTINCT COALESCE(NULLIF(r.ctx_user_id,''), il.user_id, NULLIF(r.ctx_device_id,''), r.sid))::bigint AS unique_users
FROM raw_agg r
LEFT JOIN telemetry.identity_links il
  ON il.project_id=$1 AND il.environment=$2
 AND NULLIF(r.ctx_user_id,'') IS NULL
 AND r.ctx_device_id IS NOT NULL
 AND il.device_id=NULLIF(r.ctx_device_id,'')
GROUP BY 1
ORDER BY sum(r.total_count) DESC, 1 ASC
LIMIT $10`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.service ?? null,
            input.source ?? null,
            input.kind ?? null,
            input.event_name ?? null,
            limit,
          ],
          value,
        );
        return {
          verified: false,
          result: {
            dimension: input.dimension,
            range: { from: input.from, to: input.to },
            items: res.rows.map((row) => ({
              value: String(row.dim_value),
              event_count: Number(row.event_count ?? 0),
              error_count: Number(row.error_count ?? 0),
              unique_users: Number(row.unique_users ?? 0),
            })),
          },
        };
      });
    },

    async query(
      input: AnalyticsGenericQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsQueryResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(
        access,
        input.kind ? [input.kind] : ['event', 'error'],
      );
      const groupBy = input.group_by ?? [];
      if (groupBy.length > 3) throw new StoreError('invalid_request');
      const limit = Math.min(
        200,
        Math.max(1, Number.isFinite(input.limit) ? Math.floor(input.limit) : 50),
      );
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [
          access.projectId,
          access.environment,
          access.allowedServices,
          input.from,
          input.to,
        ];
        const whereParts = [
          'e.project_id=$1',
          'e.environment=$2',
          'e.service=ANY($3::text[])',
          'e.received_at >= $4::timestamptz',
          'e.received_at < $5::timestamptz',
          'e.retain_until > statement_timestamp()',
        ];
        if (input.service) {
          params.push(input.service);
          whereParts.push(`e.service=$${params.length}`);
        }
        if (input.kind) {
          params.push(input.kind);
          whereParts.push(`e.kind=$${params.length}`);
        }
        if (input.event_name) {
          params.push(input.event_name);
          whereParts.push(`e.name=$${params.length}`);
        }
        const filterBuilt = buildFilterClauses(input.filters, params);
        whereParts.push(...filterBuilt.clauses);
        let needsProfile = filterBuilt.needsProfile;

        const innerGroupSelects: string[] = [];
        const outerGroupSelects: string[] = [];
        const groupCols: string[] = [];
        let colPos = 0;

        if (input.granularity) {
          const unit = input.granularity === 'day' ? 'day' : 'hour';
          innerGroupSelects.push(
            `date_trunc('${unit}', e.received_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket`,
          );
          outerGroupSelects.push('bucket');
          colPos += 1;
          groupCols.push(String(colPos));
        }

        const groupAliases: { alias: string; field: string }[] = [];
        for (let i = 0; i < groupBy.length; i += 1) {
          const field = groupBy[i]!;
          const resolved = resolveFieldExpr(field, params);
          needsProfile ||= resolved.needsProfile;
          const alias = `g_${i}`;
          innerGroupSelects.push(`COALESCE(NULLIF(${resolved.expr},''), 'unknown') AS ${alias}`);
          outerGroupSelects.push(alias);
          colPos += 1;
          groupCols.push(String(colPos));
          groupAliases.push({ alias, field });
        }

        const actorExpr = actorExprSql;
        const canTwoStage =
          input.metric === 'count' ||
          input.metric === 'unique_users' ||
          input.metric === 'avg_per_user' ||
          input.metric === 'sum' ||
          input.metric === 'avg' ||
          input.metric === 'min' ||
          input.metric === 'max';

        const orderClause = input.granularity
          ? 'ORDER BY 1 ASC, metric_value DESC NULLS LAST'
          : 'ORDER BY metric_value DESC NULLS LAST, event_count DESC';

        let sqlText: string;
        if (canTwoStage) {
          let innerExtra = '';
          let outerMetricSqlDeferred = 'COALESCE(sum(r.event_count), 0)::double precision';
          let outerMetricSqlDirect = 'COALESCE(sum(event_count), 0)::double precision';
          const deferredActor =
            "COALESCE(NULLIF(r.ctx_user_id,''), il.user_id, NULLIF(r.ctx_device_id,''), r.sid)";
          if (input.metric === 'unique_users') {
            outerMetricSqlDeferred = `count(DISTINCT ${deferredActor})::double precision`;
            outerMetricSqlDirect = 'count(actor)::double precision';
          } else if (input.metric === 'avg_per_user') {
            outerMetricSqlDeferred = `CASE WHEN count(DISTINCT ${deferredActor}) > 0 THEN COALESCE(sum(r.event_count), 0)::double precision / count(DISTINCT ${deferredActor})::double precision ELSE 0 END`;
            outerMetricSqlDirect =
              'CASE WHEN count(actor) > 0 THEN COALESCE(sum(event_count), 0)::double precision / count(actor)::double precision ELSE 0 END';
          } else if (
            input.metric === 'sum' ||
            input.metric === 'avg' ||
            input.metric === 'min' ||
            input.metric === 'max'
          ) {
            if (!input.metric_property) throw new StoreError('invalid_request');
            const mp = input.metric_property.includes('.')
              ? input.metric_property
              : `prop.${input.metric_property}`;
            const resolved = resolveFieldExpr(mp, params);
            needsProfile ||= resolved.needsProfile;
            const numExpr = safeNumericSqlExpr(resolved.expr);
            if (input.metric === 'sum') {
              innerExtra = `, sum(${numExpr})::double precision AS m_sum`;
              outerMetricSqlDeferred = 'COALESCE(sum(r.m_sum), 0)::double precision';
              outerMetricSqlDirect = 'COALESCE(sum(m_sum), 0)::double precision';
            } else if (input.metric === 'avg') {
              innerExtra = `, sum(${numExpr})::double precision AS m_sum, count(${numExpr})::bigint AS m_cnt`;
              outerMetricSqlDeferred =
                'CASE WHEN COALESCE(sum(r.m_cnt), 0) > 0 THEN sum(r.m_sum)::double precision / sum(r.m_cnt)::double precision ELSE NULL END';
              outerMetricSqlDirect =
                'CASE WHEN COALESCE(sum(m_cnt), 0) > 0 THEN sum(m_sum)::double precision / sum(m_cnt)::double precision ELSE NULL END';
            } else if (input.metric === 'min') {
              innerExtra = `, min(${numExpr})::double precision AS m_min`;
              outerMetricSqlDeferred = 'min(r.m_min)::double precision';
              outerMetricSqlDirect = 'min(m_min)::double precision';
            } else {
              innerExtra = `, max(${numExpr})::double precision AS m_max`;
              outerMetricSqlDeferred = 'max(r.m_max)::double precision';
              outerMetricSqlDirect = 'max(m_max)::double precision';
            }
          }
          const outerGroupClause = groupCols.length ? `GROUP BY ${groupCols.join(', ')}` : '';
          const innerSelectPrefix = innerGroupSelects.length
            ? `${innerGroupSelects.join(', ')}, `
            : '';
          params.push(limit);
          if (!needsProfile) {
            const innerGroupPositions = [
              ...groupCols,
              String(colPos + 1),
              String(colPos + 2),
              String(colPos + 3),
            ].join(', ');
            const outerSelectPrefix = outerGroupSelects.length
              ? `${outerGroupSelects.map((c) => `r.${c}`).join(', ')}, `
              : '';
            sqlText = `WITH raw_agg AS (
 SELECT ${innerSelectPrefix}e.ctx_user_id, e.ctx_device_id,
  CASE WHEN NULLIF(e.ctx_user_id,'') IS NULL AND NULLIF(e.ctx_device_id,'') IS NULL THEN NULLIF(e.ctx_session_id,'') ELSE NULL END AS sid,
  count(*)::bigint AS event_count${innerExtra}
 FROM telemetry.telemetry_events e
 WHERE ${whereParts.join(' AND ')}
 GROUP BY ${innerGroupPositions}
)
SELECT ${outerSelectPrefix}${outerMetricSqlDeferred} AS metric_value,
 COALESCE(sum(r.event_count), 0)::bigint AS event_count,
 count(DISTINCT ${deferredActor})::bigint AS unique_users
FROM raw_agg r
LEFT JOIN telemetry.identity_links il
  ON il.project_id=$1 AND il.environment=$2
 AND NULLIF(r.ctx_user_id,'') IS NULL
 AND r.ctx_device_id IS NOT NULL
 AND il.device_id=NULLIF(r.ctx_device_id,'')
${outerGroupClause}
${orderClause}
LIMIT $${params.length}`;
          } else {
            const innerGroupPositions = [...groupCols, String(colPos + 1)].join(', ');
            const outerSelectPrefix = outerGroupSelects.length
              ? `${outerGroupSelects.join(', ')}, `
              : '';
            sqlText = `WITH per_actor AS (
 SELECT ${innerSelectPrefix}${actorExpr} AS actor, count(*)::bigint AS event_count${innerExtra}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoinSql}
 WHERE ${whereParts.join(' AND ')}
 GROUP BY ${innerGroupPositions}
)
SELECT ${outerSelectPrefix}${outerMetricSqlDirect} AS metric_value,
 COALESCE(sum(event_count), 0)::bigint AS event_count,
 count(actor)::bigint AS unique_users
FROM per_actor
${outerGroupClause}
${orderClause}
LIMIT $${params.length}`;
          }
        } else {
          if (!input.metric_property) throw new StoreError('invalid_request');
          const mp = input.metric_property.includes('.')
            ? input.metric_property
            : `prop.${input.metric_property}`;
          const resolved = resolveFieldExpr(mp, params);
          needsProfile ||= resolved.needsProfile;
          let metricSql: string;
          if (input.metric === 'distinct_count') {
            metricSql = `count(DISTINCT NULLIF(${resolved.expr},''))::double precision`;
          } else {
            const numExpr = safeNumericSqlExpr(resolved.expr);
            const q = input.metric === 'p50' ? '0.5' : input.metric === 'p95' ? '0.95' : '0.99';
            metricSql = `percentile_cont(${q}) WITHIN GROUP (ORDER BY ${numExpr})::double precision`;
          }
          const selectCols = [
            ...innerGroupSelects,
            `${metricSql} AS metric_value`,
            'count(*)::bigint AS event_count',
            `count(DISTINCT ${actorExpr})::bigint AS unique_users`,
          ];
          const profileJoin = needsProfile ? profileJoinSql : '';
          const groupClause = groupCols.length ? `GROUP BY ${groupCols.join(', ')}` : '';
          params.push(limit);
          sqlText = `SELECT ${selectCols.join(', ')}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
 ${groupClause}
 ${orderClause}
 LIMIT $${params.length}`;
        }

        const res = await query(connection, sqlText, params, value);
        const rows: AnalyticsQueryRow[] = res.rows.map((row) => {
          const group: Record<string, string> = {};
          for (const g of groupAliases) group[g.field] = String(row[g.alias] ?? 'unknown');
          const rawVal = row.metric_value;
          const numericVal =
            rawVal === null || rawVal === undefined
              ? null
              : Math.round(Number(rawVal) * 10000) / 10000;
          return {
            ...(input.granularity && row.bucket
              ? { bucket: new Date(row.bucket).toISOString() }
              : {}),
            group,
            value: numericVal,
            event_count: Number(row.event_count ?? 0),
            unique_users: Number(row.unique_users ?? 0),
          };
        });
        return {
          verified: false,
          result: {
            metric: input.metric,
            ...(input.granularity ? { granularity: input.granularity } : {}),
            range: { from: input.from, to: input.to },
            rows,
          },
        };
      });
    },

    async sql(
      input: AnalyticsSqlQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsSqlResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowEvents = access.allowedKinds ? access.allowedKinds.includes('event') : true;
      const allowErrors =
        (input.allowErrors ?? true) &&
        (access.allowedKinds ? access.allowedKinds.includes('error') : true);
      const allowTraces =
        input.allowTraces && (access.allowedKinds ? access.allowedKinds.includes('span') : true);
      const kinds = [
        ...(allowEvents ? ['event'] : []),
        ...(allowErrors ? ['error'] : []),
        ...(allowTraces ? ['span'] : []),
      ];
      if (!kinds.length) throw new StoreError('forbidden');
      const cleanSql = validateReadOnlySelectSql(input.sql, allowTraces, allowErrors, allowEvents);
      const limit = Math.min(5000, Math.max(1, input.limit));
      const startedAt = performance.now();
      return transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          "SET LOCAL transaction_read_only = on; SET LOCAL statement_timeout = '5000ms'; SET LOCAL search_path = telemetry, pg_catalog",
          undefined,
          value,
        );
        const scope = setScopeSql(access, kinds);
        await query(connection, scope.sql, scope.params, value);
        await query(connection, 'SET LOCAL ROLE telemetry_sql_reader', undefined, value);
        let res: {
          rows: Record<string, any>[];
          rowCount: number | null;
          fields?: Array<{ name: string }>;
        };
        try {
          res = await query(
            connection,
            `SELECT * FROM (${cleanSql}) AS _q LIMIT $1`,
            [limit + 1],
            value,
          );
          await query(connection, 'SET LOCAL ROLE telemetry_query', undefined, value);
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? String(error.code) : '';
          if (code === '42501') throw new StoreError('forbidden');
          if (
            code.startsWith('42') ||
            code.startsWith('22') ||
            code === '25006' ||
            code === '57014'
          ) {
            throw new StoreError('invalid_request');
          }
          throw error;
        }
        const truncated = res.rows.length > limit;
        const pageRows = truncated ? res.rows.slice(0, limit) : res.rows;
        const columns = res.fields?.length
          ? res.fields.map((f) => f.name)
          : pageRows.length
            ? Object.keys(pageRows[0]!)
            : [];
        const rows = pageRows.map((row) => {
          const obj: Record<string, unknown> = {};
          for (const col of columns) obj[col] = normalizeSqlCell(row[col]);
          return obj;
        });
        return {
          verified: false,
          result: {
            columns,
            rows,
            row_count: rows.length,
            truncated,
            duration_ms: Math.round((performance.now() - startedAt) * 100) / 100,
          },
        };
      });
    },

    async path(
      input: AnalyticsPathQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsPathResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      const maxSteps = Math.min(8, Math.max(2, input.max_steps));
      const sessionGapSeconds = Math.min(86400, Math.max(60, input.session_gap_seconds));
      const limit = Math.min(100, Math.max(1, input.limit));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [
          access.projectId,
          access.environment,
          access.allowedServices,
          input.from,
          input.to,
        ];
        const whereParts = [
          'e.project_id=$1',
          'e.environment=$2',
          'e.service=ANY($3::text[])',
          'e.received_at >= $4::timestamptz',
          'e.received_at < $5::timestamptz',
          'e.retain_until > statement_timestamp()',
          'e.context IS NOT NULL',
        ];
        if (input.service) {
          params.push(input.service);
          whereParts.push(`e.service=$${params.length}`);
        }
        const filterBuilt = buildFilterClauses(input.filters, params);
        whereParts.push(...filterBuilt.clauses);
        whereParts.push(`${actorExprSql} IS NOT NULL`);
        const profileJoin = filterBuilt.needsProfile ? profileJoinSql : '';
        const needsRoute = input.mode === 'route' || Boolean(input.anchor_route);

        params.push(input.direction);
        const dirIdx = params.length;
        params.push(input.mode === 'route');
        const isRouteIdx = params.length;
        params.push(input.anchor_event);
        const anchorEventIdx = params.length;
        params.push(input.anchor_route ?? null);
        const anchorRouteIdx = params.length;
        params.push(maxSteps);
        const maxStepsIdx = params.length;
        params.push(sessionGapSeconds * 1000);
        const gapMsIdx = params.length;
        params.push(limit);
        const limitIdx = params.length;
        params.push(limit * 4);
        const edgeLimitIdx = params.length;

        const routeSelect = needsRoute ? ", NULLIF(e.context->>'route','') AS route" : '';
        const routeAgg = needsRoute
          ? 'array_agg(route ORDER BY ts_ms ASC, recv_ts ASC, eid ASC)'
          : 'NULL::text[]';
        const anchorHaving = input.anchor_route
          ? `bool_or(name = $${anchorEventIdx} AND route = $${anchorRouteIdx})`
          : `bool_or(name = $${anchorEventIdx})`;

        const res = await query(
          connection,
          `WITH recent AS (
 SELECT ${actorExprSql} AS actor,
        e.name${routeSelect},
        (EXTRACT(EPOCH FROM e.occurred_at) * 1000)::double precision AS ts_ms,
        e.received_at AS recv_ts,
        e.event_id AS eid
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
 LIMIT 200000
),
actor_streams AS (
 SELECT actor,
        array_agg(name ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS names,
        ${routeAgg} AS routes,
        array_agg(ts_ms ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS ts_arr
 FROM recent
 GROUP BY 1
 HAVING ${anchorHaving}
),
paths AS MATERIALIZED (
 SELECT s.actor, p.seq
 FROM actor_streams s
 CROSS JOIN LATERAL telemetry.eval_path_stream(
  $${dirIdx},
  $${isRouteIdx}::boolean,
  $${anchorEventIdx},
  $${anchorRouteIdx}::text,
  $${maxStepsIdx}::integer,
  $${gapMsIdx}::double precision,
  s.names,
  s.routes,
  s.ts_arr
 ) AS p(seq)
),
top_paths AS (
 SELECT seq, count(*)::bigint AS cnt, count(DISTINCT actor)::bigint AS unique_users
 FROM paths
 GROUP BY seq
 ORDER BY cnt DESC, unique_users DESC
 LIMIT $${limitIdx}
),
edge_rows AS (
 SELECT g.step, p.seq[g.step] AS from_node, p.seq[g.step + 1] AS to_node,
        count(*)::bigint AS cnt, count(DISTINCT p.actor)::bigint AS unique_users
 FROM paths p
 CROSS JOIN generate_series(1, ${maxSteps - 1}) AS g(step)
 WHERE g.step < COALESCE(array_length(p.seq, 1), 0)
 GROUP BY 1, 2, 3
 ORDER BY g.step ASC, cnt DESC, from_node ASC
 LIMIT $${edgeLimitIdx}
)
SELECT
 COALESCE((SELECT count(DISTINCT actor)::bigint FROM paths), 0)::bigint AS total_actors,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('path', tp.seq, 'count', tp.cnt, 'unique_users', tp.unique_users) ORDER BY tp.cnt DESC, tp.unique_users DESC) FROM top_paths tp), '[]'::jsonb) AS top_paths_json,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('step', er.step, 'from', er.from_node, 'to', er.to_node, 'count', er.cnt, 'unique_users', er.unique_users) ORDER BY er.step ASC, er.cnt DESC, er.from_node ASC) FROM edge_rows er), '[]'::jsonb) AS edges_json`,
          params,
          value,
        );
        const row = res.rows[0];
        const rawEdges = Array.isArray(row?.edges_json) ? row.edges_json : [];
        const rawTopPaths = Array.isArray(row?.top_paths_json) ? row.top_paths_json : [];
        const edges: AnalyticsPathEdge[] = rawEdges.map((e: Record<string, any>) => ({
          step: Number(e.step ?? 0),
          from: String(e.from ?? ''),
          to: String(e.to ?? ''),
          count: Number(e.count ?? 0),
          unique_users: Number(e.unique_users ?? 0),
        }));
        const topPaths: AnalyticsPathSequence[] = rawTopPaths.map((p: Record<string, any>) => ({
          path: Array.isArray(p.path) ? p.path.map((x: unknown) => String(x)) : [],
          count: Number(p.count ?? 0),
          unique_users: Number(p.unique_users ?? 0),
        }));
        return {
          verified: false,
          result: {
            direction: input.direction,
            mode: input.mode,
            anchor_event: input.anchor_event,
            range: { from: input.from, to: input.to },
            total_actors: Number(row?.total_actors ?? 0),
            edges,
            top_paths: topPaths,
          },
        };
      });
    },

    async sessions(
      input: AnalyticsSessionsQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsSessionsResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const limit = Math.min(100, Math.max(1, input.limit));
      const groupExpressions: Record<NonNullable<AnalyticsSessionsQuery['group_by']>, string> = {
        platform: "NULLIF(e.context->>'platform','')",
        device_type: "NULLIF(e.context->>'device_type','')",
        os: "NULLIF(e.context->>'os','')",
        browser: "NULLIF(e.context->>'browser','')",
        utm_source: "NULLIF(e.context->>'utm_source','')",
        release: "NULLIF(e.release,'')",
        country: "NULLIF(e.ctx_country,'')",
        region: "NULLIF(e.context->>'region','')",
      };
      const dimension = input.group_by ? groupExpressions[input.group_by] : undefined;
      if (input.group_by && !dimension) throw new StoreError('invalid_request');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const dimensionSql = dimension
          ? `COALESCE((array_agg(${dimension} ORDER BY e.occurred_at, e.received_at, e.service, e.source, e.event_id)
              FILTER (WHERE ${dimension} IS NOT NULL))[1], 'unknown')`
          : 'NULL::text';
        const groupSql = dimension ? 'GROUP BY GROUPING SETS ((), (dim_val))' : '';
        const durationPropSql = safeNumericSqlExpr("e.properties->>'duration_ms'");
        const result = await query(
          connection,
          `WITH sessions AS (
 SELECT
  ${actorExprSql} AS actor,
  e.ctx_session_id,
  count(*)::bigint AS events,
  count(*) FILTER (WHERE e.name IN ('$pageview','page_view')) AS page_views,
  bool_or(e.kind = 'error') AS has_error,
  count(*) FILTER (WHERE e.kind = 'event' AND e.name <> 'page_leave') <= 1 AS is_bounce,
  GREATEST(
   GREATEST(0, EXTRACT(EPOCH FROM (max(e.occurred_at) - min(e.occurred_at))) * 1000),
   COALESCE(sum(CASE WHEN e.name = 'page_leave' THEN GREATEST(0, COALESCE(${durationPropSql}, 0)) ELSE 0 END), 0)
  )::double precision AS duration_ms,
  ${dimensionSql} AS dim_val
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > statement_timestamp()
   AND e.ctx_session_id <> ''
   AND ($6::text IS NULL OR e.service=$6)
   AND ($7::text IS NULL OR e.source=$7)
 GROUP BY 1, 2
)
SELECT
  ${dimension ? 'GROUPING(dim_val) = 1' : 'true'} AS is_summary,
  ${dimension ? 'dim_val' : 'NULL::text AS dim_val'},
  count(*)::bigint AS total_sessions,
  count(DISTINCT actor)::bigint AS unique_users,
  COALESCE(avg(duration_ms), 0)::double precision AS avg_duration_ms,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p50_duration_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p95_duration_ms,
  COALESCE(avg(events), 0)::double precision AS avg_events,
  COALESCE(avg(page_views), 0)::double precision AS avg_page_views,
  COALESCE(avg(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END), 0)::double precision AS bounce_rate,
  COALESCE(avg(CASE WHEN has_error THEN 1.0 ELSE 0.0 END), 0)::double precision AS error_session_rate
FROM sessions
${groupSql}
ORDER BY is_summary DESC, total_sessions DESC, dim_val ASC
LIMIT $8`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.service ?? null,
            input.source ?? null,
            limit + 1,
          ],
          value,
        );
        return {
          verified: false,
          result: {
            range: { from: input.from, to: input.to },
            summary: mapSessionSummaryRow(result.rows[0]),
            ...(dimension
              ? {
                  groups: result.rows.slice(1).map((row): AnalyticsSessionGroup => ({
                    value: String(row.dim_val),
                    ...mapSessionSummaryRow(row),
                  })),
                }
              : {}),
          },
        };
      });
    },

    async distribution(
      input: AnalyticsDistributionQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsDistributionResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      if (input.mode === 'property' && !input.property) throw new StoreError('invalid_request');
      const allowedKinds = resolveAllowedKinds(
        access,
        input.kind ? [input.kind] : ['event', 'error'],
      );
      return transaction<AnalyticsDistributionResponse>(
        operation,
        'telemetry_events',
        async (connection, value) => {
          const scope = setScopeSql(access, allowedKinds);
          await query(connection, scope.sql, scope.params, value);
          const params: unknown[] = [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.event_name,
          ];
          const whereParts = [
            'e.project_id=$1',
            'e.environment=$2',
            'e.service=ANY($3::text[])',
            'e.received_at >= $4::timestamptz',
            'e.received_at < $5::timestamptz',
            'e.retain_until > statement_timestamp()',
            'e.name=$6',
          ];
          if (input.service) {
            params.push(input.service);
            whereParts.push(`e.service=$${params.length}`);
          }
          if (input.kind) {
            params.push(input.kind);
            whereParts.push(`e.kind=$${params.length}`);
          }
          const filterBuilt = buildFilterClauses(input.filters, params);
          whereParts.push(...filterBuilt.clauses);
          let needsProfile = filterBuilt.needsProfile;

          let samplesCte: string;
          if (input.mode === 'frequency') {
            const profileJoin = needsProfile ? profileJoinSql : '';
            samplesCte = `samples AS MATERIALIZED (
 SELECT count(*)::double precision AS val
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL
 GROUP BY ${actorExprSql}
)`;
          } else {
            const propField = input.property!.includes('.')
              ? input.property!
              : `prop.${input.property!}`;
            const resolvedProp = resolveFieldExpr(propField, params);
            needsProfile ||= resolvedProp.needsProfile;
            const idJoin = needsProfile ? identityJoinSql : '';
            const profileJoin = needsProfile ? profileJoinSql : '';
            samplesCte = `samples AS MATERIALIZED (
 SELECT v AS val
 FROM (
  SELECT ${safeNumericSqlExpr(resolvedProp.expr)} AS v
  FROM telemetry.telemetry_events e
  ${idJoin}
  ${profileJoin}
  WHERE ${whereParts.join(' AND ')}
 ) t
 WHERE v IS NOT NULL
)`;
          }

          const customEdges =
            input.buckets && input.buckets.length >= 2
              ? [...new Set(input.buckets.filter((b) => Number.isFinite(b)))].sort((a, b) => a - b)
              : null;
          const fixedEdges =
            customEdges && customEdges.length > 0
              ? customEdges
              : input.mode === 'frequency'
                ? defaultFrequencyBuckets
                : null;

          let edgeArrCte: string;
          if (fixedEdges) {
            params.push(fixedEdges);
            edgeArrCte = `edge_arr AS (
 SELECT $${params.length}::double precision[] AS arr
)`;
          } else {
            edgeArrCte = `edge_arr AS (
 SELECT
  CASE
   WHEN s.n = 0 THEN ARRAY[]::double precision[]
   WHEN s.max_val <= s.min_val THEN ARRAY[s.min_val, s.min_val + 1]
   ELSE (
    SELECT array_agg(DISTINCT v ORDER BY v)
    FROM (
     SELECT
      CASE
       WHEN i = 0 THEN s.min_val
       ELSE round(((s.min_val + ((s.max_val - s.min_val) / 6.0) * i)::numeric), 2)::double precision
      END AS v
     FROM generate_series(0, 5) AS i
    ) t
   )
  END AS arr
 FROM summary s
)`;
          }

          const res = await query(
            connection,
            `WITH ${samplesCte},
summary AS (
 SELECT
  count(*)::bigint AS n,
  min(val)::double precision AS min_val,
  max(val)::double precision AS max_val,
  avg(val)::double precision AS avg_val,
  percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY val) AS pcts
 FROM samples
),
${edgeArrCte},
bcounts AS (
 SELECT width_bucket(sp.val, ea.arr) AS b, count(*)::bigint AS cnt
 FROM samples sp
 CROSS JOIN edge_arr ea
 WHERE COALESCE(array_length(ea.arr, 1), 0) > 0
 GROUP BY 1
)
SELECT s.*, ea.arr AS edges,
       COALESCE((SELECT jsonb_object_agg(b::text, cnt) FROM bcounts), '{}'::jsonb) AS bucket_map
FROM summary s
CROSS JOIN edge_arr ea`,
            params,
            value,
          );
          const row = res.rows[0];
          const totalSamples = Number(row?.n ?? 0);
          if (totalSamples === 0) {
            return {
              verified: false,
              result: {
                mode: input.mode,
                event_name: input.event_name,
                ...(input.property ? { property: input.property } : {}),
                range: { from: input.from, to: input.to },
                total_samples: 0,
                min: null,
                max: null,
                avg: null,
                p50: null,
                p95: null,
                p99: null,
                buckets: [],
              },
            };
          }
          const edges = Array.isArray(row?.edges) ? row.edges.map((v: unknown) => Number(v)) : [];
          const bucketMap = (row?.bucket_map ?? {}) as Record<string, number>;
          const buckets: AnalyticsDistributionBucket[] = [];
          const underflow = Number(bucketMap['0'] ?? 0);
          if (underflow > 0 && edges.length > 0) {
            buckets.push({
              label: `< ${edges[0]!}`,
              min: round4(Number(row?.min_val)),
              max: edges[0]!,
              count: underflow,
              share: round4(underflow / totalSamples),
            });
          }
          for (let i = 0; i < edges.length; i += 1) {
            const lo = edges[i]!;
            const hi = i + 1 < edges.length ? edges[i + 1]! : null;
            const count = Number(bucketMap[String(i + 1)] ?? 0);
            buckets.push({
              label: hi === null ? `${lo}+` : `[${lo}, ${hi})`,
              min: lo,
              max: hi,
              count,
              share: round4(count / totalSamples),
            });
          }
          const pcts = Array.isArray(row?.pcts) ? row.pcts.map((v: unknown) => Number(v)) : [];
          return {
            verified: false,
            result: {
              mode: input.mode,
              event_name: input.event_name,
              ...(input.property ? { property: input.property } : {}),
              range: { from: input.from, to: input.to },
              total_samples: totalSamples,
              min: round4(Number(row?.min_val)),
              max: round4(Number(row?.max_val)),
              avg: round4(Number(row?.avg_val)),
              p50: pcts[0] !== undefined ? round4(pcts[0]) : null,
              p95: pcts[1] !== undefined ? round4(pcts[1]) : null,
              p99: pcts[2] !== undefined ? round4(pcts[2]) : null,
              buckets,
            },
          };
        },
      );
    },

    async interval(
      input: AnalyticsIntervalQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsIntervalResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      const windowSeconds = Math.min(30 * 86400, Math.max(1, input.window_seconds));
      return transaction<AnalyticsIntervalResponse>(
        operation,
        'telemetry_events',
        async (connection, value) => {
          const scope = setScopeSql(access, allowedKinds);
          await query(connection, scope.sql, scope.params, value);
          const names = [...new Set([input.start_event, input.end_event])];
          const params: unknown[] = [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            names,
          ];
          params.push(input.start_event);
          const startNameIdx = params.length;
          const startBuilt = buildFilterClauses(input.start_filters, params);
          const startCond = [`e.name=$${startNameIdx}`, ...startBuilt.clauses].join(' AND ');

          params.push(input.end_event);
          const endNameIdx = params.length;
          const endBuilt = buildFilterClauses(input.end_filters, params);
          const endCond = [`e.name=$${endNameIdx}`, ...endBuilt.clauses].join(' AND ');

          let needsProfile = startBuilt.needsProfile || endBuilt.needsProfile;
          let joinExpr: string | null = null;
          if (input.join_property) {
            const jField = input.join_property.includes('.')
              ? input.join_property
              : `prop.${input.join_property}`;
            const resolvedJoin = resolveFieldExpr(jField, params);
            joinExpr = resolvedJoin.expr;
            needsProfile ||= resolvedJoin.needsProfile;
          }
          let serviceClause = '';
          if (input.service) {
            params.push(input.service);
            serviceClause = ` AND e.service=$${params.length}`;
          }
          const customEdges =
            input.buckets_ms && input.buckets_ms.length >= 2
              ? [...new Set(input.buckets_ms.filter((b) => Number.isFinite(b) && b >= 0))].sort(
                  (a, b) => a - b,
                )
              : [];
          const edges = customEdges.length > 0 ? customEdges : defaultIntervalBucketsMs;
          params.push(windowSeconds * 1000);
          const windowIdx = params.length;
          params.push(edges);
          const edgesIdx = params.length;

          const profileJoin = needsProfile ? profileJoinSql : '';
          const joinWhere = joinExpr ? ` AND NULLIF(${joinExpr},'') IS NOT NULL` : '';

          const res = await query(
            connection,
            `WITH matched AS (
 SELECT ${actorExprSql} AS actor,
        (${startCond}) AS is_start,
        (${endCond}) AS is_end,
        (EXTRACT(EPOCH FROM e.occurred_at) * 1000)::double precision AS ts_ms,
        e.received_at AS recv_ts,
        e.event_id AS eid${joinExpr ? `, NULLIF(${joinExpr},'') AS join_val` : ''}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > statement_timestamp()
   AND e.name = ANY($6::text[])
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL
   AND ((${startCond}) OR (${endCond}))${joinWhere}${serviceClause}
 LIMIT 200000
),
streams AS (
 SELECT actor,
        array_agg(is_start ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS starts,
        array_agg(is_end ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS ends,
        array_agg(ts_ms ORDER BY ts_ms ASC, recv_ts ASC, eid ASC) AS ts_arr
 FROM matched
 GROUP BY actor${joinExpr ? ', join_val' : ''}
),
dur AS MATERIALIZED (
 SELECT s.actor, d.ms
 FROM streams s
 CROSS JOIN LATERAL telemetry.eval_interval_stream($${windowIdx}::double precision, s.starts, s.ends, s.ts_arr) AS d(ms)
),
summary AS (
 SELECT
  count(*)::bigint AS matched_pairs,
  count(DISTINCT actor)::bigint AS unique_users,
  min(ms)::double precision AS min_ms,
  avg(ms)::double precision AS avg_ms,
  percentile_cont(ARRAY[0.5, 0.75, 0.9, 0.95, 0.99]) WITHIN GROUP (ORDER BY ms) AS pcts,
  max(ms)::double precision AS max_ms
 FROM dur
),
bcounts AS (
 SELECT width_bucket(ms, $${edgesIdx}::double precision[]) AS b, count(*)::bigint AS cnt
 FROM dur
 GROUP BY 1
)
SELECT s.*,
       COALESCE((SELECT jsonb_object_agg(b::text, cnt) FROM bcounts), '{}'::jsonb) AS bucket_map
FROM summary s`,
            params,
            value,
          );
          const row = res.rows[0];
          const matchedPairs = Number(row?.matched_pairs ?? 0);
          if (matchedPairs === 0) {
            return {
              verified: false,
              result: {
                start_event: input.start_event,
                end_event: input.end_event,
                range: { from: input.from, to: input.to },
                matched_pairs: 0,
                unique_users: 0,
                min_ms: null,
                avg_ms: null,
                p50_ms: null,
                p75_ms: null,
                p90_ms: null,
                p95_ms: null,
                p99_ms: null,
                max_ms: null,
                histogram: [],
              },
            };
          }
          const bucketMap = (row?.bucket_map ?? {}) as Record<string, number>;
          const histogram: AnalyticsIntervalBucket[] = [];
          const underflow = Number(bucketMap['0'] ?? 0);
          if (underflow > 0 && edges.length > 0) {
            histogram.push({
              label: `0ms-${edges[0]!}ms`,
              min_ms: 0,
              max_ms: edges[0]!,
              count: underflow,
            });
          }
          for (let i = 0; i < edges.length; i += 1) {
            const lo = edges[i]!;
            const hi = i + 1 < edges.length ? edges[i + 1]! : null;
            histogram.push({
              label: hi === null ? `${lo}ms+` : `${lo}ms-${hi}ms`,
              min_ms: lo,
              max_ms: hi,
              count: Number(bucketMap[String(i + 1)] ?? 0),
            });
          }
          const pcts = Array.isArray(row?.pcts) ? row.pcts.map((v: unknown) => Number(v)) : [];
          return {
            verified: false,
            result: {
              start_event: input.start_event,
              end_event: input.end_event,
              range: { from: input.from, to: input.to },
              matched_pairs: matchedPairs,
              unique_users: Number(row?.unique_users ?? 0),
              min_ms: Number(row?.min_ms),
              avg_ms: round2(Number(row?.avg_ms)),
              p50_ms: pcts[0] !== undefined ? round4(pcts[0]) : null,
              p75_ms: pcts[1] !== undefined ? round4(pcts[1]) : null,
              p90_ms: pcts[2] !== undefined ? round4(pcts[2]) : null,
              p95_ms: pcts[3] !== undefined ? round4(pcts[3]) : null,
              p99_ms: pcts[4] !== undefined ? round4(pcts[4]) : null,
              max_ms: Number(row?.max_ms),
              histogram,
            },
          };
        },
      );
    },
  };

  const sourcemaps: SourceMapStore = {
    async upsert(
      input: SourceMapUploadInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<SourceMapMeta> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `WITH now_ts AS (SELECT clock_timestamp() AS ts)
 INSERT INTO telemetry.source_maps
 (project_id,service,release,build_id,file_path,content_gzip,byte_size,sha256,created_at,retain_until)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,now_ts.ts,now_ts.ts + ($9::integer * interval '24 hours')
 FROM now_ts
 ON CONFLICT (project_id,service,release,build_id,file_path)
 DO UPDATE SET content_gzip=EXCLUDED.content_gzip, byte_size=EXCLUDED.byte_size, sha256=EXCLUDED.sha256, created_at=EXCLUDED.created_at, retain_until=EXCLUDED.retain_until
 RETURNING project_id,service,release,build_id,file_path,byte_size,sha256,created_at,retain_until`,
          [
            access.projectId,
            input.service,
            input.release,
            input.build_id,
            input.file_path,
            Buffer.from(input.content_gzip),
            input.byte_size,
            input.sha256,
            Math.max(1, input.retention_days),
          ],
          value,
        );
        return { verified: false, result: mapSourceMapRow(res.rows[0]!) };
      });
    },

    async list(
      filter: { service?: string; release?: string; build_id?: string; limit: number },
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<SourceMapMeta[]> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const limit = Math.min(200, Math.max(1, filter.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `SELECT project_id,service,release,build_id,file_path,byte_size,sha256,created_at,retain_until
 FROM telemetry.source_maps
 WHERE project_id=$1 AND service=ANY($2::text[]) AND retain_until > clock_timestamp()
   AND ($3::text IS NULL OR service=$3)
   AND ($4::text IS NULL OR release=$4)
   AND ($5::text IS NULL OR build_id=$5)
 ORDER BY created_at DESC LIMIT $6`,
          [
            access.projectId,
            access.allowedServices,
            filter.service ?? null,
            filter.release ?? null,
            filter.build_id ?? null,
            limit,
          ],
          value,
        );
        return { verified: false, result: res.rows.map(mapSourceMapRow) };
      });
    },

    async getMapsForBuild(
      projectId: string,
      service: string,
      release: string,
      buildId: string,
      filePaths: string[],
      operation: OperationOptions,
    ): Promise<Map<string, Uint8Array>> {
      if (runtime.role !== 'query' || !filePaths.length) return new Map();
      return transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.services',$2::text[]::text,true)`,
          [projectId, [service]],
          value,
        );
        const res = await query(
          connection,
          `SELECT file_path, content_gzip FROM telemetry.source_maps
 WHERE project_id=$1 AND service=$2 AND release=$3 AND build_id=$4 AND file_path=ANY($5::text[]) AND retain_until > clock_timestamp()`,
          [projectId, service, release, buildId, filePaths],
          value,
        );
        const out = new Map<string, Uint8Array>();
        for (const row of res.rows) {
          out.set(String(row.file_path), new Uint8Array(row.content_gzip as Buffer));
        }
        return { verified: false, result: out };
      });
    },

    async remove(
      key: { service: string; release: string; build_id: string; file_path: string },
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<boolean> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `DELETE FROM telemetry.source_maps
 WHERE project_id=$1 AND service=$2 AND release=$3 AND build_id=$4 AND file_path=$5`,
          [access.projectId, key.service, key.release, key.build_id, key.file_path],
          value,
        );
        return { verified: false, result: (res.rowCount ?? 0) > 0 };
      });
    },
  };

  const control: ControlStore = {
    async loadSnapshot(operation: OperationOptions): Promise<ControlSnapshot | null> {
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          'SELECT revision, config_json FROM telemetry.control_settings WHERE singleton=true',
          undefined,
          value,
        );
        if (!res.rows.length) return { verified: false, result: null };
        const row = res.rows[0]!;
        return {
          verified: false,
          result: {
            revision: Number(row.revision),
            config: row.config_json as Record<string, unknown>,
          },
        };
      });
    },

    async seedIfEmpty(
      config: Record<string, unknown>,
      actorKeyId: string,
      operation: OperationOptions,
    ): Promise<ControlSnapshot> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          "SELECT set_config('telemetry.admin','true',true)",
          undefined,
          value,
        );
        const existing = await query(
          connection,
          'SELECT revision, config_json FROM telemetry.control_settings WHERE singleton=true FOR UPDATE',
          undefined,
          value,
        );
        if (existing.rows.length) {
          return {
            verified: false,
            result: {
              revision: Number(existing.rows[0]!.revision),
              config: existing.rows[0]!.config_json as Record<string, unknown>,
            },
          };
        }
        const revision = Math.max(1, Number(config.revision ?? 1));
        const normalized = { ...config, revision };
        await query(
          connection,
          `INSERT INTO telemetry.control_settings (singleton, revision, config_json, updated_at)
 VALUES (true, $1, $2::jsonb, clock_timestamp())`,
          [revision, JSON.stringify(normalized)],
          value,
        );
        await query(
          connection,
          `INSERT INTO telemetry.control_audit (id, actor_key_id, action, target, revision, created_at)
 VALUES ($1::uuid, $2, 'seed', 'control_settings', $3, clock_timestamp())`,
          [randomUUID(), actorKeyId, revision],
          value,
        );
        return { verified: false, result: { revision, config: normalized } };
      });
    },

    async saveConfig(
      config: Record<string, unknown>,
      expectedRevision: number,
      actorKeyId: string,
      action: string,
      target: string,
      operation: OperationOptions,
    ): Promise<ControlSnapshot> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          "SELECT set_config('telemetry.admin','true',true)",
          undefined,
          value,
        );
        const nextRev = expectedRevision + 1;
        const nowIso = new Date().toISOString();
        const normalized = {
          ...config,
          revision: nextRev,
          created_at: typeof config.created_at === 'string' ? config.created_at : nowIso,
          not_before: typeof config.not_before === 'string' ? config.not_before : nowIso,
        };
        const saved = await query(
          connection,
          `INSERT INTO telemetry.control_settings (singleton, revision, config_json, updated_at)
 VALUES (true, $1, $2::jsonb, clock_timestamp())
 ON CONFLICT (singleton)
 DO UPDATE SET revision=EXCLUDED.revision, config_json=EXCLUDED.config_json, updated_at=EXCLUDED.updated_at
 WHERE telemetry.control_settings.revision=$3
 RETURNING revision`,
          [nextRev, JSON.stringify(normalized), expectedRevision],
          value,
        );
        if (saved.rowCount !== 1) throw new StoreError('config_conflict');
        await query(
          connection,
          `INSERT INTO telemetry.control_audit (id, actor_key_id, action, target, revision, created_at)
 VALUES ($1::uuid, $2, $3, $4, $5, clock_timestamp())`,
          [randomUUID(), actorKeyId, action, target, nextRev],
          value,
        );
        return { verified: false, result: { revision: nextRev, config: normalized } };
      });
    },
  };

  const profiles: ProfileStore = {
    async mutate(input: ProfileMutationInput, operation: OperationOptions): Promise<UserProfile> {
      if (runtime.role !== 'collector') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        let res: { rows: Record<string, any>[]; rowCount: number | null };
        try {
          res = await query(
            connection,
            `SELECT out_project_id AS project_id, out_environment AS environment, out_user_id AS user_id,
 out_properties AS properties, out_first_seen_at AS first_seen_at,
 out_last_seen_at AS last_seen_at, out_updated_at AS updated_at
 FROM telemetry.mutate_user_profile_tx($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::text[],clock_timestamp(),$9::boolean)`,
            [
              input.projectId,
              input.environment,
              input.userId,
              input.deviceId ?? null,
              input.set ? JSON.stringify(input.set) : null,
              input.setOnce ? JSON.stringify(input.setOnce) : null,
              input.increment ? JSON.stringify(input.increment) : null,
              input.unset && input.unset.length ? input.unset : null,
              runtime.requireHa,
            ],
            value,
          );
        } catch (error) {
          if (error instanceof Error && error.message.includes('profile_limit_exceeded')) {
            throw new StoreError('payload_too_large');
          }
          throw error;
        }
        const row = res.rows[0]!;
        const linksRes = await query(
          connection,
          `SELECT device_id FROM telemetry.identity_links
 WHERE project_id=$1 AND environment=$2 AND user_id=$3
 ORDER BY last_linked_at DESC LIMIT 32`,
          [input.projectId, input.environment, input.userId],
          value,
        );
        return {
          verified: true,
          result: mapUserProfileRow(
            row,
            linksRes.rows.map((l) => String(l.device_id)),
          ),
        };
      });
    },

    async get(
      userId: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<UserProfile | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `SELECT project_id, environment, user_id, properties, first_seen_at, last_seen_at, updated_at
 FROM telemetry.user_profiles
 WHERE project_id=$1 AND environment=$2 AND user_id=$3`,
          [access.projectId, access.environment, userId],
          value,
        );
        const linksRes = await query(
          connection,
          `SELECT device_id FROM telemetry.identity_links
 WHERE project_id=$1 AND environment=$2 AND user_id=$3
 ORDER BY last_linked_at DESC LIMIT 64`,
          [access.projectId, access.environment, userId],
          value,
        );
        if (!res.rows.length) return { verified: false, result: null };
        return {
          verified: false,
          result: mapUserProfileRow(
            res.rows[0]!,
            linksRes.rows.map((l) => String(l.device_id)),
          ),
        };
      });
    },

    async timeline(
      input: UserTimelineQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<UserTimelineResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      const limit = Math.min(500, Math.max(1, input.limit));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);

        const byDeviceRes = await query(
          connection,
          `SELECT user_id FROM telemetry.identity_links
 WHERE project_id=$1 AND environment=$2 AND device_id=$3`,
          [access.projectId, access.environment, input.actorId],
          value,
        );
        const resolvedUserId = byDeviceRes.rows.length
          ? String(byDeviceRes.rows[0]!.user_id)
          : input.actorId;

        const linkedRes = await query(
          connection,
          `SELECT device_id FROM telemetry.identity_links
 WHERE project_id=$1 AND environment=$2 AND user_id=$3
 ORDER BY last_linked_at DESC LIMIT 64`,
          [access.projectId, access.environment, resolvedUserId],
          value,
        );
        const linkedDeviceIds = linkedRes.rows.map((r) => String(r.device_id));
        const deviceFilter = [...new Set([...linkedDeviceIds, input.actorId])];

        const profileRes = await query(
          connection,
          `SELECT project_id, environment, user_id, properties, first_seen_at, last_seen_at, updated_at
 FROM telemetry.user_profiles
 WHERE project_id=$1 AND environment=$2 AND user_id=$3`,
          [access.projectId, access.environment, resolvedUserId],
          value,
        );
        const profile: UserProfile | null = profileRes.rows.length
          ? mapUserProfileRow(profileRes.rows[0]!, linkedDeviceIds)
          : null;

        const dir = input.order === 'asc' ? 'ASC' : 'DESC';
        const eventsRes = await query(
          connection,
          `SELECT project_id,environment,service,source,event_id,occurred_at,kind,name,properties,context,error,fingerprint,truncated,sample_rate,release,build_id,received_at,retain_until,policy_version
 FROM telemetry.telemetry_events
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND received_at >= $4::timestamptz AND received_at < $5::timestamptz
   AND retain_until > clock_timestamp()
   AND ($6::text IS NULL OR service=$6)
   AND ((ctx_user_id IS NOT NULL AND ctx_user_id=$7)
     OR (NULLIF(ctx_user_id,'') IS NULL AND ctx_device_id IS NOT NULL AND ctx_device_id=ANY($8::text[])))
 ORDER BY occurred_at ${dir}, received_at ${dir}
 LIMIT $9`,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.service ?? null,
            resolvedUserId,
            deviceFilter,
            limit,
          ],
          value,
        );

        const events = eventsRes.rows.map(mapStoredEventRow);
        const sessionMap = new Map<string, UserTimelineSession>();
        for (const ev of events) {
          const sid = ev.context?.session_id ?? 'no_session';
          let sess = sessionMap.get(sid);
          if (!sess) {
            sess = {
              session_id: sid,
              started_at: ev.occurred_at,
              ended_at: ev.occurred_at,
              event_count: 0,
              error_count: 0,
              events: [],
            };
            sessionMap.set(sid, sess);
          }
          if (ev.occurred_at < sess.started_at) sess.started_at = ev.occurred_at;
          if (ev.occurred_at > sess.ended_at) sess.ended_at = ev.occurred_at;
          if (ev.kind === 'error') sess.error_count += 1;
          else sess.event_count += 1;
          sess.events.push(ev);
        }
        const sessions = [...sessionMap.values()].sort((a, b) =>
          input.order === 'asc'
            ? a.started_at.localeCompare(b.started_at)
            : b.ended_at.localeCompare(a.ended_at),
        );

        return {
          verified: false,
          result: {
            actor_id: input.actorId,
            ...(profile || linkedDeviceIds.length || byDeviceRes.rows.length
              ? { resolved_user_id: resolvedUserId }
              : {}),
            linked_device_ids: linkedDeviceIds,
            profile,
            sessions,
            events,
            range: { from: input.from, to: input.to },
          },
        };
      });
    },
  };

  const diagnostics: DiagnosticsStore = {
    async recordRejection(
      input: IngestRejectionRecordInput,
      operation: OperationOptions,
    ): Promise<void> {
      if (runtime.role !== 'collector') throw new StoreError('forbidden');
      const days = Math.min(30, Math.max(1, input.retentionDays ?? 7));
      await transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',ARRAY[$3]::text,true)`,
          [input.projectId, input.environment, input.service],
          value,
        );
        await query(
          connection,
          `INSERT INTO telemetry.ingest_rejections
 (id,project_id,environment,service,source,code,reason,event_name,sample,occurred_at,retain_until)
 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,clock_timestamp(),clock_timestamp() + ($10::integer * interval '24 hours'))`,
          [
            randomUUID(),
            input.projectId,
            input.environment,
            input.service,
            input.source,
            input.code,
            input.reason,
            input.eventName ?? null,
            input.sample ? JSON.stringify(input.sample) : null,
            days,
          ],
          value,
        );
        return { verified: false, result: undefined };
      });
    },

    async listRejections(
      filter: { service?: string; code?: string; from?: string; to?: string; limit: number },
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<IngestRejectionsResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const allowedKinds = resolveAllowedKinds(access, ['event', 'error']);
      const limit = Math.min(200, Math.max(1, filter.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, allowedKinds);
        await query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [access.projectId, access.environment, access.allowedServices];
        const where = [
          'project_id=$1',
          'environment=$2',
          'service=ANY($3::text[])',
          'retain_until > clock_timestamp()',
        ];
        if (filter.service) {
          params.push(filter.service);
          where.push(`service=$${params.length}`);
        }
        if (filter.code) {
          params.push(filter.code);
          where.push(`code=$${params.length}`);
        }
        if (filter.from) {
          params.push(filter.from);
          where.push(`occurred_at >= $${params.length}::timestamptz`);
        }
        if (filter.to) {
          params.push(filter.to);
          where.push(`occurred_at < $${params.length}::timestamptz`);
        }
        const whereSql = where.join(' AND ');
        const itemsRes = await query(
          connection,
          `SELECT id,project_id,environment,service,source,code,reason,event_name,sample,occurred_at
 FROM telemetry.ingest_rejections
 WHERE ${whereSql}
 ORDER BY occurred_at DESC
 LIMIT $${params.length + 1}`,
          [...params, limit],
          value,
        );
        const summaryRes = await query(
          connection,
          `SELECT code, reason, event_name, count(*)::bigint AS cnt, max(occurred_at) AS last_seen
 FROM telemetry.ingest_rejections
 WHERE ${whereSql}
 GROUP BY 1, 2, 3
 ORDER BY cnt DESC, last_seen DESC
 LIMIT 50`,
          params,
          value,
        );
        return {
          verified: false,
          result: {
            items: itemsRes.rows.map((r) => ({
              id: String(r.id),
              project_id: String(r.project_id),
              environment: String(r.environment),
              service: String(r.service),
              source: r.source as Source,
              code: String(r.code),
              reason: String(r.reason),
              ...(r.event_name ? { event_name: String(r.event_name) } : {}),
              ...(r.sample ? { sample: r.sample as Record<string, unknown> } : {}),
              occurred_at: new Date(r.occurred_at).toISOString(),
            })),
            summary: summaryRes.rows.map((r) => ({
              code: String(r.code),
              reason: String(r.reason),
              ...(r.event_name ? { event_name: String(r.event_name) } : {}),
              count: Number(r.cnt ?? 0),
              last_seen_at: new Date(r.last_seen).toISOString(),
            })),
          },
        };
      });
    },
  };

  return { issues, alerts, analytics, sourcemaps, control, profiles, diagnostics };
}
