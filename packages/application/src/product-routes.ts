import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  isValidInstant,
  projectIdSchema,
  sanitizeFrameFile,
  utf8Bytes,
  uuidSchema,
} from '../../protocol/src/index.js';
import { emptyTracePolicy } from '../../protocol/src/traces/types.js';
import type {
  IssuePageKey,
  OperationOptions,
  ProductAccess,
  TelemetryStore,
} from '../../storage-contract/src/index.js';
import {
  validateConfiguration,
  type CompiledAccount,
  type ConfigManager,
  type Configuration,
} from './config.js';
import { cursorCodec, type CursorKey } from './cursor.js';
import { HttpError } from './errors.js';
import { authenticateAccount, hash, sha256Hex } from './security.js';
import { symbolicateStoredEvents } from './symbolicate.js';
import { validateAlertChannelUrl } from './worker.js';

export interface ProductRoutesRuntime {
  app: FastifyInstance;
  config: ConfigManager;
  store: TelemetryStore;
  cursorKeys: CursorKey[];
  adminTokenSha256?: string;
  now(): number;
  context(request: FastifyRequest): { configuration: Configuration };
  operation<T>(
    request: FastifyRequest,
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
  type: z.enum(['webhook', 'feishu', 'dingtalk', 'slack']),
  url: z.string().min(1).max(2048),
  secret: z.string().min(1).max(256).optional(),
});

const alertRuleCreateSchema = z.strictObject({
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
  ]),
  service: z.string().min(1).max(64).optional(),
  event_name: z.string().min(1).max(64).optional(),
  threshold_value: z.number().positive().finite().optional(),
  window_seconds: z.number().int().min(60).max(86400).default(300),
  cooldown_seconds: z.number().int().min(0).max(86400).default(300),
  channels: z.array(alertChannelSchema).min(1).max(10),
});

