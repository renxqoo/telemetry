import type { Socket } from 'node:net';
import type { TraceMetric } from './traces.js';
import { traceId } from '../../protocol/src/traces/context.js';
import { registerTraceCollector, registerTraceQueries, sendTraceFailure } from './traces.js';
import { registerProductRoutes } from './product-routes.js';
import { symbolicateStoredEvents } from './symbolicate.js';
import {
  createMmdbGeoResolver,
  extractGeoFromHeaders,
  isTrustedProxyPeer,
  loadMmdbGeoResolver,
  resolveClientIp,
  resolveRequestGeo,
  type GeoInfo,
  type GeoResolver,
} from './geo.js';
export {
  createMmdbGeoResolver,
  extractGeoFromHeaders,
  isTrustedProxyPeer,
  loadMmdbGeoResolver,
  resolveClientIp,
  type GeoInfo,
  type GeoResolver,
};
export { createAlertWorker, formatAlertPayload, validateAlertChannelUrl } from './worker.js';
export type { AlertWorkerOptions, AlertWorkerRunSummary } from './worker.js';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  isValidInstant,
  parseEnvelopeWithCanonicals,
  parseProfileMutation,
  ProtocolError,
  redactProperties,
  utf8Bytes,
  uuidSchema,
} from '../../protocol/src/index.js';
import type { Source, TelemetryEvent } from '../../protocol/src/types.js';
import {
  requireCapabilities,
  StoreError,
  type EventQuery,
  type OperationOptions,
  type QueryAccess,
  type TelemetryStore,
} from '../../storage-contract/src/index.js';
import {
  compileConfig,
  type CompiledAccount,
  type ConfigManager,
  type Configuration,
} from './config.js';
import { cursorCodec, type CursorKey } from './cursor.js';
import { errorDefinition, HttpError } from './errors.js';
import {
  authenticateAccount,
  createTokenBucket,
  fingerprint,
  hash,
  projectEvents,
  sha256Hex,
} from './security.js';
export { createConfigManager } from './config.js';
export type {
  ConfigManager,
  Configuration,
  ProjectConfiguration,
  PropertyRule,
  ActiveConfig,
} from './config.js';
export type { CursorKey } from './cursor.js';
export interface StorageIncidentRecord {
  code: string;
  nodeId: string;
  pending: number;
}
export interface ApplicationMetricsSink {
  recordIncident(incident: StorageIncidentRecord): void;
  recordReloadFailure(): void;
  startDraining(): void;
}
export interface ApplicationOptions {
  store: TelemetryStore;
  config: ConfigManager;
  now?: () => number;
  keepAliveTimeoutMs?: number;
  onMetricsSink?: (sink: ApplicationMetricsSink) => void;
  geoResolver?: GeoResolver;
}
export interface QueryApiOptions extends ApplicationOptions {
  cursorKeys: CursorKey[];
  adminTokenSha256?: string;
}
interface Context {
  configuration: Configuration;
  operation: OperationOptions;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  bodyTimer?: ReturnType<typeof setTimeout>;
  pending: number;
  responded: boolean;
  released: boolean;
  committing: boolean;
  trace: boolean;
}
interface SocketLifecycle {
  active: number;
  receivingHeaders: boolean;
  timer?: ReturnType<typeof setTimeout>;
  arm(ms: number): void;
}
interface Runtime {
  traceMetric(name: TraceMetric, amount: number): void;
  app: FastifyInstance;
  context(request: FastifyRequest): Context;
  operation<T>(
    request: FastifyRequest,
    work: (options: OperationOptions) => Promise<T>,
    write?: boolean,
  ): Promise<T>;
  now(): number;
}
const jsonContentTypePattern = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const unzip = promisify(gunzip);
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const ingestBodyLimitBytes = 32 * 1024;

async function decodeIngestJsonBody(
  request: FastifyRequest,
  signal: AbortSignal,
  maxBytes: number,
): Promise<unknown> {
  if (!jsonContentTypePattern.test(request.headers['content-type'] ?? ''))
    throw new HttpError('invalid_request');
  const rawEncoding = request.headers['content-encoding'];
  if (Array.isArray(rawEncoding)) throw new HttpError('unsupported_media');
  const encoding = rawEncoding === undefined ? undefined : rawEncoding.trim().toLowerCase();
  if (encoding !== undefined && encoding !== 'identity' && encoding !== 'gzip')
    throw new HttpError('unsupported_media');
  const body = request.body;
  if (!Buffer.isBuffer(body)) throw new HttpError('invalid_request');
  if (body.length > maxBytes) throw new HttpError('payload_too_large');
  let raw = body;
  if (encoding === 'gzip') {
    try {
      raw = await unzip(body, { maxOutputLength: maxBytes });
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE')
        throw new HttpError('payload_too_large');
      throw new HttpError('invalid_request');
    }
    if (signal.aborted) throw new HttpError('storage_unavailable');
  }
  try {
    return JSON.parse(utf8Decoder.decode(raw));
  } catch {
    throw new HttpError('invalid_request');
  }
}
const knownHttpMethods = new Set(['GET', 'POST', 'OPTIONS', 'HEAD']);
const digitsPattern = /^\d+$/;
const sharedFilters = [
  'environment',
  'from',
  'to',
  'limit',
  'cursor',
  'source',
  'service',
  'release',
  'request_id',
  'session_id',
  'device_id',
  'platform',
  'device_type',
  'os',
  'browser',
  'country',
  'region',
  'city',
];
const countryFilterPattern = /^[A-Za-z]{2}$/;
const validDeviceTypes = new Set(['desktop', 'mobile', 'tablet', 'bot', 'unknown']);
const eventsFilterSet = new Set([...sharedFilters, 'name', 'trace_id', 'span_id', 'user_id']);
const errorsFilterSet = new Set([...sharedFilters, 'code', 'fingerprint']);
const detailFilterSet = new Set(['environment', 'service', 'symbolicate']);
const metaFilterKeys = new Set(['environment', 'cursor', 'from', 'to', 'limit']);

