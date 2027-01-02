import type { AlertOptions } from './alert-settings.js';
export type Source = 'browser' | 'server';
export type EventKind = 'event' | 'error' | 'log';
export const logLevels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
export type LogLevel = (typeof logLevels)[number];
export type PolicyMode = 'standard' | 'strict';
export type IssueStatus = 'open' | 'resolved' | 'ignored';
export type AlertRuleKind =
  | 'new_issue'
  | 'issue_regression'
  | 'error_threshold'
  | 'trace_latency'
  | 'event_threshold'
  | 'event_drop'
  | 'log_threshold'
  | 'behavior_anomaly'
  | 'audience_change'
  | 'data_quality';
export type AlertChannelType = 'webhook' | 'feishu' | 'dingtalk' | 'slack' | 'email';
export type AlertRuleSource = Source | 'all';
export type AlertDeliveryStatus = 'pending' | 'sent' | 'failed' | 'suppressed';
export type AnalyticsGranularity = 'hour' | 'day';
export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'bot' | 'unknown';
export type AnalyticsBreakdownDimension =
  | 'platform'
  | 'device_type'
  | 'os'
  | 'browser'
  | 'route'
  | 'release'
  | 'country'
  | 'region'
  | 'city';
export type PropertyValue = string | number | boolean | null;
export type Properties = Record<string, PropertyValue>;
export type Mechanism =
  | 'manual'
  | 'window_error'
  | 'unhandled_rejection'
  | 'react_boundary'
  | 'next_request'
  | 'handled_result';
export interface ErrorFrame {
  file: string;
  function?: string;
  line?: number;
  column?: number;
}
export interface ErrorData {
  type: string;
  mechanism: Mechanism;
  handled: boolean;
  code?: string;
  safe_message?: string;
  frames: ErrorFrame[];
}
export interface BrowserInfo {
  browser_version?: string;
  os_version?: string;
  screen?: string;
  pixel_ratio?: number;
  browser_language?: string;
  time_zone?: string;
  network_type?: string;
  effective_connection?: string;
  cpu_cores?: number;
  device_memory_gb?: number;
  user_agent?: string;
  browser_fingerprint?: string;
}
export interface EventContext extends BrowserInfo {
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  user_id?: string;
  session_id?: string;
  device_id?: string;
  page_key?: string;
  content_id?: string;
  page_url?: string;
  page_title?: string;
  page_view_id?: string;
  tab_id?: string;
  tab_seq?: number;
  route?: string;
  platform?: string;
  device_type?: DeviceType;
  os?: string;
  browser?: string;
  referrer_host?: string;
  locale?: string;
  viewport?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  country?: string;
  region?: string;
  city?: string;
}
export interface TelemetryEvent {
  id: string;
  occurred_at: string;
  kind: EventKind;
  level?: LogLevel;
  name: string;
  properties: Properties;
  context?: EventContext;
  truncated?: boolean;
  sample_rate?: number;
  error?: ErrorData;
}
export interface Envelope {
  schema_version: '1';
  project_key?: string;
  environment: string;
  service: string;
  release: string;
  build_id: string;
  events: TelemetryEvent[];
}
export interface Acknowledgement {
  id: string;
  status: 'stored' | 'already_present';
  received_at: string;
  retain_until: string;
}
export interface IngestResponse {
  request_id: string;
  project_id: string;
  environment: string;
  source: Source;
  service: string;
  acknowledged: Acknowledgement[];
}
export interface ErrorItem {
  index: number;
  id?: string;
  reason: string;
}
export interface ApiErrorBody {
  request_id: string;
  error: {
    code: string;
    message: string;
    retryable: boolean;
    retry_after_ms?: number;
    outcome: 'not_committed' | 'unknown';
    items?: ErrorItem[];
  };
}
export const geoResolutions = [
  'proxy',
  'mmdb',
  'reported',
  'conflict',
  'missing_ip',
  'not_configured',
  'no_match',
  'resolver_error',
] as const;
export type GeoResolution = (typeof geoResolutions)[number];
export const pageUrlResolutions = ['backfilled', 'insufficient_evidence', 'restricted'] as const;
export interface StoredEvent extends TelemetryEvent {
  context?: EventContext & {
    geo_resolution?: GeoResolution;
    page_url_resolution?: (typeof pageUrlResolutions)[number];
  };
  clock_skew_ms: number;
  project_id: string;
  environment: string;
  service: string;
  source: Source;
  release: string;
  build_id: string;
  received_at: string;
  retain_until: string;
  policy_version: string;
  fingerprint?: string;
}
export interface EventPage {
  items: StoredEvent[];
  next_cursor: string | null;
  query_id: string;
  consistency: 'primary_committed';
  range: { from: string; to: string };
  pagination: 'live-pagination';
}
export interface ErrorIssue {
  project_id: string;
  environment: string;
  fingerprint: string;
  service: string;
  error_type: string;
  error_code?: string;
  safe_message?: string;
  top_frame?: ErrorFrame;
  status: IssueStatus;
  resolved_at?: string;
  resolved_in_release?: string;
  regression_count: number;
  event_count: number;
  affected_users: number;
  first_seen_at: string;
  last_seen_at: string;
  last_event_id: string;
  last_release: string;
  last_source: Source;
}
export interface IssueDetail {
  issue: ErrorIssue;
  recent_events: StoredEvent[];
}
export interface AlertChannel {
  type: AlertChannelType;
  url: string;
  secret?: string;
  has_secret?: boolean;
}
export interface AlertRule extends AlertOptions {
  id: string;
  project_id: string;
  environment: string;
  name: string;
  enabled: boolean;
  kind: AlertRuleKind;
  source: AlertRuleSource;
  service?: string;
  event_name?: string;
  threshold_value?: number;
  window_seconds: number;
  cooldown_seconds: number;
  channels: AlertChannel[];
  created_at: string;
  updated_at: string;
}
export interface AlertDelivery {
  is_test?: boolean | null;
  outbox_id?: string;
  service?: string;
  id: string;
  rule_id: string;
  project_id: string;
  environment: string;
  dedupe_key: string;
  channel_type: AlertChannelType;
  status: AlertDeliveryStatus;
  attempts: number;
  last_http_status?: number;
  last_error?: string;
  payload: Record<string, unknown>;
  created_at: string;
  sent_at?: string;
}
export type AudienceCondition =
  | {
      property: string;
      op?: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'prefix';
      value: Exclude<PropertyValue, null>;
    }
  | { property: string; op: 'between'; value: number[] };
