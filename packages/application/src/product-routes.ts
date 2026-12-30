import { registerMonitoring, deliveryList } from './monitoring-routes.js';
import { registerLlmRoutes } from './llm-routes.js';
import {
  parse as consoleParse,
  search,
  pageFor,
  pageFields as definitionListFields,
} from './console-page.js';
import {
  alertOptions,
  alertPatches,
  validateAlertOptions,
} from '../../protocol/src/alert-settings.js';
import { isAnalysisKind } from '../../protocol/src/analysis-alert.js';
import { governanceQuery, candidateProject, governanceReport } from './event-governance.js';
import { eventCatalogFields, validVisualTransition } from './event-catalog.js';
import { definitions, definitionDraft, publishDefinition } from './definitions.js';
import { operations, operationsQuery } from './operations.js';
import { pageRules } from '../../protocol/src/page.js';
import { byteLimit, inventory, inventoryQuery, operationalPage } from './inventory.js';
import { registerReplayRoutes } from './replay-routes.js';
import { registerAccountRoutes } from './account-routes.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  analysisOwner,
  enqueueAnalysis,
  registerJobRoutes,
  withConsoleRetention,
} from './analytics-jobs.js';
import { gzipSync } from 'node:zlib';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  formatCsvCell,
  isValidInstant,
  projectIdSchema,
  sanitizeFrameFile,
  utf8Bytes,
  uuidSchema,
} from '../../protocol/src/index.js';
import type { AlertChannel, AlertRule } from '../../protocol/src/types.js';
import { emptyTracePolicy } from '../../protocol/src/traces/types.js';
import type {
  ActivityCursor,
  IssuePageKey,
  OperationOptions,
  ProductAccess,
  TelemetryStore,
} from '../../storage-contract/src/index.js';
import {
  accountPermissions,
  scopeSettings,
  credentialName,
  eventQuotaSchema,
  resourceQuotas,
  logRules,
  retentionPatchSchema,
  validateConfiguration,
  type CompiledAccount,
  type ConfigManager,
  type Configuration,
} from './config.js';
import { audienceDefinitionSchema, audienceQuerySchema, audienceFields } from './audience.js';
import { cursorCodec, type CursorKey } from './cursor.js';
import { HttpError } from './errors.js';
import { getRequestId, jsonResponse, queryParam, requestPathWithQuery } from './http.js';
import { queryAccount, staffFor } from './staff.js';
import { tracePolicySchema } from './trace-config.js';
import { compiledProjectPolicy, hash, sha256Hex } from './security.js';
import { symbolicateStoredEvents } from './symbolicate.js';
import { validateAlertChannelUrl } from './worker.js';

export interface ProductRoutesRuntime {
  app: Hono;
  config: ConfigManager;
  store: TelemetryStore;
  cursorKeys: CursorKey[];
  adminTokenSha256?: string;
  allowPrivateWebhooks?: boolean;
  now(this: void): number;
  context(request: Request): { configuration: Configuration; route: string };
  readJson(request: Request, maxBytes?: number): Promise<unknown>;
  operation<T>(
    request: Request,
    work: (options: OperationOptions) => Promise<T>,
    write?: boolean,
  ): Promise<T>;
  consumeQueryQuota(
    configuration: Configuration,
    projectId: string,
    cost: number,
    rate: number,
    burst: number,
  ): void;
}

const alertChannelSchema = z.strictObject({
  type: z.enum(['webhook', 'feishu', 'dingtalk', 'slack', 'email']),
  url: z.string().min(1).max(2048),
  secret: z.string().min(1).max(256).optional(),
});

const alertChannelUpdateSchema = z.strictObject({
  type: z.enum(['webhook', 'feishu', 'dingtalk', 'slack', 'email']),
  url: z.string().min(1).max(2048),
  secret: z.string().max(256).nullable().optional(),
});

const alertSourceSchema = z.enum(['server', 'browser', 'all']);

const alertRuleCreateSchema = z.strictObject({
  ...alertOptions,
  environment: z.string().min(1).max(32),
  name: z.string().min(1).max(128),
  enabled: z.boolean().default(true),
  kind: z.enum([
    'new_issue',
    'issue_regression',
    'error_threshold',
    'trace_latency',
    'event_threshold',
    'event_drop',
    'behavior_anomaly',
    'log_threshold',
    'audience_change',
    'data_quality',
  ]),
  source: alertSourceSchema.optional(),
  service: z.string().min(1).max(64).optional(),
  event_name: z.string().min(1).max(64).optional(),
  threshold_value: z.number().positive().finite().optional(),
  window_seconds: z.number().int().min(60).max(86400).default(300),
  cooldown_seconds: z.number().int().min(0).max(86400).default(300),
  channels: z.array(alertChannelSchema).min(1).max(10),
});

const alertRuleUpdateSchema = z.strictObject({
  ...alertPatches,
  name: z.string().min(1).max(128).optional(),
  enabled: z.boolean().optional(),
  source: alertSourceSchema.optional(),
  service: z.string().min(1).max(64).nullable().optional(),
  event_name: z.string().min(1).max(64).nullable().optional(),
  threshold_value: z.number().positive().finite().nullable().optional(),
  window_seconds: z.number().int().min(60).max(86400).optional(),
  cooldown_seconds: z.number().int().min(0).max(86400).optional(),
  channels: z.array(alertChannelUpdateSchema).min(1).max(10).optional(),
});

const issuePatchSchema = z.strictObject({
  status: z.enum(['open', 'resolved', 'ignored']),
  resolved_in_release: z.string().min(1).max(128).optional(),
});

const scalarSchema = z.union([z.string().max(256), z.number().finite(), z.boolean(), z.null()]);

const analyticsFilterSchema = z.strictObject({
  field: z.string().min(1).max(128),
  op: z.enum(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists']),
  value: z.union([scalarSchema, z.array(scalarSchema).min(1).max(64)]).optional(),
});

const cohortFields = {
  tag: audienceFields.tag,
  segment: audienceFields.segment,
  snapshot_id: audienceFields.snapshot_id,
  snapshot_version: audienceFields.snapshot_version,
};
const instant = z.string().refine(isValidInstant);
const eventName = z
  .string()
  .min(1)
  .max(64)
  .refine((name) => !name.includes('\0'));
const eventList = z.array(eventName).min(1).max(32);
const pageFields = {
  limit: z.int().min(1).max(200).default(50),
  after_user_id: z
    .string()
    .min(1)
    .refine((id) => !id.includes('\0') && utf8Bytes(id) <= 128)
    .optional(),
};
const modelFields = {
  ...audienceFields,
  environment: z.string().min(1).max(32),
  from: instant.optional(),
  to: instant.optional(),
  service: z.string().min(1).max(64).optional(),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
};
const fieldName = z.string().min(1).max(128);
export const metricExpression = z.strictObject({
  operation: z.enum(['add', 'subtract', 'multiply', 'divide']).default('add'),
  terms: z
    .array(
      z
        .strictObject({
          events: eventList,
          metric: z.enum(['count', 'unique_users', 'sum', 'avg', 'min', 'max']),
          property: fieldName.optional(),
          filters: modelFields.filters,
        })
        .refine(
          (term) => Boolean(term.property) === !['count', 'unique_users'].includes(term.metric),
        ),
    )
    .min(1)
    .max(8),
});
const modelSchema = z.discriminatedUnion('model', [
  z.strictObject({
    ...modelFields,
    model: z.literal('lifecycle'),
    event_name: eventName.optional(),
    drilldown: z
      .strictObject({
        ...pageFields,
        state: z.enum(['new', 'active', 'dormant', 'churned', 'returning']),
      })
      .optional(),
  }),
  z.strictObject({
    ...modelFields,
    model: z.literal('sequence'),
    steps: z.array(eventName).min(2).max(8),
    mode: z.enum(['strict', 'ordered']).default('ordered'),
    window_seconds: z
      .int()
      .min(1)
      .max(30 * 86400)
      .default(86400),
    drilldown: z.strictObject(pageFields).optional(),
  }),
  z.strictObject({
    ...modelFields,
    model: z.literal('attribution'),
    touch_event: eventName,
    conversion_event: eventName,
    channel: fieldName.default('ctx.utm_source'),
    method: z.enum(['first', 'last', 'linear']).default('last'),
    value_property: fieldName.optional(),
    lookback_seconds: z
      .int()
      .min(1)
      .max(30 * 86400)
      .default(7 * 86400),
  }),
  z.strictObject({
    ...modelFields,
    model: z.literal('metric'),
    ...metricExpression.shape,
  }),
]);
const retentionOptions = z.strictObject({
  ...audienceFields,
  cohort_mode: z.enum(['first', 'every']).optional(),
  granularity: z.enum(['day', 'week', 'month']).optional(),
});

export const analyticsQuerySchema = z.strictObject({
  ...audienceFields,
  compare: z
    .enum(['previous_period', 'previous_week', 'previous_month', 'previous_year', 'custom'])
    .optional(),
  compare_from: instant.optional(),
  compare_to: instant.optional(),
  event_names: eventList.optional(),
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  event_name: z.string().min(1).max(64).optional(),
  kind: z.enum(['event', 'error']).optional(),
  service: z.string().min(1).max(64).optional(),
  metric: z
    .enum([
      'count',
      'unique_users',
      'avg_per_user',
      'distinct_count',
      'sum',
      'avg',
      'min',
      'max',
      'p50',
      'p95',
      'p99',
    ])
    .default('count'),
  metric_property: z.string().min(1).max(128).optional(),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
  group_by: z.array(z.string().min(1).max(128)).max(3).optional(),
  granularity: z.enum(['minute', 'hour', 'day']).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

export const funnelSchema = z.strictObject({
  drilldown: z
    .strictObject({
      ...pageFields,
      step: z.int().min(1).max(8),
      status: z.enum(['converted', 'dropped']),
      group: z
        .string()
        .min(1)
        .max(256)
        .refine((group) => !group.includes('\0'))
        .optional(),
    })
    .optional(),
  ...cohortFields,
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  window_seconds: z
    .number()
    .int()
    .min(1)
    .max(30 * 86400)
    .default(3600),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
  join_property: z.string().min(1).max(128).optional(),
  group_by: z.string().min(1).max(128).optional(),
  steps: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(64),
        service: z.string().min(1).max(64).optional(),
        filters: z.array(analyticsFilterSchema).max(16).optional(),
      }),
    )
    .min(2)
    .max(8),
});