function hasAllowedBrowserOrigin(
  configuration: Configuration,
  origin: string | undefined,
): boolean {
  return Boolean(origin && compileConfig(configuration).allowedBrowserOrigins.has(origin));
}
function runtime(options: ApplicationOptions, role: 'collector' | 'query'): Runtime {
  const now = options.now ?? Date.now;
  const keepAliveMs = options.keepAliveTimeoutMs ?? 5000;
  const initial = options.config.current().value;
  requireCapabilities(options.store.capabilities, initial.profile);
  const app = Fastify({
    logger: false,
    genReqId: () => randomUUID(),
    bodyLimit: ingestBodyLimitBytes,
    keepAliveTimeout: keepAliveMs,
    requestTimeout: 0,
    connectionTimeout: 0,
    routerOptions: { maxParamLength: 8192 },
    trustProxy: initial.trusted_proxies,
  });
  app.server.headersTimeout = initial.limits.body_timeout_ms;
  app.server.keepAliveTimeout = keepAliveMs;
  let appliedRevision = initial.revision;
  const sockets = new Set<Socket>();
  const socketStates = new WeakMap<Socket, SocketLifecycle>();
  let draining = false;
  function currentBodyTimeoutMs(): number {
    try {
      return options.config.current().value.limits.body_timeout_ms;
    } catch {
      return initial.limits.body_timeout_ms;
    }
  }
  app.server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    const state: SocketLifecycle = {
      active: 0,
      receivingHeaders: true,
      arm(ms: number) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => socket.destroy(), ms);
        state.timer.unref?.();
      },
    };
    state.arm(currentBodyTimeoutMs());
    const onData = () => {
      if (state.active === 0 && !state.receivingHeaders && !socket.destroyed) {
        state.receivingHeaders = true;
        state.arm(currentBodyTimeoutMs());
      }
    };
    socket.on('data', onData);
    socket.once('close', () => {
      if (state.timer) clearTimeout(state.timer);
      socket.off('data', onData);
      sockets.delete(socket);
    });
    socketStates.set(socket, state);
  });
  const starts = new WeakMap<FastifyRequest, number>();
  let metricBuckets = initial.limits.latency_buckets_ms;
  let metricRevision = initial.revision;
  const requests = new Map<string, number>();
  const durations = new Map<string, { count: number; sum: number; buckets: number[] }>();
  const routeMethodLabels = new Map<string, string>();
  const requestLabelsCache = new Map<string, string>();
  const contexts = new WeakMap<FastifyRequest, Context>();
  const active = new Set<Context>();
  let activeTraces = 0;
  const counts = new Map<string, number>();
  const traceMetrics = new Map<TraceMetric, number>();
  const storageIncidents = new Map<string, number>();
  const pendingCleanup = new Map<string, number>();
  let reloadFailures = 0;
  options.onMetricsSink?.({
    recordIncident(incident) {
      const incidentKey = `code=${JSON.stringify(incident.code)},node=${JSON.stringify(incident.nodeId)}`;
      storageIncidents.set(incidentKey, (storageIncidents.get(incidentKey) ?? 0) + 1);
      pendingCleanup.set(incident.nodeId, Math.max(0, incident.pending));
    },
    recordReloadFailure() {
      reloadFailures += 1;
    },
    startDraining() {
      draining = true;
      for (const socket of sockets) {
        const state = socketStates.get(socket);
        if (!state || state.active === 0) socket.destroy();
      }
      app.server.closeIdleConnections?.();
    },
  });
  function release(context: Context) {
    if (context.responded && context.pending === 0 && !context.released) {
      context.released = true;
      clearTimeout(context.timer);
      if (context.bodyTimer) {
        clearTimeout(context.bodyTimer);
        context.bodyTimer = undefined;
      }
      if (active.delete(context) && context.trace) activeTraces -= 1;
    }
  }
  function sendError(request: FastifyRequest, reply: FastifyReply, error: HttpError) {
    const definition = errorDefinition(error.code);
    const code =
      error.code !== 'storage_unavailable' && definition === errorDefinition('storage_unavailable')
        ? 'storage_unavailable'
        : error.code;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    const q = request.url.indexOf('?');
    const pathname = q === -1 ? request.url : request.url.slice(0, q);
    if (role === 'collector' && request.method === 'POST' && pathname === '/v1/traces') {
      if (error.outcome === 'unknown')
        traceMetrics.set('unknown', (traceMetrics.get('unknown') ?? 0) + 1);
      return sendTraceFailure(
        request,
        reply,
        definition.status,
        definition.message,
        error.retryAfterMs,
      );
    }
    if (error.retryAfterMs)
      reply.header('Retry-After', String(Math.ceil(error.retryAfterMs / 1000)));
    return reply.code(definition.status).send({
      request_id: request.id,
      error: {
        code,
        message: definition.message,
        retryable: definition.retryable,
        outcome: error.outcome,
        ...(error.items ? { items: error.items } : {}),
        ...(error.retryAfterMs ? { retry_after_ms: error.retryAfterMs } : {}),
      },
    });
  }
  app.setErrorHandler((error, request, reply) => {
    if (reply.sent) return;
    const failure =
      error instanceof HttpError || error instanceof StoreError || error instanceof ProtocolError
        ? new HttpError(
            error.code,
            error instanceof StoreError || error instanceof HttpError
              ? error.outcome
              : 'not_committed',
            error.items,
            error instanceof HttpError ? error.retryAfterMs : undefined,
          )
        : new HttpError(
            (error as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE'
              ? 'payload_too_large'
              : (error as { statusCode?: number }).statusCode === 400 ||
                  (error as { statusCode?: number }).statusCode === 415
                ? 'invalid_request'
                : 'storage_unavailable',
          );
    sendError(request, reply, failure);
  });
  app.setNotFoundHandler((request, reply) => sendError(request, reply, new HttpError('not_found')));
  app.addHook('onRequest', async (request, reply) => {
    starts.set(request, performance.now());
    const rawSocket = request.raw.socket as Socket | null;
    const tracked = rawSocket ? socketStates.get(rawSocket) : undefined;
    if (tracked && rawSocket) {
      tracked.active += 1;
      tracked.receivingHeaders = false;
      if (tracked.timer) clearTimeout(tracked.timer);
      reply.raw.once('finish', () => {
        tracked.active = Math.max(0, tracked.active - 1);
        if (draining && tracked.active === 0) {
          rawSocket.end();
          tracked.arm(Math.min(keepAliveMs, 250));
        } else if (tracked.active === 0 && !rawSocket.destroyed) tracked.arm(keepAliveMs);
      });
    }
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer');
    const q = request.url.indexOf('?');
    const pathname = q === -1 ? request.url : request.url.slice(0, q);
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      (pathname === '/live' || pathname === '/metrics')
    )
      return;
    let configuration: Configuration;
    try {
      configuration = options.config.current().value;
      requireCapabilities(options.store.capabilities, configuration.profile);
    } catch {
      throw new HttpError('storage_unavailable');
    }
    if (configuration.revision !== appliedRevision) {
      appliedRevision = configuration.revision;
      app.server.headersTimeout = configuration.limits.body_timeout_ms;
    }
    if (
      role === 'collector' &&
      (pathname === '/v1/ingest/browser' || pathname === '/v1/profiles/browser') &&
      request.method === 'POST'
    ) {
      const origin = request.headers.origin;
      if (
        request.headers.authorization ||
        request.headers.cookie ||
        !hasAllowedBrowserOrigin(configuration, origin)
      )
        throw new HttpError('forbidden');
      reply
        .header('Access-Control-Allow-Origin', origin!)
        .header('Vary', 'Origin')
        .header('Access-Control-Expose-Headers', 'Retry-After');
    }
    if (active.size >= configuration.limits.max_concurrent) throw new HttpError('overloaded');
    const trace = role === 'collector' && request.method === 'POST' && pathname === '/v1/traces';
    if (trace && activeTraces >= configuration.limits.traces.max_concurrent)
      throw new HttpError('overloaded');
    const controller = new AbortController();
    const context: Context = {
      configuration,
      operation: {
        signal: controller.signal,
        deadlineAtMs: now() + configuration.limits.request_timeout_ms,
      },
      controller,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      pending: 0,
      responded: false,
      released: false,
      committing: false,
      trace,
    };
    context.timer = setTimeout(() => {
      const hadBodyTimer = Boolean(context.bodyTimer);
      if (context.bodyTimer) {
        clearTimeout(context.bodyTimer);
        context.bodyTimer = undefined;
      }
      controller.abort();
      if (!context.responded && !reply.sent) {
        if (hadBodyTimer) reply.header('Connection', 'close');
        sendError(
          request,
          reply,
          new HttpError(
            context.committing ? 'confirmation_unknown' : 'storage_unavailable',
            context.committing ? 'unknown' : 'not_committed',
          ),
        );
      }
    }, configuration.limits.request_timeout_ms);
    if (request.method === 'POST') {
      context.bodyTimer = setTimeout(() => {
        context.bodyTimer = undefined;
        controller.abort();
        context.responded = true;
        release(context);
        if (request.raw.socket && !request.raw.socket.destroyed) request.raw.socket.destroy();
        else request.raw.destroy();
      }, configuration.limits.body_timeout_ms);
    }
    contexts.set(request, context);
    active.add(context);
    if (trace) activeTraces += 1;
    const disconnected = () => {
      controller.abort();
      context.responded = true;
      release(context);
    };
    request.raw.once('aborted', disconnected);
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) disconnected();
    });
  });
  app.addHook('preValidation', async (request) => {
    const context = contexts.get(request);
    if (context?.bodyTimer) {
      clearTimeout(context.bodyTimer);
      context.bodyTimer = undefined;
    }
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (draining) reply.header('Connection', 'close');
    const context = contexts.get(request);
    if (context && context.pending === 0 && (request.raw.socket?.writableLength ?? 0) === 0) {
      const small =
        payload == null ||
        (typeof payload === 'string'
          ? payload.length <= 65536
          : Buffer.isBuffer(payload) && payload.byteLength <= 65536);
      if (small) {
        context.responded = true;
        release(context);
      }
    }
    return payload;
  });
  app.addHook('onResponse', async (request, reply) => {
    const context = contexts.get(request);
    if (context) {
      context.responded = true;
      release(context);
    }
    if (request.routeOptions.url === '/metrics') return;
    const route = request.routeOptions.url ?? '/unmatched';
    const method = knownHttpMethods.has(request.method) ? request.method : 'OTHER';
    const rmKey = `${route}\0${method}`;
    let labels = routeMethodLabels.get(rmKey);
    if (labels === undefined) {
      labels = `route=${JSON.stringify(route)},method=${JSON.stringify(method)}`;
      routeMethodLabels.set(rmKey, labels);
    }
    const reqKey = `${rmKey}\0${reply.statusCode}`;
    let requestLabels = requestLabelsCache.get(reqKey);
    if (requestLabels === undefined) {
      requestLabels = `${labels},status="${reply.statusCode}"`;
      requestLabelsCache.set(reqKey, requestLabels);
    }
    requests.set(requestLabels, (requests.get(requestLabels) ?? 0) + 1);
    const completedConfig = context?.configuration;
    if (completedConfig && completedConfig.revision > metricRevision) {
      metricRevision = completedConfig.revision;
      const desiredBuckets = completedConfig.limits.latency_buckets_ms;
      if (
        desiredBuckets.length !== metricBuckets.length ||
        desiredBuckets.some((value, index) => value !== metricBuckets[index])
      ) {
        durations.clear();
        metricBuckets = desiredBuckets;
      }
    }
    const duration =
      Math.max(0, performance.now() - (starts.get(request) ?? performance.now())) / 1000;
    let histogram = durations.get(labels);
    if (!histogram) {
      histogram = {
        count: 0,
        sum: 0,
        buckets: metricBuckets.map(() => 0),
      };
      durations.set(labels, histogram);
    }
    histogram.count += 1;
    histogram.sum += duration;
    for (let index = 0; index < metricBuckets.length; index += 1)
      if (duration <= metricBuckets[index]! / 1000) histogram.buckets[index]! += 1;
  });
  app.addHook('onClose', async () => {
    for (const context of active) {
      clearTimeout(context.timer);
      if (context.bodyTimer) clearTimeout(context.bodyTimer);
      context.controller.abort();
    }
    for (const socket of sockets) {
      const state = socketStates.get(socket);
      if (state?.timer) clearTimeout(state.timer);
    }
  });
  app.get('/live', async () => ({ live: true }));
  app.get('/ready', async (request, reply) => {
    const context = contexts.get(request)!;
    if (draining)
      return reply
        .code(503)
        .send({ ready: false, profile: context.configuration.profile, ...options.config.status() });
    const readiness = await operation(request, (operationOptions) =>
      options.store.readiness(operationOptions),
    );
    if (!readiness.ready)
      return reply
        .code(503)
        .send({ ready: false, profile: context.configuration.profile, ...options.config.status() });
    return { ready: true, profile: context.configuration.profile, ...options.config.status() };
  });
  app.get('/metrics', async (_request, reply) => {
    const status = options.config.status();
    const expiresSeconds = status.expires_at ? Date.parse(status.expires_at) / 1000 : 0;
    const lines = [
      `telemetry_active_requests ${active.size}`,
      `telemetry_config_revision ${status.active_revision}`,
      `telemetry_config_valid ${Number(status.valid)}`,
      `telemetry_config_expires_at_seconds ${expiresSeconds}`,
      `telemetry_config_info{digest="${status.digest}"} 1`,
      `telemetry_config_reload_failures_total ${reloadFailures}`,
    ];
    for (const [labels, count] of requests)
      lines.push(`telemetry_requests_total{${labels}} ${count}`);
    for (const [labels, histogram] of durations) {
      for (let index = 0; index < metricBuckets.length; index += 1)
        lines.push(
          `telemetry_request_duration_seconds_bucket{${labels},le="${metricBuckets[index]! / 1000}"} ${histogram.buckets[index]}`,
        );
      lines.push(
        `telemetry_request_duration_seconds_bucket{${labels},le="+Inf"} ${histogram.count}`,
        `telemetry_request_duration_seconds_count{${labels}} ${histogram.count}`,
        `telemetry_request_duration_seconds_sum{${labels}} ${histogram.sum}`,
      );
    }
    for (const [code, count] of counts)
      lines.push(`telemetry_rejections_total{code="${code}"} ${count}`);
    for (const [labels, count] of storageIncidents)
      lines.push(`telemetry_storage_incidents_total{${labels}} ${count}`);
    for (const [nodeId, pending] of pendingCleanup)
      lines.push(`telemetry_storage_pending_cleanup{node=${JSON.stringify(nodeId)}} ${pending}`);
    for (const [key, value] of traceMetrics) lines.push(`telemetry_traces_${key}_total ${value}`);
    if (role === 'collector') lines.push(`telemetry_active_trace_requests ${activeTraces}`);
    return reply.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
  });
  async function operation<T>(
    request: FastifyRequest,
    work: (operationOptions: OperationOptions) => Promise<T>,
    write = false,
  ): Promise<T> {
    const context = contexts.get(request)!;
    if (context.operation.signal.aborted) throw new HttpError('storage_unavailable');
    context.pending += 1;
    context.committing = write;
    try {
      return await work(context.operation);
    } finally {
      context.pending -= 1;
      release(context);
    }
  }
  return {
    app,
    context(request) {
      return contexts.get(request)!;
    },
    operation,
    traceMetric(name, amount) {
      if (Number.isFinite(amount) && amount > 0)
        traceMetrics.set(name, (traceMetrics.get(name) ?? 0) + amount);
    },
    now,
  };
}
export function createCollector(options: ApplicationOptions): FastifyInstance {
  const instance = runtime(options, 'collector');
  const { app } = instance;
  registerTraceCollector(instance, options.store);
  const consumeQuota = createTokenBucket();
  const consumeBrowserIpQuota = createTokenBucket(undefined, 10_000);
  const serverIdentities = new WeakMap<FastifyRequest, CompiledAccount>();
  app.addHook('onRequest', async (request) => {
    const context = instance.context(request);
    if (!context) return;
    const q = request.url.indexOf('?');
    const pathname = q === -1 ? request.url : request.url.slice(0, q);
    if (
      request.method === 'POST' &&
      (pathname === '/v1/ingest/server' || pathname === '/v1/profiles/server')
    ) {
      const identity = authenticateAccount(context.configuration, request.headers.authorization);
      if (!identity.permissions.has('write:server')) throw new HttpError('forbidden');
      serverIdentities.set(request, identity);
    }
  });
  for (const corsPath of ['/v1/ingest/browser', '/v1/profiles/browser'] as const)
    app.options(corsPath, async (request, reply) => {
      const origin = request.headers.origin;
      if (!hasAllowedBrowserOrigin(instance.context(request).configuration, origin))
        throw new HttpError('forbidden');
      return reply
        .header('Access-Control-Allow-Origin', origin!)
        .header('Vary', 'Origin')
        .header('Access-Control-Allow-Methods', 'POST')
        .header('Access-Control-Allow-Headers', 'Content-Type, Content-Encoding')
        .header('Access-Control-Expose-Headers', 'Retry-After')
        .header('Access-Control-Max-Age', '600')
        .code(204)
        .send();
    });
  void app.register(async (ingestApp) => {
    ingestApp.removeAllContentTypeParsers();
    ingestApp.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) =>
      done(null, body),
    );
    for (const source of ['browser', 'server'] as const)
      ingestApp.post(`/v1/ingest/${source}`, async (request, reply) => {
        const context = instance.context(request);
        const configuration = context.configuration;
        const parsedBody = await decodeIngestJsonBody(
          request,
          context.operation.signal,
          ingestBodyLimitBytes,
        );
        const compiled = compileConfig(configuration);
        const identity =
          source === 'server'
            ? (serverIdentities.get(request) ??
              authenticateAccount(configuration, request.headers.authorization))
            : undefined;
        if (identity && !identity.permissions.has('write:server')) throw new HttpError('forbidden');
        const { envelope, eventCanonicals } = parseEnvelopeWithCanonicals(parsedBody, source);
        let project = identity?.project;
        if (source === 'browser') {
          const entry = envelope.project_key
            ? compiled.browserKeysByKey.get(envelope.project_key)
            : undefined;
          if (!entry) throw new HttpError('unauthenticated');
          project = entry.project;
          const origin = request.headers.origin;
          if (
            !origin ||
            !entry.origins.has(origin) ||
            entry.key.environment !== envelope.environment ||
            entry.key.service !== envelope.service
          ) {
            if (!origin || !entry.origins.has(origin)) {
              reply.removeHeader('Access-Control-Allow-Origin');
              reply.removeHeader('Access-Control-Expose-Headers');
            }
            throw new HttpError('forbidden');
          }
        }
        const compiledProject = project ? compiled.projectsById.get(project.id) : undefined;
        if (
          !project ||
          !compiledProject ||
          !compiledProject.environments.has(envelope.environment) ||
          !compiledProject.services.has(envelope.service) ||
          (identity &&
            (!identity.environments.has(envelope.environment) ||
              !identity.services.has(envelope.service)))
        )
          throw new HttpError('forbidden');
        if (source === 'browser') {
          const clientIp = resolveClientIp(request, configuration);
          if (clientIp) {
            consumeBrowserIpQuota(
              configuration,
              `${project.id}:${clientIp}`,
              envelope.events.length,
              project.browser_ip_quota.events_per_second,
              project.browser_ip_quota.burst,
            );
          }
        }
        consumeQuota(
          configuration,
          `${project.id}:${source}`,
          envelope.events.length,
          project.quota.events_per_second,
          project.quota.burst,
        );
        const dryRun =
          request.query !== null &&
          typeof request.query === 'object' &&
          (request.query as Record<string, unknown>).dry_run === 'true';
        let projected: TelemetryEvent[];
        try {
          projected = projectEvents(envelope, project);
        } catch (error) {
          if (error instanceof HttpError) {
            if (dryRun) {
              return {
                dry_run: true,
                valid: false,
                request_id: request.id,
                project_id: project.id,
                environment: envelope.environment,
                source,
                service: envelope.service,
                accepted_count: 0,
                rejected_count: error.items?.length ?? envelope.events.length,
                projected_events: [],
                errors: error.items ?? [{ index: 0, reason: error.code }],
              };
            }
            if (options.store.diagnostics && error.items?.length) {
              const redactSet = new Set((project.redact_keys ?? []).map((k) => k.toLowerCase()));
              const toRecord = error.items.slice(0, 3);
              for (const item of toRecord) {
                const rawEvent = envelope.events[item.index];
                const safeSample = rawEvent
                  ? {
                      kind: rawEvent.kind,
                      name: rawEvent.name,
                      properties: redactProperties(rawEvent.properties, redactSet).properties,
                    }
                  : undefined;
                await instance
                  .operation(
                    request,
                    (op) =>
                      options.store.diagnostics!.recordRejection(
                        {
                          projectId: project.id,
                          environment: envelope.environment,
                          service: envelope.service,
                          source,
                          code: error.code,
                          reason: item.reason,
                          eventName: rawEvent?.name,
                          sample: safeSample,
                        },
                        op,
                      ),
                    false,
                  )
                  .catch(() => undefined);
              }
            }
          }
          throw error;
        }
        if (source === 'browser') {
          const edgeGeo = resolveRequestGeo(request, configuration, options.geoResolver);
          if (edgeGeo) {
            for (const item of projected) {
              const nextContext = { ...item.context };
              if (!nextContext.country && edgeGeo.country) nextContext.country = edgeGeo.country;
              if (!nextContext.region && edgeGeo.region) nextContext.region = edgeGeo.region;
              if (!nextContext.city && edgeGeo.city) nextContext.city = edgeGeo.city;
              item.context = nextContext;
            }
          }
        }
        if (dryRun) {
          return {
            dry_run: true,
            valid: true,
            request_id: request.id,
            project_id: project.id,
            environment: envelope.environment,
            source,
            service: envelope.service,
            accepted_count: projected.length,
            rejected_count: 0,
            projected_events: projected,
            errors: [],
          };
        }
        const digestPrefix = `{"build_id":${JSON.stringify(envelope.build_id)},"environment":${JSON.stringify(envelope.environment)},"event":`;
        const digestSuffix = `,"release":${JSON.stringify(envelope.release)},"service":${JSON.stringify(envelope.service)}}`;
        const events: {
          payload: TelemetryEvent;
          digest: string;
          fingerprint?: string;
        }[] = [];
        for (let index = 0; index < envelope.events.length; index += 1) {
          const projectedEvent = projected[index]!;
          events.push({
            payload: projectedEvent,
            digest: sha256Hex(`${digestPrefix}${eventCanonicals[index]!}${digestSuffix}`),
            fingerprint: fingerprint(project.id, envelope, source, projectedEvent),
          });
        }
        const receipt = await instance.operation(
          request,
          (operationOptions) =>
            options.store.writer.appendBatch(
              {
                scope: {
                  projectId: project.id,
                  environment: envelope.environment,
                  service: envelope.service,
                  source,
                  release: envelope.release,
                  buildId: envelope.build_id,
                  policyVersion: String(configuration.revision),
                  retentionDays: configuration.retention.event_days,
                  receiptDays: configuration.retention.receipt_days,
                },
                events,
              },
              operationOptions,
            ),
          true,
        );
        let ackJson = '[';
        for (let i = 0; i < receipt.acknowledged.length; i += 1) {
          const item = receipt.acknowledged[i]!;
          if (i > 0) ackJson += ',';
          ackJson += `{"id":${JSON.stringify(item.id)},"status":"${item.status}","received_at":"${item.received_at}","retain_until":"${item.retain_until}"}`;
        }
        ackJson += ']';
        return reply
          .type('application/json; charset=utf-8')
          .send(
            `{"request_id":${JSON.stringify(request.id)},"project_id":${JSON.stringify(project.id)},"environment":${JSON.stringify(envelope.environment)},"source":"${source}","service":${JSON.stringify(envelope.service)},"acknowledged":${ackJson}}`,
          );
      });
    for (const source of ['browser', 'server'] as const)
      ingestApp.post(`/v1/profiles/${source}`, async (request, reply) => {
        if (!options.store.profiles) throw new HttpError('storage_unavailable');
        const context = instance.context(request);
        const configuration = context.configuration;
        const parsedBody = await decodeIngestJsonBody(
          request,
          context.operation.signal,
          ingestBodyLimitBytes,
        );
        const compiled = compileConfig(configuration);
        const identity =
          source === 'server'
            ? (serverIdentities.get(request) ??
              authenticateAccount(configuration, request.headers.authorization))
            : undefined;
        if (identity && !identity.permissions.has('write:server')) throw new HttpError('forbidden');
        const mutation = parseProfileMutation(parsedBody, source);
        let project = identity?.project;
        if (source === 'browser') {
          const entry = mutation.project_key
            ? compiled.browserKeysByKey.get(mutation.project_key)
            : undefined;
          if (!entry) throw new HttpError('unauthenticated');
          project = entry.project;
          const origin = request.headers.origin;
          if (
            !origin ||
            !entry.origins.has(origin) ||
            entry.key.environment !== mutation.environment ||
            (mutation.service && entry.key.service !== mutation.service)
          ) {
            if (!origin || !entry.origins.has(origin)) {
              reply.removeHeader('Access-Control-Allow-Origin');
              reply.removeHeader('Access-Control-Expose-Headers');
            }
            throw new HttpError('forbidden');
          }
        }
        const compiledProject = project ? compiled.projectsById.get(project.id) : undefined;
        if (
          !project ||
          !compiledProject ||
          !compiledProject.environments.has(mutation.environment) ||
          (identity && !identity.environments.has(mutation.environment))
        )
          throw new HttpError('forbidden');
        if (source === 'browser' && !project.allow_browser_profiles)
          throw new HttpError('forbidden');
        if (source === 'browser') {
          const clientIp = resolveClientIp(request, configuration);
          if (clientIp) {
            consumeBrowserIpQuota(
              configuration,
              `${project.id}:${clientIp}`,
              1,
              project.browser_ip_quota.events_per_second,
              project.browser_ip_quota.burst,
            );
          }
        }
        consumeQuota(
          configuration,
          `${project.id}:${source}`,
          1,
          project.quota.events_per_second,
          project.quota.burst,
        );
        const redactSet = new Set((project.redact_keys ?? []).map((k) => k.toLowerCase()));
        const safeSet = mutation.set
          ? redactProperties(mutation.set, redactSet).properties
          : undefined;
        const safeSetOnce = mutation.set_once
          ? redactProperties(mutation.set_once, redactSet).properties
          : undefined;
        const dryRun =
          request.query !== null &&
          typeof request.query === 'object' &&
          (request.query as Record<string, unknown>).dry_run === 'true';
        if (dryRun) {
          return {
            dry_run: true,
            valid: true,
            request_id: request.id,
            project_id: project.id,
            environment: mutation.environment,
            user_id: mutation.user_id,
            ...(mutation.device_id ? { device_id: mutation.device_id } : {}),
            ...(safeSet ? { set: safeSet } : {}),
            ...(safeSetOnce ? { set_once: safeSetOnce } : {}),
            ...(mutation.increment ? { increment: mutation.increment } : {}),
            ...(mutation.unset ? { unset: mutation.unset } : {}),
          };
        }
        const profile = await instance.operation(
          request,
          (operationOptions) =>
            options.store.profiles!.mutate(
              {
                projectId: project.id,
                environment: mutation.environment,
                userId: mutation.user_id,
                deviceId: mutation.device_id,
                set: safeSet,
                setOnce: safeSetOnce,
                increment: mutation.increment,
                unset: mutation.unset,
              },
              operationOptions,
            ),
          true,
        );
        return { request_id: request.id, profile };
      });
  });
  return app;
}
function queryStrings(value: unknown, allowed: Set<string>): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HttpError('invalid_request');
  const result: Record<string, string> = {};
  for (const key in value as Record<string, unknown>) {
    if (!Object.hasOwn(value, key)) continue;
    const item = (value as Record<string, unknown>)[key];
    if (
      !allowed.has(key) ||
      typeof item !== 'string' ||
      !item ||
      item.includes('\0') ||
      utf8Bytes(item) > (key === 'cursor' ? 8192 : 256)
    )
      throw new HttpError('invalid_request');
    result[key] = item;
  }
  return result;
}
export function createQueryApi(options: QueryApiOptions): FastifyInstance {
  const instance = runtime(options, 'query');
  const { app } = instance;
  const consumeQueryQuota = createTokenBucket();
  registerTraceQueries(instance, options.store, options.cursorKeys, consumeQueryQuota);
  registerProductRoutes({
    app,
    config: options.config,
    store: options.store,
    cursorKeys: options.cursorKeys,
    adminTokenSha256: options.adminTokenSha256,
    now: () => instance.now(),
    context: (request) => instance.context(request),
    operation: (request, work, write) => instance.operation(request, work, write),
    consumeQueryQuota,
  });
  const codec = cursorCodec(options.cursorKeys, () => instance.now());
  app.get('/v1/doctor', async (request) => {
    const { configuration } = instance.context(request);
    const { project, account } = authenticateAccount(configuration, request.headers.authorization);
    consumeQueryQuota(
      configuration,
      project.id,
      1,
      project.query_quota.requests_per_second,
      project.query_quota.burst,
    );
    return {
      api_version: '1',
      project_id: project.id,
      environments: account.environments,
      services: account.services,
      permissions: account.permissions,
      profile: configuration.profile,
    };
  });
  function authorizeQueryIdentity(
    request: FastifyRequest,
    kind: 'events' | 'errors' | 'event' | 'error',
  ) {
    const { configuration } = instance.context(request);
    const identity = authenticateAccount(configuration, request.headers.authorization);
    if (!identity.permissions.has(kind.startsWith('error') ? 'read:errors' : 'read:events'))
      throw new HttpError('forbidden');
    consumeQueryQuota(
      configuration,
      identity.project.id,
      1,
      identity.project.query_quota.requests_per_second,
      identity.project.query_quota.burst,
    );
    return { configuration, identity };
  }
  function buildAccess(
    request: FastifyRequest,
    configuration: Configuration,
    identity: CompiledAccount,
    parameters: Record<string, string>,
    kind: 'events' | 'errors' | 'event' | 'error',
  ): QueryAccess {
    if (!parameters.environment || !identity.environments.has(parameters.environment))
      throw new HttpError('forbidden');
    if (
      kind !== 'event' &&
      kind !== 'error' &&
      parameters.service &&
      !identity.services.has(parameters.service)
    )
      throw new HttpError('forbidden');
    return {
      projectId: identity.project.id,
      environment: parameters.environment,
      allowedServices: identity.sortedServices,
      allowedKinds: kind.startsWith('error') ? ['error'] : ['error', 'event'],
      actorKeyId: identity.account.key_id,
      requestId: request.id,
      queryKind: kind,
      queryDigest: '',
      auditRetentionDays: configuration.retention.audit_days,
    };
  }
  for (const kind of ['events', 'errors'] as const) {
    const allowedSet = kind === 'events' ? eventsFilterSet : errorsFilterSet;
    app.get(`/v1/${kind}`, async (request, reply) => {
      const { configuration, identity } = authorizeQueryIdentity(request, kind);
      const parameters = queryStrings(request.query, allowedSet);
      if (parameters.span_id) {
        try {
          parameters.span_id = traceId(parameters.span_id, 16);
          parameters.trace_id = traceId(parameters.trace_id);
        } catch {
          throw new HttpError('invalid_request');
        }
      }
      const access = buildAccess(request, configuration, identity, parameters, kind);
      const cursor = parameters.cursor ? codec.decode(parameters.cursor) : undefined;
      const nowMs = instance.now();
      const from =
        parameters.from ?? cursor?.from ?? new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const to = parameters.to ?? cursor?.to ?? new Date(nowMs + 1).toISOString();
      if (parameters.limit !== undefined && !digitsPattern.test(parameters.limit))
        throw new HttpError('invalid_request');
      const limit = parameters.limit === undefined ? 100 : Number(parameters.limit);
      const fromMs = Date.parse(from);
      const toMs = Date.parse(to);
      if (
        !isValidInstant(from) ||
        !isValidInstant(to) ||
        fromMs >= toMs ||
        toMs - fromMs > 7 * 24 * 60 * 60 * 1000 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        (parameters.source !== undefined &&
          parameters.source !== 'browser' &&
          parameters.source !== 'server') ||
        (parameters.device_type !== undefined && !validDeviceTypes.has(parameters.device_type)) ||
        (parameters.country !== undefined && !countryFilterPattern.test(parameters.country))
      )
        throw new HttpError('invalid_request');
      if (parameters.country !== undefined) parameters.country = parameters.country.toUpperCase();
      const query: EventQuery = { from, to, limit };
      for (const key in parameters)
        if (!metaFilterKeys.has(key)) Object.assign(query, { [key]: parameters[key] });
      const binding = hash({
        project: access.projectId,
        environment: access.environment,
        services: access.allowedServices,
        kinds: access.allowedKinds,
        required: kind,
        query,
        order: 'received_at,service,source,id:desc',
        driver: options.store.capabilities.driver,
        contract: options.store.capabilities.contractVersion,
      });
      if (cursor) {
        if (cursor.binding !== binding) throw new HttpError('invalid_cursor');
        query.after = cursor.after;
      }
      access.queryDigest = binding;
      const page = await instance.operation(request, (operationOptions) =>
        kind === 'events'
          ? options.store.reader.findEvents(query, access, operationOptions)
          : options.store.reader.findErrors(query, access, operationOptions),
      );
      const nextToken = page.nextCursor
        ? codec.encode({ binding, after: page.nextCursor, from, to })
        : null;
      const serialized = `{"items":${page.itemsJson},"next_cursor":${nextToken ? JSON.stringify(nextToken) : 'null'},"query_id":${JSON.stringify(page.queryId)},"consistency":${JSON.stringify(page.consistency)},"range":{"from":${JSON.stringify(page.range.from)},"to":${JSON.stringify(page.range.to)}},"pagination":"live-pagination"}`;
      return reply.type('application/json; charset=utf-8').send(serialized);
    });
    app.get(`/v1/${kind}/:source/:id`, async (request, reply) => {
      const detailKind = kind === 'events' ? 'event' : 'error';
      const { configuration, identity } = authorizeQueryIdentity(request, detailKind);
      const parameters = queryStrings(request.query, detailFilterSet);
      const route = request.params as { source: string; id: string };
      if (
        !parameters.environment ||
        !parameters.service ||
        (route.source !== 'browser' && route.source !== 'server') ||
        !uuidSchema.safeParse(route.id).success
      )
        throw new HttpError('invalid_request');
      const access = buildAccess(request, configuration, identity, parameters, detailKind);
      access.queryDigest = hash({
        ...route,
        environment: access.environment,
        service: parameters.service,
      });
      const eventKey = {
        environment: access.environment,
        service: parameters.service,
        source: route.source as Source,
        id: route.id,
      };
      const result = await instance.operation(request, (operationOptions) =>
        options.store.reader.getEvent(eventKey, access, operationOptions),
      );
      if (result.status === 'absent') throw new HttpError('not_found');
      if (result.status === 'expired') throw new HttpError('event_expired');
      if (kind === 'errors' && parameters.symbolicate === 'true' && options.store.sourcemaps) {
        const parsed = JSON.parse(
          result.eventJson,
        ) as import('../../protocol/src/types.js').StoredEvent;
        const [resolved] = await instance.operation(request, (operationOptions) =>
          symbolicateStoredEvents([parsed], options.store.sourcemaps, operationOptions),
        );
        return reply.type('application/json; charset=utf-8').send(JSON.stringify(resolved));
      }
      return reply.type('application/json; charset=utf-8').send(result.eventJson);
    });
  }
  return app;
}