export type AudienceTag = { name: string; expires_at?: string } & (
  | ({ kind: 'profile' } & AudienceCondition)
  | { kind: 'list'; environment: string; user_ids: string[] }
  | { kind: 'sequence'; steps: string[]; service?: string; window_seconds?: number }
  | {
      kind: 'trace';
      service?: string;
      span_name?: string;
      status_code?: number;
      min_duration_ms?: number;
      min?: number;
      max?: number;
      window_seconds?: number;
    }
  | {
      kind: 'error' | 'event';
      event_name?: string;
      service?: string;
      source?: Source;
      properties?: Properties;
      where?: AudienceCondition[];
      measure?: string;
      window_seconds?: number;
      metric?:
        | 'count'
        | 'active_days'
        | 'sum'
        | 'min'
        | 'max'
        | 'avg'
        | 'first_age_seconds'
        | 'last_age_seconds';
      min?: number;
      max?: number;
    }
);

export interface AudienceDefinition {
  tags: AudienceTag[];
  segments: { name: string; all?: string[]; any?: string[]; none?: string[] }[];
}

export interface AudienceMember {
  user_id: string;
  event_count: number;
  active_days: number;
  first_activity_at: string | null;
  last_activity_at: string | null;
  tags: string[];
  segments: string[];
}

export interface AudienceResponse {
  range: { from: string; to: string };
  total: number;
  items: AudienceMember[];
  next_after_user_id: string | null;
}

