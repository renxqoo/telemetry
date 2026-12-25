import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import {
  canonicalize,
  decodeOtlpLogsJson,
  decodeOtlpMetricsJson,
  isValidInstant,
} from '../../protocol/src/index.js';
import type { OperationOptions, TelemetryStore } from '../../storage-contract/src/index.js';
import { compileConfig, credentialRef, type Configuration } from './config.js';
import { HttpError } from './errors.js';
import {
  getRequestId,
  inflateGzip,
  jsonResponse,
  parseContentEncoding,
  parseQueryStrings,
} from './http.js';
import {
  authenticateAccount,
  createTokenBucket,
  hash,
  projectEvents,
  sha256Hex,
} from './security.js';
import { queryAccount } from './staff.js';

interface OtlpRuntime {
  app: Hono;
  now(): number;
  context(request: Request): { configuration: Configuration };
  readBody(request: Request, maxBytes: number): Promise<Buffer>;
  operation<T>(
    request: Request,
    work: (options: OperationOptions) => Promise<T>,
    write?: boolean,
  ): Promise<T>;
}

const jsonContentType = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

function deterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed, 'utf8').digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function decodeJsonBody(runtime: OtlpRuntime, request: Request, maxBytes: number) {
  if (!jsonContentType.test(request.headers.get('content-type') ?? ''))
    throw new HttpError('unsupported_media');
  const encoding = parseContentEncoding(request);
  const raw = await runtime.readBody(request, maxBytes);
  const bytes =
    encoding === 'gzip'
      ? await runtime.operation(request, (op) => inflateGzip(raw, maxBytes, op.signal))
      : raw;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new HttpError('invalid_request');
  }
}

export function registerOtlpCollector(runtime: OtlpRuntime, store: TelemetryStore) {
  const consumeLogQuota = createTokenBucket();
  const consumeMetricQuota = createTokenBucket();

  runtime.app.post('/v1/logs', async (c) => {
    const request = c.req.raw;
    const configuration = runtime.context(request).configuration;
    const identity = authenticateAccount(
      configuration,
      request.headers.get('authorization') ?? undefined,
    );
    if (
      request.headers.get('cookie') ||
      request.headers.get('origin') ||
      !identity.permissions.has('write:logs')
    )
      throw new HttpError('forbidden');
    const environment = request.headers.get('x-oneaster-environment');
    if (!environment) throw new HttpError('invalid_request');
    const compiledProject = compileConfig(configuration).projectsById.get(identity.project.id);
    if (!compiledProject?.environments.has(environment) || !identity.environments.has(environment))
      throw new HttpError('forbidden');

    const parsedBody = await decodeJsonBody(runtime, request, 1_048_576);
    let decoded;
    try {
      decoded = decodeOtlpLogsJson(
        parsedBody,
        environment,
        deterministicUuid,
        new Date(runtime.now()).toISOString(),
      );
    } catch {
      throw new HttpError('invalid_request');
    }

    const totalLogs = decoded.groups.reduce((acc, g) => acc + g.events.length, 0);
    const quota = identity.project.log_quota ?? identity.project.quota;
    consumeLogQuota(
      configuration,
      identity.project.id,
      Math.max(1, totalLogs),
      quota.events_per_second,
      quota.burst,
    );

    for (const group of decoded.groups) {
      if (!compiledProject.services.has(group.service) || !identity.services.has(group.service))
        throw new HttpError('forbidden');
    }

    const retentionDays = configuration.retention.log_days ?? configuration.retention.event_days;
    let accepted = 0;
    let rejected = decoded.rejected;

    for (const group of decoded.groups) {
      for (let i = 0; i < group.events.length; i += 20) {
        const chunk = group.events.slice(i, i + 20);
        const envelope = {
          schema_version: '1' as const,
          environment,
          service: group.service,
          release: 'otlp',
          build_id: 'otlp',
          events: chunk,
        };
        let projected: typeof chunk;
        try {
          projected = projectEvents(envelope, identity.project, 'server');
        } catch {
          rejected += chunk.length;
          continue;
        }
        if (!projected.length) continue;
        const receipt = await runtime.operation(
          request,
          (op) =>
            store.writer.appendBatch(
              {
                scope: {
                  projectId: identity.project.id,
                  environment,
                  service: group.service,
                  source: 'server',
                  release: 'otlp',
                  buildId: 'otlp',
                  policyVersion: String(configuration.revision),
                  retentionDays,
                  receiptDays: configuration.retention.receipt_days,
                  credentialRef: credentialRef(
                    'server',
                    identity.account.key_id,
                    identity.account.issued_at,
                  ),
                },
                events: projected.map((ev) => ({
                  payload: ev,
                  digest: sha256Hex(canonicalize(ev)),
                })),
              },
              op,
            ),
          true,
        );
        accepted += receipt.acknowledged.length;
      }
    }

    return jsonResponse(
      rejected > 0
        ? {
            partialSuccess: {
              rejectedLogRecords: String(rejected),
              errorMessage: 'some log records rejected',
            },
            acceptedLogRecords: String(accepted),
          }
        : { acceptedLogRecords: String(accepted) },
    );
  });

  runtime.app.post('/v1/metrics', async (c) => {
    const request = c.req.raw;
    if (!store.metrics) throw new HttpError('storage_unavailable');
    const configuration = runtime.context(request).configuration;
    const identity = authenticateAccount(
      configuration,
      request.headers.get('authorization') ?? undefined,
    );
    if (
      request.headers.get('cookie') ||
      request.headers.get('origin') ||
      (!identity.permissions.has('write:traces') && !identity.permissions.has('write:server'))
    )
      throw new HttpError('forbidden');
    const environment = request.headers.get('x-oneaster-environment');
    if (!environment) throw new HttpError('invalid_request');
    const compiledProject = compileConfig(configuration).projectsById.get(identity.project.id);
    if (!compiledProject?.environments.has(environment) || !identity.environments.has(environment))
      throw new HttpError('forbidden');

    const parsedBody = await decodeJsonBody(runtime, request, 2_097_152);
    let decoded;
    try {
      decoded = decodeOtlpMetricsJson(parsedBody, environment, (seed) => sha256Hex(seed));
    } catch {
      throw new HttpError('invalid_request');
    }

    for (const point of decoded.points) {
      if (!compiledProject.services.has(point.service) || !identity.services.has(point.service))
        throw new HttpError('forbidden');
    }
    consumeMetricQuota(
      configuration,
      identity.project.id,
      Math.max(1, decoded.points.length),
      identity.project.trace_quota.spans_per_second,
      identity.project.trace_quota.burst,
    );

    const appendRes = decoded.points.length
      ? await runtime.operation(
          request,
          (op) =>
            store.metrics!.appendMetrics(
              {
                projectId: identity.project.id,
                environment,
                allowedServices: identity.sortedServices,
                retentionDays: configuration.retention.trace_days,
                receiptDays: configuration.retention.receipt_days,
                points: decoded.points.map((p) => ({
                  ...p,
                  digest: sha256Hex(canonicalize(p)),
                })),
              },
              op,
            ),
          true,
        )
      : { stored: 0, duplicates: 0, conflicts: 0 };

    const totalRejected = decoded.rejected + appendRes.conflicts;
    return jsonResponse(
      totalRejected > 0
        ? {
            partialSuccess: {
              rejectedDataPoints: String(totalRejected),
              errorMessage: 'some metric points rejected',
            },
            acceptedDataPoints: String(appendRes.stored + appendRes.duplicates),
            storedDataPoints: String(appendRes.stored),
            duplicateDataPoints: String(appendRes.duplicates),
          }
        : {
            acceptedDataPoints: String(appendRes.stored + appendRes.duplicates),
            storedDataPoints: String(appendRes.stored),
            duplicateDataPoints: String(appendRes.duplicates),
          },
    );
  });
}

