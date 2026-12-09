import { randomUUID } from 'node:crypto';
import type {
  AlertChannel,
  AlertDelivery,
  AlertRule,
  AlertRuleKind,
  AnalyticsBreakdownResponse,
  AnalyticsDistributionResponse,
  AnalyticsFunnelResponse,
  AnalyticsIntervalResponse,
  AnalyticsPathResponse,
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
  computeDistributionStats,
  computeFunnelResults,
  computeIntervalStats,
  computePathAnalysis,
  matchesInMemoryFilters,
  resolveFieldExpr,
  validateReadOnlySelectSql,
  type FunnelRow,
  type IntervalRow,
  type PathRow,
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
const emptyProperties: Properties = Object.freeze({});
const actorExprSql =
  "COALESCE(NULLIF(e.ctx_user_id,''), il.user_id, NULLIF(e.ctx_device_id,''), NULLIF(e.ctx_session_id,''))";
const identityJoinSql =
  "LEFT JOIN telemetry.identity_links il ON il.project_id=e.project_id AND il.environment=e.environment AND NULLIF(e.ctx_user_id,'') IS NULL AND e.ctx_device_id IS NOT NULL AND il.device_id=NULLIF(e.ctx_device_id,'')";
const profileJoinSql =
  "LEFT JOIN telemetry.user_profiles up ON up.project_id=e.project_id AND up.environment=e.environment AND up.user_id=COALESCE(NULLIF(e.ctx_user_id,''), il.user_id)";

function toEpochMs(value: unknown): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

function inspectFilterFieldNeeds(
  filterLists: readonly (readonly { field: string }[] | undefined)[],
) {
  let needsProperties = false;
  let needsContext = false;
  let needsProfile = false;
  let needsErrorCode = false;
  let needsService = false;
  let needsSource = false;
  let needsRelease = false;
  let needsKind = false;
  for (const list of filterLists) {
    if (!list) continue;
    for (const f of list) {
      if (f.field.startsWith('prop.')) needsProperties = true;
      else if (f.field.startsWith('ctx.')) needsContext = true;
      else if (f.field.startsWith('user.')) needsProfile = true;
      else if (f.field === 'error_code') needsErrorCode = true;
      else if (f.field === 'service') needsService = true;
      else if (f.field === 'source') needsSource = true;
      else if (f.field === 'release') needsRelease = true;
      else if (f.field === 'kind') needsKind = true;
    }
  }
  return {
    needsProperties,
    needsContext,
    needsProfile,
    needsErrorCode,
    needsService,
    needsSource,
    needsRelease,
    needsKind,
  };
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
        const recentEvents: StoredEvent[] = recent.rows.map((r) => ({
          project_id: String(r.project_id),
          environment: String(r.environment),
          service: String(r.service),
          source: r.source as Source,
          id: String(r.event_id),
          occurred_at: new Date(r.occurred_at).toISOString(),
          kind: 'error',
          name: String(r.name),
          properties: r.properties,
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
        }));
        return { verified: false, result: { issue, recent_events: recentEvents } };
      });
    },

    async updateIssue(
      fingerprint: string,
      update: IssueUpdateInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<ErrorIssue | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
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
        const res = await query(
          connection,
          'SELECT * FROM telemetry.alert_rules WHERE project_id=$1 AND environment=$2 ORDER BY created_at DESC',
          [access.projectId, access.environment],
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
        const res = await query(
          connection,
          'SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3',
          [ruleId, access.projectId, access.environment],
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
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const id = randomUUID();
        const res = await query(
          connection,
          `INSERT INTO telemetry.alert_rules
 (id,project_id,environment,name,enabled,kind,service,event_name,threshold_value,window_seconds,cooldown_seconds,channels,created_at,updated_at)
 VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,clock_timestamp(),clock_timestamp())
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
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const existing = await query(
          connection,
          'SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3',
          [ruleId, access.projectId, access.environment],
          value,
        );
        if (!existing.rows.length) return { verified: false, result: null };
        const current = mapAlertRuleRow(existing.rows[0]!);
        const res = await query(
          connection,
          `UPDATE telemetry.alert_rules
 SET name=$1, enabled=$2, service=$3, event_name=$4, threshold_value=$5, window_seconds=$6, cooldown_seconds=$7, channels=$8::jsonb, updated_at=clock_timestamp()
 WHERE id=$9::uuid AND project_id=$10 AND environment=$11
 RETURNING *`,
          [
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
            ruleId,
            access.projectId,
            access.environment,
          ],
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
        const res = await query(
          connection,
          'DELETE FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3',
          [ruleId, access.projectId, access.environment],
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
        const params: unknown[] = [access.projectId, access.environment];
        let extra = '';
        if (filter.rule_id) {
          params.push(filter.rule_id);
          extra = ` AND rule_id=$${params.length}::uuid`;
        }
        params.push(limit);
        const res = await query(
          connection,
          `SELECT * FROM telemetry.alert_deliveries WHERE project_id=$1 AND environment=$2${extra} ORDER BY created_at DESC LIMIT $${params.length}`,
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
        const ruleRes = await query(
          connection,
          'SELECT * FROM telemetry.alert_rules WHERE id=$1::uuid AND project_id=$2 AND environment=$3',
          [ruleId, access.projectId, access.environment],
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
        await query(connection, "SELECT pg_notify('telemetry_alert_outbox', '')", undefined, value);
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

    async claimOutbox(limit: number, operation: OperationOptions): Promise<AlertOutboxItem[]> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      const cap = Math.min(100, Math.max(1, limit));
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          `WITH claimed AS (
 SELECT id FROM telemetry.alert_outbox
 WHERE processed_at IS NULL
 ORDER BY created_at ASC
 LIMIT $1
 FOR UPDATE SKIP LOCKED
)
UPDATE telemetry.alert_outbox o SET processed_at = clock_timestamp()
FROM claimed c WHERE o.id = c.id
RETURNING o.*`,
          [cap],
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
            ...(row.fingerprint ? { fingerprint: String(row.fingerprint) } : {}),
            ...(row.rule_id ? { rule_id: String(row.rule_id) } : {}),
            payload: (row.payload ?? {}) as Record<string, unknown>,
            created_at: new Date(row.created_at).toISOString(),
          })),
        };
      });
    },

    async completeOutbox(ids: string[], operation: OperationOptions): Promise<void> {
      if (runtime.role !== 'worker' || !ids.length) return;
      await transaction(operation, null, async (connection, value) => {
        await query(
          connection,
          'UPDATE telemetry.alert_outbox SET processed_at=COALESCE(processed_at,clock_timestamp()) WHERE id=ANY($1::uuid[])',
          [ids],
          value,
        );
        return { verified: false, result: undefined };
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
        if (rule.kind === 'error_threshold') {
          const res = await query(
            connection,
            `SELECT COALESCE(sum(event_count),0)::bigint AS errors
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND kind='error'
   AND bucket_hour >= date_trunc('hour', clock_timestamp() - make_interval(secs => $3))
   AND ($4::text IS NULL OR service=$4)
   AND ($5::text IS NULL OR name=$5)`,
            [
              rule.project_id,
              rule.environment,
              rule.window_seconds,
              rule.service ?? null,
              rule.event_name ?? null,
            ],
            value,
          );
          const observed = Number(res.rows[0]?.errors ?? 0);
          return {
            verified: false,
            result: {
              rule,
              observed_value: observed,
              breached: observed >= threshold && threshold > 0,
            },
          };
        }
        if (rule.kind === 'event_threshold') {
          const res = await query(
            connection,
            `SELECT COALESCE(sum(event_count),0)::bigint AS events
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND kind='event'
   AND bucket_hour >= date_trunc('hour', clock_timestamp() - make_interval(secs => $3))
   AND ($4::text IS NULL OR service=$4)
   AND ($5::text IS NULL OR name=$5)`,
            [
              rule.project_id,
              rule.environment,
              rule.window_seconds,
              rule.service ?? null,
              rule.event_name ?? null,
            ],
            value,
          );
          const observed = Number(res.rows[0]?.events ?? 0);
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
            `SELECT
  COALESCE(sum(event_count) FILTER (
    WHERE bucket_hour >= date_trunc('hour', clock_timestamp()) - make_interval(hours => $3 - 1)
  ), 0)::bigint AS curr_cnt,
  COALESCE(sum(event_count) FILTER (
    WHERE bucket_hour >= date_trunc('hour', clock_timestamp()) - make_interval(hours => ($3 * 2) - 1)
      AND bucket_hour < date_trunc('hour', clock_timestamp()) - make_interval(hours => $3 - 1)
  ), 0)::bigint AS prev_cnt
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND kind='event'
   AND bucket_hour >= date_trunc('hour', clock_timestamp()) - make_interval(hours => ($3 * 2) - 1)
   AND ($4::text IS NULL OR service=$4)
   AND ($5::text IS NULL OR name=$5)`,
            [
              rule.project_id,
              rule.environment,
              hours,
              rule.service ?? null,
              rule.event_name ?? null,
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
          `SELECT
  COALESCE(sum(hist_buckets[1]),0)::bigint AS b1, COALESCE(sum(hist_buckets[2]),0)::bigint AS b2,
  COALESCE(sum(hist_buckets[3]),0)::bigint AS b3, COALESCE(sum(hist_buckets[4]),0)::bigint AS b4,
  COALESCE(sum(hist_buckets[5]),0)::bigint AS b5, COALESCE(sum(hist_buckets[6]),0)::bigint AS b6,
  COALESCE(sum(hist_buckets[7]),0)::bigint AS b7, COALESCE(sum(hist_buckets[8]),0)::bigint AS b8,
  COALESCE(sum(hist_buckets[9]),0)::bigint AS b9, COALESCE(sum(hist_buckets[10]),0)::bigint AS b10,
  COALESCE(sum(hist_buckets[11]),0)::bigint AS b11, COALESCE(sum(hist_buckets[12]),0)::bigint AS b12,
  COALESCE(max(duration_max_ns),0)::numeric AS max_ns
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$1 AND environment=$2
   AND bucket_hour >= date_trunc('hour', clock_timestamp() - make_interval(secs => $3))
   AND ($4::text IS NULL OR service=$4)`,
          [rule.project_id, rule.environment, rule.window_seconds, rule.service ?? null],
          value,
        );
        const row = res.rows[0] ?? {};
        const buckets = [
          Number(row.b1 ?? 0),
          Number(row.b2 ?? 0),
          Number(row.b3 ?? 0),
          Number(row.b4 ?? 0),
          Number(row.b5 ?? 0),
          Number(row.b6 ?? 0),
          Number(row.b7 ?? 0),
          Number(row.b8 ?? 0),
          Number(row.b9 ?? 0),
          Number(row.b10 ?? 0),
          Number(row.b11 ?? 0),
          Number(row.b12 ?? 0),
        ];
        const p95 = estimateQuantileMs(buckets, 0.95, Number(row.max_ns ?? 0) / 1e6) ?? 0;
        return {
          verified: false,
          result: { rule, observed_value: p95, breached: p95 >= threshold && threshold > 0 },
        };
      });
    },

    async isInCooldown(
      ruleId: string,
      dedupeKey: string,
      operation: OperationOptions,
    ): Promise<boolean> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const res = await query(
          connection,
          `SELECT 1 FROM telemetry.alert_deliveries
 WHERE rule_id=$1::uuid AND dedupe_key=$2 AND status='sent' AND cooldown_until > clock_timestamp()
 LIMIT 1`,
          [ruleId, dedupeKey],
          value,
        );
        return { verified: false, result: res.rows.length > 0 };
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
          `INSERT INTO telemetry.alert_deliveries
 (id,rule_id,project_id,environment,dedupe_key,channel_type,status,attempts,last_http_status,last_error,payload,cooldown_until,created_at,sent_at,retain_until)
 VALUES (
  $1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,
  clock_timestamp() + make_interval(secs => $12),
  clock_timestamp(),
  CASE WHEN $7='sent' THEN clock_timestamp() ELSE NULL END,
  clock_timestamp() + make_interval(days => $13)
 )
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
          ],
          value,
        );
        return { verified: false, result: mapDeliveryRow(res.rows[0]!) };
      });
    },

    async withLeaderLock<T>(
      lockName: string,
      work: () => Promise<T>,
      operation: OperationOptions,
    ): Promise<{ acquired: boolean; result?: T }> {
      if (runtime.role !== 'worker') throw new StoreError('forbidden');
      const acquired = await transaction(operation, null, async (connection, value) => {
        const lock = await query(
          connection,
          'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok',
          [lockName],
          value,
        );
        return { verified: false, result: Boolean(lock.rows[0]?.ok) };
      });
      if (!acquired) return { acquired: false };
      return { acquired: true, result: await work() };
    },
  };

  const analytics: AnalyticsStore = {
    async timeseries(
      input: AnalyticsTimeseriesQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsTimeseriesResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error', 'span']);
        await query(connection, scope.sql, scope.params, value);
        const trunc = input.granularity === 'day' ? 'day' : 'hour';
        const eventRes = await query(
          connection,
          `SELECT date_trunc($1, bucket_hour) AS bucket,
  COALESCE(sum(event_count) FILTER (WHERE kind='event'),0)::bigint AS events,
  COALESCE(sum(event_count) FILTER (WHERE kind='error'),0)::bigint AS errors
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$2 AND environment=$3 AND service=ANY($4::text[])
   AND bucket_hour >= date_trunc('hour', $5::timestamptz) AND bucket_hour < $6::timestamptz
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
          ],
          value,
        );
        const traceRes = await query(
          connection,
          `SELECT date_trunc($1, bucket_hour) AS bucket,
  COALESCE(sum(span_count),0)::bigint AS spans,
  COALESCE(sum(error_count),0)::bigint AS span_errors,
  COALESCE(sum(hist_buckets[1]),0)::bigint AS b1, COALESCE(sum(hist_buckets[2]),0)::bigint AS b2,
  COALESCE(sum(hist_buckets[3]),0)::bigint AS b3, COALESCE(sum(hist_buckets[4]),0)::bigint AS b4,
  COALESCE(sum(hist_buckets[5]),0)::bigint AS b5, COALESCE(sum(hist_buckets[6]),0)::bigint AS b6,
  COALESCE(sum(hist_buckets[7]),0)::bigint AS b7, COALESCE(sum(hist_buckets[8]),0)::bigint AS b8,
  COALESCE(sum(hist_buckets[9]),0)::bigint AS b9, COALESCE(sum(hist_buckets[10]),0)::bigint AS b10,
  COALESCE(sum(hist_buckets[11]),0)::bigint AS b11, COALESCE(sum(hist_buckets[12]),0)::bigint AS b12,
  COALESCE(max(duration_max_ns),0)::numeric AS max_ns
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$2 AND environment=$3 AND service=ANY($4::text[])
   AND bucket_hour >= date_trunc('hour', $5::timestamptz) AND bucket_hour < $6::timestamptz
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
        );
        const uvRes =
          input.granularity === 'hour'
            ? await query(
                connection,
                `SELECT bucket_hour AS bucket, count(DISTINCT user_hash)::bigint AS uv
 FROM telemetry.hourly_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND bucket_hour >= date_trunc('hour', $4::timestamptz) AND bucket_hour < $5::timestamptz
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
   AND day >= ($4::timestamptz AT TIME ZONE 'UTC')::date AND day <= ($5::timestamptz AT TIME ZONE 'UTC')::date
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
          const buckets = [
            Number(r.b1 ?? 0),
            Number(r.b2 ?? 0),
            Number(r.b3 ?? 0),
            Number(r.b4 ?? 0),
            Number(r.b5 ?? 0),
            Number(r.b6 ?? 0),
            Number(r.b7 ?? 0),
            Number(r.b8 ?? 0),
            Number(r.b9 ?? 0),
            Number(r.b10 ?? 0),
            Number(r.b11 ?? 0),
            Number(r.b12 ?? 0),
          ];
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
      const limit = Math.min(100, Math.max(1, input.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error', 'span']);
        await query(connection, scope.sql, scope.params, value);
        if (input.kind === 'spans') {
          const res = await query(
            connection,
            `SELECT name AS key, service, sum(span_count)::bigint AS cnt, sum(error_count)::bigint AS err_cnt,
  COALESCE(sum(hist_buckets[1]),0)::bigint AS b1, COALESCE(sum(hist_buckets[2]),0)::bigint AS b2,
  COALESCE(sum(hist_buckets[3]),0)::bigint AS b3, COALESCE(sum(hist_buckets[4]),0)::bigint AS b4,
  COALESCE(sum(hist_buckets[5]),0)::bigint AS b5, COALESCE(sum(hist_buckets[6]),0)::bigint AS b6,
  COALESCE(sum(hist_buckets[7]),0)::bigint AS b7, COALESCE(sum(hist_buckets[8]),0)::bigint AS b8,
  COALESCE(sum(hist_buckets[9]),0)::bigint AS b9, COALESCE(sum(hist_buckets[10]),0)::bigint AS b10,
  COALESCE(sum(hist_buckets[11]),0)::bigint AS b11, COALESCE(sum(hist_buckets[12]),0)::bigint AS b12,
  COALESCE(max(duration_max_ns),0)::numeric AS max_ns
 FROM telemetry.trace_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND bucket_hour >= date_trunc('hour', $4::timestamptz) AND bucket_hour < $5::timestamptz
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
            result: res.rows.map((r) => {
              const buckets = [
                Number(r.b1 ?? 0),
                Number(r.b2 ?? 0),
                Number(r.b3 ?? 0),
                Number(r.b4 ?? 0),
                Number(r.b5 ?? 0),
                Number(r.b6 ?? 0),
                Number(r.b7 ?? 0),
                Number(r.b8 ?? 0),
                Number(r.b9 ?? 0),
                Number(r.b10 ?? 0),
                Number(r.b11 ?? 0),
                Number(r.b12 ?? 0),
              ];
              return {
                key: String(r.key),
                service: String(r.service),
                count: Number(r.cnt ?? 0),
                error_count: Number(r.err_cnt ?? 0),
                p95_ms: estimateQuantileMs(buckets, 0.95, Number(r.max_ns ?? 0) / 1e6),
              };
            }),
          };
        }
        const targetKind = input.kind === 'errors' ? 'error' : 'event';
        const res = await query(
          connection,
          `SELECT name AS key, service, sum(event_count)::bigint AS cnt
 FROM telemetry.event_rollups_hourly
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND kind=$4
   AND bucket_hour >= date_trunc('hour', $5::timestamptz) AND bucket_hour < $6::timestamptz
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
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
        const stepNeeds = inspectFilterFieldNeeds(input.steps.map((s) => s.filters));
        let needsProfile = globalFilters.needsProfile || stepNeeds.needsProfile;
        const needsService = stepNeeds.needsService || input.steps.some((s) => Boolean(s.service));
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
        const profileJoin = needsProfile ? profileJoinSql : '';
        const extraWhere = globalFilters.clauses.length
          ? ` AND ${globalFilters.clauses.join(' AND ')}`
          : '';
        const selectParts = [`${actorExprSql} AS actor`, 'e.name', 'e.occurred_at'];
        if (needsService) selectParts.push('e.service');
        if (stepNeeds.needsSource) selectParts.push('e.source');
        if (stepNeeds.needsRelease) selectParts.push('e.release');
        if (stepNeeds.needsKind) selectParts.push('e.kind');
        if (stepNeeds.needsProperties) selectParts.push('e.properties');
        if (stepNeeds.needsContext) selectParts.push('e.context');
        if (stepNeeds.needsErrorCode) selectParts.push("e.error->>'code' AS error_code");
        if (stepNeeds.needsProfile) selectParts.push('up.properties AS user_properties');
        if (joinExpr) selectParts.push(`${joinExpr} AS join_val`);
        if (groupExpr) selectParts.push(`${groupExpr} AS group_val`);
        const res = await query(
          connection,
          `SELECT ${selectParts.join(', ')}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > clock_timestamp()
   AND e.name = ANY($6::text[])
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL${extraWhere}
 ORDER BY actor, e.occurred_at ASC, e.received_at ASC
 LIMIT 200000`,
          params,
          value,
        );
        const rows: FunnelRow[] = [];
        for (let i = 0; i < res.rows.length; i += 1) {
          const row = res.rows[i]!;
          rows.push({
            actor: String(row.actor),
            name: String(row.name),
            service: needsService ? String(row.service) : '',
            source: stepNeeds.needsSource ? String(row.source) : '',
            release: stepNeeds.needsRelease ? String(row.release) : '',
            kind: stepNeeds.needsKind ? String(row.kind) : '',
            ts: toEpochMs(row.occurred_at),
            properties: stepNeeds.needsProperties
              ? ((row.properties ?? emptyProperties) as Properties)
              : emptyProperties,
            context: stepNeeds.needsContext
              ? ((row.context ?? null) as Record<string, unknown> | null)
              : null,
            userProperties: stepNeeds.needsProfile
              ? ((row.user_properties ?? null) as Properties | null)
              : null,
            ...(stepNeeds.needsErrorCode && row.error_code
              ? { errorCode: String(row.error_code) }
              : {}),
            ...(joinExpr && row.join_val !== null && row.join_val !== undefined
              ? { joinValue: String(row.join_val) }
              : {}),
            ...(groupExpr && row.group_val !== null && row.group_val !== undefined
              ? { groupValue: String(row.group_val) }
              : {}),
          });
        }
        const computed = computeFunnelResults(
          rows,
          input.steps,
          input.window_seconds,
          Boolean(input.join_property),
          Boolean(input.group_by),
        );
        return {
          verified: false,
          result: {
            range: { from: input.from, to: input.to },
            window_seconds: input.window_seconds,
            steps: computed.steps,
            ...(computed.groups ? { groups: computed.groups } : {}),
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
      const periods = Math.min(30, Math.max(1, input.periods));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `WITH cohort AS (
 SELECT DISTINCT day AS cohort_day, user_hash
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND event_name=$4
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= ($6::timestamptz AT TIME ZONE 'UTC')::date
   AND ($7::text IS NULL OR service=$7)
),
returns AS (
 SELECT DISTINCT day AS return_day, user_hash
 FROM telemetry.daily_active_users
 WHERE project_id=$1 AND environment=$2 AND service=ANY($3::text[])
   AND event_name=$8
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= (($6::timestamptz AT TIME ZONE 'UTC')::date + $9::integer)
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
   AND event_name=$4
   AND day >= ($5::timestamptz AT TIME ZONE 'UTC')::date
   AND day <= ($6::timestamptz AT TIME ZONE 'UTC')::date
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
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, input.kind ? [input.kind] : ['event', 'error']);
        await query(connection, scope.sql, scope.params, value);
        const res = await query(
          connection,
          `SELECT COALESCE(${dimExpr}, 'unknown') AS dim_value,
  count(*) FILTER (WHERE e.kind='event')::bigint AS event_count,
  count(*) FILTER (WHERE e.kind='error')::bigint AS error_count,
  count(DISTINCT ${actorExprSql})::bigint AS unique_users
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > clock_timestamp()
   AND ($6::text IS NULL OR e.service=$6)
   AND ($7::text IS NULL OR e.source=$7)
   AND ($8::text IS NULL OR e.kind=$8)
   AND ($9::text IS NULL OR e.name=$9)
 GROUP BY 1
 ORDER BY (count(*)) DESC, 1 ASC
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
      const groupBy = input.group_by ?? [];
      if (groupBy.length > 3) throw new StoreError('invalid_request');
      const limit = Math.min(200, Math.max(1, input.limit));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, input.kind ? [input.kind] : ['event', 'error']);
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
          'e.retain_until > clock_timestamp()',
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

        const selectCols: string[] = [];
        const groupCols: string[] = [];
        let colPos = 0;

        if (input.granularity) {
          const unit = input.granularity === 'day' ? 'day' : 'hour';
          selectCols.push(
            `date_trunc('${unit}', e.received_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket`,
          );
          colPos += 1;
          groupCols.push(String(colPos));
        }

        const groupAliases: { alias: string; field: string }[] = [];
        for (let i = 0; i < groupBy.length; i += 1) {
          const field = groupBy[i]!;
          const resolved = resolveFieldExpr(field, params);
          needsProfile ||= resolved.needsProfile;
          const alias = `g_${i}`;
          selectCols.push(`COALESCE(NULLIF(${resolved.expr},''), 'unknown') AS ${alias}`);
          colPos += 1;
          groupCols.push(String(colPos));
          groupAliases.push({ alias, field });
        }

        const actorExpr = actorExprSql;

        let metricSql = 'count(*)::double precision';
        if (input.metric === 'unique_users') {
          metricSql = `count(DISTINCT ${actorExpr})::double precision`;
        } else if (input.metric === 'avg_per_user') {
          metricSql = `CASE WHEN count(DISTINCT ${actorExpr}) > 0 THEN count(*)::double precision / count(DISTINCT ${actorExpr})::double precision ELSE 0 END`;
        } else if (input.metric === 'distinct_count') {
          if (!input.metric_property) throw new StoreError('invalid_request');
          const mp = input.metric_property.includes('.')
            ? input.metric_property
            : `prop.${input.metric_property}`;
          const resolved = resolveFieldExpr(mp, params);
          needsProfile ||= resolved.needsProfile;
          metricSql = `count(DISTINCT NULLIF(${resolved.expr},''))::double precision`;
        } else if (
          input.metric === 'sum' ||
          input.metric === 'avg' ||
          input.metric === 'min' ||
          input.metric === 'max' ||
          input.metric === 'p50' ||
          input.metric === 'p95' ||
          input.metric === 'p99'
        ) {
          if (!input.metric_property) throw new StoreError('invalid_request');
          const mp = input.metric_property.includes('.')
            ? input.metric_property
            : `prop.${input.metric_property}`;
          const resolved = resolveFieldExpr(mp, params);
          needsProfile ||= resolved.needsProfile;
          const numExpr = `CASE WHEN ${resolved.expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${resolved.expr})::double precision ELSE NULL END`;
          if (input.metric === 'sum') metricSql = `COALESCE(sum(${numExpr}), 0)::double precision`;
          else if (input.metric === 'avg') metricSql = `avg(${numExpr})::double precision`;
          else if (input.metric === 'min') metricSql = `min(${numExpr})::double precision`;
          else if (input.metric === 'max') metricSql = `max(${numExpr})::double precision`;
          else {
            const q = input.metric === 'p50' ? '0.5' : input.metric === 'p95' ? '0.95' : '0.99';
            metricSql = `percentile_cont(${q}) WITHIN GROUP (ORDER BY ${numExpr})::double precision`;
          }
        }

        selectCols.push(
          `${metricSql} AS metric_value`,
          'count(*)::bigint AS event_count',
          `count(DISTINCT ${actorExpr})::bigint AS unique_users`,
        );

        const profileJoin = needsProfile ? profileJoinSql : '';
        const groupClause = groupCols.length ? `GROUP BY ${groupCols.join(', ')}` : '';
        const orderClause = input.granularity
          ? 'ORDER BY 1 ASC, metric_value DESC NULLS LAST'
          : 'ORDER BY metric_value DESC NULLS LAST, event_count DESC';
        params.push(limit);
        const res = await query(
          connection,
          `SELECT ${selectCols.join(', ')}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
 ${groupClause}
 ${orderClause}
 LIMIT $${params.length}`,
          params,
          value,
        );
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
      const allowErrors = input.allowErrors ?? true;
      const cleanSql = validateReadOnlySelectSql(input.sql, input.allowTraces, allowErrors);
      const limit = Math.min(5000, Math.max(1, input.limit));
      const kinds = [
        'event',
        ...(allowErrors ? ['error'] : []),
        ...(input.allowTraces ? ['span'] : []),
      ];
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
      const maxSteps = Math.min(8, Math.max(2, input.max_steps));
      const sessionGapSeconds = Math.min(86400, Math.max(60, input.session_gap_seconds));
      const limit = Math.min(100, Math.max(1, input.limit));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
          'e.retain_until > clock_timestamp()',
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
        const routeSelect =
          input.mode === 'route' ? ", NULLIF(e.context->>'route','') AS route" : '';
        const res = await query(
          connection,
          `SELECT ${actorExprSql} AS actor, e.name${routeSelect}, e.occurred_at
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
 ORDER BY actor, e.occurred_at ASC, e.received_at ASC
 LIMIT 200000`,
          params,
          value,
        );
        const rows: PathRow[] = [];
        for (let i = 0; i < res.rows.length; i += 1) {
          const r = res.rows[i]!;
          rows.push({
            actor: String(r.actor),
            name: String(r.name),
            ...(input.mode === 'route' && r.route ? { route: String(r.route) } : {}),
            ts: toEpochMs(r.occurred_at),
          });
        }
        const computed = computePathAnalysis(rows, {
          direction: input.direction,
          mode: input.mode,
          anchorEvent: input.anchor_event,
          anchorRoute: input.anchor_route,
          maxSteps,
          sessionGapSeconds,
          limit,
        });
        return {
          verified: false,
          result: {
            direction: input.direction,
            mode: input.mode,
            anchor_event: input.anchor_event,
            range: { from: input.from, to: input.to },
            total_actors: computed.totalActors,
            edges: computed.edges,
            top_paths: computed.topPaths,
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
      const groupExprMap: Record<NonNullable<AnalyticsSessionsQuery['group_by']>, string> = {
        platform: "NULLIF(e.context->>'platform','')",
        device_type: "NULLIF(e.context->>'device_type','')",
        os: "NULLIF(e.context->>'os','')",
        browser: "NULLIF(e.context->>'browser','')",
        utm_source: "NULLIF(e.context->>'utm_source','')",
        release: "NULLIF(e.release,'')",
        country: "NULLIF(e.ctx_country,'')",
        region: "NULLIF(e.context->>'region','')",
      };
      const dimExpr = input.group_by ? groupExprMap[input.group_by] : undefined;
      if (input.group_by && !dimExpr) throw new StoreError('invalid_request');
      return transaction<AnalyticsSessionsResponse>(
        operation,
        'telemetry_events',
        async (connection, value) => {
          const scope = setScopeSql(access, ['event', 'error']);
          await query(connection, scope.sql, scope.params, value);
          const dimSelect = dimExpr
            ? `, COALESCE((array_agg(${dimExpr} ORDER BY e.occurred_at ASC) FILTER (WHERE ${dimExpr} IS NOT NULL))[1], 'unknown') AS dim_val`
            : '';
          const cteSql = `WITH sess AS ${input.group_by ? 'MATERIALIZED ' : ''}(
 SELECT
  ${actorExprSql} AS actor,
  NULLIF(e.ctx_session_id,'') AS session_id,
  count(*)::bigint AS events,
  (count(*) FILTER (WHERE e.name IN ('$pageview','page_view')))::bigint AS page_views,
  bool_or(e.kind = 'error') AS has_error,
  (count(*) FILTER (WHERE e.kind = 'event' AND e.name <> 'page_leave') <= 1) AS is_bounce,
  GREATEST(
   GREATEST(0, EXTRACT(EPOCH FROM (max(e.occurred_at) - min(e.occurred_at))) * 1000),
   COALESCE(sum(CASE WHEN e.name = 'page_leave' AND (e.properties->>'duration_ms') ~ '^[0-9]+(\\.[0-9]+)?$' THEN (e.properties->>'duration_ms')::double precision ELSE 0 END), 0)
  )::double precision AS duration_ms${dimSelect}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > clock_timestamp()
   AND e.ctx_session_id IS NOT NULL
   AND e.ctx_session_id <> ''
   AND ($6::text IS NULL OR e.service=$6)
   AND ($7::text IS NULL OR e.source=$7)
 GROUP BY 1, 2
)`;
          const baseParams = [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.service ?? null,
            input.source ?? null,
          ];
          if (!input.group_by) {
            const summaryRes = await query(
              connection,
              `${cteSql}
 SELECT
  count(*)::bigint AS total_sessions,
  count(DISTINCT actor)::bigint AS unique_users,
  COALESCE(avg(duration_ms), 0)::double precision AS avg_duration_ms,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p50_duration_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p95_duration_ms,
  COALESCE(avg(events), 0)::double precision AS avg_events,
  COALESCE(avg(page_views), 0)::double precision AS avg_page_views,
  COALESCE(avg(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END), 0)::double precision AS bounce_rate,
  COALESCE(avg(CASE WHEN has_error THEN 1.0 ELSE 0.0 END), 0)::double precision AS error_session_rate
 FROM sess`,
              baseParams,
              value,
            );
            return {
              verified: false,
              result: {
                range: { from: input.from, to: input.to },
                summary: mapSessionSummaryRow(summaryRes.rows[0]),
              },
            };
          }
          const combinedRes = await query(
            connection,
            `${cteSql},
overall AS (
 SELECT
  true AS is_summary,
  NULL::text AS dim_val,
  count(*)::bigint AS total_sessions,
  count(DISTINCT actor)::bigint AS unique_users,
  COALESCE(avg(duration_ms), 0)::double precision AS avg_duration_ms,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p50_duration_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p95_duration_ms,
  COALESCE(avg(events), 0)::double precision AS avg_events,
  COALESCE(avg(page_views), 0)::double precision AS avg_page_views,
  COALESCE(avg(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END), 0)::double precision AS bounce_rate,
  COALESCE(avg(CASE WHEN has_error THEN 1.0 ELSE 0.0 END), 0)::double precision AS error_session_rate
 FROM sess
),
grouped AS (
 SELECT
  false AS is_summary,
  dim_val,
  count(*)::bigint AS total_sessions,
  count(DISTINCT actor)::bigint AS unique_users,
  COALESCE(avg(duration_ms), 0)::double precision AS avg_duration_ms,
  percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p50_duration_ms,
  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::double precision AS p95_duration_ms,
  COALESCE(avg(events), 0)::double precision AS avg_events,
  COALESCE(avg(page_views), 0)::double precision AS avg_page_views,
  COALESCE(avg(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END), 0)::double precision AS bounce_rate,
  COALESCE(avg(CASE WHEN has_error THEN 1.0 ELSE 0.0 END), 0)::double precision AS error_session_rate
 FROM sess
 GROUP BY dim_val
 ORDER BY total_sessions DESC, dim_val ASC
 LIMIT $8
)
SELECT * FROM overall
UNION ALL
SELECT * FROM grouped`,
            [...baseParams, limit],
            value,
          );
          const summaryRow = combinedRes.rows.find((r) => Boolean(r.is_summary));
          const groups: AnalyticsSessionGroup[] = combinedRes.rows
            .filter((r) => !r.is_summary)
            .map((r) => ({
              value: String(r.dim_val ?? 'unknown'),
              ...mapSessionSummaryRow(r),
            }));
          return {
            verified: false,
            result: {
              range: { from: input.from, to: input.to },
              summary: mapSessionSummaryRow(summaryRow),
              groups,
            },
          };
        },
      );
    },

    async distribution(
      input: AnalyticsDistributionQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsDistributionResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      if (input.mode === 'property' && !input.property) throw new StoreError('invalid_request');
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, input.kind ? [input.kind] : ['event', 'error']);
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
          'e.retain_until > clock_timestamp()',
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
        let values: number[];
        if (input.mode === 'frequency') {
          const profileJoin = needsProfile ? profileJoinSql : '';
          const res = await query(
            connection,
            `SELECT count(*)::double precision AS val
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL
 GROUP BY ${actorExprSql}
 LIMIT 200000`,
            params,
            value,
          );
          values = res.rows.map((r) => Number(r.val)).filter((v) => Number.isFinite(v));
        } else {
          const propField = input.property!.includes('.')
            ? input.property!
            : `prop.${input.property!}`;
          const resolvedProp = resolveFieldExpr(propField, params);
          needsProfile ||= resolvedProp.needsProfile;
          const profileJoin = needsProfile ? profileJoinSql : '';
          const res = await query(
            connection,
            `SELECT (${resolvedProp.expr})::double precision AS val
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE ${whereParts.join(' AND ')}
   AND ${resolvedProp.expr} ~ '^-?[0-9]+(\\.[0-9]+)?$'
 LIMIT 200000`,
            params,
            value,
          );
          values = res.rows.map((r) => Number(r.val)).filter((v) => Number.isFinite(v));
        }
        const stats = computeDistributionStats(values, input.mode, input.buckets);
        return {
          verified: false,
          result: {
            mode: input.mode,
            event_name: input.event_name,
            ...(input.property ? { property: input.property } : {}),
            range: { from: input.from, to: input.to },
            total_samples: stats.totalSamples,
            min: stats.min,
            max: stats.max,
            avg: stats.avg,
            p50: stats.p50,
            p95: stats.p95,
            p99: stats.p99,
            buckets: stats.buckets,
          },
        };
      });
    },

    async interval(
      input: AnalyticsIntervalQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<AnalyticsIntervalResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const windowSeconds = Math.min(30 * 86400, Math.max(1, input.window_seconds));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
        const filterNeeds = inspectFilterFieldNeeds([input.start_filters, input.end_filters]);
        const hasFilters = Boolean(input.start_filters?.length || input.end_filters?.length);
        let needsProfile = filterNeeds.needsProfile;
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
        const profileJoin = needsProfile ? profileJoinSql : '';
        const selectParts = [`${actorExprSql} AS actor`, 'e.name', 'e.occurred_at'];
        if (filterNeeds.needsService) selectParts.push('e.service');
        if (filterNeeds.needsSource) selectParts.push('e.source');
        if (filterNeeds.needsRelease) selectParts.push('e.release');
        if (filterNeeds.needsKind) selectParts.push('e.kind');
        if (filterNeeds.needsProperties) selectParts.push('e.properties');
        if (filterNeeds.needsContext) selectParts.push('e.context');
        if (filterNeeds.needsErrorCode) selectParts.push("e.error->>'code' AS error_code");
        if (filterNeeds.needsProfile) selectParts.push('up.properties AS user_properties');
        if (joinExpr) selectParts.push(`${joinExpr} AS join_val`);
        const res = await query(
          connection,
          `SELECT ${selectParts.join(', ')}
 FROM telemetry.telemetry_events e
 ${identityJoinSql}
 ${profileJoin}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[])
   AND e.received_at >= $4::timestamptz AND e.received_at < $5::timestamptz
   AND e.retain_until > clock_timestamp()
   AND e.name = ANY($6::text[])
   AND e.context IS NOT NULL
   AND ${actorExprSql} IS NOT NULL${serviceClause}
 ORDER BY actor, e.occurred_at ASC, e.received_at ASC
 LIMIT 200000`,
          params,
          value,
        );
        const intervalRows: IntervalRow[] = [];
        for (let i = 0; i < res.rows.length; i += 1) {
          const row = res.rows[i]!;
          const name = String(row.name);
          const actor = String(row.actor);
          const ts = toEpochMs(row.occurred_at);
          const joinValue =
            joinExpr && row.join_val !== null && row.join_val !== undefined
              ? String(row.join_val)
              : undefined;
          if (!hasFilters) {
            const isStart = name === input.start_event;
            const isEnd = name === input.end_event;
            if (!isStart && !isEnd) continue;
            intervalRows.push({
              actor,
              name,
              ts,
              ...(joinValue !== undefined ? { joinValue } : {}),
              isStart,
              isEnd,
            });
            continue;
          }
          const base: FunnelRow = {
            actor,
            name,
            service: filterNeeds.needsService ? String(row.service) : '',
            source: filterNeeds.needsSource ? String(row.source) : '',
            release: filterNeeds.needsRelease ? String(row.release) : '',
            kind: filterNeeds.needsKind ? String(row.kind) : '',
            ts,
            properties: filterNeeds.needsProperties
              ? ((row.properties ?? emptyProperties) as Properties)
              : emptyProperties,
            context: filterNeeds.needsContext
              ? ((row.context ?? null) as Record<string, unknown> | null)
              : null,
            userProperties: filterNeeds.needsProfile
              ? ((row.user_properties ?? null) as Properties | null)
              : null,
            ...(filterNeeds.needsErrorCode && row.error_code
              ? { errorCode: String(row.error_code) }
              : {}),
            ...(joinValue !== undefined ? { joinValue } : {}),
          };
          const isStart =
            base.name === input.start_event && matchesInMemoryFilters(base, input.start_filters);
          const isEnd =
            base.name === input.end_event && matchesInMemoryFilters(base, input.end_filters);
          if (!isStart && !isEnd) continue;
          intervalRows.push({
            actor: base.actor,
            name: base.name,
            ts: base.ts,
            ...(joinValue !== undefined ? { joinValue } : {}),
            isStart,
            isEnd,
          });
        }
        const computed = computeIntervalStats(
          intervalRows,
          windowSeconds,
          Boolean(input.join_property),
          input.buckets_ms,
        );
        return {
          verified: false,
          result: {
            start_event: input.start_event,
            end_event: input.end_event,
            range: { from: input.from, to: input.to },
            matched_pairs: computed.matchedPairs,
            unique_users: computed.uniqueUsers,
            min_ms: computed.minMs,
            avg_ms: computed.avgMs,
            p50_ms: computed.p50Ms,
            p75_ms: computed.p75Ms,
            p90_ms: computed.p90Ms,
            p95_ms: computed.p95Ms,
            p99_ms: computed.p99Ms,
            max_ms: computed.maxMs,
            histogram: computed.histogram,
          },
        };
      });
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
          `INSERT INTO telemetry.source_maps
 (project_id,service,release,build_id,file_path,content_gzip,byte_size,sha256,created_at,retain_until)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp(),clock_timestamp() + make_interval(days => $9))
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
        await query(
          connection,
          "SELECT pg_notify('telemetry_config_changed', $1)",
          [String(revision)],
          value,
        );
        return { verified: false, result: { revision, config: normalized } };
      });
    },

    async saveConfig(
      config: Record<string, unknown>,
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
        const existing = await query(
          connection,
          'SELECT revision FROM telemetry.control_settings WHERE singleton=true FOR UPDATE',
          undefined,
          value,
        );
        const prevRev = existing.rows.length ? Number(existing.rows[0]!.revision) : 0;
        const nextRev = Math.max(prevRev + 1, Number(config.revision ?? prevRev + 1));
        const normalized = {
          ...config,
          revision: nextRev,
          created_at: new Date().toISOString(),
          not_before: new Date().toISOString(),
        };
        await query(
          connection,
          `INSERT INTO telemetry.control_settings (singleton, revision, config_json, updated_at)
 VALUES (true, $1, $2::jsonb, clock_timestamp())
 ON CONFLICT (singleton)
 DO UPDATE SET revision=EXCLUDED.revision, config_json=EXCLUDED.config_json, updated_at=EXCLUDED.updated_at`,
          [nextRev, JSON.stringify(normalized)],
          value,
        );
        await query(
          connection,
          `INSERT INTO telemetry.control_audit (id, actor_key_id, action, target, revision, created_at)
 VALUES ($1::uuid, $2, $3, $4, $5, clock_timestamp())`,
          [randomUUID(), actorKeyId, action, target, nextRev],
          value,
        );
        await query(
          connection,
          "SELECT pg_notify('telemetry_config_changed', $1)",
          [String(nextRev)],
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
 FROM telemetry.mutate_user_profile_tx($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::text[],clock_timestamp())`,
            [
              input.projectId,
              input.environment,
              input.userId,
              input.deviceId ?? null,
              input.set ? JSON.stringify(input.set) : null,
              input.setOnce ? JSON.stringify(input.setOnce) : null,
              input.increment ? JSON.stringify(input.increment) : null,
              input.unset && input.unset.length ? input.unset : null,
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
          result: {
            project_id: String(row.project_id),
            environment: String(row.environment),
            user_id: String(row.user_id),
            properties: (row.properties ?? {}) as Properties,
            linked_device_ids: linksRes.rows.map((l) => String(l.device_id)),
            first_seen_at: new Date(row.first_seen_at).toISOString(),
            last_seen_at: new Date(row.last_seen_at).toISOString(),
            updated_at: new Date(row.updated_at).toISOString(),
          },
        };
      });
    },

    async get(
      userId: string,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<UserProfile | null> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
        const row = res.rows[0]!;
        return {
          verified: false,
          result: {
            project_id: String(row.project_id),
            environment: String(row.environment),
            user_id: String(row.user_id),
            properties: (row.properties ?? {}) as Properties,
            linked_device_ids: linksRes.rows.map((l) => String(l.device_id)),
            first_seen_at: new Date(row.first_seen_at).toISOString(),
            last_seen_at: new Date(row.last_seen_at).toISOString(),
            updated_at: new Date(row.updated_at).toISOString(),
          },
        };
      });
    },

    async timeline(
      input: UserTimelineQuery,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<UserTimelineResponse> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      const limit = Math.min(500, Math.max(1, input.limit));
      return transaction(operation, 'telemetry_events', async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
          ? {
              project_id: String(profileRes.rows[0]!.project_id),
              environment: String(profileRes.rows[0]!.environment),
              user_id: String(profileRes.rows[0]!.user_id),
              properties: (profileRes.rows[0]!.properties ?? {}) as Properties,
              linked_device_ids: linkedDeviceIds,
              first_seen_at: new Date(profileRes.rows[0]!.first_seen_at).toISOString(),
              last_seen_at: new Date(profileRes.rows[0]!.last_seen_at).toISOString(),
              updated_at: new Date(profileRes.rows[0]!.updated_at).toISOString(),
            }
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
     OR (ctx_device_id IS NOT NULL AND ctx_device_id=ANY($8::text[])))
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
      const limit = Math.min(200, Math.max(1, filter.limit));
      return transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, ['event', 'error']);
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