export interface AnalyticsTimeseriesPoint {
  bucket: string;
  event_count: number;
  error_count: number;
  error_rate: number;
  unique_users: number;
  span_count: number;
  span_error_count: number;
  p50_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
}
export interface AnalyticsTimeseriesResponse {
  granularity: AnalyticsGranularity;
  range: { from: string; to: string };
  points: AnalyticsTimeseriesPoint[];
}
export interface AnalyticsTopItem {
  key: string;
  service: string;
  count: number;
  error_count?: number;
  p95_ms?: number | null;
}
export type AnalyticsFilterOp =
  | 'eq'
  | 'neq'
  | 'in'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'exists';

export interface AnalyticsFilter {
  field: string;
  op: AnalyticsFilterOp;
  value?: PropertyValue | PropertyValue[];
}

export type AnalyticsMetricOp =
  | 'count'
  | 'unique_users'
  | 'avg_per_user'
  | 'distinct_count'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'p50'
  | 'p95'
  | 'p99';

export interface AnalyticsQueryRow {
  identities?: {
    accounts: number;
    anonymous_devices: number;
    sessions: number;
    unidentified_events: number;
  };
  page_url_gaps?: { insufficient_evidence: number; restricted: number; missing: number };
  page_title?: string;
  bucket?: string;
  group: Record<string, string>;
  value: number | null;
  event_count: number;
  unique_users: number;
}

export type AnalyticsTimeField = 'received_at' | 'occurred_at';

export interface AnalyticsQueryPeriod {
  partial?: boolean;
  range: { from: string; to: string };
  rows: AnalyticsQueryRow[];
}

export interface AnalyticsQueryResponse extends AnalyticsQueryPeriod {
  metric: AnalyticsMetricOp;
  granularity?: AnalyticsGranularity | 'minute';
  time_field?: AnalyticsTimeField;
  time_zone?: string;
  previous_period?: AnalyticsQueryPeriod;
}

export interface AnalysisMembers {
  total: number;
  items: { user_id: string }[];
  next_after_user_id: string | null;
}
export type LifecycleState = 'new' | 'active' | 'dormant' | 'churned' | 'returning';
export type AnalysisModelResponse = {
  range: { from: string; to: string };
  members?: AnalysisMembers;
} & (
  | { model: 'lifecycle'; counts: Record<LifecycleState, number> }
  | { model: 'sequence'; users: number }
  | { model: 'metric'; terms: (number | null)[]; value: number | null; partial?: boolean }
  | { model: 'attribution'; channels: { channel: string; conversions: number; value: number }[] }
);

