import type { StoredEvent } from '../../protocol/src/types.js';
import type { AlertOptions, AlertPatches } from '../../protocol/src/alert-settings.js';
import type {
  ReplayLocation,
  ReplayChunk,
  ReplayPage,
  ReplayList,
} from '../../protocol/src/replay.js';
import type {
  Acknowledgement,
  AlertChannel,
  AlertDelivery,
  AlertDeliveryStatus,
  AlertRule,
  AlertRuleKind,
  AlertRuleSource,
  LifecycleState,
  AnalysisModelResponse,
  AnalyticsBreakdownDimension,
  AnalyticsBreakdownResponse,
  AnalyticsDistributionResponse,
  AnalyticsFilter,
  AnalyticsFunnelResponse,
  AnalyticsFunnelStep,
  AnalyticsGranularity,
  AnalyticsIntervalResponse,
  AnalyticsMetricOp,
  AnalyticsPathDirection,
  AnalyticsPathMode,
  AnalyticsPathResponse,
  AnalyticsQueryResponse,
  AnalyticsRetentionResponse,
  AnalyticsSessionsResponse,
  AnalyticsSqlResponse,
  AnalyticsTimeField,
  AnalyticsTimeseriesResponse,
  AnalyticsTopItem,
  AudienceDefinition,
  AudienceResponse,
  ErrorIssue,
  ErrorItem,
  EventKind,
  LogLevel,
  IngestRejectionsResponse,
  IssueDetail,
  IssueStatus,
  Properties,
  Source,
  SourceMapMeta,
  TelemetryEvent,
  UserProfile,
  UserTimelineResponse,
} from '../../protocol/src/types.js';
export interface OperationOptions {
  signal: AbortSignal;
  deadlineAtMs: number;
}
export interface StoreCapabilities {
  driver: string;
  contractVersion: 2;
  durability: 'single_node' | 'fault_domain_sync';
  idempotency: 'strict_receipt' | 'windowed';
  readConsistency: 'primary_committed' | 'eventual';
  auditedReadBarrier: boolean;
}
export interface CanonicalBatch {
  autoProfiles?: {
    actor: string;
    rules: {
      event: string;
      service: string;
      field: string;
      op: 'count' | 'first' | 'last' | 'add';
      property?: string;
    }[];
  };
  scope: {
    projectId: string;
    environment: string;
    service: string;
    source: Source;
    release: string;
    buildId: string;
    policyVersion: string;
    retentionDays: number;
    receiptDays: number;
    credentialRef?: string;
  };
  events: { payload: TelemetryEvent; digest: string; fingerprint?: string }[];
}
export interface WriteReceipt {
  acknowledged: Acknowledgement[];
}
export interface QueryAccess {
  trafficExclusions?: import('../../protocol/src/traffic.js').TrafficExclusions;
  projectId: string;
  environment: string;
  allowedServices: string[];
  allowedKinds: EventKind[];
  actorKeyId: string;
  requestId: string;
  queryKind: 'events' | 'errors' | 'event' | 'error' | 'logs' | 'log';
  queryDigest: string;
  auditRetentionDays: number;
}
export interface PageKey {
  received_at: string;
  service: string;
  source: Source;
  id: string;
}
export interface EventQuery {
  reportOccurrenceFrom?: string;
  reportHistory?: import('../../protocol/src/report-period.js').ReportEvidence;
  reportIdentity?: boolean;
  level?: LogLevel;
  from: string;
  to: string;
  limit: number;
  source?: Source;
  name?: string;
  service?: string;
  release?: string;
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  user_id?: string;
  session_id?: string;
  device_id?: string;
  platform?: string;
  device_type?: string;
  os?: string;
  browser?: string;
  country?: string;
  region?: string;
  city?: string;
  code?: string;
  fingerprint?: string;
  after?: PageKey;
}
export interface EventKey {
  environment: string;
  service: string;
  source: Source;
  id: string;
}
export interface SerializedEventPage {
  identities?: { index: number; actor?: string; epoch?: string }[];
  accountExclusions?: import('../../protocol/src/traffic.js').AccountExclusion[];
  itemsJson: string;
  nextCursor: PageKey | null;
  queryId: string;
  consistency: 'primary_committed';
  range: { from: string; to: string };
}
export type SerializedEventLookup =
  | { status: 'found'; eventJson: string }
  | { status: 'expired' }
  | { status: 'absent' };