export function canAnalyzeAudiences(identity: CompiledAccount) {
  return (
    identity.permissions.has('read:events') &&
    identity.project.services.every((service) => identity.services.has(service)) &&
    (identity.project.audiences?.tags ?? []).every((tag) =>
      tag.kind === 'trace'
        ? identity.permissions.has('read:traces')
        : tag.kind !== 'error' || identity.permissions.has('read:errors'),
    )
  );
}
function withObservation(data: object, identity: CompiledAccount, days: number, now: number) {
  if (!identity.memberVersion) return data;
  return {
    ...data,
    observed_at: new Date(now).toISOString(),
    available_from: new Date(now - days * 86400000).toISOString(),
  };
}
const analyticsSqlSchema = z.strictObject({
  environment: z.string().min(1).max(32),
  sql: z.string().min(1).max(8192),
  limit: z.number().int().min(1).max(5000).default(1000),
  format: z.enum(['json', 'csv']).default('json'),
});

export const retentionDrillSchema = z.strictObject({
  ...retentionOptions.shape,
  environment: z.string().min(1).max(32),
  service: z.string().min(1).max(64).optional(),
  from: instant.optional(),
  to: instant.optional(),
  cohort_event: eventName,
  return_event: eventName.optional(),
  periods: z.int().min(1).max(30).default(7),
  drilldown: z.strictObject({
    ...pageFields,
    cohort_day: z.iso.date().refine((day) => isValidInstant(day + 'T00:00:00.000Z')),
    period: z.int().min(0).max(30),
    status: z.enum(['cohort', 'retained', 'dropped']).default('retained'),
  }),
});
const pathNode = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => !v.includes('\0'));
export const analyticsPathSchema = z.strictObject({
  drilldown: z
    .strictObject({
      ...pageFields,
      step: z.int().min(1).max(8),
      node: pathNode,
      previous_node: pathNode.optional(),
    })
    .optional(),
  ...cohortFields,
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  direction: z.enum(['forward', 'backward']).default('forward'),
  mode: z.enum(['event', 'route']).default('event'),
  anchor_event: z.string().min(1).max(64),
  collapse_repeats: z.boolean().optional(),
  anchor_route: z.string().min(1).max(512).optional(),
  max_steps: z.number().int().min(2).max(8).default(5),
  session_gap_seconds: z.number().int().min(60).max(86400).default(1800),
  service: z.string().min(1).max(64).optional(),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

const analyticsDistributionSchema = z.strictObject({
  ...cohortFields,
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  event_name: z.string().min(1).max(64),
  kind: z.enum(['event', 'error']).optional(),
  service: z.string().min(1).max(64).optional(),
  mode: z.enum(['frequency', 'property']).default('frequency'),
  property: z.string().min(1).max(128).optional(),
  buckets: z.array(z.number().finite()).min(2).max(50).optional(),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
});

const analyticsIntervalSchema = z.strictObject({
  ...cohortFields,
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  start_event: z.string().min(1).max(64),
  end_event: z.string().min(1).max(64),
  start_filters: z.array(analyticsFilterSchema).max(16).optional(),
  end_filters: z.array(analyticsFilterSchema).max(16).optional(),
  join_property: z.string().min(1).max(128).optional(),
  window_seconds: z
    .number()
    .int()
    .min(1)
    .max(30 * 86400)
    .default(86400),
  service: z.string().min(1).max(64).optional(),
  buckets_ms: z.array(z.number().min(0).finite()).min(2).max(50).optional(),
});

const digitsPattern = /^\d+$/;
const sha256HexPattern = /^[a-f0-9]{64}$/i;

function parseStrictPositiveInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  if (!digitsPattern.test(raw)) throw new HttpError('invalid_request');
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new HttpError('invalid_request');
  return parsed;
}

function parseTimeRange(
  rawFrom: string | undefined,
  rawTo: string | undefined,
  nowMs: number,
  defaultWindowMs: number,
  maxWindowMs: number,
): { from: string; to: string } {
  const from = rawFrom ?? new Date(nowMs - defaultWindowMs).toISOString();
  const to = rawTo ?? new Date(nowMs + 1).toISOString();
  if (
    !isValidInstant(from) ||
    !isValidInstant(to) ||
    Date.parse(from) >= Date.parse(to) ||
    Date.parse(to) - Date.parse(from) > maxWindowMs
  ) {
    throw new HttpError('invalid_request');
  }
  return { from, to };
}

function sanitizeAlertRuleForResponse(rule: AlertRule) {
  return {
    ...rule,
    channels: rule.channels.map(({ type, secret }) => ({
      type,
      ...(secret ? { has_secret: true } : {}),
    })),
  };
}

function canManageAnalysisAlerts(identity: CompiledAccount) {
  return (
    (identity.permissions.has('manage:alerts') || identity.permissions.has('admin:control')) &&
    identity.project.services.every((service) => identity.services.has(service))
  );
}
function validateAnalysisRule(
  identity: CompiledAccount,
  body: {
    source?: string;
    service?: string | null;
    event_name?: string | null;
    threshold_value?: number | null;
  },
) {
  if (!canManageAnalysisAlerts(identity)) throw new HttpError('forbidden');
  if (
    (body.source !== undefined && body.source !== 'all') ||
    body.service != null ||
    body.event_name != null ||
    body.threshold_value != null
  )
    throw new HttpError('invalid_request');
}

function validateAlertRevision(
  identity: CompiledAccount,
  input: Parameters<typeof validateAlertOptions>[0],
) {
  if (
    (input.kind === 'log_threshold' && !identity.permissions.has('read:logs')) ||
    (input.kind === 'behavior_anomaly' && !identity.permissions.has('read:events'))
  )
    throw new HttpError('forbidden');
  if (!validateAlertOptions(input, compiledProjectPolicy(identity.project).redactKeys))
    throw new HttpError('invalid_request');
  if (!input.baseline) validateAlertThreshold(input.kind, input.threshold_value);
}
function validateAlertThreshold(
  kind: AlertRule['kind'],
  thresholdValue: number | null | undefined,
): void {
  const needsThreshold =
    kind === 'error_threshold' ||
    kind === 'trace_latency' ||
    kind === 'event_threshold' ||
    kind === 'event_drop';
  if (needsThreshold) {
    if (
      typeof thresholdValue !== 'number' ||
      !Number.isFinite(thresholdValue) ||
      thresholdValue <= 0
    ) {
      throw new HttpError('invalid_request');
    }
    if (kind === 'event_drop' && thresholdValue > 100) throw new HttpError('invalid_request');
  }
}

function formatAnalyticsCsv(columns: string[], rows: Record<string, unknown>[]): string {
  if (columns.length === 0) return '';
  const lines = [columns.map(formatCsvCell).join(',')];
  for (const row of rows) {
    lines.push(columns.map((col) => formatCsvCell(row[col])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

const sourceMapUploadSchema = z.strictObject({
  service: z.string().min(1).max(64),
  release: z.string().min(1).max(128),
  build_id: z.string().min(1).max(128),
  file_path: z.string().min(1).max(512),
  map: z.string().min(2),
});

const projectCreateSchema = z.strictObject({
  audiences: audienceDefinitionSchema.optional(),
  id: z
    .string()
    .refine((value) => projectIdSchema.safeParse(value).success)
    .optional(),
  name: z.string().min(1).max(128),
  policy_mode: z.enum(['standard', 'strict']).default('standard'),
  environments: z.array(z.string().min(1).max(32)).min(1).default(['production', 'staging']),
  services: z.array(z.string().min(1).max(64)).min(1).default(['web', 'api']),
  redact_keys: z.array(z.string().min(1).max(64)).max(64).default([]),
  browser_ip_quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ events_per_second: 60, burst: 120 }),
  ...eventCatalogFields,
  trace_policy: tracePolicySchema.optional(),
  logs: logRules,
  log_quota: eventQuotaSchema.optional(),
  resource_quotas: resourceQuotas,
  events: z.record(z.string(), z.record(z.string(), z.any())).default({}),
  error_policy: z
    .strictObject({
      properties: z.record(z.string(), z.any()).default({}),
      codes: z.array(z.string()).default([]),
      safe_messages: z.array(z.string()).default([]),
    })
    .default({ properties: {}, codes: [], safe_messages: [] }),
  quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(20),
    })
    .default({ events_per_second: 1000, burst: 2000 }),
  trace_quota: z
    .strictObject({
      spans_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ spans_per_second: 2000, burst: 4000 }),
  query_quota: z
    .strictObject({
      requests_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ requests_per_second: 200, burst: 400 }),
});

const projectPatchSchema = z.strictObject({
  environment_settings: scopeSettings,
  service_settings: scopeSettings,
  audiences: audienceDefinitionSchema.optional(),
  name: z.string().min(1).max(128).optional(),
  policy_mode: z.enum(['standard', 'strict']).optional(),
  environments: z.array(z.string().min(1).max(32)).min(1).optional(),
  services: z.array(z.string().min(1).max(64)).min(1).optional(),
  redact_keys: z.array(z.string().min(1).max(64)).max(64).optional(),
  browser_ip_quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .optional(),
  ...eventCatalogFields,
  trace_policy: tracePolicySchema.optional(),
  logs: logRules,
  log_quota: eventQuotaSchema.optional(),
  resource_quotas: resourceQuotas,
  events: z.record(z.string(), z.record(z.string(), z.any())).optional(),
  error_policy: z
    .strictObject({
      properties: z.record(z.string(), z.any()).default({}),
      codes: z.array(z.string()).default([]),
      safe_messages: z.array(z.string()).default([]),
    })
    .optional(),
  quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(20),
    })
    .optional(),
  trace_quota: z
    .strictObject({
      spans_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .optional(),
  query_quota: z
    .strictObject({
      requests_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .optional(),
});

const registration = z
  .strictObject({
    environment: z
      .strictObject({
        id: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,31}$/),
        name: z.string().trim().min(1).max(80),
      })
      .optional(),
    service: z
      .strictObject({
        id: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/),
        name: z.string().trim().min(1).max(80),
      })
      .optional(),
  })
  .optional();
function registerScopes(
  target: Configuration['projects'][number],
  input: z.infer<typeof registration>,
  environments: string[],
  services: string[],
) {
  for (const [field, ids, items] of [
    ['environment', environments, target.environments],
    ['service', services, target.services],
  ] as const) {
    const extra = input?.[field];
    const key = field === 'environment' ? 'environment_settings' : 'service_settings';
    if (extra) {
      if (!ids.includes(extra.id) || items.includes(extra.id))
        throw new HttpError('invalid_request');
      items.push(extra.id);
      (target[key] ??= []).push(extra);
    }
    if (target[key]?.some((s) => s.disabled && ids.includes(s.id)))
      throw new HttpError('invalid_request');
  }
}
const browserKeyCreateSchema = z.strictObject({
  display_name: credentialName,
  registration,
  key: z.string().min(1).max(128).optional(),
  environment: z.string().min(1).max(32),
  service: z.string().min(1).max(64),
  origins: z.array(z.string().min(1)).min(1),
  allow_logs: z.boolean().optional(),
  allow_replay: z.boolean().optional(),
});

