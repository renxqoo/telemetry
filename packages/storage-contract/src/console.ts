import type { OperationOptions, ProductAccess } from './index.js';

export interface Grant {
  project_id: string;
  services: string[];
  environments: string[];
  permissions: string[];
}
export interface MemberSettings {
  display_name: string;
  platform: boolean;
  can_audit: boolean;
  grants: Grant[];
  disabled: boolean;
}
export interface Member extends MemberSettings {
  id: string;
  login: string;
  version: number;
  must_change: boolean;
}
export interface StaffRequest {
  scopeRevision?: number;
  actor: string;
  days: number;
}
export interface Listing {
  limit: number;
  offset: number;
  reports?: string;
  inbox?: 'all' | 'unread';
  subscriptions?: 'true';
  snapshots?: 'true';
  visibility?: 'project' | 'private';
  favorite?: string;
  query?: string;
  state?: string;
  kind?: string;
  from?: string;
  to?: string;
  actor?: string;
  action?: string;
  source?: string;
  project?: string;
  result?: string;
}
export interface BoardAccess {
  project: string;
  actor: string;
  services: string[];
  environments: string[];
}
export interface Board {
  name: string;
  visibility: 'private' | 'project';
  panels: {
    metric: string;
    style: 'line' | 'bar';
    width: 1 | 2;
    height?: number;
    title?: string;
    description?: string;
    unit?: string;
    query?: Record<string, unknown>;
    formula?: Record<string, unknown>;
    analysis?: Record<string, unknown>;
    operating?: Record<string, unknown>;
  }[];
  environment?: string;
  minutes: number;
  service?: string;
}
export interface MonitorQuery extends Listing {
  from: string;
  to: string;
  step: '1m' | '5m' | '1h';
  previous: boolean;
  service?: string;
  signals: string[];
  field?: string;
  prefix?: string;
  status?: string;
  name?: string;
  release?: string;
  code?: string;
  fingerprint?: string;
  level?: string;
  request_id?: string;
  trace_id?: string;
  span_id?: string;
  status_code?: number;
  sort?: string;
  rule_id?: string;
  channel_type?: string;
  is_test?: boolean;
}
export type Report =
  | 'overview'
  | 'issues'
  | 'operations'
  | 'logs'
  | 'dependencies'
  | 'facets'
  | 'deliveries';
export type LlmReportKind = 'overview' | 'models' | 'keys' | 'fallbacks';
export interface LlmQuery extends Listing {
  from: string;
  to: string;
  step: '1m' | '5m' | '1h';
  service?: string;
  provider?: string;
  model?: string;
  api_key_id?: string;
}
export interface TotpRecord {
  member_id: string;
  secret: string;
  enabled: boolean;
  recovery_hashes: string[];
  last_used_step: number | null;
}
export interface OidcStateRecord {
  state_hash: string;
  provider: string;
  nonce: string;
  code_verifier: string;
  redirect_uri: string;
  expires_at: string;
}
export interface HealthSampleInput {
  probe_name: string;
  role: 'collector' | 'query' | 'worker';
  sampled_at: string;
  live: boolean;
  ready: boolean;
  revision: number | null;
  metrics: { metric: string; labels: string; value: number }[];
}
export interface OnboardingStatus {
  verified: boolean;
  first_signal_id: string | null;
  first_signal_kind: string | null;
  first_received_at: string | null;
}
export interface ConnectionUsage {
  services: { service: string; kind: string; count: number; last_at: string }[];
  receipts: {
    service: string;
    source: string;
    credential: string;
    kind: string;
    count: number;
    last_at: string;
  }[];
  queries: { credential: string; count: number; last_at: string }[];
}
export interface ConsoleStore {
  connections(
    input: {
      project: string;
      environment: string;
      services: string[];
      kinds: string[];
      readers: { id: string; since?: string }[];
    },
    op: OperationOptions,
  ): Promise<ConnectionUsage>;
  credentials(
    login: string,
    op: OperationOptions,
  ): Promise<{ member: Member; digest: string } | null>;
  login(
    member: Member,
    digest: string,
    expires: string,
    days: number,
    op: OperationOptions,
  ): Promise<void>;
  logout(digest: string, op: OperationOptions): Promise<void>;
  session(
    digest: string,
    op: OperationOptions,
  ): Promise<{ member: Member; expires_at: string } | null>;
  member(id: string, op: OperationOptions): Promise<Member | null>;
  members(input: Listing, op: OperationOptions): Promise<Member[]>;
  create(
    input: MemberSettings & { login: string; digest: string },
    staff: StaffRequest | null,
    op: OperationOptions,
  ): Promise<Member>;
  update(
    id: string,
    version: number,
    patch: MemberSettings | { digest: string; reset: boolean },
    staff: StaffRequest,
    op: OperationOptions,
  ): Promise<Member>;
  audit(input: Listing, op: OperationOptions): Promise<Record<string, unknown>[]>;
  record(
    staff: StaffRequest,
    action: string,
    project: string | null,
    result: string,
    op: OperationOptions,
  ): Promise<void>;
  favoriteBoard(
    access: BoardAccess,
    id: string,
    favorite: boolean,
    op: OperationOptions,
  ): Promise<void>;
  boards(
    access: BoardAccess,
    id: string | undefined,
    page: Listing,
    op: OperationOptions,
  ): Promise<Record<string, unknown>[]>;
  saveBoard(
    project: string,
    staff: StaffRequest,
    id: string | undefined,
    version: number | undefined,
    board: Board | null,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
  jobs(
    access: ProductAccess,
    page: Listing,
    op: OperationOptions,
  ): Promise<Record<string, unknown>[]>;
  report(
    report: Report,
    input: MonitorQuery,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
  llmReport?(
    report: LlmReportKind,
    input: LlmQuery,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
  getTotp?(memberId: string, op: OperationOptions): Promise<TotpRecord | null>;
  saveTotp?(
    memberId: string,
    input: { secret: string; enabled: boolean; recovery_hashes: string[] },
    staff: StaffRequest,
    op: OperationOptions,
  ): Promise<void>;
  consumeTotpStep?(memberId: string, step: number, op: OperationOptions): Promise<boolean>;
  consumeRecoveryHash?(memberId: string, hash: string, op: OperationOptions): Promise<boolean>;
  disableTotp?(memberId: string, staff: StaffRequest, op: OperationOptions): Promise<void>;
  saveOidcState?(input: OidcStateRecord, op: OperationOptions): Promise<void>;
  consumeOidcState?(
    stateHash: string,
    nonce: string,
    op: OperationOptions,
  ): Promise<OidcStateRecord | null>;
  linkIdentity?(
    provider: string,
    subject: string,
    memberId: string,
    staff: StaffRequest,
    op: OperationOptions,
  ): Promise<void>;
  findMemberByIdentity?(
    provider: string,
    subject: string,
    op: OperationOptions,
  ): Promise<Member | null>;
  recordHealthSamples?(
    samples: HealthSampleInput[],
    retentionDays: number,
    op: OperationOptions,
  ): Promise<number>;
  listHealthSamples?(
    input: { probe_name?: string; from?: string; to?: string; limit: number },
    op: OperationOptions,
  ): Promise<(HealthSampleInput & { id: string })[]>;
  onboardingStatus?(access: ProductAccess, op: OperationOptions): Promise<OnboardingStatus>;
}