export interface SerializedSpanPage {
  itemsJson: string;
  nextCursor: SpanPageKey | null;
  queryId: string;
  consistency: 'primary_committed';
  range: { from: string; to: string };
}
export interface StoreReadiness {
  ready: boolean;
  reason?: string;
}
export interface TelemetryStore {
  console?: import('./console.js').ConsoleStore;
  jobs?: import('./analytics-jobs.js').AnalyticsJobs;
  capabilities: StoreCapabilities;
  readonly writeConcurrency?: number;
  traces: TraceStore;
  writer: { appendBatch(batch: CanonicalBatch, options: OperationOptions): Promise<WriteReceipt> };
  reader: {
    findEvents(
      query: EventQuery,
      access: QueryAccess,
      options: OperationOptions,
    ): Promise<SerializedEventPage>;
    findErrors(
      query: EventQuery,
      access: QueryAccess,
      options: OperationOptions,
    ): Promise<SerializedEventPage>;
    getEvent(
      key: EventKey,
      access: QueryAccess,
      options: OperationOptions,
    ): Promise<SerializedEventLookup>;
  };
  issues?: IssueStore;
  alerts?: AlertStore;
  metrics?: MetricsStore;
  analytics?: AnalyticsStore;
  sourcemaps?: SourceMapStore;
  control?: ControlStore;
  profiles?: ProfileStore;
  accounts?: import('./accounts.js').AccountStore;
  replays?: ReplayStore;
  diagnostics?: DiagnosticsStore;
  pendingCleanup?(): ReadonlyMap<string, number>;
  readiness(options: OperationOptions): Promise<StoreReadiness>;
  close(options: OperationOptions): Promise<void>;
}
export class StoreError extends Error {
  constructor(
    public code: string,
    public outcome: 'not_committed' | 'unknown' = 'not_committed',
    public items?: ErrorItem[],
  ) {
    super(code);
    this.name = 'StoreError';
  }
}
export function requireCapabilities(
  capabilities: StoreCapabilities,
  profile: 'development' | 'ha',
): void {
  if (
    profile === 'ha' &&
    (capabilities.durability !== 'fault_domain_sync' ||
      capabilities.idempotency !== 'strict_receipt' ||
      capabilities.readConsistency !== 'primary_committed' ||
      !capabilities.auditedReadBarrier)
  )
    throw new Error('HA storage capabilities required');
}

export interface SpanPageKey {
  received_at: string;
  trace_id: string;
  span_id: string;
}
export interface SpanQuery {
  from: string;
  to: string;
  limit: number;
  pageBytes: number;
  service?: string;
  trace_id?: string;
  span_id?: string;
  name?: string;
  status_code?: number;
  min_duration_ns?: string;
  max_duration_ns?: string;
  after?: SpanPageKey;
}
export interface TraceQueryAccess extends Omit<QueryAccess, 'queryKind' | 'allowedKinds'> {
  queryKind: 'spans' | 'trace';
}
export interface CanonicalSpans {
  credentialRef?: string;
  projectId: string;
  environment: string;
  allowedServices: string[];
  policyVersion: string;
  retentionDays: number;
  receiptDays: number;
  spans: {
    service: string;
    payload: import('../../protocol/src/traces/types.js').SafeSpan;
    digest: string;
    serializedPayload?: string;
    serializedBytes?: number;
  }[];
}
export interface TraceStore {
  appendSpans(
    batch: CanonicalSpans,
    options: OperationOptions,
  ): Promise<{
    rejectedSpans: number;
    duplicateSpans?: number;
    conflictSpans?: number;
    expiredSpans?: number;
  }>;
  findSpans(
    query: SpanQuery,
    access: TraceQueryAccess,
    options: OperationOptions,
  ): Promise<SerializedSpanPage>;
}

