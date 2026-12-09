export type Source = 'browser' | 'server';
export type EventKind = 'event' | 'error';
export type PolicyMode = 'standard' | 'strict';
export type IssueStatus = 'open' | 'resolved' | 'ignored';
export type AlertRuleKind = 'new_issue' | 'issue_regression' | 'error_threshold' | 'trace_latency';
export type AlertChannelType = 'webhook' | 'feishu' | 'dingtalk' | 'slack';
export type AlertDeliveryStatus = 'pending' | 'sent' | 'failed' | 'suppressed';
export type AnalyticsGranularity = 'hour' | 'day';
export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'bot' | 'unknown';
export type AnalyticsBreakdownDimension =
  | 'platform'
  | 'device_type'
  | 'os'
  | 'browser'
  | 'route'
  | 'release';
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
export interface EventContext {
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  user_id?: string;
  session_id?: string;
  device_id?: string;
  route?: string;
  platform?: string;
  device_type?: DeviceType;
  os?: string;
  browser?: string;
  referrer_host?: string;
  locale?: string;
  viewport?: string;
}
export interface TelemetryEvent {
  id: string;
  occurred_at: string;
  kind: EventKind;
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
export interface StoredEvent extends TelemetryEvent {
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
export interface IssuePage {
  items: ErrorIssue[];
  next_cursor: string | null;
  query_id: string;
  consistency: 'primary_committed';
  pagination: 'live-pagination';
}
export interface IssueDetail {
  issue: ErrorIssue;
  recent_events: StoredEvent[];
}
export interface AlertChannel {
  type: AlertChannelType;
  url: string;
  secret?: string;
}
export interface AlertRule {
  id: string;
  project_id: string;
  environment: string;
  name: string;
  enabled: boolean;
  kind: AlertRuleKind;
  service?: string;
  threshold_value?: number;
  window_seconds: number;
  cooldown_seconds: number;
  channels: AlertChannel[];
  created_at: string;
  updated_at: string;
}
export interface AlertDelivery {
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
export interface AnalyticsFunnelStep {
  name: string;
  service?: string;
}
export interface AnalyticsFunnelStepResult {
  step: number;
  name: string;
  users: number;
  conversion_from_previous: number;
  conversion_from_start: number;
}
export interface AnalyticsFunnelResponse {
  range: { from: string; to: string };
  window_seconds: number;
  steps: AnalyticsFunnelStepResult[];
}
export interface AnalyticsRetentionCohort {
  cohort_day: string;
  cohort_size: number;
  retained: number[];
  rates: number[];
}
export interface AnalyticsRetentionResponse {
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