const metricsQuerySchema = z.strictObject({
  environment: z.string().min(1).max(64),
  service: z.string().min(1).max(64).optional(),
  metric_name: z.string().min(1).max(128).optional(),
  metric_kind: z.enum(['sum', 'gauge', 'histogram']).optional(),
  from: z.string().refine(isValidInstant),
  to: z.string().refine(isValidInstant),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const metricsAllowedParams = new Set([
  'environment',
  'service',
  'metric_name',
  'metric_kind',
  'from',
  'to',
  'limit',
]);

export function registerOtlpQueries(runtime: OtlpRuntime, store: TelemetryStore) {
  runtime.app.get('/v1/metrics', async (c) => {
    const request = c.req.raw;
    if (!store.metrics) throw new HttpError('storage_unavailable');
    const configuration = runtime.context(request).configuration;
    const identity = queryAccount(configuration, request);
    if (!identity.permissions.has('read:traces') && !identity.permissions.has('read:events'))
      throw new HttpError('forbidden');
    const parsed = metricsQuerySchema.safeParse(
      parseQueryStrings(request.url, metricsAllowedParams),
    );
    if (!parsed.success) throw new HttpError('invalid_request');
    const q = parsed.data;
    if (Date.parse(q.from) >= Date.parse(q.to)) throw new HttpError('invalid_request');
    if (!identity.environments.has(q.environment)) throw new HttpError('forbidden');
    if (q.service && !identity.services.has(q.service)) throw new HttpError('forbidden');
    const result = await runtime.operation(request, (op) =>
      store.metrics!.queryMetrics(
        q,
        {
          projectId: identity.project.id,
          environment: q.environment,
          allowedServices: identity.sortedServices,
          allowedKinds: ['event', 'error', 'span'],
          actorKeyId: identity.account.key_id,
          requestId: getRequestId(request),
          queryDigest: hash(q),
          auditRetentionDays: configuration.retention.audit_days,
        },
        op,
      ),
    );
    return jsonResponse(result);
  });
}