export interface ReplayStore {
  locate(
    input: { service: string; kind: 'event' | 'error'; id: string },
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<ReplayLocation>;
  append(
    scope: { projectId: string; environment: string; service: string; retentionDays: number },
    chunk: ReplayChunk,
    op: OperationOptions,
  ): Promise<{ replay_id: string; seq: number; status: 'stored' | 'already_present' }>;
  list(
    input: {
      service: string;
      session_id?: string;
      user_id?: string;
      account_id?: string;
      after?: string;
      limit: number;
    },
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<ReplayList>;
  read(
    input: { service: string; replay_id: string; after_seq?: number },
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<ReplayPage>;
  remove(
    input: { service: string; replay_id: string },
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<void>;
}
export interface DeliveryFilter {
  rule_id?: string;
  limit: number;
  offset?: number;
  outbox_id?: string;
  service?: string;
  status?: string;
  is_test?: boolean;
  channel_type?: string;
  from?: string;
  to?: string;
}
export interface ProductAccess {
  trafficExclusions?: import('../../protocol/src/traffic.js').TrafficExclusions;
  analysisAlerts?: boolean;
  memberVersion?: number;
  readReplays?: boolean;
  readLogs?: boolean;
  jobScope?: string;
  audienceKinds?: ('error' | 'span')[];
  projectId: string;
  environment: string;
  allowedServices: string[];
  allowedKinds?: readonly ('event' | 'error' | 'span')[];
  allowWildcardService?: boolean;
  actorKeyId: string;
  requestId: string;
  queryDigest: string;
  auditRetentionDays: number;
}

export interface IssuePageKey {
  sort_value: string;
  fingerprint: string;
}

export interface IssueQuery {
  service?: string;
  status?: IssueStatus;
  release?: string;
  code?: string;
  from?: string;
  to?: string;
  sort: 'last_seen' | 'count' | 'first_seen';
  limit: number;
  after?: IssuePageKey;
}

export interface IssueListResult {
  items: ErrorIssue[];
  nextCursor: IssuePageKey | null;
  queryId: string;
}

export interface IssueUpdateInput {
  status: IssueStatus;
  resolved_in_release?: string;
}

export interface IssueStore {
  findIssues(
    query: IssueQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<IssueListResult>;
  getIssue(
    fingerprint: string,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<IssueDetail | null>;
  updateIssue(
    fingerprint: string,
    update: IssueUpdateInput,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<ErrorIssue | null>;
}

export interface AlertRuleCreateInput extends AlertOptions {
  name: string;
  enabled: boolean;
  kind: AlertRuleKind;
  source?: AlertRuleSource;
  service?: string;
  event_name?: string;
  threshold_value?: number;
  window_seconds: number;
  cooldown_seconds: number;
  channels: AlertChannel[];
}

export interface AlertRuleUpdateInput extends AlertPatches {
  name?: string;
  enabled?: boolean;
  source?: AlertRuleSource;
  service?: string | null;
  event_name?: string | null;
  threshold_value?: number | null;
  window_seconds?: number;
  cooldown_seconds?: number;
  channels?: AlertChannel[];
}

export interface AlertOutboxItem {
  id: string;
  project_id: string;
  environment: string;
  service: string;
  kind: 'new_issue' | 'issue_regression' | 'test' | 'audience_change' | 'data_quality';
  source?: Source;
  fingerprint?: string;
  rule_id?: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface ClaimedAlertOutboxItem extends AlertOutboxItem {
  claim_token: string;
}

export interface AlertDeliveryRecordInput {
  service: string | null;
  correlation_digest?: string;
  rule_id: string;
  project_id: string;
  environment: string;
  dedupe_key: string;
  channel_type: AlertChannel['type'];
  status: AlertDeliveryStatus;
  attempts: number;
  last_http_status?: number;
  last_error?: string;
  payload: Record<string, unknown>;
  cooldown_seconds: number;
  retention_days: number;
  outbox?: { id: string; channel: string; token: string };
}

export interface ThresholdRuleEvaluation {
  baseline_mean?: number;
  sample_count?: number;
  effective_threshold?: number;
  rule: AlertRule;
  observed_value: number;
  breached: boolean;
}

export interface AlertStore {
  listRules(access: ProductAccess, options: OperationOptions): Promise<AlertRule[]>;
  getRule(
    ruleId: string,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AlertRule | null>;
  createRule(
    input: AlertRuleCreateInput,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AlertRule>;
  updateRule(
    ruleId: string,
    input: AlertRuleUpdateInput,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AlertRule | null>;
  deleteRule(ruleId: string, access: ProductAccess, options: OperationOptions): Promise<boolean>;
  listDeliveries(
    access: ProductAccess,
    filter: DeliveryFilter,
    options: OperationOptions,
  ): Promise<AlertDelivery[]>;
  enqueueTest(
    ruleId: string,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AlertOutboxItem | null>;
  claimOutbox(limit: number, options: OperationOptions): Promise<ClaimedAlertOutboxItem[]>;
  renewOutbox(
    item: Pick<ClaimedAlertOutboxItem, 'id' | 'claim_token'>,
    nextDeadlineAtMs: number,
    options: OperationOptions,
  ): Promise<boolean>;
  completeOutbox(
    item: Pick<ClaimedAlertOutboxItem, 'id' | 'claim_token'>,
    options: OperationOptions,
  ): Promise<boolean>;
  listMatchingRulesForWorker(
    projectId: string,
    environment: string,
    service: string,
    kind: AlertRuleKind,
    options: OperationOptions,
  ): Promise<AlertRule[]>;
  getRuleByIdForWorker(ruleId: string, options: OperationOptions): Promise<AlertRule | null>;
  listEnabledThresholdRules(options: OperationOptions): Promise<AlertRule[]>;
  evaluateThresholdRule(
    rule: AlertRule,
    options: OperationOptions,
  ): Promise<ThresholdRuleEvaluation>;
  getDeliveryState(
    ruleId: string,
    dedupeKey: string,
    outboxId: string | undefined,
    options: OperationOptions,
    correlation?: { digest: string; seconds: number; projectId: string; environment: string },
  ): Promise<{ cooling: boolean; completedChannels: string[]; relatedDeliveryId?: string }>;
  recordDelivery(
    input: AlertDeliveryRecordInput,
    options: OperationOptions,
  ): Promise<AlertDelivery>;
  withLeaderLease<T>(
    lockName: string,
    work: (
      renew: (next: OperationOptions, active: OperationOptions) => Promise<boolean>,
    ) => Promise<T>,
    options: OperationOptions,
  ): Promise<{ acquired: boolean; result?: T }>;
}

export interface AudienceSelection {
  from: string;
  to: string;
  audience?: Pick<
    AudienceQuery,
    'definition' | 'tag' | 'segment' | 'snapshot_id' | 'snapshot_version'
  >;
}
export interface MemberPage {
  limit: number;
  after_user_id?: string;
}
export type AnalysisModelQuery = AudienceSelection & {
  time_field?: AnalyticsTimeField;
  time_zone?: string;
  filters?: AnalyticsFilter[];
  service?: string;
} & (
    | {
        model: 'lifecycle';
        event_name?: string;
        drilldown?: MemberPage & { state: LifecycleState };
      }
    | {
        model: 'sequence';
        steps: string[];
        mode: 'strict' | 'ordered';
        window_seconds: number;
        drilldown?: MemberPage;
      }
    | {
        model: 'attribution';
        touch_event: string;
        conversion_event: string;
        channel: string;
        value_property?: string;
        method: 'first' | 'last' | 'linear';
        lookback_seconds: number;
      }
    | {
        model: 'metric';
        operation: 'add' | 'subtract' | 'multiply' | 'divide';
        terms: {
          events: string[];
          metric: 'count' | 'identified_count' | 'unique_users' | 'sum' | 'avg' | 'min' | 'max';
          property?: string;
          filters?: AnalyticsFilter[];
        }[];
      }
  );
export interface AnalyticsTimeseriesQuery extends AudienceSelection {
  granularity: AnalyticsGranularity;
  service?: string;
  event_name?: string;
}

export interface AnalyticsTopQuery extends AudienceSelection {
  kind: 'events' | 'errors' | 'spans';
  service?: string;
  limit: number;
}

export interface AnalyticsFunnelQuery extends AudienceSelection {
  window_seconds: number;
  drilldown?: MemberPage & { step: number; status: 'converted' | 'dropped'; group?: string };
  steps: AnalyticsFunnelStep[];
  filters?: AnalyticsFilter[];
  join_property?: string;
  group_by?: string;
}

export interface AnalyticsGenericQuery extends AudienceSelection {
  include_identities?: boolean;
  page_directory?: {
    names?: Record<string, string>;
    route_property?: string;
    routes: Record<string, string>;
    pages: Record<
      string,
      {
        route: string;
        content_property?: string;
        url: string | null;
        contents: Record<string, string | null>;
      }
    >;
  };
  event_names?: string[];
  time_field?: AnalyticsTimeField;
  time_zone?: string;
  compare?: 'previous_period' | 'previous_week' | 'previous_month' | 'previous_year' | 'custom';
  compare_from?: string;
  compare_to?: string;
  event_name?: string;
  kind?: Exclude<EventKind, 'log'>;
  service?: string;
  metric: AnalyticsMetricOp;
  metric_property?: string;
  filters?: AnalyticsFilter[];
  group_by?: string[];
  granularity?: AnalyticsQueryResponse['granularity'];
  limit: number;
}

export interface AnalyticsRetentionQuery extends AudienceSelection {
  drilldown?: MemberPage & {
    cohort_day: string;
    period: number;
    status: 'retained' | 'dropped' | 'cohort';
  };
  cohort_event: string;
  return_event: string;
  service?: string;
  granularity?: 'day' | 'week' | 'month';
  cohort_mode?: 'first' | 'every';
  time_field?: AnalyticsTimeField;
  time_zone?: string;
  periods: number;
}

export interface AnalyticsBreakdownQuery extends AudienceSelection {
  dimension: AnalyticsBreakdownDimension;
  service?: string;
  source?: Source;
  kind?: Exclude<EventKind, 'log'>;
  event_name?: string;
  limit: number;
}

export interface AnalyticsSqlQuery {
  sql: string;
  limit: number;
  allowTraces: boolean;
  allowErrors?: boolean;
}

export interface AnalyticsPathQuery extends AudienceSelection {
  drilldown?: MemberPage & { step: number; node: string; previous_node?: string };
  direction: AnalyticsPathDirection;
  mode: AnalyticsPathMode;
  anchor_event: string;
  anchor_route?: string;
  collapse_repeats?: boolean;
  max_steps: number;
  session_gap_seconds: number;
  service?: string;
  filters?: AnalyticsFilter[];
  limit: number;
}

export interface AnalyticsSessionsQuery extends AudienceSelection {
  page_events?: { view: string[]; leave: string[] } | null;
  service?: string;
  source?: Source;
  group_by?:
    | 'platform'
    | 'device_type'
    | 'os'
    | 'browser'
    | 'utm_source'
    | 'release'
    | 'country'
    | 'region';
  limit: number;
}

export interface AnalyticsDistributionQuery extends AudienceSelection {
  event_name: string;
  kind?: Exclude<EventKind, 'log'>;
  service?: string;
  mode: 'frequency' | 'property';
  property?: string;
  buckets?: number[];
  filters?: AnalyticsFilter[];
}

export interface AnalyticsIntervalQuery extends AudienceSelection {
  start_event: string;
  end_event: string;
  start_filters?: AnalyticsFilter[];
  end_filters?: AnalyticsFilter[];
  join_property?: string;
  window_seconds: number;
  service?: string;
  buckets_ms?: number[];
}

export interface AudienceQuery {
  snapshot_id?: string;
  snapshot_version?: number;
  time_field?: AnalyticsTimeField;
  time_zone?: string;
  from: string;
  to: string;
  definition: AudienceDefinition;
  user_id?: string;
  after_user_id?: string;
  tag?: string;
  segment?: string;
  limit: number;
}

export interface OperationalFact extends StoredEvent {
  actor: string | null;
  epoch: string | null;
}
export interface AnalyticsStore {
  facts(
    input: {
      from: string;
      to: string;
      service?: string;
      time_field: AnalyticsTimeField;
      as_of: string;
      inventory?: boolean;
      max_bytes: number;
    },
    access: ProductAccess,
    operation: OperationOptions,
  ): Promise<OperationalFact[]>;
  heatmap(
    input: {
      from: string;
      to: string;
      page_id: string;
      service: string;
      columns: number;
      rows: number;
    },
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<{ x: number; y: number; clicks: number }[]>;
  model(
    input: AnalysisModelQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalysisModelResponse>;
  audience(
    query: AudienceQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AudienceResponse>;
  timeseries(
    query: AnalyticsTimeseriesQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsTimeseriesResponse>;
  top(
    query: AnalyticsTopQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsTopItem[]>;
  funnel(
    query: AnalyticsFunnelQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsFunnelResponse>;
  retention(
    query: AnalyticsRetentionQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsRetentionResponse>;
  breakdown(
    query: AnalyticsBreakdownQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsBreakdownResponse>;
  query(
    query: AnalyticsGenericQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsQueryResponse>;
  sql(
    query: AnalyticsSqlQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsSqlResponse>;
  path(
    query: AnalyticsPathQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsPathResponse>;
  sessions(
    query: AnalyticsSessionsQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsSessionsResponse>;
  distribution(
    query: AnalyticsDistributionQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsDistributionResponse>;
  interval(
    query: AnalyticsIntervalQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<AnalyticsIntervalResponse>;
}

export interface ProfileMutationInput {
  actorKeyId?: string;
  receipt?: { key: string; digest: string; days: number };
  add?: Record<string, string[]>;
  remove?: Record<string, string[]>;
  expires?: Record<string, string | null>;
  projectId: string;
  environment: string;
  userId: string;
  deviceId?: string;
  unlink?: true;
  initialBinding?: true;
  set?: Properties;
  setOnce?: Properties;
  increment?: Record<string, number>;
  unset?: string[];
}

export interface UserTimelineQuery {
  actorId: string;
  from: string;
  to: string;
  service?: string;
  limit: number;
  order: 'asc' | 'desc';
}

export type ActivitySignal = 'event' | 'error' | 'log' | 'trace' | 'replay';
export interface ActivityCursor {
  received_at: string;
  activity_key: string;
}
export interface ActivityQuery extends UserTimelineQuery {
  signals: ActivitySignal[];
  after?: ActivityCursor;
}
export interface ActivityItem {
  signal: ActivitySignal;
  received_at: string;
  id: string;
  service: string;
  source?: Source;
  occurred_at?: string;
  trace_id?: string;
  span_id?: string;
  status_code?: number;
  started_at?: string;
  ended?: boolean;
  session_id?: string;
  level?: LogLevel;
  name?: string;
  duration_ms?: number;
}
export interface BrowserVisit {
  occurred_at: string;
  country?: string;
  region?: string;
  city?: string;
}
export interface ProfileStore {
  activity?(
    query: ActivityQuery,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<{
    items: ActivityItem[];
    nextCursor: ActivityCursor | null;
    geography?: { first: BrowserVisit | null; latest: BrowserVisit | null };
  }>;
  mutateBatch?(inputs: ProfileMutationInput[], operation: OperationOptions): Promise<UserProfile[]>;
  mutate(input: ProfileMutationInput, options: OperationOptions): Promise<UserProfile>;
  get(
    userId: string,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<UserProfile | null>;
  timeline(
    query: UserTimelineQuery,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<UserTimelineResponse>;
}

export interface IngestRejectionRecordInput {
  projectId: string;
  environment: string;
  service: string;
  source: Source;
  code: string;
  reason: string;
  eventName?: string;
  sample?: Record<string, unknown>;
  retentionDays?: number;
}

export interface DiagnosticsStore {
  recordRejection(input: IngestRejectionRecordInput, options: OperationOptions): Promise<void>;
  listRejections(
    filter: { service?: string; code?: string; from?: string; to?: string; limit: number },
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<IngestRejectionsResponse>;
}

export interface SourceMapUploadInput {
  service: string;
  release: string;
  build_id: string;
  file_path: string;
  content_gzip: Uint8Array;
  byte_size: number;
  sha256: string;
  retention_days: number;
}

export interface SourceMapStore {
  upsert(
    input: SourceMapUploadInput,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<SourceMapMeta>;
  list(
    filter: { service?: string; release?: string; build_id?: string; limit: number },
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<SourceMapMeta[]>;
  getMapsForBuild(
    projectId: string,
    service: string,
    release: string,
    buildId: string,
    filePaths: string[],
    options: OperationOptions,
  ): Promise<Map<string, Uint8Array>>;
  remove(
    key: { service: string; release: string; build_id: string; file_path: string },
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<boolean>;
}

export interface ControlSnapshot {
  revision: number;
  config: Record<string, unknown>;
}

export interface ControlStore {
  loadSnapshot(options: OperationOptions): Promise<ControlSnapshot | null>;
  seedIfEmpty(
    config: Record<string, unknown>,
    actorKeyId: string,
    options: OperationOptions,
  ): Promise<ControlSnapshot>;
  saveConfig(
    config: Record<string, unknown>,
    expectedRevision: number,
    actorKeyId: string,
    action: string,
    target: string,
    options: OperationOptions,
  ): Promise<ControlSnapshot>;
}

export interface MetricBatchPoint {
  point_id: string;
  service: string;
  metric_name: string;
  metric_kind: 'sum' | 'gauge' | 'histogram';
  unit: string;
  time_ns: string;
  value_double: number;
  count: number;
  sum_value: number;
  bucket_counts: number[];
  explicit_bounds: number[];
  attributes: Properties;
  digest: string;
}

export interface CanonicalMetricBatch {
  projectId: string;
  environment: string;
  allowedServices: string[];
  retentionDays: number;
  receiptDays: number;
  points: MetricBatchPoint[];
}

export interface MetricAppendResult {
  stored: number;
  duplicates: number;
  conflicts: number;
}

export interface MetricQueryInput {
  from: string;
  to: string;
  service?: string;
  metric_name?: string;
  metric_kind?: 'sum' | 'gauge' | 'histogram';
  limit: number;
}

export interface MetricQueryResult {
  totals: {
    point_count: number;
    sample_count: number;
    mixed: boolean;
    sum: number | null;
    min: number | null;
    max: number | null;
    avg: number | null;
  };
  items: {
    point_id: string;
    service: string;
    metric_name: string;
    metric_kind: 'sum' | 'gauge' | 'histogram';
    unit: string;
    time_ns: string;
    received_at: string;
    value_double: number;
    count: number;
    sum_value: number;
    attributes: Properties;
  }[];
}

export {
  compareCanonicalValues,
  verifyDualEngineEquivalence,
  type AnalyticsEngineDriver,
  type EquivalenceDiff,
  type EquivalenceQueryCase,
  type EquivalenceReport,
} from './analytics-equivalence.js';
export interface MetricsStore {
  appendMetrics(
    batch: CanonicalMetricBatch,
    options: OperationOptions,
  ): Promise<MetricAppendResult>;
  queryMetrics(
    input: MetricQueryInput,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<MetricQueryResult>;
}
