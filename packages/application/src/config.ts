import { definitionHistory, pageNames } from './definitions.js';
import { validTrafficRule } from '../../protocol/src/traffic.js';
import { replayLimits } from '../../protocol/src/replay.js';
import {
  technicalPageEvents,
  eventCatalogFields,
  validCatalog,
  validVisualTransition,
} from './event-catalog.js';
import { createHash } from 'node:crypto';
import { audienceDefinitionSchema } from './audience.js';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  isValidInstant,
  isSensitiveKey,
  projectIdSchema,
  utf8Bytes,
  validateEndpointUrl,
} from '../../protocol/src/index.js';
import { canonicalTrace } from '../../protocol/src/traces/canonical.js';
import { traceBounds, type TracePolicy } from '../../protocol/src/traces/types.js';
import { traceLimitsSchema, tracePolicySchema } from './trace-config.js';

const maxTimerMs = 2147483647;
const trustedProxyKeywords = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidTrustedProxy(value: string): boolean {
  if (trustedProxyKeywords.has(value)) return true;
  if (isIP(value) !== 0) return true;
  const slash = value.indexOf('/');
  if (slash <= 0 || slash !== value.lastIndexOf('/')) return false;
  const address = value.slice(0, slash);
  const prefixText = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return false;
  const version = isIP(address);
  if (version === 0) return false;
  const prefix = Number(prefixText);
  return version === 4 ? prefix <= 32 : prefix <= 128;
}

const configEndpoint = z.string().refine((value) => {
  try {
    validateEndpointUrl(value, { allowLoopbackHttp: true });
    return true;
  } catch {
    return false;
  }
});

const identifier = z
  .string()
  .regex(/^[a-z][a-z0-9_.-]*$/)
  .max(64);
const instant = z.string().refine(isValidInstant);
const strings = z
  .array(
    z
      .string()
      .min(1)
      .refine((value) => !value.includes('\0')),
  )
  .min(1)
  .refine((v) => new Set(v).size === v.length);