const serviceAccountCreateSchema = z.strictObject({
  display_name: credentialName,
  registration,
  key_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  environments: z.array(z.string().min(1).max(32)).min(1),
  services: z.array(z.string().min(1).max(64)).min(1),
  permissions: accountPermissions,
});

const settingsPatchSchema = z.strictObject({
  endpoints: z.array(z.string().min(1)).min(1).optional(),
  trusted_proxies: z.array(z.string()).optional(),
  retention: retentionPatchSchema.optional(),
});

function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError('invalid_request');
  return parsed.data;
}

function cloneConfigMutable(configuration: Configuration): Record<string, any> {
  return JSON.parse(JSON.stringify(configuration)) as Record<string, any>;
}

export function registerProductRoutes(runtime: ProductRoutesRuntime) {
  const { app, store, config } = runtime;
  const activityCursor = cursorCodec<ActivityCursor>(runtime.cursorKeys, () => runtime.now());
  const issueCursor = cursorCodec<IssuePageKey>(runtime.cursorKeys, () => runtime.now());
  let activeHeavyAnalytics = 0;

  async function runHeavyAnalytics<T>(
    request: Request,
    configuration: Configuration,
    work: (op: OperationOptions) => Promise<T>,
    heavy = true,
  ): Promise<T> {
    if (!heavy) return runtime.operation(request, work);
    const limit = Math.min(
      configuration.limits.max_concurrent,
      Math.max(4, Math.floor(configuration.limits.max_concurrent / 16)),
    );
    if (activeHeavyAnalytics >= limit) throw new HttpError('overloaded');
    activeHeavyAnalytics += 1;
    try {
      return await runtime.operation(request, work);
    } finally {
      activeHeavyAnalytics -= 1;
    }
  }

  function authorizeAny(
    request: Request,
    requiredAny: readonly string[],
  ): { configuration: Configuration; identity: CompiledAccount } {
    const { configuration } = runtime.context(request);
    const identity = queryAccount(configuration, request);
    if (!requiredAny.some((perm) => identity.permissions.has(perm)))
      throw new HttpError('forbidden');
    runtime.consumeQueryQuota(
      configuration,
      identity.project.id,
      1,
      identity.project.query_quota.requests_per_second,
      identity.project.query_quota.burst,
    );
    const { route } = runtime.context(request);
    const bucket =
      route.startsWith('/v1/analytics/') || route.startsWith('/v1/monitoring/')
        ? 'analytics'
        : (route === '/v1/replays' || route.startsWith('/v1/replays/')) &&
            request.method !== 'DELETE'
          ? 'replay_reads'
          : undefined;
    const budget = bucket && identity.project.resource_quotas?.[bucket];
    if (budget)
      runtime.consumeQueryQuota(
        configuration,
        identity.project.id + ':' + bucket,
        1,
        budget.per_second,
        budget.burst,
      );
    return { configuration, identity };
  }

  function authorizeAdmin(
    request: Request,
    requireGlobal = false,
  ): {
    configuration: Configuration;
    actorKeyId: string;
    scopedProjectId?: string;
  } {
    const { configuration } = runtime.context(request);
    const authHeader = request.headers.get('authorization') ?? '';
    if (
      runtime.adminTokenSha256 &&
      sha256HexPattern.test(runtime.adminTokenSha256) &&
      authHeader.startsWith('Bearer ')
    ) {
      const token = authHeader.slice(7).trim();
      if (token.length >= 32) {
        const expected = Buffer.from(runtime.adminTokenSha256, 'hex');
        const actual = Buffer.from(sha256Hex(token), 'hex');
        if (
          expected.length === 32 &&
          expected.length === actual.length &&
          timingSafeEqual(expected, actual)
        ) {
          return { configuration, actorKeyId: 'bootstrap-admin' };
        }
      }
    }
    const staff = staffFor(request);
    if (staff?.member.platform && runtime.context(request).route.startsWith('/v1/admin/'))
      return { configuration, actorKeyId: staff.actor };
    const identity = queryAccount(configuration, request);
    if (!identity.permissions.has('admin:control')) throw new HttpError('forbidden');
    if (requireGlobal) throw new HttpError('forbidden');
    return {
      configuration,
      actorKeyId: identity.account.key_id,
      scopedProjectId: identity.project.id,
    };
  }

  function assertProjectAdminScope(scopedProjectId: string | undefined, targetProjectId: string) {
    if (scopedProjectId !== undefined && scopedProjectId !== targetProjectId) {
      throw new HttpError('forbidden');
    }
  }

  function resolveAudience(
    identity: CompiledAccount,
    body: { tag?: string; segment?: string; snapshot_id?: string; snapshot_version?: number },
    access: ProductAccess,
  ) {
    if (!canAnalyzeAudiences(identity)) throw new HttpError('forbidden');
    const definition = identity.project.audiences ?? { tags: [], segments: [] };
    if (
      (body.tag && !definition.tags.some((tag) => tag.name === body.tag)) ||
      (body.segment && !definition.segments.some((segment) => segment.name === body.segment))
    )
      throw new HttpError('invalid_request');
    const extra: ('error' | 'span')[] = [];
    if (definition.tags.some((tag) => tag.kind === 'trace')) extra.push('span');
    if (definition.tags.some((tag) => tag.kind === 'error')) extra.push('error');
    access.audienceKinds = extra;
    if (body.snapshot_version && !body.snapshot_id) throw new HttpError('invalid_request');
    return {
      definition,
      tag: body.tag,
      segment: body.segment,
      snapshot_id: body.snapshot_id,
      snapshot_version: body.snapshot_version,
    };
  }

  function selectAudience(
    identity: CompiledAccount,
    body: { tag?: string; segment?: string; snapshot_id?: string; snapshot_version?: number },
    access: ProductAccess,
    configuration: Configuration,
    range: { from: string; to: string },
    members = false,
  ) {
    const audience =
      body.tag || body.segment || body.snapshot_id || body.snapshot_version
        ? resolveAudience(identity, body, access)
        : undefined;
    if (audience && Date.parse(range.to) - Date.parse(range.from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    if (audience || members)
      access.queryDigest = hash({
        route: access.queryDigest,
        body: Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)),
        range,
        revision: configuration.revision,
      });
    return audience;
  }

  function readCohort(request: Request) {
    return parseBody(z.strictObject(cohortFields), {
      tag: queryParam(request.url, 'tag'),
      segment: queryParam(request.url, 'segment'),
      snapshot_id: queryParam(request.url, 'snapshot_id'),
      snapshot_version: queryParam(request.url, 'snapshot_version'),
    });
  }

  function buildProductAccess(
    request: Request,
    configuration: Configuration,
    identity: CompiledAccount,
    environment: string,
    service?: string,
    overrideKinds?: readonly ('event' | 'error' | 'span')[],
  ): ProductAccess {
    if (!environment || !identity.environments.has(environment)) throw new HttpError('forbidden');
    if (service && !identity.services.has(service)) throw new HttpError('forbidden');
    const derivedKinds: ('event' | 'error' | 'span')[] = [];
    if (identity.permissions.has('read:events')) derivedKinds.push('event');
    if (identity.permissions.has('read:errors')) derivedKinds.push('error');
    if (identity.permissions.has('read:traces')) derivedKinds.push('span');
    const allowWildcardService =
      identity.permissions.has('admin:control') ||
      identity.project.services.every((svc) => identity.services.has(svc));
    return {
      projectId: identity.project.id,
      jobScope: analysisOwner(identity, environment),
      memberVersion: identity.memberVersion,
      environment,
      allowedServices: identity.sortedServices,
      allowedKinds: overrideKinds ? [...overrideKinds] : derivedKinds,
      allowWildcardService,
      actorKeyId: identity.account.key_id,
      requestId: getRequestId(request),
      queryDigest: hash({ url: requestPathWithQuery(request.url), method: request.method }),
      auditRetentionDays: configuration.retention.audit_days,
    };
  }

  registerMonitoring(runtime, authorizeAny, buildAlertAccess, runHeavyAnalytics);
  registerLlmRoutes(runtime, authorizeAny, buildAlertAccess, runHeavyAnalytics);
  registerAccountRoutes(runtime, authorizeAdmin, authorizeAny, buildProductAccess);
  registerReplayRoutes(runtime, (request, environment, service, permission, additional) => {
    const { configuration, identity } = authorizeAny(request, [permission]);
    if (additional && !identity.permissions.has(additional)) throw new HttpError('forbidden');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      environment,
      service,
      additional === 'read:errors' ? ['error'] : [],
    );
    if (permission === 'read:replays') access.readReplays = true;
    return access;
  });

  app.get('/v1/issues', async (c) => {
    const request = c.req.raw;
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:errors', 'manage:issues']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const service = queryParam(request.url, 'service');
    const statusRaw = queryParam(request.url, 'status');
    const release = queryParam(request.url, 'release');
    const code = queryParam(request.url, 'code');
    const from = queryParam(request.url, 'from');
    const to = queryParam(request.url, 'to');
    const sortRaw = queryParam(request.url, 'sort') ?? 'last_seen';
    const limitRaw = queryParam(request.url, 'limit');
    const cursorRaw = queryParam(request.url, 'cursor');
    if (statusRaw && !['open', 'resolved', 'ignored'].includes(statusRaw))
      throw new HttpError('invalid_request');
    if (!['last_seen', 'count', 'first_seen'].includes(sortRaw))
      throw new HttpError('invalid_request');
    if (from && !isValidInstant(from)) throw new HttpError('invalid_request');
    if (to && !isValidInstant(to)) throw new HttpError('invalid_request');
    const limit = parseStrictPositiveInt(limitRaw, 50, 1, 200);
    const access = buildProductAccess(request, configuration, identity, environment, service, [
      'error',
    ]);
    const binding = hash({
      project: access.projectId,
      environment,
      services: access.allowedServices,
      service: service ?? null,
      status: statusRaw ?? null,
      release: release ?? null,
      code: code ?? null,
      from: from ?? null,
      to: to ?? null,
      sort: sortRaw,
      limit,
    });
    const decoded = cursorRaw ? issueCursor.decode(cursorRaw) : undefined;
    if (decoded && decoded.binding !== binding) throw new HttpError('invalid_cursor');
    const page = await runtime.operation(request, (op) =>
      store.issues!.findIssues(
        {
          service,
          status: statusRaw as 'open' | 'resolved' | 'ignored' | undefined,
          release,
          code,
          from,
          to,
          sort: sortRaw as 'last_seen' | 'count' | 'first_seen',
          limit,
          after: decoded?.after,
        },
        access,
        op,
      ),
    );
    const next_cursor = page.nextCursor
      ? issueCursor.encode({ binding, after: page.nextCursor, from: from ?? '', to: to ?? '' })
      : null;
    return jsonResponse({
      items: page.items,
      next_cursor,
      query_id: page.queryId,
      consistency: 'primary_committed',
      pagination: 'live-pagination',
    });
  });

  app.get('/v1/issues/:fingerprint', async (c) => {
    const request = c.req.raw;
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:errors', 'manage:issues']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const symbolicate = queryParam(request.url, 'symbolicate') === 'true';
    const fingerprint = c.req.param('fingerprint');
    if (!fingerprint || utf8Bytes(fingerprint) > 256) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, undefined, [
      'error',
    ]);
    const detail = await runtime.operation(request, (op) =>
      store.issues!.getIssue(fingerprint, access, op),
    );
    if (!detail) throw new HttpError('not_found');
    if (symbolicate && store.sourcemaps && detail.recent_events.length) {
      detail.recent_events = await runtime.operation(request, (op) =>
        symbolicateStoredEvents(detail.recent_events, store.sourcemaps, op),
      );
    }
    return jsonResponse(detail);
  });

  app.patch('/v1/issues/:fingerprint', async (c) => {
    const request = c.req.raw;
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:issues', 'admin:control']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const fingerprint = c.req.param('fingerprint');
    if (!fingerprint || utf8Bytes(fingerprint) > 256) throw new HttpError('invalid_request');
    const body = parseBody(issuePatchSchema, await runtime.readJson(request));
    const access = buildProductAccess(request, configuration, identity, environment, undefined, [
      'error',
    ]);
    const updated = await runtime.operation(
      request,
      (op) => store.issues!.updateIssue(fingerprint, body, access, op),
      true,
    );
    if (!updated) throw new HttpError('not_found');
    return jsonResponse(updated);
  });

  app.post('/v1/sourcemaps', async (c) => {
    const request = c.req.raw;
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'manage:sourcemaps',
      'admin:control',
    ]);
    const body = parseBody(
      sourceMapUploadSchema,
      await runtime.readJson(request, 16 * 1024 * 1024),
    );
    if (!identity.services.has(body.service)) throw new HttpError('forbidden');
    const filePath = sanitizeFrameFile(body.file_path);
    if (!filePath) throw new HttpError('invalid_request');
    const mapBytes = Buffer.from(body.map, 'utf8');
    if (mapBytes.byteLength > 16 * 1024 * 1024) throw new HttpError('payload_too_large');
    let parsedMap: { version?: unknown };
    try {
      parsedMap = JSON.parse(body.map) as { version?: unknown };
    } catch {
      throw new HttpError('invalid_request');
    }
    if (parsedMap.version !== 3) throw new HttpError('invalid_request');
    const gz = gzipSync(mapBytes);
    const sha = sha256Hex(mapBytes);
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      identity.account.environments[0]!,
      body.service,
    );
    const result = await runtime.operation(
      request,
      (op) =>
        store.sourcemaps!.upsert(
          {
            service: body.service,
            release: body.release,
            build_id: body.build_id,
            file_path: filePath,
            content_gzip: gz,
            byte_size: mapBytes.byteLength,
            sha256: sha,
            retention_days: configuration.retention.event_days,
          },
          access,
          op,
        ),
      true,
    );
    return jsonResponse(result);
  });

  app.get('/v1/sourcemaps', async (c) => {
    const request = c.req.raw;
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:sourcemaps',
      'admin:control',
    ]);
    const service = queryParam(request.url, 'service');
    const release = queryParam(request.url, 'release');
    const build_id = queryParam(request.url, 'build_id');
    const limitRaw = queryParam(request.url, 'limit');
    const limit = parseStrictPositiveInt(limitRaw, 100, 1, 200);
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      identity.account.environments[0]!,
      service,
    );
    const items = await runtime.operation(request, (op) =>
      store.sourcemaps!.list({ service, release, build_id, limit }, access, op),
    );
    return jsonResponse({ items });
  });

  app.delete('/v1/sourcemaps', async (c) => {
    const request = c.req.raw;
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'manage:sourcemaps',
      'admin:control',
    ]);
    const service = queryParam(request.url, 'service') ?? '';
    const release = queryParam(request.url, 'release') ?? '';
    const build_id = queryParam(request.url, 'build_id') ?? '';
    const rawFilePath = queryParam(request.url, 'file_path') ?? '';
    const file_path = sanitizeFrameFile(rawFilePath);
    if (!service || !release || !build_id || !file_path) throw new HttpError('invalid_request');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      identity.account.environments[0]!,
      service,
    );
    const removed = await runtime.operation(
      request,
      (op) => store.sourcemaps!.remove({ service, release, build_id, file_path }, access, op),
      true,
    );
    if (!removed) throw new HttpError('not_found');
    return jsonResponse({ deleted: true });
  });

  const gridSize = z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .pipe(z.int().max(100))
    .default(20);
  const heatmap = z.strictObject({
    environment: z.string().min(1).max(32),
    service: z.string().min(1).max(64),
    page_id: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
    columns: gridSize,
    rows: gridSize,
    from: z.string().optional(),
    to: z.string().optional(),
  });
  app.get('/v1/analytics/heatmap', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const search = new URL(request.url).searchParams;
    const raw = Object.fromEntries(search);
    if (search.size !== Object.keys(raw).length) throw new HttpError('invalid_request');
    const { environment, from, to, ...input } = parseBody(heatmap, raw);
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      environment,
      input.service,
      ['event'],
    );
    const range = parseTimeRange(from, to, runtime.now(), 86400000, 31 * 86400000);
    const analytics = store.analytics;
    if (!analytics) throw new HttpError('storage_unavailable');
    const cells = await runHeavyAnalytics(request, configuration, (op) =>
      analytics.heatmap({ ...input, ...range }, access, op),
    );
    return jsonResponse({
      ...input,
      range,
      total: cells.reduce((total, cell) => total + cell.clicks, 0),
      cells,
    });
  });

  app.get('/v1/analytics/timeseries', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'read:traces',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const service = queryParam(request.url, 'service');
    const event_name = queryParam(request.url, 'event_name');
    const granularity = (queryParam(request.url, 'granularity') ?? 'hour') as 'hour' | 'day';
    if (granularity !== 'hour' && granularity !== 'day') throw new HttpError('invalid_request');
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from'),
      queryParam(request.url, 'to'),
      runtime.now(),
      86400000,
      90 * 86400000,
    );
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const audience = selectAudience(identity, readCohort(request), access, configuration, {
      from,
      to,
    });
    return jsonResponse(
      await runHeavyAnalytics(
        request,
        configuration,
        (op) =>
          store.analytics!.timeseries(
            { audience, from, to, granularity, service, event_name },
            access,
            op,
          ),
        Boolean(audience),
      ),
    );
  });

  app.get('/v1/analytics/top', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'read:traces',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const kind = (queryParam(request.url, 'kind') ?? 'events') as 'events' | 'errors' | 'spans';
    if (!['events', 'errors', 'spans'].includes(kind)) throw new HttpError('invalid_request');
    const requiredPerm =
      kind === 'spans' ? 'read:traces' : kind === 'errors' ? 'read:errors' : 'read:events';
    if (!identity.permissions.has(requiredPerm)) throw new HttpError('forbidden');
    const service = queryParam(request.url, 'service');
    const limit = parseStrictPositiveInt(queryParam(request.url, 'limit'), 20, 1, 100);
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from'),
      queryParam(request.url, 'to'),
      runtime.now(),
      86400000,
      90 * 86400000,
    );
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const audience = selectAudience(identity, readCohort(request), access, configuration, {
      from,
      to,
    });
    if (audience && kind !== 'events') throw new HttpError('invalid_request');
    const items = await runHeavyAnalytics(
      request,
      configuration,
      (op) => store.analytics!.top({ audience, from, to, kind, service, limit }, access, op),
      Boolean(audience),
    );
    return jsonResponse({ kind, range: { from, to }, items });
  });

  for (const report of ['pages', 'indicators', 'visits', 'visitors', 'journey'] as const) {
    app.post('/v1/analytics/' + report, async (c) => {
      const request = c.req.raw;
      const { configuration, identity } = authorizeAny(request, ['read:events']);
      const aggregate = report === 'pages' || report === 'indicators';
      if (!aggregate && !identity.permissions.has('read:journeys'))
        throw new HttpError('forbidden');
      const q = parseBody(operationsQuery, await runtime.readJson(request));
      if (aggregate && (q.user_id || q.subject_ref || q.session_ref || q.status || q.outcome))
        throw new HttpError('invalid_request');
      if (report === 'journey' && !q.user_id && !q.subject_ref && !q.session_ref)
        throw new HttpError('invalid_request');
      const access = buildProductAccess(request, configuration, identity, q.environment, q.service);
      access.readLogs = !aggregate && identity.permissions.has('read:logs');
      const project = identity.project;
      const definition = definitions(project, q.environment, q.definition_version);
      const input = {
        environment: q.environment,
        from: q.from,
        to: q.to,
        service: q.service,
        group_by: q.group_by,
        page_key: q.page_key,
        content_id: q.content_id,
        mapping: q.mapping,
        channel: q.channel,
        goal: q.goal,
        rules: definition.rules,
        definition_version: definition.version,
      };
      if (!store.analytics) throw new HttpError('storage_unavailable');
      if (report === 'pages' || report === 'indicators') {
        if (q.cursor && queryParam(request.url, 'async')) throw new HttpError('invalid_request');
        const queued = await enqueueAnalysis(runtime, request, { kind: report, input }, access);
        if (queued) return queued;
      }
      const page = operationalPage(runtime, access, q, configuration.revision, report);
      const result = await runHeavyAnalytics(request, configuration, (op) =>
        operations(
          store.analytics!,
          project,
          access,
          op,
          report,
          input,
          page.asOf,
          aggregate ? undefined : { secret: runtime.cursorKeys[0]!.secret, query: q },
        ),
      );
      return jsonResponse({ ...result, ...page.wrap<unknown>(result.rows) });
    });
  }
  app.post('/v1/analytics/inventory', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const input = parseBody(inventoryQuery, await runtime.readJson(request));
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      input.environment,
      input.service,
    );
    access.readLogs = identity.permissions.has('read:logs');
    const page = operationalPage(runtime, access, input, configuration.revision, 'inventory');
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const facts = await runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.facts(
        { ...input, as_of: page.asOf, max_bytes: byteLimit(identity.project) },
        access,
        op,
      ),
    );
    const definition = definitions(identity.project, input.environment);
    const services = input.service ? [input.service] : access.allowedServices;
    const rows = inventory(facts, identity.project, definition, input.sheet, services);
    return jsonResponse({
      ...page.wrap<unknown>(rows),
      definition_version: definition.version,
      sheet: input.sheet,
      services,
      signals: [
        'event',
        ...(access.allowedKinds?.includes('error') ? ['error'] : []),
        ...(access.readLogs ? ['log'] : []),
      ],
      observed: facts.length,
      range: { from: input.from, to: input.to },
      time_field: input.time_field,
    });
  });

  app.post('/v1/analytics/governance', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const input = parseBody(governanceQuery, await runtime.readJson(request));
    if (input.candidate && !identity.permissions.has('admin:control'))
      throw new HttpError('forbidden');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      input.environment,
      input.service,
      ['event'],
    );
    const project = candidateProject(configuration, identity.project, input);
    if (input.candidate && queryParam(request.url, 'async')) throw new HttpError('invalid_request');
    const queued = await enqueueAnalysis(runtime, request, { kind: 'governance', input }, access);
    if (queued) return queued;
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (operation) =>
        governanceReport(store, project, configuration.revision, input, access, operation),
      ),
    );
  });

  app.post('/v1/analytics/model', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(modelSchema, await runtime.readJson(request));
    const range = parseTimeRange(body.from, body.to, runtime.now(), 7 * 86400000, 30 * 86400000);
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
      ['event'],
    );
    const audience = selectAudience(identity, body, access, configuration, range, true);
    const input = { ...body, ...range, audience };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'model', input }, access);
    if (queued) return queued;
    const response = await runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.model(input, access, op),
    );
    return jsonResponse(
      response.model === 'metric'
        ? withConsoleRetention(
            response,
            identity,
            configuration.retention.event_days,
            runtime.now(),
          )
        : response,
    );
  });

  app.post('/v1/analytics/funnel', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(funnelSchema, await runtime.readJson(request));
    const { from, to } = parseTimeRange(
      body.from,
      body.to,
      runtime.now(),
      7 * 86400000,
      30 * 86400000,
    );
    if (
      body.drilldown &&
      (body.drilldown.step > body.steps.length ||
        (body.drilldown.status === 'dropped' && body.drilldown.step === body.steps.length) ||
        (body.drilldown.group && !body.group_by))
    )
      throw new HttpError('invalid_request');
    for (const step of body.steps) {
      if (step.service && !identity.services.has(step.service)) throw new HttpError('forbidden');
    }
    const access = buildProductAccess(request, configuration, identity, body.environment);
    const audience = selectAudience(
      identity,
      body,
      access,
      configuration,
      { from, to },
      Boolean(body.drilldown),
    );
    const input: import('../../storage-contract/src/index.js').AnalyticsFunnelQuery = {
      audience,
      drilldown: body.drilldown,
      from,
      to,
      window_seconds: body.window_seconds,
      steps: body.steps,
      filters: body.filters,
      join_property: body.join_property,
      group_by: body.group_by,
    };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'funnel', input }, access);
    if (queued) return queued;
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.funnel(input, access, op),
      ),
    );
  });

  app.post('/v1/analytics/query', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const body = parseBody(analyticsQuerySchema, await runtime.readJson(request));
    if (
      body.time_zone &&
      !body.granularity &&
      !body.tag &&
      !body.segment &&
      !['previous_week', 'previous_month', 'previous_year'].includes(body.compare ?? '')
    )
      throw new HttpError('invalid_request');
    if (body.event_names && body.event_name) throw new HttpError('invalid_request');
    if (body.compare === 'custom') {
      if (!body.compare_from || !body.compare_to) throw new HttpError('invalid_request');
      parseTimeRange(body.compare_from, body.compare_to, runtime.now(), 86400000, 30 * 86400000);
    } else if (body.compare_from || body.compare_to) throw new HttpError('invalid_request');
    const hasReadEvents = identity.permissions.has('read:events');
    const hasReadErrors = identity.permissions.has('read:errors');
    if (body.kind === 'event' && !hasReadEvents) throw new HttpError('forbidden');
    if (body.kind === 'error' && !hasReadErrors) throw new HttpError('forbidden');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    const audience =
      body.tag || body.segment || body.snapshot_id || body.snapshot_version
        ? resolveAudience(identity, body, access)
        : undefined;
    if (audience && body.kind === 'error') throw new HttpError('invalid_request');
    const effectiveKind = audience
      ? 'event'
      : (body.kind ??
        (hasReadEvents && hasReadErrors ? undefined : hasReadEvents ? 'event' : 'error'));
    const { from, to } = parseTimeRange(body.from, body.to, runtime.now(), 86400000, 30 * 86400000);
    if (audience)
      access.queryDigest = hash({
        route: access.queryDigest,
        body,
        range: { from, to },
        revision: configuration.revision,
      });
    const input: import('../../storage-contract/src/index.js').AnalyticsGenericQuery = {
      from,
      to,
      event_name: body.event_name,
      kind: effectiveKind,
      service: body.service,
      metric: body.metric,
      metric_property: body.metric_property,
      time_field: body.time_field,
      time_zone: body.time_zone,
      compare: body.compare,
      compare_from: body.compare_from,
      compare_to: body.compare_to,
      event_names: body.event_names,
      audience,
      filters: body.filters,
      group_by: body.group_by,
      granularity: body.granularity,
      limit: body.limit,
    };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'query', input }, access);
    if (queued) return queued;
    const response = await runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.query(input, access, op),
    );
    return jsonResponse(
      withConsoleRetention(response, identity, configuration.retention.event_days, runtime.now()),
    );
  });

  app.get('/v1/users/:id/profile', async (c) => {
    const request = c.req.raw;
    if (!store.profiles) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!id || id.includes('\0') || utf8Bytes(id) > 128) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const profile = await runtime.operation(request, (op) => store.profiles!.get(id, access, op));
    if (!profile) throw new HttpError('not_found');
    return jsonResponse(profile);
  });

  app.get('/v1/users/:id/timeline', async (c) => {
    const request = c.req.raw;
    if (!store.profiles) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!id || id.includes('\0') || utf8Bytes(id) > 128) throw new HttpError('invalid_request');
    const service = queryParam(request.url, 'service');
    const orderRaw = queryParam(request.url, 'order') ?? 'desc';
    if (orderRaw !== 'asc' && orderRaw !== 'desc') throw new HttpError('invalid_request');
    const limit = parseStrictPositiveInt(queryParam(request.url, 'limit'), 100, 1, 500);
    const selected = queryParam(request.url, 'signals');
    const cursor = queryParam(request.url, 'cursor');
    if (cursor && !selected) throw new HttpError('invalid_cursor');
    const decoded = cursor ? activityCursor.decode(cursor) : undefined;
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from') ?? decoded?.from,
      queryParam(request.url, 'to') ?? decoded?.to,
      runtime.now(),
      30 * 86400000,
      90 * 86400000,
    );
    if (selected !== undefined) {
      if (!store.profiles.activity) throw new HttpError('storage_unavailable');
      const signals = parseBody(
        z
          .array(z.enum(['event', 'error', 'log', 'trace', 'replay']))
          .min(1)
          .max(5),
        selected.split(','),
      );
      if (new Set(signals).size !== signals.length) throw new HttpError('invalid_request');
      const permissions = {
        event: 'read:events',
        error: 'read:errors',
        log: 'read:logs',
        trace: 'read:traces',
        replay: 'read:replays',
      } as const;
      for (const kind of signals)
        if (!identity.permissions.has(permissions[kind])) throw new HttpError('forbidden');
      const access = buildProductAccess(request, configuration, identity, environment, service);
      access.readLogs = identity.permissions.has('read:logs');
      access.readReplays = identity.permissions.has('read:replays');
      const binding = hash({
        route: 'activity',
        owner: access.jobScope,
        id,
        from,
        to,
        service: service ?? null,
        signals,
        order: orderRaw,
      });
      if (decoded && decoded.binding !== binding) throw new HttpError('invalid_cursor');
      const page = await runtime.operation(request, (op) =>
        store.profiles!.activity!(
          {
            actorId: id,
            service,
            from,
            to,
            signals,
            order: orderRaw,
            limit,
            after: decoded?.after,
          },
          access,
          op,
        ),
      );
      return jsonResponse({
        items: page.items,
        geography: page.geography,
        range: { from, to },
        next_cursor: page.nextCursor
          ? activityCursor.encode({ binding, after: page.nextCursor, from, to })
          : null,
      });
    }
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return jsonResponse(
      await runtime.operation(request, (op) =>
        store.profiles!.timeline(
          {
            actorId: id,
            from,
            to,
            service,
            limit,
            order: orderRaw,
          },
          access,
          op,
        ),
      ),
    );
  });

  registerJobRoutes(runtime, (request, environment) => {
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    return buildProductAccess(request, configuration, identity, environment);
  });

  app.post('/v1/analytics/audience', async (c) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);

    const body = parseBody(audienceQuerySchema, await runtime.readJson(request));
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      undefined,
      ['event'],
    );
    const audience = resolveAudience(identity, body, access);
    const range = parseTimeRange(body.from, body.to, runtime.now(), 7 * 86400000, 30 * 86400000);
    access.queryDigest = hash({
      route: access.queryDigest,
      body,
      range,
      revision: configuration.revision,
    });
    const input: import('../../storage-contract/src/index.js').AudienceQuery = {
      ...range,
      ...audience,
      time_field: body.time_field,
      time_zone: body.time_zone,
      user_id: body.user_id,
      after_user_id: body.after_user_id,
      limit: body.limit,
    };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'audience', input }, access);
    if (queued) return queued;
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.audience(input, access, op),
      ),
    );
  });

  app.get('/v1/diagnostics/rejections', async (c) => {
    const request = c.req.raw;
    if (!store.diagnostics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'admin:control',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const service = queryParam(request.url, 'service');
    const code = queryParam(request.url, 'code');
    const from = queryParam(request.url, 'from');
    const to = queryParam(request.url, 'to');
    if (from && !isValidInstant(from)) throw new HttpError('invalid_request');
    if (to && !isValidInstant(to)) throw new HttpError('invalid_request');
    const limit = parseStrictPositiveInt(queryParam(request.url, 'limit'), 50, 1, 200);
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      environment,
      service,
      identity.permissions.has('admin:control') ? ['event', 'error'] : undefined,
    );
    return jsonResponse(
      await runtime.operation(request, (op) =>
        store.diagnostics!.listRejections({ service, code, from, to, limit }, access, op),
      ),
    );
  });

  app.post('/v1/analytics/retention', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const summary = identity.memberVersion && queryParam(request.url, 'async') === 'true';
    const body = parseBody(
      summary ? retentionDrillSchema.partial({ drilldown: true }) : retentionDrillSchema,
      await runtime.readJson(request),
    );
    if (body.drilldown && body.drilldown.period > body.periods)
      throw new HttpError('invalid_request');
    const range = parseTimeRange(
      body.from,
      body.to,
      runtime.now(),
      14 * 86400000,
      (body.granularity === 'month' || body.granularity === 'week' ? 366 : 60) * 86400000,
    );
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
      ['event'],
    );
    const audience = selectAudience(identity, body, access, configuration, range, true);
    const input = {
      ...body,
      ...range,
      audience,
      return_event: body.return_event ?? body.cohort_event,
    };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'retention', input }, access);
    if (queued) return queued;
    const observed = runtime.now();
    const data = await runHeavyAnalytics(
      request,
      configuration,
      (op) => store.analytics!.retention(input, access, op),
      true,
    );
    return jsonResponse(
      withObservation(data, identity, configuration.retention.event_days, observed),
    );
  });

  app.get('/v1/analytics/retention', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const cohort_event = queryParam(request.url, 'cohort_event') ?? '';
    const return_event = queryParam(request.url, 'return_event') ?? cohort_event;
    if (!cohort_event) throw new HttpError('invalid_request');
    const service = queryParam(request.url, 'service');
    const options = parseBody(retentionOptions, {
      ...readCohort(request),
      time_field: queryParam(request.url, 'time_field'),
      time_zone: queryParam(request.url, 'time_zone'),
      granularity: queryParam(request.url, 'granularity'),
      cohort_mode: queryParam(request.url, 'cohort_mode'),
    });
    const periods = parseStrictPositiveInt(queryParam(request.url, 'periods'), 7, 1, 30);
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from'),
      queryParam(request.url, 'to'),
      runtime.now(),
      14 * 86400000,
      (options.granularity === 'month' || options.granularity === 'week' ? 366 : 60) * 86400000,
    );
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const audience = selectAudience(identity, options, access, configuration, { from, to });
    const observed = runtime.now();
    const data = await runHeavyAnalytics(
      request,
      configuration,
      (op) =>
        store.analytics!.retention(
          { audience, ...options, from, to, cohort_event, return_event, service, periods },
          access,
          op,
        ),
      Boolean(
        audience ||
        options.granularity ||
        options.cohort_mode ||
        options.time_field ||
        options.time_zone,
      ),
    );
    return jsonResponse(
      withObservation(data, identity, configuration.retention.event_days, observed),
    );
  });

  app.get('/v1/analytics/breakdown', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const dimension = queryParam(request.url, 'dimension') ?? '';
    if (
      ![
        'platform',
        'device_type',
        'os',
        'browser',
        'route',
        'release',
        'country',
        'region',
        'city',
      ].includes(dimension)
    )
      throw new HttpError('invalid_request');
    const service = queryParam(request.url, 'service');
    const sourceRaw = queryParam(request.url, 'source');
    if (sourceRaw && sourceRaw !== 'browser' && sourceRaw !== 'server')
      throw new HttpError('invalid_request');
    const kindRaw = queryParam(request.url, 'kind');
    if (kindRaw && kindRaw !== 'event' && kindRaw !== 'error')
      throw new HttpError('invalid_request');
    const hasReadEvents = identity.permissions.has('read:events');
    const hasReadErrors = identity.permissions.has('read:errors');
    if (kindRaw === 'event' && !hasReadEvents) throw new HttpError('forbidden');
    if (kindRaw === 'error' && !hasReadErrors) throw new HttpError('forbidden');
    const effectiveKind = (kindRaw ??
      (hasReadEvents && hasReadErrors ? undefined : hasReadEvents ? 'event' : 'error')) as
      | 'event'
      | 'error'
      | undefined;
    const event_name = queryParam(request.url, 'event_name');
    const limit = parseStrictPositiveInt(queryParam(request.url, 'limit'), 20, 1, 100);
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from'),
      queryParam(request.url, 'to'),
      runtime.now(),
      86400000,
      30 * 86400000,
    );
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const audience = selectAudience(identity, readCohort(request), access, configuration, {
      from,
      to,
    });
    if (audience && effectiveKind === 'error') throw new HttpError('invalid_request');
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.breakdown(
          {
            audience,
            from,
            to,
            dimension: dimension as
              | 'platform'
              | 'device_type'
              | 'os'
              | 'browser'
              | 'route'
              | 'release'
              | 'country'
              | 'region'
              | 'city',
            service,
            source: sourceRaw as 'browser' | 'server' | undefined,
            kind: effectiveKind,
            event_name,
            limit,
          },
          access,
          op,
        ),
      ),
    );
  });

  app.post('/v1/analytics/sql', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsSqlSchema, await runtime.readJson(request));
    const access = buildProductAccess(request, configuration, identity, body.environment);
    if (
      staffFor(request) &&
      (!identity.permissions.has('run:sql') ||
        (body.format === 'csv' && !identity.permissions.has('export:csv')))
    )
      throw new HttpError('forbidden');
    const allowTraces = identity.permissions.has('read:traces');
    const allowErrors = identity.permissions.has('read:errors');
    const result = await runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.sql(
        { sql: body.sql, limit: body.limit, allowTraces, allowErrors },
        access,
        op,
      ),
    );
    if (body.format === 'csv') {
      return new Response(formatAnalyticsCsv(result.columns, result.rows), {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'x-telemetry-truncated': String(result.truncated),
          'x-telemetry-row-count': String(result.row_count),
        },
      });
    }
    return jsonResponse(result);
  });

  app.post('/v1/analytics/path', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsPathSchema, await runtime.readJson(request));
    const { from, to } = parseTimeRange(
      body.from,
      body.to,
      runtime.now(),
      7 * 86400000,
      30 * 86400000,
    );
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    if (
      body.drilldown &&
      (body.drilldown.step > body.max_steps ||
        (body.drilldown.previous_node && body.drilldown.step === 1))
    )
      throw new HttpError('invalid_request');
    const audience = selectAudience(
      identity,
      body,
      access,
      configuration,
      { from, to },
      Boolean(body.drilldown),
    );
    const input = { ...body, audience, from, to };
    const queued = await enqueueAnalysis(runtime, request, { kind: 'path', input }, access);
    if (queued) return queued;
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.path(input, access, op),
      ),
    );
  });

  app.get('/v1/analytics/sessions', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const service = queryParam(request.url, 'service');
    const sourceRaw = queryParam(request.url, 'source');
    if (sourceRaw && sourceRaw !== 'browser' && sourceRaw !== 'server')
      throw new HttpError('invalid_request');
    const groupByRaw = queryParam(request.url, 'group_by');
    if (
      groupByRaw &&
      ![
        'platform',
        'device_type',
        'os',
        'browser',
        'utm_source',
        'release',
        'country',
        'region',
      ].includes(groupByRaw)
    )
      throw new HttpError('invalid_request');
    const limit = parseStrictPositiveInt(queryParam(request.url, 'limit'), 50, 1, 100);
    const { from, to } = parseTimeRange(
      queryParam(request.url, 'from'),
      queryParam(request.url, 'to'),
      runtime.now(),
      7 * 86400000,
      30 * 86400000,
    );
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const audience = selectAudience(identity, readCohort(request), access, configuration, {
      from,
      to,
    });
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.sessions(
          {
            page_events: identity.project.page_events,
            audience,
            from,
            to,
            service,
            source: sourceRaw as 'browser' | 'server' | undefined,
            group_by: groupByRaw as
              | 'platform'
              | 'device_type'
              | 'os'
              | 'browser'
              | 'utm_source'
              | 'release'
              | 'country'
              | 'region'
              | undefined,
            limit,
          },
          access,
          op,
        ),
      ),
    );
  });

  app.post('/v1/analytics/distribution', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const body = parseBody(analyticsDistributionSchema, await runtime.readJson(request));
    if (body.mode === 'property' && !body.property) throw new HttpError('invalid_request');
    const hasReadEvents = identity.permissions.has('read:events');
    const hasReadErrors = identity.permissions.has('read:errors');
    if (body.kind === 'event' && !hasReadEvents) throw new HttpError('forbidden');
    if (body.kind === 'error' && !hasReadErrors) throw new HttpError('forbidden');
    const effectiveKind =
      body.kind ?? (hasReadEvents && hasReadErrors ? undefined : hasReadEvents ? 'event' : 'error');
    const { from, to } = parseTimeRange(
      body.from,
      body.to,
      runtime.now(),
      7 * 86400000,
      30 * 86400000,
    );
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    const audience = selectAudience(identity, body, access, configuration, { from, to });
    if (audience && effectiveKind === 'error') throw new HttpError('invalid_request');
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.distribution(
          {
            audience,
            from,
            to,
            event_name: body.event_name,
            kind: effectiveKind,
            service: body.service,
            mode: body.mode,
            property: body.property,
            buckets: body.buckets,
            filters: body.filters,
          },
          access,
          op,
        ),
      ),
    );
  });

  app.post('/v1/analytics/interval', async (c) => {
    const request = c.req.raw;
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsIntervalSchema, await runtime.readJson(request));
    const { from, to } = parseTimeRange(
      body.from,
      body.to,
      runtime.now(),
      7 * 86400000,
      30 * 86400000,
    );
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    const audience = selectAudience(identity, body, access, configuration, { from, to });
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, (op) =>
        store.analytics!.interval(
          {
            audience,
            from,
            to,
            start_event: body.start_event,
            end_event: body.end_event,
            start_filters: body.start_filters,
            end_filters: body.end_filters,
            join_property: body.join_property,
            window_seconds: body.window_seconds,
            service: body.service,
            buckets_ms: body.buckets_ms,
          },
          access,
          op,
        ),
      ),
    );
  });

  function buildAlertAccess(
    request: Request,
    configuration: Configuration,
    identity: CompiledAccount,
    environment: string,
    service?: string,
  ) {
    return {
      ...buildProductAccess(request, configuration, identity, environment, service),
      allowWildcardService: identity.project.services.every((s) => identity.services.has(s)),
      readLogs: identity.permissions.has('read:logs'),
      analysisAlerts: canManageAnalysisAlerts(identity),
    };
  }
  app.get('/v1/alerts/rules', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const access = buildAlertAccess(request, configuration, identity, environment);
    const items = await runtime.operation(request, (op) => store.alerts!.listRules(access, op));
    return jsonResponse({ items: items.map(sanitizeAlertRuleForResponse) });
  });

  app.post('/v1/alerts/rules', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const body = parseBody(alertRuleCreateSchema, await runtime.readJson(request));
    if (isAnalysisKind(body.kind)) {
      validateAnalysisRule(identity, body);
      body.source = 'all';
    }
    if (body.kind === 'trace_latency' && body.source === 'browser')
      throw new HttpError('invalid_request');
    validateAlertRevision(identity, body);
    const allowPrivate =
      runtime.allowPrivateWebhooks === true && configuration.profile === 'development';
    for (const ch of body.channels) {
      try {
        validateAlertChannelUrl(ch.url, allowPrivate, ch.type);
      } catch {
        throw new HttpError('invalid_request');
      }
    }
    const access = buildAlertAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    if (body.service === undefined && !access.allowWildcardService) {
      throw new HttpError('forbidden');
    }
    const created = await runtime.operation(
      request,
      (op) => store.alerts!.createRule(body, access, op),
      true,
    );
    return jsonResponse(sanitizeAlertRuleForResponse(created), 201);
  });

  app.get('/v1/alerts/rules/:id', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildAlertAccess(request, configuration, identity, environment);
    const rule = await runtime.operation(request, (op) => store.alerts!.getRule(id, access, op));
    if (!rule) throw new HttpError('not_found');
    return jsonResponse(sanitizeAlertRuleForResponse(rule));
  });

  app.patch('/v1/alerts/rules/:id', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const body = parseBody(alertRuleUpdateSchema, await runtime.readJson(request));
    if (body.channels) {
      const allowPrivate =
        runtime.allowPrivateWebhooks === true && configuration.profile === 'development';
      for (const ch of body.channels) {
        try {
          validateAlertChannelUrl(ch.url, allowPrivate, ch.type);
        } catch {
          throw new HttpError('invalid_request');
        }
      }
    }
    const access = buildAlertAccess(
      request,
      configuration,
      identity,
      environment,
      body.service ?? undefined,
    );
    if (body.service === null && !access.allowWildcardService) {
      throw new HttpError('forbidden');
    }
    const existing = await runtime.operation(request, (op) =>
      store.alerts!.getRule(id, access, op),
    );
    if (!existing) throw new HttpError('not_found');
    if (isAnalysisKind(existing.kind)) validateAnalysisRule(identity, body);
    if (existing.kind === 'trace_latency' && body.source === 'browser')
      throw new HttpError('invalid_request');
    validateAlertRevision(identity, { ...existing, ...body });
    let mergedChannels: AlertChannel[] | undefined;
    if (body.channels) {
      const existingSecrets = new Map<string, string[]>();
      for (const ch of existing.channels) {
        if (!ch.secret) continue;
        const key = `${ch.type}\0${ch.url}`;
        const list = existingSecrets.get(key);
        if (list) list.push(ch.secret);
        else existingSecrets.set(key, [ch.secret]);
      }
      mergedChannels = body.channels.map((ch) => {
        if (ch.secret === null || ch.secret === '') {
          return { type: ch.type, url: ch.url };
        }
        if (ch.secret !== undefined) {
          return { type: ch.type, url: ch.url, secret: ch.secret };
        }
        const preserved = existingSecrets.get(`${ch.type}\0${ch.url}`)?.shift();
        return preserved
          ? { type: ch.type, url: ch.url, secret: preserved }
          : { type: ch.type, url: ch.url };
      });
    }
    const updated = await runtime.operation(
      request,
      (op) =>
        store.alerts!.updateRule(
          id,
          {
            ...body,
            ...(mergedChannels ? { channels: mergedChannels } : { channels: undefined }),
          },
          access,
          op,
        ),
      true,
    );
    if (!updated) throw new HttpError('not_found');
    return jsonResponse(sanitizeAlertRuleForResponse(updated));
  });

  async function authorizeAnalysisMutation(
    request: Request,
    identity: CompiledAccount,
    access: ProductAccess,
    id: string,
  ) {
    if (!access.allowWildcardService || canManageAnalysisAlerts(identity)) return;
    const rule = await runtime.operation(request, (op) => store.alerts!.getRule(id, access, op));
    if (rule && isAnalysisKind(rule.kind)) throw new HttpError('forbidden');
  }
  app.delete('/v1/alerts/rules/:id', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildAlertAccess(request, configuration, identity, environment);
    await authorizeAnalysisMutation(request, identity, access, id);
    const deleted = await runtime.operation(
      request,
      (op) => store.alerts!.deleteRule(id, access, op),
      true,
    );
    if (!deleted) throw new HttpError('not_found');
    return jsonResponse({ deleted: true });
  });

  app.post('/v1/alerts/rules/:id/test', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request.url, 'environment') ?? '';
    const id = c.req.param('id');
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildAlertAccess(request, configuration, identity, environment);
    await authorizeAnalysisMutation(request, identity, access, id);
    const item = await runtime.operation(
      request,
      (op) => store.alerts!.enqueueTest(id, access, op),
      true,
    );
    if (!item) throw new HttpError('not_found');
    return jsonResponse({ queued: true, outbox_id: item.id });
  });

  app.get('/v1/alerts/deliveries', async (c) => {
    const request = c.req.raw;
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request.url, 'environment') ?? '';
    const input = consoleParse(deliveryList, search(request));
    const access = buildAlertAccess(request, configuration, identity, environment, input.service);
    const page = pageFor(runtime.cursorKeys, runtime.now, ['deliveries', access.jobScope], input);
    const result = page.wrap(
      await runtime.operation(request, (op) =>
        store.alerts!.listDeliveries(
          access,
          { ...input, offset: page.offset, limit: page.limit + 1 },
          op,
        ),
      ),
    );
    return jsonResponse({
      ...(result.next_cursor && { next_cursor: result.next_cursor }),
      items: result.items
        .filter(
          (item) =>
            canManageAnalysisAlerts(identity) ||
            !(
              item.dedupe_key.startsWith('audience_change:') ||
              item.dedupe_key.startsWith('data_quality:')
            ),
        )
        .map(({ last_error, ...item }) => ({
          ...item,
          ...(last_error
            ? {
                last_error:
                  item.last_http_status && /^HTTP [1-5]\d{2}$/.test(last_error)
                    ? last_error
                    : last_error === 'invalid_destination'
                      ? last_error
                      : 'delivery_failed',
              }
            : {}),
        })),
    });
  });

  async function commitControlChange(
    request: Request,
    nextConfig: Record<string, any>,
    actorKeyId: string,
    action: string,
    target: string,
  ): Promise<Configuration> {
    if (!store.control) throw new HttpError('storage_unavailable');
    const expectedRevision = runtime.context(request).configuration.revision;
    const nowIso = new Date(runtime.now()).toISOString();
    const candidate = {
      ...nextConfig,
      revision: expectedRevision + 1,
      created_at: nowIso,
      not_before: nowIso,
    };
    try {
      validateConfiguration(candidate);
    } catch {
      throw new HttpError('invalid_request');
    }
    const saved = await runtime.operation(
      request,
      (op) =>
        store.control!.saveConfig(candidate, expectedRevision, actorKeyId, action, target, op),
      true,
    );
    if (saved.revision > config.status().active_revision) return config.update(saved.config).value;
    return validateConfiguration(saved.config);
  }

  app.get('/v1/admin/settings', async (c) => {
    const { configuration } = authorizeAdmin(c.req.raw, true);
    return jsonResponse({
      revision: configuration.revision,
      profile: configuration.profile,
      endpoints: configuration.endpoints,
      trusted_proxies: configuration.trusted_proxies,
      limits: configuration.limits,
      retention: configuration.retention,
      expires_at: configuration.expires_at ?? null,
    });
  });

  app.patch('/v1/admin/settings', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId } = authorizeAdmin(request, true);
    const body = parseBody(settingsPatchSchema, await runtime.readJson(request));
    const mutable = cloneConfigMutable(configuration);
    if (body.endpoints) mutable.endpoints = body.endpoints;
    if (body.trusted_proxies) mutable.trusted_proxies = body.trusted_proxies;
    if (body.retention) mutable.retention = { ...mutable.retention, ...body.retention };
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'update_settings',
      'settings',
    );
    return jsonResponse({
      revision: updated.revision,
      profile: updated.profile,
      endpoints: updated.endpoints,
      trusted_proxies: updated.trusted_proxies,
      limits: updated.limits,
      retention: updated.retention,
    });
  });

  app.get('/v1/admin/projects', async (c) => {
    const { configuration, scopedProjectId } = authorizeAdmin(c.req.raw);
    const visibleProjects = scopedProjectId
      ? configuration.projects.filter((p) => p.id === scopedProjectId)
      : configuration.projects;
    return jsonResponse({
      revision: configuration.revision,
      items: visibleProjects.map((p) => ({
        id: p.id,
        name: p.name ?? p.id,
        policy_mode: p.policy_mode,
        environments: p.environments,
        services: p.services,
        redact_keys: p.redact_keys,
        browser_ip_quota: p.browser_ip_quota,
        browser_key_count: p.browser_keys.length,
        service_account_count: p.service_accounts.length,
        quota: p.quota,
        log_quota: p.log_quota,
        resource_quotas: p.resource_quotas,
        trace_quota: p.trace_quota,
        query_quota: p.query_quota,
      })),
    });
  });

  app.post('/v1/admin/projects', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId } = authorizeAdmin(request, true);
    const body = parseBody(projectCreateSchema, await runtime.readJson(request));
    const mutable = cloneConfigMutable(configuration);
    const id = body.id ?? randomUUID();
    if (mutable.projects.some((p: { id: string }) => p.id === id))
      throw new HttpError('event_conflict');
    const newProject = {
      id,
      name: body.name,
      policy_mode: body.policy_mode,
      redact_keys: body.redact_keys,
      browser_ip_quota: body.browser_ip_quota,
      environments: body.environments,
      services: body.services,
      events: body.events,
      ...(body.event_governance ? { event_governance: body.event_governance } : {}),
      ...(body.visual_rules ? { visual_rules: body.visual_rules } : {}),
      ...(body.page_events ? { page_events: body.page_events } : {}),
      ...(body.event_metadata ? { event_metadata: body.event_metadata } : {}),
      ...(body.event_mappings ? { event_mappings: body.event_mappings } : {}),
      ...(body.profile_rules ? { profile_rules: body.profile_rules } : {}),
      ...(body.logs ? { logs: body.logs } : {}),
      ...(body.log_quota ? { log_quota: body.log_quota } : {}),
      ...(body.resource_quotas ? { resource_quotas: body.resource_quotas } : {}),
      error_policy: body.error_policy,
      browser_keys: [],
      service_accounts: [],
      trace_policy: body.trace_policy ?? emptyTracePolicy,
      ...(body.audiences ? { audiences: body.audiences } : {}),
      quota: body.quota,
      trace_quota: body.trace_quota,
      query_quota: body.query_quota,
    };
    mutable.projects.push(newProject);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'create_project', id);
    return jsonResponse(
      {
        revision: updated.revision,
        project: updated.projects.find((p) => p.id === id),
      },
      201,
    );
  });

  const definitionsPath = '/v1/admin/projects/:id/definitions';
  function definitionContext(request: Request, id: string) {
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    assertProjectAdminScope(scopedProjectId, id);
    const project = configuration.projects.find((p) => p.id === id);
    if (!project) throw new HttpError('not_found');
    return { configuration, actorKeyId, project, entries: project.definitions ?? [] };
  }

  app.get(definitionsPath, (c) => {
    const { configuration, entries } = definitionContext(c.req.raw, c.req.param('id'));
    const input = consoleParse(z.strictObject({ ...definitionListFields }), search(c.req.raw));
    const page = pageFor(
      runtime.cursorKeys,
      runtime.now,
      [c.req.param('id'), configuration.revision],
      input,
    );
    return jsonResponse({
      revision: configuration.revision,
      ...page.wrap(entries.slice().reverse().slice(page.offset)),
    });
  });
  app.post(definitionsPath, async (c) => {
    const req = c.req.raw;
    const { configuration, actorKeyId, project, entries } = definitionContext(
      req,
      c.req.param('id'),
    );
    const { expected_revision, ...draft } = parseBody(definitionDraft, await runtime.readJson(req));
    if (configuration.revision !== expected_revision) throw new HttpError('config_conflict');
    const entry = {
      ...draft,
      rules: pageRules(project.page_events),
      version: (entries.at(-1)?.version ?? 0) + 1,
      author: actorKeyId,
      created_at: new Date(runtime.now()).toISOString(),
    };
    const projects = configuration.projects.map((p) =>
      p.id === project.id ? { ...p, definitions: [...entries, entry] } : p,
    );
    const saved = await commitControlChange(
      req,
      { ...configuration, projects },
      actorKeyId,
      'draft_definitions',
      project.id,
    );
    return jsonResponse({ revision: saved.revision, version: entry.version }, 201);
  });
  app.post(definitionsPath + '/:version/publish', async (c) => {
    const req = c.req.raw;
    const { configuration, actorKeyId, project, entries } = definitionContext(
      req,
      c.req.param('id')!,
    );
    const { expected_revision } = parseBody(publishDefinition, await runtime.readJson(req));
    const version = Number(c.req.param('version'));
    const entry = entries.find((d) => d.version === version);
    if (!entry) throw new HttpError('not_found');
    if (entry.published_at)
      return jsonResponse({
        revision: configuration.revision,
        version,
        published_at: entry.published_at,
      });
    if (
      configuration.revision !== expected_revision ||
      entries.some(
        (d) => d.environment === entry.environment && d.version > version && d.published_at,
      )
    )
      throw new HttpError('config_conflict');
    const published_at = new Date(runtime.now()).toISOString();
    const definitions = entries.map((d) =>
      d === entry ? { ...d, published_at, publisher: actorKeyId } : d,
    );
    const projects = configuration.projects.map((p) =>
      p.id === project.id ? { ...p, definitions } : p,
    );
    const saved = await commitControlChange(
      req,
      { ...configuration, projects },
      actorKeyId,
      'publish_definitions',
      project.id,
    );
    return jsonResponse({ revision: saved.revision, version, published_at });
  });

  app.get('/v1/admin/projects/:id', async (c) => {
    const { configuration, scopedProjectId } = authorizeAdmin(c.req.raw);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const found = configuration.projects.find((p) => p.id === id);
    if (!found) throw new HttpError('not_found');
    return jsonResponse({
      ...found,
      revision: configuration.revision,
      ...(staffFor(c.req.raw)
        ? { collector_origin: new URL(configuration.endpoints[0]!).origin }
        : {}),
      service_accounts: found.service_accounts.map(({ secret_sha256: _hash, ...rest }) => rest),
    });
  });

  app.patch('/v1/admin/projects/:id', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const body = parseBody(projectPatchSchema, await runtime.readJson(request));
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    if (body.visual_rules && !validVisualTransition(target.visual_rules, body.visual_rules))
      throw new HttpError('invalid_request');
    Object.assign(target, body);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'update_project', id);
    const out = updated.projects.find((p) => p.id === id)!;
    return jsonResponse({
      ...out,
      service_accounts: out.service_accounts.map(({ secret_sha256: _hash, ...rest }) => rest),
    });
  });

  app.delete('/v1/admin/projects/:id', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId } = authorizeAdmin(request, true);
    const id = c.req.param('id');
    const mutable = cloneConfigMutable(configuration);
    const idx = mutable.projects.findIndex((p: { id: string }) => p.id === id);
    if (idx < 0) throw new HttpError('not_found');
    if (mutable.projects.length <= 1) throw new HttpError('invalid_request');
    mutable.projects.splice(idx, 1);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'delete_project', id);
    return jsonResponse({ deleted: true, revision: updated.revision });
  });

  for (const browser of [true, false]) {
    const route = browser
      ? '/v1/admin/projects/:id/browser-keys/:credential'
      : '/v1/admin/projects/:id/service-accounts/:credential';
    app.patch(route, async (c) => {
      const request = c.req.raw;
      const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
      const id = c.req.param('id'),
        key = c.req.param('credential');
      assertProjectAdminScope(scopedProjectId, id);
      const patch = parseBody(
        z
          .strictObject({ display_name: credentialName, disabled: z.boolean().optional() })
          .refine((v) => Object.keys(v).length > 0),
        await runtime.readJson(request),
      );
      const mutable = cloneConfigMutable(configuration);
      const project = mutable.projects.find((p: { id: string }) => p.id === id);
      const entry = browser
        ? project?.browser_keys.find((v: { key: string }) => v.key === key)
        : project?.service_accounts.find((v: { key_id: string }) => v.key_id === key);
      if (!entry) throw new HttpError('not_found');
      Object.assign(entry, patch);
      const updated = await commitControlChange(
        request,
        mutable,
        actorKeyId,
        browser ? 'update_browser_key' : 'update_service_account',
        key,
      );
      return jsonResponse({ revision: updated.revision, ...patch });
    });
  }
  app.post('/v1/admin/projects/:id/browser-keys', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const body = parseBody(browserKeyCreateSchema, await runtime.readJson(request));
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    registerScopes(target, body.registration, [body.environment], [body.service]);
    const key = body.key ?? `pub_${randomBytes(16).toString('hex')}`;
    target.browser_keys.push({
      key,
      display_name: body.display_name,
      issued_at: new Date(runtime.now()).toISOString(),
      environment: body.environment,
      service: body.service,
      origins: body.origins,
      ...(body.allow_logs !== undefined ? { allow_logs: body.allow_logs } : {}),
      ...(body.allow_replay !== undefined ? { allow_replay: body.allow_replay } : {}),
    });
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'create_browser_key',
      key,
    );
    const primaryEndpoint = updated.endpoints[0]!;
    const parsedOrigin = new URL(primaryEndpoint);
    const dsn = `${parsedOrigin.protocol}//${encodeURIComponent(key)}@${parsedOrigin.host}/${encodeURIComponent(body.environment)}/${encodeURIComponent(body.service)}`;
    return jsonResponse(
      {
        revision: updated.revision,
        key,
        environment: body.environment,
        service: body.service,
        origins: body.origins,
        ...(body.allow_logs !== undefined ? { allow_logs: body.allow_logs } : {}),
        ...(body.allow_replay !== undefined ? { allow_replay: body.allow_replay } : {}),
        dsn,
      },
      201,
    );
  });

  app.delete('/v1/admin/projects/:id/browser-keys/:key', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const key = c.req.param('key');
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    const idx = target.browser_keys.findIndex((item: { key: string }) => item.key === key);
    if (idx < 0) throw new HttpError('not_found');
    target.browser_keys.splice(idx, 1);
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'revoke_browser_key',
      key,
    );
    return jsonResponse({ deleted: true, revision: updated.revision });
  });

  app.post('/v1/admin/projects/:id/service-accounts', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const body = parseBody(serviceAccountCreateSchema, await runtime.readJson(request));
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    if (body.permissions.some((p) => p.startsWith('write:')))
      registerScopes(target, body.registration, body.environments, body.services);
    else if (body.registration) throw new HttpError('invalid_request');
    const keyId = body.key_id ?? `sa_${randomBytes(8).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const token = `${keyId}.${secret}`;
    target.service_accounts.push({
      key_id: keyId,
      secret_sha256: sha256Hex(secret),
      display_name: body.display_name,
      issued_at: new Date(runtime.now()).toISOString(),
      environments: body.environments,
      services: body.services,
      permissions: body.permissions,
    });
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'create_service_account',
      keyId,
    );
    const primaryEndpoint = updated.endpoints[0]!;
    const parsedOrigin = new URL(primaryEndpoint);
    const dsn =
      body.permissions.some((p) => p.startsWith('write:')) &&
      body.environments.length === 1 &&
      body.services.length === 1
        ? `${parsedOrigin.protocol}//${encodeURIComponent(token)}@${parsedOrigin.host}/${encodeURIComponent(body.environments[0]!)}/${encodeURIComponent(body.services[0]!)}`
        : undefined;
    return jsonResponse(
      {
        revision: updated.revision,
        key_id: keyId,
        token,
        environments: body.environments,
        services: body.services,
        permissions: body.permissions,
        ...(dsn ? { dsn } : {}),
      },
      201,
    );
  });

  app.delete('/v1/admin/projects/:id/service-accounts/:key_id', async (c) => {
    const request = c.req.raw;
    const { configuration, actorKeyId, scopedProjectId } = authorizeAdmin(request);
    const id = c.req.param('id');
    assertProjectAdminScope(scopedProjectId, id);
    const key_id = c.req.param('key_id');
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    const idx = target.service_accounts.findIndex(
      (item: { key_id: string }) => item.key_id === key_id,
    );
    if (idx < 0) throw new HttpError('not_found');
    target.service_accounts.splice(idx, 1);
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'revoke_service_account',
      key_id,
    );
    return jsonResponse({ deleted: true, revision: updated.revision });
  });
}
