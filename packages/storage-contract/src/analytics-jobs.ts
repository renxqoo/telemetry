import type {
  AnalyticsFunnelQuery,
  AnalyticsRetentionQuery,
  AnalyticsPathQuery,
  AnalysisModelQuery,
  AnalyticsGenericQuery,
  AudienceQuery,
  OperationOptions,
  ProductAccess,
} from './index.js';

export function reportRetentionDays(auditDays: number) {
  return Math.min(auditDays, 30);
}

export interface OperationsReport {
  environment: string;
  from: string;
  to: string;
  service?: string;
  definition_version: number;
  rules: { view: string[]; leave: string[] };
  group_by: 'template' | 'content';
  page_key?: string | null;
  content_id?: string | null;
  page_url?: string;
  mapping?: 'resolved' | 'static' | 'missing' | 'unlisted' | 'unmapped' | 'conflict';
  goal?: string;
  channel?: string;
}
export type AnalyticsTask =
  | { kind: 'pages'; input: OperationsReport }
  | { kind: 'indicators'; input: OperationsReport }
  | { kind: 'retention'; input: AnalyticsRetentionQuery }
  | { kind: 'path'; input: AnalyticsPathQuery }
  | { kind: 'query'; input: AnalyticsGenericQuery }
  | { kind: 'audience'; input: AudienceQuery }
  | { kind: 'model'; input: AnalysisModelQuery }
  | {
      kind: 'governance';
      input: {
        environment: string;
        from: string;
        to: string;
        service?: string;
        include_events?: boolean;
      };
    }
  | { kind: 'funnel'; input: AnalyticsFunnelQuery };

export interface AnalysisJob {
  id: string;
  ticket: string;
  task: AnalyticsTask;
  access: ProductAccess;
  interval_seconds?: number;
}
export interface AnalysisSchedule {
  name?: string;
  interval_seconds?: number;
}
export interface AnalysisPage {
  version?: number;
  after_user_id?: string;
  limit: number;
  changes: boolean;
}
export interface MigrationSource {
  version: number;
  state: string;
  task: AnalyticsTask;
  result: Record<string, unknown>;
  rollback_version: number | null;
}
export type ReportChange =
  | { action: 'apply'; task: AnalyticsTask; result: unknown }
  | { action: 'rollback' | 'seal'; source_version: number };
export interface AnalyticsJobs {
  references(
    version: number,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<{ reports: number; subscriptions: number; panels: number | null }>;
  migrationSource(
    id: string,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<MigrationSource>;
  changeReport(
    id: string,
    version: number,
    change: ReportChange,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<{ version: number }>;
  enqueue(
    task: AnalyticsTask,
    schedule: AnalysisSchedule,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<{ id: string }>;
  claim(op: OperationOptions): Promise<AnalysisJob | null>;
  finish(
    job: AnalysisJob,
    output: { result?: unknown; members?: string[]; error?: string },
    op: OperationOptions,
  ): Promise<void>;
  read(
    id: string,
    page: AnalysisPage,
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
  markRead(id: string, version: number, access: ProductAccess, op: OperationOptions): Promise<void>;
  action(
    id: string,
    action: 'retry' | 'cancel' | 'refresh',
    access: ProductAccess,
    op: OperationOptions,
  ): Promise<void>;
}
