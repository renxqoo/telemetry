import { Transform } from 'node:stream';
import { canonicalTrace, canonicalTraceSpan } from '../../protocol/src/traces/canonical.js';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { isValidInstant, utf8Bytes } from '../../protocol/src/index.js';
import {
  decodeTraces,
  TraceDecodeError,
  encodeTraceResponse,
  encodeTraceStatus,
} from '../../protocol/src/traces/codec.js';
import { createSpanProjector } from '../../protocol/src/traces/policy.js';
import { traceId } from '../../protocol/src/traces/context.js';
import type { SpanData } from '../../protocol/src/traces/types.js';
import type {
  OperationOptions,
  TelemetryStore,
  SpanQuery,
  SpanPageKey,
  TraceQueryAccess,
  CanonicalSpans,
} from '../../storage-contract/src/index.js';
import { compileConfig, type Configuration } from './config.js';
import { authenticateAccount, createTokenBucket, hash, sha256Hex } from './security.js';
import { HttpError } from './errors.js';
import { cursorCodec, type CursorKey } from './cursor.js';
const unzip = promisify(gunzip);
const protobufContentTypePattern = /^application\/x-protobuf(?:\s*;\s*charset=utf-8)?$/i;
const traceContentTypePattern = /^application\/(?:json|x-protobuf)(?:\s*;\s*charset=utf-8)?$/i;
const digitsPattern = /^\d+$/;
const signedIntPattern = /^-?\d+$/;
const uint64Pattern = /^\d{1,20}$/;
const traceDetailAllowedParams = new Set([
  'environment',
  'from',
  'to',
  'service',
  'limit',
  'cursor',
]);
const spansAllowedParams = new Set([
  'environment',
  'from',
  'to',
  'service',
  'limit',
  'cursor',
  'trace_id',
  'span_id',
  'name',
  'status_code',
  'min_duration_ns',
  'max_duration_ns',
]);
export type TraceMetric =
  | 'received'
  | 'accepted'
  | 'rejected'
  | 'duplicate'
  | 'conflict'
  | 'projected'
  | 'unsupported'
  | 'compressed_bytes'
  | 'decoded_bytes'
  | 'decode_seconds'
  | 'decode_operations'
  | 'write_seconds'
  | 'unknown';