const property = z
  .strictObject({
    type: z.enum(['string', 'number', 'boolean']),
    required: z.boolean().optional(),
    nullable: z.boolean(),
    values: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .superRefine((rule, context) => {
    if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max)
      context.addIssue({ code: 'custom', message: 'Invalid property range' });
    if (rule.values?.some((value) => typeof value !== rule.type))
      context.addIssue({ code: 'custom', message: 'Invalid property enum' });
    if (rule.type !== 'number' && (rule.min !== undefined || rule.max !== undefined))
      context.addIssue({ code: 'custom', message: 'Numeric range requires number' });
  });
const propertyMap = z.record(identifier, property);
const origin = z.url().refine((value) => {
  try {
    const normalized = validateEndpointUrl(value, {
      allowLoopbackHttp: true,
      requireRootPath: true,
    });
    return new URL(normalized).origin === value;
  } catch {
    return false;
  }
});
export const accountPermissions = z
  .array(
    z.enum([
      'write:server',
      'write:logs',
      'write:traces',
      'read:events',
      'read:errors',
      'read:logs',
      'read:traces',
      'read:journeys',
      'read:replays',
      'delete:replays',
      'manage:issues',
      'manage:alerts',
      'manage:sourcemaps',
      'admin:control',
    ]),
  )
  .min(1);
export const eventQuotaSchema = z.strictObject({
  events_per_second: z.number().positive().finite(),
  burst: z.number().int().min(20),
});
const budget = z.strictObject({
  per_second: z.number().positive().finite(),
  burst: z.int().positive(),
});
export const resourceQuotas = z
  .strictObject({
    replay_chunks: budget.optional(),
    replay_bytes: budget.extend({ burst: z.int().min(replayLimits.chunkBytes) }).optional(),
    replay_reads: budget.optional(),
    analytics: budget.optional(),
  })
  .optional();
const retentionDays = z.number().int().min(1).max(3660);
const retentionFields = z.strictObject({
  trace_days: retentionDays,
  log_days: retentionDays,
  event_days: retentionDays,
  receipt_days: retentionDays,
  audit_days: retentionDays,
});
const retentionSchema = retentionFields.extend({
  trace_days: retentionDays.default(30),
  log_days: retentionDays.optional(),
});
export const retentionPatchSchema = retentionFields
  .partial()
  .refine((patch) => Object.keys(patch).length > 0);
export const logRules = z.record(identifier, propertyMap).optional();
export const scopeSettings = z
  .array(
    z.strictObject({
      id: z.string().min(1).max(64),
      name: z.string().trim().min(1).max(80),
      disabled: z.boolean().optional(),
    }),
  )
  .optional();
export const credentialName = z.string().trim().min(1).max(80).optional();
const credentialFields = {
  display_name: credentialName,
  disabled: z.boolean().optional(),
  issued_at: instant.optional(),
};
const account = z.strictObject({
  ...credentialFields,
  key_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  secret_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  environments: strings,
  services: strings,
  permissions: accountPermissions,
});
const excludedIds = z
  .array(
    z
      .string()
      .min(1)
      .max(128)
      .refine((v) => !v.includes('\0')),
  )
  .max(1000)
  .refine((v) => new Set(v).size === v.length)
  .optional();
export const trafficExclusions = z
  .record(
    z.string().min(1).max(32),
    z.strictObject({
      user_ids: excludedIds,
      device_ids: excludedIds,
      test_user_ids: excludedIds,
      test_device_ids: excludedIds,
    }),
  )
  .optional();
const project = z.strictObject({
  traffic_exclusions: trafficExclusions,
  id: projectIdSchema,
  name: z.string().min(1).max(128).optional(),
  policy_mode: z.enum(['standard', 'strict']).optional(),
  redact_keys: z.array(z.string().min(1).max(64)).max(64).optional(),
  environments: strings.refine((items) => items.every((item) => Buffer.byteLength(item) <= 32)),
  environment_settings: scopeSettings,
  service_settings: scopeSettings,
  services: strings.refine((items) => items.every((item) => Buffer.byteLength(item) <= 64)),
  events: z.record(identifier, propertyMap).default({}),
  definitions: definitionHistory.optional(),
  page_names: pageNames.optional(),
  analytics_bytes: z.int().min(1024).max(33554432).optional(),
  ...eventCatalogFields,
  logs: logRules,
  error_policy: z
    .strictObject({
      properties: propertyMap.default({}),
      codes: z.array(identifier).default([]),
      safe_messages: z
        .array(z.string().refine((v) => !v.includes('\0') && utf8Bytes(v) <= 256))
        .default([]),
    })
    .default({ properties: {}, codes: [], safe_messages: [] }),
  browser_keys: z.array(
    z.strictObject({
      ...credentialFields,
      key: z
        .string()
        .min(1)
        .refine((v) => !v.includes('\0') && utf8Bytes(v) <= 128),
      environment: z.string(),
      service: z.string(),
      origins: z.array(origin).min(1),
      allow_logs: z.boolean().optional(),
      allow_replay: z.boolean().optional(),
      allow_visual_replay: z.boolean().optional(),
    }),
  ),
  service_accounts: z.array(account),
  trace_policy: tracePolicySchema as z.ZodType<TracePolicy>,
  llm_policy: z
    .strictObject({
      capture_content: z.boolean().default(false),
      content_retention_days: retentionDays.optional(),
      prices: z
        .array(
          z.strictObject({
            provider: z.string().min(1).max(64),
            model: z.string().min(1).max(128),
            input_micro_usd_per_1m: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]),
            cached_input_micro_usd_per_1m: z
              .union([z.number().int().min(0), z.string().regex(/^\d+$/)])
              .default(0),
            output_micro_usd_per_1m: z.union([z.number().int().min(0), z.string().regex(/^\d+$/)]),
            reasoning_micro_usd_per_1m: z
              .union([z.number().int().min(0), z.string().regex(/^\d+$/)])
              .default(0),
            effective_from: instant,
          }),
        )
        .max(512)
        .default([]),
    })
    .optional(),
  trace_quota: z
    .strictObject({
      spans_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ spans_per_second: 2000, burst: 4000 }),
  quota: eventQuotaSchema,
  log_quota: eventQuotaSchema.optional(),
  resource_quotas: resourceQuotas,
  audiences: audienceDefinitionSchema.optional(),
  allow_browser_profiles: z.boolean().optional(),
  browser_ip_quota: z
    .strictObject({
      events_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ events_per_second: 60, burst: 120 }),
  query_quota: z
    .strictObject({
      requests_per_second: z.number().positive().finite(),
      burst: z.number().int().min(1),
    })
    .default({ requests_per_second: 100, burst: 200 }),
});
const schema = z
  .strictObject({
    schema_version: z.literal('2'),
    revision: z.number().int().positive().safe(),
    created_at: instant,
    not_before: instant,
    expires_at: instant.optional(),
    profile: z.enum(['development', 'ha']),
    endpoints: z.array(configEndpoint).min(1),
    trusted_proxies: z.array(z.string().refine(isValidTrustedProxy)),
    limits: z.strictObject({
      traces: traceLimitsSchema,
      trace_queries: z
        .strictObject({
          page_bytes: z
            .number()
            .int()
            .min(traceBounds.minPageBytes)
            .max(traceBounds.maxPageBytes)
            .default(traceBounds.minPageBytes),
        })
        .default({ page_bytes: traceBounds.minPageBytes }),
      max_concurrent: z.number().int().positive(),
      ingest_queue: z
        .strictObject({
          capacity: z.number().int().positive().safe(),
          wait_ms: z.number().int().positive().max(maxTimerMs),
        })
        .optional(),
      request_timeout_ms: z.number().int().positive().max(maxTimerMs),
      body_timeout_ms: z.number().int().positive().max(maxTimerMs),
      shutdown_timeout_ms: z.number().int().positive().max(maxTimerMs),
      latency_buckets_ms: z
        .array(z.number().positive().finite())
        .min(1)
        .max(32)
        .refine((values) =>
          values.every((value, index) => index === 0 || value > values[index - 1]!),
        ),
    }),
    retention: retentionSchema,
    projects: z
      .array(project.transform(({ allow_browser_profiles: _retired, ...value }) => value))
      .min(1),
  })
  .superRefine((value, context) => {
    const issue = () =>
      context.addIssue({ code: 'custom', message: 'Invalid configuration constraints' });
    if (
      Date.parse(value.created_at) > Date.parse(value.not_before) ||
      (value.expires_at !== undefined &&
        Date.parse(value.not_before) >= Date.parse(value.expires_at))
    )
      issue();
    if (value.limits.body_timeout_ms > value.limits.request_timeout_ms) issue();
    const queue = value.limits.ingest_queue;
    if (
      queue &&
      (queue.capacity > value.limits.max_concurrent ||
        queue.wait_ms >= value.limits.request_timeout_ms)
    )
      issue();
    if (value.profile === 'ha' && value.endpoints.some((url) => new URL(url).protocol !== 'https:'))
      issue();
    if (
      value.profile === 'ha' &&
      value.projects.some((item) =>
        item.browser_keys.some((key) =>
          key.origins.some((entry) => new URL(entry).protocol !== 'https:'),
        ),
      )
    )
      issue();
    if (value.limits.traces.max_concurrent > value.limits.max_concurrent) issue();
    if (value.projects.some((project) => project.trace_quota.burst < value.limits.traces.max_spans))
      issue();
    const ids = new Set<string>();
    const keys = new Set<string>();
    const accounts = new Set<string>();
    for (const item of value.projects) {
      if (
        Object.keys(item.traffic_exclusions ?? {}).some((env) => !item.environments.includes(env))
      )
        issue();
      if (ids.has(item.id)) issue();
      ids.add(item.id);
      for (const [ids, settings] of [
        [item.environments, item.environment_settings],
        [item.services, item.service_settings],
      ] as const) {
        if (
          settings &&
          (settings.some((s) => !ids.includes(s.id)) ||
            new Set(settings.map((s) => s.id)).size !== settings.length)
        )
          issue();
      }
      if (
        item.audiences?.tags.some(
          (tag) =>
            ('service' in tag &&
              tag.service !== undefined &&
              !item.services.includes(tag.service)) ||
            (tag.kind === 'list' && !item.environments.includes(tag.environment)),
        )
      )
        issue();
      const redactedMarker =
        item.redact_keys?.some((key) => key.toLowerCase() === 'traffic_type') ?? false;
      for (const { traffic_type } of [...Object.values(item.events), item.error_policy.properties])
        if (traffic_type && !validTrafficRule(traffic_type, traffic_type.values, redactedMarker))
          issue();
      if (!validCatalog(item)) issue();
      if (item.page_names?.some((n) => !item.environments.includes(n.environment))) issue();
      for (const entry of item.definitions ?? []) {
        if (
          [
            ...Object.keys(entry.actions),
            ...entry.goals.flatMap((g) => [
              g.entry,
              g.success,
              g.failure,
              g.refund,
              g.registration,
            ]),
          ].some((k) => k && technicalPageEvents.has(k))
        )
          issue();
        if (!item.environments.includes(entry.environment)) issue();
        for (const property of [
          entry.route_property,
          ...entry.pages.map((p) => p.content_property),
        ]) {
          if (
            property &&
            isSensitiveKey(property, new Set(item.redact_keys?.map((k) => k.toLowerCase())))
          )
            issue();
        }
        for (const goal of entry.goals) {
          if (goal.service && !item.services.includes(goal.service)) issue();
          for (const key of [
            goal.join_property,
            goal.amount_property,
            goal.currency_property,
            goal.refund_key,
          ]) {
            if (key && isSensitiveKey(key, new Set(item.redact_keys?.map((k) => k.toLowerCase()))))
              issue();
          }
        }
      }
      if (item.profile_rules?.length) {
        const keys = new Set(item.redact_keys?.map((k) => k.toLowerCase()));
        const fields = new Set<string>();
        for (const rule of item.profile_rules) {
          const props = item.events[rule.event];
          const attr =
            rule.property && Object.hasOwn(props ?? {}, rule.property)
              ? props?.[rule.property]
              : undefined;
          if (
            !item.services.includes(rule.service) ||
            !Object.hasOwn(item.events, rule.event) ||
            fields.has(rule.field) ||
            isSensitiveKey(rule.field, keys) ||
            (rule.op === 'count'
              ? rule.property !== undefined
              : !attr ||
                !rule.property ||
                isSensitiveKey(rule.property, keys) ||
                (rule.op === 'add' && attr.type !== 'string'))
          )
            issue();
          fields.add(rule.field);
        }
      }
      for (const key of item.browser_keys) {
        if (
          keys.has(key.key) ||
          !item.environments.includes(key.environment) ||
          !item.services.includes(key.service)
        )
          issue();
        keys.add(key.key);
      }
      for (const key of item.service_accounts) {
        if (
          accounts.has(key.key_id) ||
          key.environments.some((env) => !item.environments.includes(env)) ||
          key.services.some((service) => !item.services.includes(service)) ||
          (key.permissions.some((permission) => permission.startsWith('write:')) &&
            key.permissions.some((permission) => !permission.startsWith('write:'))) ||
          new Set(key.permissions).size !== key.permissions.length
        )
          issue();
        accounts.add(key.key_id);
      }
    }
  });