export interface AnalyticsFunnelStep {
  name: string;
  service?: string;
  filters?: AnalyticsFilter[];
}
export interface AnalyticsFunnelStepResult {
  event_count?: number;
  identifiable_users?: number;
  missing_identity_events?: number;
  missing_join_events?: number;
  previous_step_overlap?: number;
  step: number;
  name: string;
  users: number;
  conversion_from_previous: number;
  conversion_from_start: number;
}
export interface AnalyticsFunnelGroupResult {
  value: string;
  steps: AnalyticsFunnelStepResult[];
}
export interface AnalyticsFunnelResponse {
  members?: AnalysisMembers;
  range: { from: string; to: string };
  window_seconds: number;
  steps: AnalyticsFunnelStepResult[];
  groups?: AnalyticsFunnelGroupResult[];
}
export interface AnalyticsRetentionCohort {
  cohort_day: string;
  cohort_size: number;
  retained: number[];
  rates: number[];
}
export interface AnalyticsRetentionResponse {
  members?: AnalysisMembers;
  cohort_event: string;
  return_event: string;
  periods: number;
  cohorts: AnalyticsRetentionCohort[];
}
export interface AnalyticsBreakdownItem {
  value: string;
  event_count: number;
  error_count: number;
  unique_users: number;
}
export interface AnalyticsBreakdownResponse {
  dimension: AnalyticsBreakdownDimension;
  range: { from: string; to: string };
  items: AnalyticsBreakdownItem[];
}
export interface AnalyticsSqlResponse {
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
  duration_ms: number;
}
export type AnalyticsPathDirection = 'forward' | 'backward';
export type AnalyticsPathMode = 'event' | 'route';
export interface AnalyticsPathEdge {
  step: number;
  from: string;
  to: string;
  count: number;
  unique_users: number;
}
export interface AnalyticsPathSequence {
  path: string[];
  count: number;
  unique_users: number;
}
export interface AnalyticsPathResponse {
  members?: AnalysisMembers;
  direction: AnalyticsPathDirection;
  mode: AnalyticsPathMode;
  anchor_event: string;
  range: { from: string; to: string };
  total_actors: number;
  edges: AnalyticsPathEdge[];
  top_paths: AnalyticsPathSequence[];
}
export interface AnalyticsSessionSummary {
  total_sessions: number;
  unique_users: number;
  sessions_per_user: number;
  avg_duration_ms: number;
  p50_duration_ms: number;
  p95_duration_ms: number;
  avg_events_per_session: number;
  avg_page_views_per_session: number;
  bounce_rate: number;
  error_session_rate: number;
}
export interface AnalyticsSessionGroup extends AnalyticsSessionSummary {
  value: string;
}
export interface AnalyticsSessionsResponse {
  range: { from: string; to: string };
  summary: AnalyticsSessionSummary;
  groups?: AnalyticsSessionGroup[];
}
export interface AnalyticsDistributionBucket {
  label: string;
  min: number;
  max: number | null;
  count: number;
  share: number;
}
export interface AnalyticsDistributionResponse {
  mode: 'frequency' | 'property';
  event_name: string;
  property?: string;
  range: { from: string; to: string };
  total_samples: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  buckets: AnalyticsDistributionBucket[];
}
export interface AnalyticsIntervalBucket {
  label: string;
  min_ms: number;
  max_ms: number | null;
  count: number;
}
export interface AnalyticsIntervalResponse {
  start_event: string;
  end_event: string;
  range: { from: string; to: string };
  matched_pairs: number;
  unique_users: number;
  min_ms: number | null;
  avg_ms: number | null;
  p50_ms: number | null;
  p75_ms: number | null;
  p90_ms: number | null;
  p95_ms: number | null;
  p99_ms: number | null;
  max_ms: number | null;
  histogram: AnalyticsIntervalBucket[];
}
export interface SourceMapMeta {
  project_id: string;
  service: string;
  release: string;
  build_id: string;
  file_path: string;
  byte_size: number;
  sha256: string;
  created_at: string;
  retain_until: string;
}
export interface ProfileMutationRequest {
  add?: Record<string, string[]>;
  remove?: Record<string, string[]>;
  expires_at?: Record<string, string | null>;
  schema_version?: '1';
  environment: string;
  service?: string;
  user_id: string;
  device_id?: string;
  unlink?: true;
  initial_binding?: true;
  set?: Properties;
  set_once?: Properties;
  increment?: Record<string, number>;
  unset?: string[];
}
export interface UserProfile {
  version?: number;
  collections?: Record<string, string[]>;
  project_id: string;
  environment: string;
  user_id: string;
  properties: Properties;
  linked_device_ids: string[];
  first_seen_at: string;
  last_seen_at: string;
  updated_at: string;
}
export interface UserTimelineSession {
  session_id: string;
  started_at: string;
  ended_at: string;
  event_count: number;
  error_count: number;
  events: StoredEvent[];
}
export interface UserTimelineResponse {
  actor_id: string;
  resolved_user_id?: string;
  linked_device_ids: string[];
  profile: UserProfile | null;
  sessions: UserTimelineSession[];
  events: StoredEvent[];
  range: { from: string; to: string };
}
export interface IngestRejection {
  id: string;
  project_id: string;
  environment: string;
  service: string;
  source: Source;
  code: string;
  reason: string;
  event_name?: string;
  sample?: Record<string, unknown>;
  occurred_at: string;
}
export interface IngestRejectionSummary {
  code: string;
  reason: string;
  event_name?: string;
  count: number;
  last_seen_at: string;
}
export interface IngestRejectionsResponse {
  items: IngestRejection[];
  summary: IngestRejectionSummary[];
}