const alertRuleUpdateSchema = z.strictObject({
  name: z.string().min(1).max(128).optional(),
  enabled: z.boolean().optional(),
  service: z.string().min(1).max(64).nullable().optional(),
  event_name: z.string().min(1).max(64).nullable().optional(),
  threshold_value: z.number().positive().finite().nullable().optional(),
  window_seconds: z.number().int().min(60).max(86400).optional(),
  cooldown_seconds: z.number().int().min(0).max(86400).optional(),
  channels: z.array(alertChannelSchema).min(1).max(10).optional(),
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

const analyticsQuerySchema = z.strictObject({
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
  granularity: z.enum(['hour', 'day']).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

const funnelSchema = z.strictObject({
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

const analyticsSqlSchema = z.strictObject({
  environment: z.string().min(1).max(32),
  sql: z.string().min(1).max(8192),
  limit: z.number().int().min(1).max(5000).default(1000),
  format: z.enum(['json', 'csv']).default('json'),
});

const analyticsPathSchema = z.strictObject({
  environment: z.string().min(1).max(32),
  from: z.string().refine(isValidInstant).optional(),
  to: z.string().refine(isValidInstant).optional(),
  direction: z.enum(['forward', 'backward']).default('forward'),
  mode: z.enum(['event', 'route']).default('event'),
  anchor_event: z.string().min(1).max(64),
  anchor_route: z.string().min(1).max(512).optional(),
  max_steps: z.number().int().min(2).max(8).default(5),
  session_gap_seconds: z.number().int().min(60).max(86400).default(1800),
  service: z.string().min(1).max(64).optional(),
  filters: z.array(analyticsFilterSchema).max(16).optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

const analyticsDistributionSchema = z.strictObject({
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

function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text =
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : JSON.stringify(value);
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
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
  id: z
    .string()
    .refine((value) => projectIdSchema.safeParse(value).success)
    .optional(),
  name: z.string().min(1).max(128),
  policy_mode: z.enum(['standard', 'strict']).default('standard'),
  environments: z.array(z.string().min(1).max(32)).min(1).default(['production', 'staging']),
  services: z.array(z.string().min(1).max(64)).min(1).default(['web', 'api']),
  redact_keys: z.array(z.string().min(1).max(64)).max(64).default([]),
  allow_browser_profiles: z.boolean().default(true),
  browser_ip_quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ events_per_second: 60, burst: 120 }),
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
  name: z.string().min(1).max(128).optional(),
  policy_mode: z.enum(['standard', 'strict']).optional(),
  environments: z.array(z.string().min(1).max(32)).min(1).optional(),
  services: z.array(z.string().min(1).max(64)).min(1).optional(),
  redact_keys: z.array(z.string().min(1).max(64)).max(64).optional(),
  allow_browser_profiles: z.boolean().optional(),
  browser_ip_quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .optional(),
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

const browserKeyCreateSchema = z.strictObject({
  key: z.string().min(1).max(128).optional(),
  environment: z.string().min(1).max(32),
  service: z.string().min(1).max(64),
  origins: z.array(z.string().min(1)).min(1),
});

const serviceAccountCreateSchema = z.strictObject({
  key_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  environments: z.array(z.string().min(1).max(32)).min(1),
  services: z.array(z.string().min(1).max(64)).min(1),
  permissions: z
    .array(
      z.enum([
        'write:server',
        'write:traces',
        'read:events',
        'read:errors',
        'read:traces',
        'manage:issues',
        'manage:alerts',
        'manage:sourcemaps',
        'admin:control',
      ]),
    )
    .min(1),
});

const settingsPatchSchema = z.strictObject({
  endpoints: z.array(z.string().min(1)).min(1).optional(),
  trusted_proxies: z.array(z.string()).optional(),
  retention: z
    .strictObject({
      event_days: z.number().int().min(1).max(3660),
      receipt_days: z.number().int().min(1).max(3660),
      audit_days: z.number().int().min(1).max(3660),
      trace_days: z.number().int().min(1).max(3660).default(30),
    })
    .optional(),
});

function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError('invalid_request');
  return parsed.data;
}

function queryParam(request: FastifyRequest, key: string): string | undefined {
  const q = request.query as Record<string, unknown> | undefined;
  if (!q || typeof q !== 'object' || !Object.hasOwn(q, key)) return undefined;
  const val = q[key];
  if (typeof val !== 'string' || !val || val.includes('\0') || utf8Bytes(val) > 8192)
    throw new HttpError('invalid_request');
  return val;
}

function cloneConfigMutable(configuration: Configuration): Record<string, any> {
  return JSON.parse(JSON.stringify(configuration)) as Record<string, any>;
}

export function registerProductRoutes(runtime: ProductRoutesRuntime) {
  const { app, store, config } = runtime;
  const issueCursor = cursorCodec<IssuePageKey>(runtime.cursorKeys, () => runtime.now());
  let activeHeavyAnalytics = 0;

  async function runHeavyAnalytics<T>(
    request: FastifyRequest,
    configuration: Configuration,
    work: (op: OperationOptions) => Promise<T>,
  ): Promise<T> {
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
    request: FastifyRequest,
    requiredAny: readonly string[],
  ): { configuration: Configuration; identity: CompiledAccount } {
    const { configuration } = runtime.context(request);
    const identity = authenticateAccount(configuration, request.headers.authorization);
    if (!requiredAny.some((perm) => identity.permissions.has(perm)))
      throw new HttpError('forbidden');
    runtime.consumeQueryQuota(
      configuration,
      identity.project.id,
      1,
      identity.project.query_quota.requests_per_second,
      identity.project.query_quota.burst,
    );
    return { configuration, identity };
  }

  function authorizeAdmin(request: FastifyRequest): {
    configuration: Configuration;
    actorKeyId: string;
  } {
    const { configuration } = runtime.context(request);
    const authHeader = request.headers.authorization ?? '';
    if (runtime.adminTokenSha256 && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token.length >= 32) {
        const expected = Buffer.from(runtime.adminTokenSha256, 'hex');
        const actual = Buffer.from(sha256Hex(token), 'hex');
        if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
          return { configuration, actorKeyId: 'bootstrap-admin' };
        }
      }
    }
    const identity = authenticateAccount(configuration, authHeader);
    if (!identity.permissions.has('admin:control')) throw new HttpError('forbidden');
    return { configuration, actorKeyId: identity.account.key_id };
  }

  function buildProductAccess(
    request: FastifyRequest,
    configuration: Configuration,
    identity: CompiledAccount,
    environment: string,
    service?: string,
  ): ProductAccess {
    if (!environment || !identity.environments.has(environment)) throw new HttpError('forbidden');
    if (service && !identity.services.has(service)) throw new HttpError('forbidden');
    return {
      projectId: identity.project.id,
      environment,
      allowedServices: identity.sortedServices,
      actorKeyId: identity.account.key_id,
      requestId: request.id,
      queryDigest: hash({ url: request.url, method: request.method }),
      auditRetentionDays: configuration.retention.audit_days,
    };
  }

  app.get('/v1/issues', async (request) => {
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:errors', 'manage:issues']);
    const environment = queryParam(request, 'environment') ?? '';
    const service = queryParam(request, 'service');
    const statusRaw = queryParam(request, 'status');
    const release = queryParam(request, 'release');
    const code = queryParam(request, 'code');
    const from = queryParam(request, 'from');
    const to = queryParam(request, 'to');
    const sortRaw = queryParam(request, 'sort') ?? 'last_seen';
    const limitRaw = queryParam(request, 'limit');
    const cursorRaw = queryParam(request, 'cursor');
    if (statusRaw && !['open', 'resolved', 'ignored'].includes(statusRaw))
      throw new HttpError('invalid_request');
    if (!['last_seen', 'count', 'first_seen'].includes(sortRaw))
      throw new HttpError('invalid_request');
    if (from && !isValidInstant(from)) throw new HttpError('invalid_request');
    if (to && !isValidInstant(to)) throw new HttpError('invalid_request');
    const limit = limitRaw ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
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
    return {
      items: page.items,
      next_cursor,
      query_id: page.queryId,
      consistency: 'primary_committed',
      pagination: 'live-pagination',
    };
  });

  app.get('/v1/issues/:fingerprint', async (request) => {
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:errors', 'manage:issues']);
    const environment = queryParam(request, 'environment') ?? '';
    const symbolicate = queryParam(request, 'symbolicate') === 'true';
    const { fingerprint } = request.params as { fingerprint: string };
    if (!fingerprint || utf8Bytes(fingerprint) > 256) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const detail = await runtime.operation(request, (op) =>
      store.issues!.getIssue(fingerprint, access, op),
    );
    if (!detail) throw new HttpError('not_found');
    if (symbolicate && store.sourcemaps && detail.recent_events.length) {
      detail.recent_events = await runtime.operation(request, (op) =>
        symbolicateStoredEvents(detail.recent_events, store.sourcemaps, op),
      );
    }
    return detail;
  });

  app.patch('/v1/issues/:fingerprint', async (request) => {
    if (!store.issues) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:issues', 'admin:control']);
    const environment = queryParam(request, 'environment') ?? '';
    const { fingerprint } = request.params as { fingerprint: string };
    if (!fingerprint || utf8Bytes(fingerprint) > 256) throw new HttpError('invalid_request');
    const body = parseBody(issuePatchSchema, request.body);
    const access = buildProductAccess(request, configuration, identity, environment);
    const updated = await runtime.operation(
      request,
      (op) => store.issues!.updateIssue(fingerprint, body, access, op),
      true,
    );
    if (!updated) throw new HttpError('not_found');
    return updated;
  });

  app.post('/v1/sourcemaps', { bodyLimit: 16 * 1024 * 1024 }, async (request) => {
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'manage:sourcemaps',
      'admin:control',
    ]);
    const body = parseBody(sourceMapUploadSchema, request.body);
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
    return runtime.operation(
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
  });

  app.get('/v1/sourcemaps', async (request) => {
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:sourcemaps',
      'admin:control',
    ]);
    const service = queryParam(request, 'service');
    const release = queryParam(request, 'release');
    const build_id = queryParam(request, 'build_id');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new HttpError('invalid_request');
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
    return { items };
  });

  app.delete('/v1/sourcemaps', async (request) => {
    if (!store.sourcemaps) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'manage:sourcemaps',
      'admin:control',
    ]);
    const service = queryParam(request, 'service') ?? '';
    const release = queryParam(request, 'release') ?? '';
    const build_id = queryParam(request, 'build_id') ?? '';
    const file_path = queryParam(request, 'file_path') ?? '';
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
    return { deleted: true };
  });

  app.get('/v1/analytics/timeseries', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'read:traces',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const service = queryParam(request, 'service');
    const event_name = queryParam(request, 'event_name');
    const granularity = (queryParam(request, 'granularity') ?? 'hour') as 'hour' | 'day';
    if (granularity !== 'hour' && granularity !== 'day') throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 90 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runtime.operation(request, (op) =>
      store.analytics!.timeseries({ from, to, granularity, service, event_name }, access, op),
    );
  });

  app.get('/v1/analytics/top', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'read:traces',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const kind = (queryParam(request, 'kind') ?? 'events') as 'events' | 'errors' | 'spans';
    if (!['events', 'errors', 'spans'].includes(kind)) throw new HttpError('invalid_request');
    const service = queryParam(request, 'service');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 90 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    const items = await runtime.operation(request, (op) =>
      store.analytics!.top({ from, to, kind, service, limit }, access, op),
    );
    return { kind, range: { from, to }, items };
  });

  app.post('/v1/analytics/funnel', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(funnelSchema, request.body);
    const nowMs = runtime.now();
    const from = body.from ?? new Date(nowMs - 7 * 86400000).toISOString();
    const to = body.to ?? new Date(nowMs + 1).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    for (const step of body.steps) {
      if (step.service && !identity.services.has(step.service)) throw new HttpError('forbidden');
    }
    const access = buildProductAccess(request, configuration, identity, body.environment);
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.funnel(
        {
          from,
          to,
          window_seconds: body.window_seconds,
          steps: body.steps,
          filters: body.filters,
          join_property: body.join_property,
          group_by: body.group_by,
        },
        access,
        op,
      ),
    );
  });

  app.post('/v1/analytics/query', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const body = parseBody(analyticsQuerySchema, request.body);
    const hasReadEvents = identity.permissions.has('read:events');
    if (!hasReadEvents && body.kind === 'event') throw new HttpError('forbidden');
    const effectiveKind = body.kind ?? (hasReadEvents ? undefined : 'error');
    const nowMs = runtime.now();
    const from = body.from ?? new Date(nowMs - 86400000).toISOString();
    const to = body.to ?? new Date(nowMs + 1).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.query(
        {
          from,
          to,
          event_name: body.event_name,
          kind: effectiveKind,
          service: body.service,
          metric: body.metric,
          metric_property: body.metric_property,
          filters: body.filters,
          group_by: body.group_by,
          granularity: body.granularity,
          limit: body.limit,
        },
        access,
        op,
      ),
    );
  });

  app.get('/v1/users/:id/profile', async (request) => {
    if (!store.profiles) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!id || id.includes('\0') || utf8Bytes(id) > 128) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const profile = await runtime.operation(request, (op) => store.profiles!.get(id, access, op));
    if (!profile) throw new HttpError('not_found');
    return profile;
  });

  app.get('/v1/users/:id/timeline', async (request) => {
    if (!store.profiles) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!id || id.includes('\0') || utf8Bytes(id) > 128) throw new HttpError('invalid_request');
    const service = queryParam(request, 'service');
    const orderRaw = queryParam(request, 'order') ?? 'desc';
    if (orderRaw !== 'asc' && orderRaw !== 'desc') throw new HttpError('invalid_request');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 30 * 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 90 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runtime.operation(request, (op) =>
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
    );
  });

  app.get('/v1/diagnostics/rejections', async (request) => {
    if (!store.diagnostics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:events',
      'read:errors',
      'admin:control',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const service = queryParam(request, 'service');
    const code = queryParam(request, 'code');
    const from = queryParam(request, 'from');
    const to = queryParam(request, 'to');
    if (from && !isValidInstant(from)) throw new HttpError('invalid_request');
    if (to && !isValidInstant(to)) throw new HttpError('invalid_request');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runtime.operation(request, (op) =>
      store.diagnostics!.listRejections({ service, code, from, to, limit }, access, op),
    );
  });

  app.get('/v1/analytics/retention', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request, 'environment') ?? '';
    const cohort_event = queryParam(request, 'cohort_event') ?? '';
    const return_event = queryParam(request, 'return_event') ?? cohort_event;
    if (!cohort_event) throw new HttpError('invalid_request');
    const service = queryParam(request, 'service');
    const periodsRaw = queryParam(request, 'periods');
    const periods = periodsRaw ? Number(periodsRaw) : 7;
    if (!Number.isInteger(periods) || periods < 1 || periods > 30)
      throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 14 * 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 60 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runtime.operation(request, (op) =>
      store.analytics!.retention(
        { from, to, cohort_event, return_event, service, periods },
        access,
        op,
      ),
    );
  });

  app.get('/v1/analytics/breakdown', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const environment = queryParam(request, 'environment') ?? '';
    const dimension = queryParam(request, 'dimension') ?? '';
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
    const service = queryParam(request, 'service');
    const sourceRaw = queryParam(request, 'source');
    if (sourceRaw && sourceRaw !== 'browser' && sourceRaw !== 'server')
      throw new HttpError('invalid_request');
    const kindRaw = queryParam(request, 'kind');
    if (kindRaw && kindRaw !== 'event' && kindRaw !== 'error')
      throw new HttpError('invalid_request');
    const hasReadEvents = identity.permissions.has('read:events');
    if (!hasReadEvents && kindRaw === 'event') throw new HttpError('forbidden');
    const effectiveKind = (kindRaw ?? (hasReadEvents ? undefined : 'error')) as
      | 'event'
      | 'error'
      | undefined;
    const event_name = queryParam(request, 'event_name');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 30 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.breakdown(
        {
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
    );
  });

  app.post('/v1/analytics/sql', async (request, reply) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsSqlSchema, request.body);
    const access = buildProductAccess(request, configuration, identity, body.environment);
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
      return reply
        .header('x-telemetry-truncated', String(result.truncated))
        .header('x-telemetry-row-count', String(result.row_count))
        .type('text/csv; charset=utf-8')
        .send(formatAnalyticsCsv(result.columns, result.rows));
    }
    return result;
  });

  app.post('/v1/analytics/path', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsPathSchema, request.body);
    const nowMs = runtime.now();
    const from = body.from ?? new Date(nowMs - 7 * 86400000).toISOString();
    const to = body.to ?? new Date(nowMs + 1).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.path(
        {
          from,
          to,
          direction: body.direction,
          mode: body.mode,
          anchor_event: body.anchor_event,
          anchor_route: body.anchor_route,
          max_steps: body.max_steps,
          session_gap_seconds: body.session_gap_seconds,
          service: body.service,
          filters: body.filters,
          limit: body.limit,
        },
        access,
        op,
      ),
    );
  });

  app.get('/v1/analytics/sessions', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const environment = queryParam(request, 'environment') ?? '';
    const service = queryParam(request, 'service');
    const sourceRaw = queryParam(request, 'source');
    if (sourceRaw && sourceRaw !== 'browser' && sourceRaw !== 'server')
      throw new HttpError('invalid_request');
    const groupByRaw = queryParam(request, 'group_by');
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
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new HttpError('invalid_request');
    const nowMs = runtime.now();
    const from = queryParam(request, 'from') ?? new Date(nowMs - 7 * 86400000).toISOString();
    const to = queryParam(request, 'to') ?? new Date(nowMs + 1).toISOString();
    if (
      !isValidInstant(from) ||
      !isValidInstant(to) ||
      Date.parse(from) >= Date.parse(to) ||
      Date.parse(to) - Date.parse(from) > 30 * 86400000
    )
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment, service);
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.sessions(
        {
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
    );
  });

  app.post('/v1/analytics/distribution', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events', 'read:errors']);
    const body = parseBody(analyticsDistributionSchema, request.body);
    if (body.mode === 'property' && !body.property) throw new HttpError('invalid_request');
    const hasReadEvents = identity.permissions.has('read:events');
    if (!hasReadEvents && body.kind === 'event') throw new HttpError('forbidden');
    const effectiveKind = body.kind ?? (hasReadEvents ? undefined : 'error');
    const nowMs = runtime.now();
    const from = body.from ?? new Date(nowMs - 7 * 86400000).toISOString();
    const to = body.to ?? new Date(nowMs + 1).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.distribution(
        {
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
    );
  });

  app.post('/v1/analytics/interval', async (request) => {
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const body = parseBody(analyticsIntervalSchema, request.body);
    const nowMs = runtime.now();
    const from = body.from ?? new Date(nowMs - 7 * 86400000).toISOString();
    const to = body.to ?? new Date(nowMs + 1).toISOString();
    if (Date.parse(from) >= Date.parse(to) || Date.parse(to) - Date.parse(from) > 30 * 86400000)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    return runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.interval(
        {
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
    );
  });

  app.get('/v1/alerts/rules', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const access = buildProductAccess(request, configuration, identity, environment);
    const items = await runtime.operation(request, (op) => store.alerts!.listRules(access, op));
    return { items };
  });

  app.post('/v1/alerts/rules', async (request, reply) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const body = parseBody(alertRuleCreateSchema, request.body);
    if (
      (body.kind === 'error_threshold' ||
        body.kind === 'trace_latency' ||
        body.kind === 'event_threshold' ||
        body.kind === 'event_drop') &&
      body.threshold_value === undefined
    )
      throw new HttpError('invalid_request');
    if (body.kind === 'event_drop' && (body.threshold_value ?? 0) > 100)
      throw new HttpError('invalid_request');
    const allowPrivate = configuration.profile === 'development';
    for (const ch of body.channels) {
      try {
        validateAlertChannelUrl(ch.url, allowPrivate);
      } catch {
        throw new HttpError('invalid_request');
      }
    }
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      body.environment,
      body.service,
    );
    const created = await runtime.operation(
      request,
      (op) => store.alerts!.createRule(body, access, op),
      true,
    );
    return reply.code(201).send(created);
  });

  app.get('/v1/alerts/rules/:id', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const rule = await runtime.operation(request, (op) => store.alerts!.getRule(id, access, op));
    if (!rule) throw new HttpError('not_found');
    return rule;
  });

  app.patch('/v1/alerts/rules/:id', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const body = parseBody(alertRuleUpdateSchema, request.body);
    if (body.channels) {
      const allowPrivate = configuration.profile === 'development';
      for (const ch of body.channels) {
        try {
          validateAlertChannelUrl(ch.url, allowPrivate);
        } catch {
          throw new HttpError('invalid_request');
        }
      }
    }
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      environment,
      body.service ?? undefined,
    );
    const updated = await runtime.operation(
      request,
      (op) => store.alerts!.updateRule(id, body, access, op),
      true,
    );
    if (!updated) throw new HttpError('not_found');
    return updated;
  });

  app.delete('/v1/alerts/rules/:id', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const deleted = await runtime.operation(
      request,
      (op) => store.alerts!.deleteRule(id, access, op),
      true,
    );
    if (!deleted) throw new HttpError('not_found');
    return { deleted: true };
  });

  app.post('/v1/alerts/rules/:id/test', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, ['manage:alerts', 'admin:control']);
    const environment = queryParam(request, 'environment') ?? '';
    const { id } = request.params as { id: string };
    if (!uuidSchema.safeParse(id).success) throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const item = await runtime.operation(
      request,
      (op) => store.alerts!.enqueueTest(id, access, op),
      true,
    );
    if (!item) throw new HttpError('not_found');
    return { queued: true, outbox_id: item.id };
  });

  app.get('/v1/alerts/deliveries', async (request) => {
    if (!store.alerts) throw new HttpError('storage_unavailable');
    const { configuration, identity } = authorizeAny(request, [
      'read:errors',
      'manage:alerts',
      'admin:control',
    ]);
    const environment = queryParam(request, 'environment') ?? '';
    const rule_id = queryParam(request, 'rule_id');
    if (rule_id && !uuidSchema.safeParse(rule_id).success) throw new HttpError('invalid_request');
    const limitRaw = queryParam(request, 'limit');
    const limit = limitRaw ? Number(limitRaw) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new HttpError('invalid_request');
    const access = buildProductAccess(request, configuration, identity, environment);
    const items = await runtime.operation(request, (op) =>
      store.alerts!.listDeliveries(access, { rule_id, limit }, op),
    );
    return { items };
  });

  async function commitControlChange(
    request: FastifyRequest,
    nextConfig: Record<string, any>,
    actorKeyId: string,
    action: string,
    target: string,
  ): Promise<Configuration> {
    if (!store.control) throw new HttpError('storage_unavailable');
    const current = config.current().value;
    const nowIso = new Date(runtime.now()).toISOString();
    const candidate = {
      ...nextConfig,
      revision: current.revision + 1,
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
      (op) => store.control!.saveConfig(candidate, actorKeyId, action, target, op),
      true,
    );
    return config.update(saved.config).value;
  }

  app.get('/v1/admin/settings', async (request) => {
    const { configuration } = authorizeAdmin(request);
    return {
      revision: configuration.revision,
      profile: configuration.profile,
      endpoints: configuration.endpoints,
      trusted_proxies: configuration.trusted_proxies,
      limits: configuration.limits,
      retention: configuration.retention,
      expires_at: configuration.expires_at ?? null,
    };
  });

  app.patch('/v1/admin/settings', async (request) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const body = parseBody(settingsPatchSchema, request.body);
    const mutable = cloneConfigMutable(configuration);
    if (body.endpoints) mutable.endpoints = body.endpoints;
    if (body.trusted_proxies) mutable.trusted_proxies = body.trusted_proxies;
    if (body.retention) mutable.retention = body.retention;
    const updated = await commitControlChange(
      request,
      mutable,
      actorKeyId,
      'update_settings',
      'settings',
    );
    return {
      revision: updated.revision,
      profile: updated.profile,
      endpoints: updated.endpoints,
      trusted_proxies: updated.trusted_proxies,
      limits: updated.limits,
      retention: updated.retention,
    };
  });

  app.get('/v1/admin/projects', async (request) => {
    const { configuration } = authorizeAdmin(request);
    return {
      revision: configuration.revision,
      items: configuration.projects.map((p) => ({
        id: p.id,
        name: p.name ?? p.id,
        policy_mode: p.policy_mode,
        environments: p.environments,
        services: p.services,
        redact_keys: p.redact_keys,
        allow_browser_profiles: p.allow_browser_profiles,
        browser_ip_quota: p.browser_ip_quota,
        browser_key_count: p.browser_keys.length,
        service_account_count: p.service_accounts.length,
        quota: p.quota,
        trace_quota: p.trace_quota,
        query_quota: p.query_quota,
      })),
    };
  });

  app.post('/v1/admin/projects', async (request, reply) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const body = parseBody(projectCreateSchema, request.body);
    const mutable = cloneConfigMutable(configuration);
    const id = body.id ?? randomUUID();
    if (mutable.projects.some((p: { id: string }) => p.id === id))
      throw new HttpError('event_conflict');
    const newProject = {
      id,
      name: body.name,
      policy_mode: body.policy_mode,
      redact_keys: body.redact_keys,
      allow_browser_profiles: body.allow_browser_profiles,
      browser_ip_quota: body.browser_ip_quota,
      environments: body.environments,
      services: body.services,
      events: body.events,
      error_policy: body.error_policy,
      browser_keys: [],
      service_accounts: [],
      trace_policy: emptyTracePolicy,
      quota: body.quota,
      trace_quota: body.trace_quota,
      query_quota: body.query_quota,
    };
    mutable.projects.push(newProject);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'create_project', id);
    return reply.code(201).send({
      revision: updated.revision,
      project: updated.projects.find((p) => p.id === id),
    });
  });

  app.get('/v1/admin/projects/:id', async (request) => {
    const { configuration } = authorizeAdmin(request);
    const { id } = request.params as { id: string };
    const found = configuration.projects.find((p) => p.id === id);
    if (!found) throw new HttpError('not_found');
    return {
      ...found,
      service_accounts: found.service_accounts.map(({ secret_sha256: _hash, ...rest }) => rest),
    };
  });

  app.patch('/v1/admin/projects/:id', async (request) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id } = request.params as { id: string };
    const body = parseBody(projectPatchSchema, request.body);
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    Object.assign(target, body);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'update_project', id);
    const out = updated.projects.find((p) => p.id === id)!;
    return {
      ...out,
      service_accounts: out.service_accounts.map(({ secret_sha256: _hash, ...rest }) => rest),
    };
  });

  app.delete('/v1/admin/projects/:id', async (request) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id } = request.params as { id: string };
    const mutable = cloneConfigMutable(configuration);
    const idx = mutable.projects.findIndex((p: { id: string }) => p.id === id);
    if (idx < 0) throw new HttpError('not_found');
    if (mutable.projects.length <= 1) throw new HttpError('invalid_request');
    mutable.projects.splice(idx, 1);
    const updated = await commitControlChange(request, mutable, actorKeyId, 'delete_project', id);
    return { deleted: true, revision: updated.revision };
  });

  app.post('/v1/admin/projects/:id/browser-keys', async (request, reply) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id } = request.params as { id: string };
    const body = parseBody(browserKeyCreateSchema, request.body);
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    const key = body.key ?? `pub_${randomBytes(16).toString('hex')}`;
    target.browser_keys.push({
      key,
      environment: body.environment,
      service: body.service,
      origins: body.origins,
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
    return reply.code(201).send({
      revision: updated.revision,
      key,
      environment: body.environment,
      service: body.service,
      origins: body.origins,
      dsn,
    });
  });

  app.delete('/v1/admin/projects/:id/browser-keys/:key', async (request) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id, key } = request.params as { id: string; key: string };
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
    return { deleted: true, revision: updated.revision };
  });

  app.post('/v1/admin/projects/:id/service-accounts', async (request, reply) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id } = request.params as { id: string };
    const body = parseBody(serviceAccountCreateSchema, request.body);
    const mutable = cloneConfigMutable(configuration);
    const target = mutable.projects.find((p: { id: string }) => p.id === id);
    if (!target) throw new HttpError('not_found');
    const keyId = body.key_id ?? `sa_${randomBytes(8).toString('hex')}`;
    const secret = randomBytes(32).toString('base64url');
    const token = `${keyId}.${secret}`;
    target.service_accounts.push({
      key_id: keyId,
      secret_sha256: sha256Hex(secret),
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
    return reply.code(201).send({
      revision: updated.revision,
      key_id: keyId,
      token,
      environments: body.environments,
      services: body.services,
      permissions: body.permissions,
      ...(dsn ? { dsn } : {}),
    });
  });

  app.delete('/v1/admin/projects/:id/service-accounts/:key_id', async (request) => {
    const { configuration, actorKeyId } = authorizeAdmin(request);
    const { id, key_id } = request.params as { id: string; key_id: string };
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
    return { deleted: true, revision: updated.revision };
  });
}