export type Configuration = z.infer<typeof schema>;
export type ProjectConfiguration = Configuration['projects'][number];
export type PropertyRule = z.infer<typeof property>;
export function validateConfiguration(input: unknown): Configuration {
  return schema.parse(input);
}
export interface ActiveConfig {
  value: Configuration;
  digest: string;
}
export interface ConfigManager {
  current(): ActiveConfig;
  update(input: unknown): ActiveConfig;
  status(): { active_revision: number; digest: string; expires_at: string; valid: boolean };
}
export function credentialRef(source: 'browser' | 'server', id: string, issued?: string) {
  return createHash('sha256')
    .update(JSON.stringify([source, id, issued]))
    .digest('hex');
}
export interface CompiledAccount {
  project: ProjectConfiguration;
  account: Omit<ProjectConfiguration['service_accounts'][number], 'secret_sha256'>;
  memberVersion?: number;
  environments: Set<string>;
  services: Set<string>;
  sortedServices: string[];
  permissions: Set<string>;
}
export interface CompiledBrowserKey {
  project: ProjectConfiguration;
  key: ProjectConfiguration['browser_keys'][number];
  origins: Set<string>;
}
export interface CompiledProject {
  environments: Set<string>;
  services: Set<string>;
}
export interface CompiledConfig {
  serviceAccountsByKeyId: Map<string, CompiledAccount & { secretDigest: Buffer }>;
  browserKeysByKey: Map<string, CompiledBrowserKey>;
  browserRequestQuotasByOrigin: Map<string, ProjectConfiguration['browser_ip_quota']>;
  projectsById: Map<string, CompiledProject>;
}
const compiledCache = new WeakMap<Configuration, CompiledConfig>();
export function compileConfig(configuration: Configuration): CompiledConfig {
  const frozen = Object.isFrozen(configuration);
  if (frozen) {
    const cached = compiledCache.get(configuration);
    if (cached) return cached;
  }
  const serviceAccountsByKeyId = new Map<string, CompiledAccount & { secretDigest: Buffer }>();
  const browserKeysByKey = new Map<string, CompiledBrowserKey>();
  const browserRequestQuotasByOrigin = new Map<string, ProjectConfiguration['browser_ip_quota']>();
  const projectsById = new Map<string, CompiledProject>();
  for (const item of configuration.projects) {
    const enabledEnv = (id: string) =>
      !item.environment_settings?.some((s) => s.id === id && s.disabled);
    const enabledService = (id: string) =>
      !item.service_settings?.some((s) => s.id === id && s.disabled);
    projectsById.set(item.id, {
      environments: new Set(item.environments),
      services: new Set(item.services),
    });
    for (const key of item.browser_keys) {
      if (key.disabled || !enabledEnv(key.environment) || !enabledService(key.service)) continue;
      const origins = new Set(key.origins);
      browserKeysByKey.set(key.key, { project: item, key, origins });
      for (const origin of origins) {
        const quota = browserRequestQuotasByOrigin.get(origin);
        browserRequestQuotasByOrigin.set(
          origin,
          quota
            ? {
                events_per_second: Math.max(
                  quota.events_per_second,
                  item.browser_ip_quota.events_per_second,
                ),
                burst: Math.max(quota.burst, item.browser_ip_quota.burst),
              }
            : item.browser_ip_quota,
        );
      }
    }
    for (const acc of item.service_accounts) {
      if (acc.disabled) continue;
      const write = acc.permissions.some((v) => v.startsWith('write:'));
      const services = write ? acc.services.filter(enabledService) : acc.services;
      serviceAccountsByKeyId.set(acc.key_id, {
        project: item,
        account: acc,
        secretDigest: Buffer.from(acc.secret_sha256, 'hex'),
        environments: new Set(write ? acc.environments.filter(enabledEnv) : acc.environments),
        services: new Set(services),
        sortedServices: [...services].sort(),
        permissions: new Set(acc.permissions),
      });
    }
  }
  const compiled: CompiledConfig = {
    serviceAccountsByKeyId,
    browserKeysByKey,
    browserRequestQuotasByOrigin,
    projectsById,
  };
  if (frozen) compiledCache.set(configuration, compiled);
  return compiled;
}
function freeze(value: unknown): void {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  }
}
export function createConfigManager(
  input: unknown,
  options: { now?: () => number } = {},
): ConfigManager {
  const now = options.now ?? Date.now;
  interface ActiveEntry {
    config: ActiveConfig;
    createdAtMs: number;
    notBeforeMs: number;
    expiresAtMs: number;
  }
  function parse(value: unknown): ActiveEntry {
    const result = schema.parse(value);
    const createdAtMs = Date.parse(result.created_at);
    const notBeforeMs = Date.parse(result.not_before);
    const expiresAtMs =
      result.expires_at !== undefined ? Date.parse(result.expires_at) : Number.POSITIVE_INFINITY;
    const currentNow = now();
    if (notBeforeMs > currentNow || expiresAtMs <= currentNow)
      throw new Error('Configuration outside validity window');
    freeze(result);
    compileConfig(result);
    const config = Object.freeze({
      value: result,
      digest: createHash('sha256')
        .update(canonicalTrace(JSON.parse(JSON.stringify(result))))
        .digest('hex'),
    });
    return { config, createdAtMs, notBeforeMs, expiresAtMs };
  }
  let active = parse(input);
  return {
    current() {
      const currentNow = now();
      if (active.expiresAtMs <= currentNow || active.notBeforeMs > currentNow)
        throw new Error('Configuration expired');
      return active.config;
    },
    update(value) {
      const next = parse(value);
      if (
        next.config.value.revision <= active.config.value.revision ||
        next.createdAtMs < active.createdAtMs
      )
        throw new Error('Configuration rollback refused');
      const channels = new Map(
        active.config.value.projects.map((project) => [project.id, project.visual_rules]),
      );
      for (const project of next.config.value.projects) {
        if (!validVisualTransition(channels.get(project.id), project.visual_rules))
          throw new Error('Invalid visual release change');
      }
      active = next;
      return next.config;
    },
    status() {
      const currentNow = now();
      return {
        active_revision: active.config.value.revision,
        digest: active.config.digest,
        expires_at: active.config.value.expires_at ?? '',
        valid: active.expiresAtMs > currentNow && active.notBeforeMs <= currentNow,
      };
    },
  };
}