interface TraceRuntime {
  app: FastifyInstance;
  now(): number;
  traceMetric(name: TraceMetric, amount: number): void;
  context(request: FastifyRequest): { configuration: Configuration };
  operation<T>(
    request: FastifyRequest,
    work: (options: OperationOptions) => Promise<T>,
    write?: boolean,
  ): Promise<T>;
}
function binaryRequest(request: FastifyRequest) {
  return protobufContentTypePattern.test(request.headers['content-type'] ?? '');
}
export function sendTraceFailure(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  message: string,
  retryMs = 0,
) {
  const binary = binaryRequest(request);
  const code =
    status === 400
      ? 3
      : status === 401
        ? 16
        : status === 403
          ? 7
          : status === 413 || status === 429
            ? 8
            : status === 415
              ? 12
              : 14;
  reply
    .header('X-Request-Id', request.id)
    .header('Cache-Control', 'no-store')
    .header('Connection', 'close');
  if (status === 429 || status === 503)
    reply.header('Retry-After', String(Math.max(1, Math.ceil(retryMs / 1000))));
  const payload = encodeTraceStatus(binary, code, message);
  return reply
    .code(status)
    .type(binary ? 'application/x-protobuf' : 'application/json')
    .send(binary ? Buffer.from(payload as Uint8Array) : payload);
}
function traceAuthorization(runtime: TraceRuntime, request: FastifyRequest) {
  const configuration = runtime.context(request).configuration;
  const identity = authenticateAccount(configuration, request.headers.authorization);
  if (request.headers.cookie || request.headers.origin || !identity.permissions.has('write:traces'))
    throw new HttpError('forbidden');
  const environment = request.headers['x-oneaster-environment'];
  if (typeof environment !== 'string' || !environment) throw new HttpError('invalid_request');
  const compiledProject = compileConfig(configuration).projectsById.get(identity.project.id);
  if (!compiledProject?.environments.has(environment) || !identity.environments.has(environment))
    throw new HttpError('forbidden');
  if (!traceContentTypePattern.test(request.headers['content-type'] ?? ''))
    throw new HttpError('unsupported_media');
  const rawEncoding = request.headers['content-encoding'];
  const encoding = rawEncoding === undefined ? undefined : String(rawEncoding).toLowerCase();
  if (encoding !== undefined && encoding !== 'identity' && encoding !== 'gzip')
    throw new HttpError('unsupported_media');
  return { configuration, identity, compiledProject, environment, encoding };
}
export function registerTraceCollector(runtime: TraceRuntime, store: TelemetryStore) {
  const consumeQuota = createTokenBucket();
  void runtime.app.register(async (app) => {
    const identities = new WeakMap<FastifyRequest, ReturnType<typeof traceAuthorization>>();
    app.addHook('onRequest', async (request) => {
      identities.set(request, traceAuthorization(runtime, request));
    });
    app.addHook('preParsing', async (request, reply, payload) => {
      const limit = identities.get(request)!.configuration.limits.traces.body_bytes;
      if (Number(request.headers['content-length']) > limit)
        throw new HttpError('payload_too_large');
      let bytes = 0;
      const bounded = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > limit) callback(new HttpError('payload_too_large'));
          else callback(null, chunk);
        },
      });
      Object.defineProperty(bounded, 'receivedEncodedLength', { get: () => bytes });
      const failed = (error: Error) => bounded.destroy(error);
      const aborted = () => bounded.destroy(new HttpError('storage_unavailable'));
      const responseClosed = () => {
        if (!bounded.destroyed) bounded.destroy();
      };
      payload.once('error', failed);
      request.raw.once('aborted', aborted);
      reply.raw.once('close', responseClosed);
      bounded.once('close', () => {
        payload.unpipe(bounded);
        payload.removeListener('error', failed);
        request.raw.removeListener('aborted', aborted);
        reply.raw.removeListener('close', responseClosed);
      });
      payload.pipe(bounded);
      return bounded;
    });
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) =>
      done(null, body),
    );
    app.post('/v1/traces', { bodyLimit: 16777216 }, async (request, reply) => {
      const { configuration, identity, compiledProject, environment, encoding } =
        identities.get(request)!;
      const { project, account } = identity;
      const limits = configuration.limits.traces;
      const body = request.body as Buffer;
      runtime.traceMetric('compressed_bytes', body.length);
      const decodingStarted = performance.now();
      if (body.length > limits.body_bytes) throw new HttpError('payload_too_large');
      const binary = binaryRequest(request);
      let decoded;
      try {
        decoded = await runtime.operation(request, async (operation) => {
          const uncompressed =
            encoding === 'gzip' ? await unzip(body, { maxOutputLength: limits.body_bytes }) : body;
          if (operation.signal.aborted) throw new HttpError('storage_unavailable');
          runtime.traceMetric('decoded_bytes', uncompressed.length);
          return decodeTraces(uncompressed, binary, limits);
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error instanceof TraceDecodeError)
          throw new HttpError(error.status === 413 ? 'payload_too_large' : 'invalid_request');
        if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE')
          throw new HttpError('payload_too_large');
        throw new HttpError('invalid_request');
      }
      runtime.traceMetric('decode_seconds', (performance.now() - decodingStarted) / 1000);
      runtime.traceMetric('decode_operations', 1);
      runtime.traceMetric('received', decoded.total);
      runtime.traceMetric('unsupported', decoded.ignoredExtensions);
      for (let i = 0; i < decoded.services.length; i += 1) {
        const service = decoded.services[i]!;
        if (!compiledProject.services.has(service) || !identity.services.has(service))
          throw new HttpError('forbidden');
      }
      for (let i = 0; i < decoded.environments.length; i += 1) {
        if (decoded.environments[i] !== environment) throw new HttpError('invalid_request');
      }
      consumeQuota(
        configuration,
        project.id,
        Math.max(1, decoded.total),
        project.trace_quota.spans_per_second,
        project.trace_quota.burst,
      );
      const reasons = {
        invalid_span: decoded.rejectedReasons.invalid_span,
        span_too_large: decoded.rejectedReasons.span_too_large,
        identity_conflict: 0,
        span_expired: 0,
      };
      let rejected = decoded.rejected;
      let warning = false;
      let projectedDropped = 0;
      const projectBatchSpan = createSpanProjector(
        project.trace_policy,
        project.policy_mode ?? 'strict',
        new Set((project.redact_keys ?? []).map((key) => key.toLowerCase())),
      );
      const resourceCanonCache = new Map<SpanData['resource'], string>();
      const scopeCanonCache = new Map<SpanData['scope'], string>();
      const digestEnvPrefix = `{"canonicalization_version":1,"environment":${JSON.stringify(environment)},"service":`;
      const serviceJsonCache = new Map<string, string>();
      const spans: CanonicalSpans['spans'] = [];
      for (let i = 0; i < decoded.candidates.length; i += 1) {
        const { service, span } = decoded.candidates[i]!;
        const { payload, serializedPayload, serializedBytes, droppedTotal } =
          projectBatchSpan(span);
        if (serializedBytes > limits.max_safe_span_bytes) {
          rejected += 1;
          reasons.span_too_large += 1;
          continue;
        }
        if (droppedTotal > 0) {
          warning = true;
          projectedDropped += droppedTotal;
        }
        let serviceJson = serviceJsonCache.get(service);
        if (serviceJson === undefined) {
          serviceJson = JSON.stringify(service);
          serviceJsonCache.set(service, serviceJson);
        }
        let resourceCanon = resourceCanonCache.get(span.resource);
        if (resourceCanon === undefined) {
          resourceCanon = canonicalTrace(span.resource);
          resourceCanonCache.set(span.resource, resourceCanon);
        }
        let scopeCanon = scopeCanonCache.get(span.scope);
        if (scopeCanon === undefined) {
          scopeCanon = canonicalTrace(span.scope);
          scopeCanonCache.set(span.scope, scopeCanon);
        }
        const digest = sha256Hex(
          `${digestEnvPrefix}${serviceJson},"span":${canonicalTraceSpan(span, resourceCanon, scopeCanon)}}`,
        );
        spans.push({
          service,
          payload,
          digest,
          serializedPayload,
          serializedBytes,
        });
      }
      if (spans.length) {
        const writeStarted = performance.now();
        const result = await runtime.operation(
          request,
          (options) =>
            store.traces.appendSpans(
              {
                projectId: project.id,
                environment,
                allowedServices: account.services,
                policyVersion: String(configuration.revision),
                retentionDays: configuration.retention.trace_days,
                receiptDays: configuration.retention.receipt_days,
                spans,
              },
              options,
            ),
          true,
        );
        rejected += result.rejectedSpans;
        reasons.identity_conflict += result.conflictSpans ?? 0;
        reasons.span_expired += result.expiredSpans ?? 0;
        runtime.traceMetric('duplicate', result.duplicateSpans ?? 0);
        runtime.traceMetric('conflict', result.conflictSpans ?? 0);
        runtime.traceMetric('write_seconds', (performance.now() - writeStarted) / 1000);
      }
      runtime.traceMetric('accepted', decoded.total - rejected);
      runtime.traceMetric('rejected', rejected);
      runtime.traceMetric('projected', projectedDropped);
      const payload = encodeTraceResponse(binary, rejected, warning, reasons);
      return reply
        .header('X-Request-Id', request.id)
        .type(binary ? 'application/x-protobuf' : 'application/json')
        .send(binary ? Buffer.from(payload as Uint8Array) : payload);
    });
  });
}
export function registerTraceQueries(
  runtime: TraceRuntime,
  store: TelemetryStore,
  keys: CursorKey[],
  consumeQueryQuota?: (
    configuration: Configuration,
    projectId: string,
    cost: number,
    rate: number,
    burst: number,
  ) => void,
) {
  const codec = cursorCodec<SpanPageKey>(keys, () => runtime.now());
  for (const detail of [false, true]) {
    const allowed = detail ? traceDetailAllowedParams : spansAllowedParams;
    runtime.app.get(detail ? '/v1/traces/:trace_id' : '/v1/spans', async (request, reply) => {
      const configuration = runtime.context(request).configuration;
      const identity = authenticateAccount(configuration, request.headers.authorization);
      if (!identity.permissions.has('read:traces')) throw new HttpError('forbidden');
      const { project, account } = identity;
      consumeQueryQuota?.(
        configuration,
        project.id,
        1,
        project.query_quota.requests_per_second,
        project.query_quota.burst,
      );
      const params = request.query as Record<string, unknown>;
      if (!params || typeof params !== 'object') throw new HttpError('invalid_request');
      const p: Record<string, string> = {};
      for (const key in params) {
        if (!Object.hasOwn(params, key)) continue;
        const value = params[key];
        if (
          !allowed.has(key) ||
          typeof value !== 'string' ||
          !value ||
          value.includes('\0') ||
          utf8Bytes(value) > (key === 'cursor' ? 8192 : 256)
        )
          throw new HttpError('invalid_request');
        p[key] = value;
      }
      if (!p.environment || !identity.environments.has(p.environment))
        throw new HttpError('forbidden');
      if (p.service && !identity.services.has(p.service)) {
        if (!detail) throw new HttpError('forbidden');
      }
      const cursor = p.cursor ? codec.decode(p.cursor) : undefined;
      const nowMs = runtime.now();
      const from = p.from ?? cursor?.from ?? new Date(nowMs - 86400000).toISOString();
      const to = p.to ?? cursor?.to ?? new Date(nowMs + 1).toISOString();
      if (p.limit !== undefined && !digitsPattern.test(p.limit))
        throw new HttpError('invalid_request');
      const limit = p.limit === undefined ? 100 : Number(p.limit);
      const fromMs = Date.parse(from);
      const toMs = Date.parse(to);
      if (
        !isValidInstant(from) ||
        !isValidInstant(to) ||
        toMs <= fromMs ||
        toMs - fromMs > 7 * 86400000 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500
      )
        throw new HttpError('invalid_request');
      const query: SpanQuery = {
        from,
        to,
        limit,
        pageBytes: configuration.limits.trace_queries.page_bytes,
      };
      try {
        if (detail) query.trace_id = traceId((request.params as { trace_id: string }).trace_id);
        else {
          if (p.trace_id) query.trace_id = traceId(p.trace_id);
          if (p.span_id) query.span_id = traceId(p.span_id, 16);
        }
      } catch {
        throw new HttpError('invalid_request');
      }
      if (p.service) query.service = p.service;
      if (p.name) query.name = p.name;
      if (p.status_code !== undefined) {
        if (
          !signedIntPattern.test(p.status_code) ||
          Number(p.status_code) < -2147483648 ||
          Number(p.status_code) > 2147483647
        )
          throw new HttpError('invalid_request');
        query.status_code = Number(p.status_code);
      }
      for (const key of ['min_duration_ns', 'max_duration_ns'] as const)
        if (p[key]) {
          if (!uint64Pattern.test(p[key]) || BigInt(p[key]) > 18446744073709551615n)
            throw new HttpError('invalid_request');
          query[key] = BigInt(p[key]).toString();
        }
      if (
        query.min_duration_ns &&
        query.max_duration_ns &&
        BigInt(query.min_duration_ns) > BigInt(query.max_duration_ns)
      )
        throw new HttpError('invalid_request');
      const access: TraceQueryAccess = {
        projectId: project.id,
        environment: p.environment,
        allowedServices: identity.sortedServices,
        actorKeyId: account.key_id,
        requestId: request.id,
        queryKind: detail ? 'trace' : 'spans',
        queryDigest: '',
        auditRetentionDays: configuration.retention.audit_days,
      };
      const binding = hash({
        project: project.id,
        environment: p.environment,
        services: access.allowedServices,
        query,
        kind: access.queryKind,
        order: 'received_at,trace_id,span_id:desc',
        contract: store.capabilities.contractVersion,
        driver: store.capabilities.driver,
      });
      if (cursor) {
        if (cursor.binding !== binding) throw new HttpError('invalid_cursor');
        query.after = cursor.after;
      }
      access.queryDigest = binding;
      const page = await runtime.operation(request, (options) =>
        store.traces.findSpans(query, access, options),
      );
      if (detail && !cursor && page.itemsJson === '[]') throw new HttpError('not_found');
      const nextToken = page.nextCursor
        ? codec.encode({ binding, from, to, after: page.nextCursor })
        : null;
      const serialized = detail
        ? `{"items":${page.itemsJson},"next_cursor":${nextToken ? JSON.stringify(nextToken) : 'null'},"query_id":${JSON.stringify(page.queryId)},"consistency":${JSON.stringify(page.consistency)},"range":{"from":${JSON.stringify(page.range.from)},"to":${JSON.stringify(page.range.to)}},"pagination":"live-pagination","scope":"authorized_services","trace_id":${JSON.stringify(query.trace_id)},"completeness":"unknown"}`
        : `{"items":${page.itemsJson},"next_cursor":${nextToken ? JSON.stringify(nextToken) : 'null'},"query_id":${JSON.stringify(page.queryId)},"consistency":${JSON.stringify(page.consistency)},"range":{"from":${JSON.stringify(page.range.from)},"to":${JSON.stringify(page.range.to)}},"pagination":"live-pagination","scope":"authorized_services"}`;
      if (utf8Bytes(serialized) > query.pageBytes) throw new HttpError('storage_unavailable');
      return reply.type('application/json; charset=utf-8').send(serialized);
    });
  }
}
