import { automatedAgentPattern } from '../../protocol/src/browser-info.js';
import { replayEnvelopeSchema, replayLimits } from '../../protocol/src/replay.js';
import { runProjectReport, type ProjectReport } from './project-report.js';
import { typeMap } from './event-quality.js';
import { visualRequest, visualRelease } from './visual-rules.js';
import { Hono } from 'hono';
import { createAdmission } from './admission.js';
import { routePath } from 'hono/route';
import {
  isValidInstant,
  logLevels,
  parseEnvelopeWithCanonicals,
  parseProfileMutation,
  ProtocolError,
  redactProperties,
  uuidSchema,
  validDeviceTypes,
} from '../../protocol/src/index.js';
import type { Source, TelemetryEvent } from '../../protocol/src/types.js';
import { traceId } from '../../protocol/src/traces/context.js';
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
  credentialRef,
  type CompiledAccount,
  type ConfigManager,
  type Configuration,
} from './config.js';
import { cursorCodec, type CursorKey } from './cursor.js';
import { errorDefinition, HttpError } from './errors.js';
import {
  createMmdbGeoResolver,
  extractGeoFromHeaders,
  isTrustedProxyPeer,
  loadMmdbGeoResolver,
  resolveClientIp,
  resolveRequestGeo,
  mergeGeo,
  sanitizeGeoInfo,
  type GeoInfo,
  type GeoResolver,
  type HeaderSource,
  type PeerRequest,
} from './geo.js';
import {
  createBunHttpServer,
  getRequestId,
  getRequestRemoteAddress,
  inflateGzip,
  jsonResponse,
  parseContentEncoding,
  parseJsonBody,
  parseQueryStrings,
  prepareRequest,
  queryParam,
  readBoundedBody,
  requireJsonContentType,
  type HttpApplication,
  type ListenOptions,
} from './http.js';
import { queryAccount } from './staff.js';
import { registerConsole, type ConsoleOptions } from './console-routes.js';
import { registerProductRoutes } from './product-routes.js';
import {
  authenticateAccount,
  compiledProjectPolicy,
  createTokenBucket,
  fingerprint,
  hash,
  projectEvents,
  sha256Hex,
} from './security.js';
import { symbolicateStoredEvents } from './symbolicate.js';
import {
  buildTraceFailureResponse,
  registerTraceCollector,
  registerTraceQueries,
  type TraceMetric,
} from './traces.js';
import { registerOtlpCollector, registerOtlpQueries } from './otlp-routes.js';

export {
  createMmdbGeoResolver,
  extractGeoFromHeaders,
  isTrustedProxyPeer,
  loadMmdbGeoResolver,
  resolveClientIp,
  type GeoInfo,
  type GeoResolver,
  type HeaderSource,
  type PeerRequest,
};
export { createAlertWorker, formatAlertPayload, validateAlertChannelUrl } from './worker.js';
export type { AlertWorkerOptions, AlertWorkerRunSummary } from './worker.js';
export { createConfigManager } from './config.js';
export type {
  ConfigManager,
  Configuration,
  ProjectConfiguration,
  PropertyRule,
  ActiveConfig,
} from './config.js';
export type { CursorKey } from './cursor.js';
export type { HttpApplication, ListenOptions };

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
  projectReports?: ProjectReport[];
  console?: ConsoleOptions;
  cursorKeys: CursorKey[];
  adminTokenSha256?: string;
  allowPrivateWebhooks?: boolean;
}

interface Context {
  configuration: Configuration;
  operation: OperationOptions;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  interrupt(): void;
  pending: number;
  responded: boolean;
  released: boolean;
  committingCount: number;
  readingBody: boolean;
  trace: boolean;
  ingest: boolean;
  corsOrigin?: string;
  bodyTimedOut: boolean;
  route: string;
  method: string;
  startedAt: number;
}

type LogOutcome = 'stored' | 'already_present' | 'policy_rejected';
interface Runtime {
  logMetric(outcome: LogOutcome, count: number): void;
  traceMetric(name: TraceMetric, amount: number): void;
  app: Hono;
  httpApp: HttpApplication;
  context(request: Request): Context;
  readBody(request: Request, maxBytes: number): Promise<Buffer>;
  readJson(request: Request, maxBytes?: number): Promise<unknown>;
  operation<T>(
    request: Request,
    work: (options: OperationOptions) => Promise<T>,
    write?: boolean,
  ): Promise<T>;
  now(): number;
}

const browserPaths = ['/v1/ingest/browser', '/v1/browser/rules', '/v1/ingest/replay'];
const ingestBodyLimitBytes = 32 * 1024;
const maxServerBodyBytes = 32 * 1024 * 1024;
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
const basicEventFilters = [...sharedFilters, 'name', 'trace_id', 'span_id', 'user_id'];
const eventsFilterSet = new Set([...basicEventFilters, 'kind']);
const errorsFilterSet = new Set([...sharedFilters, 'code', 'fingerprint', 'trace_id', 'span_id']);
const logsFilterSet = new Set([...basicEventFilters, 'level']);
const detailFilterSet = new Set(['environment', 'service', 'symbolicate']);
const metaFilterKeys = new Set(['environment', 'cursor', 'from', 'to', 'limit']);

async function decodeIngestJsonBody(
  instance: Runtime,
  request: Request,
  maxBytes: number,
): Promise<unknown> {
  requireJsonContentType(request);
  const encoding = parseContentEncoding(request);
  const body = await instance.readBody(request, maxBytes);
  return parseJsonBody(
    encoding === 'gzip'
      ? await instance.operation(request, ({ signal }) => inflateGzip(body, maxBytes, signal))
      : body,
  );
}

function hasAllowedBrowserOrigin(
  configuration: Configuration,
  origin: string | undefined,
): boolean {
  return Boolean(origin && compileConfig(configuration).browserRequestQuotasByOrigin.has(origin));
}

function applySecurityHeaders(
  response: Response,
  corsOrigin: string | undefined,
  draining: boolean,
  forceCloseConnection = false,
): Response {
  let headers: Headers;
  let target = response;
  try {
    response.headers.set('cache-control', 'no-store');
    headers = response.headers;
  } catch {
    headers = new Headers(response.headers);
    headers.set('cache-control', 'no-store');
    target = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  if (corsOrigin) {
    headers.set('access-control-allow-origin', corsOrigin);
    headers.set('vary', 'Origin');
    headers.set('access-control-expose-headers', 'Retry-After');
  }
  if (draining || forceCloseConnection) headers.set('connection', 'close');
  return target;
}

function runtime(options: ApplicationOptions, role: 'collector' | 'query'): Runtime {
  const now = options.now ?? Date.now;
  const keepAliveMs = options.keepAliveTimeoutMs ?? 5000;
  const initial = options.config.current().value;
  requireCapabilities(options.store.capabilities, initial.profile);

  const app = new Hono();
  let draining = false;
  let metricBuckets = initial.limits.latency_buckets_ms;
  let metricRevision = initial.revision;
  const requests = new Map<string, number>();
  const durations = new Map<string, { count: number; sum: number; buckets: number[] }>();
  const routeMethodLabels = new Map<string, string>();
  const requestLabelsCache = new Map<string, string>();
  const contexts = new WeakMap<Request, Context>();
  const timeoutResolvers = new WeakMap<Request, (response: Response) => void>();
  const active = new Set<Context>();
  const admission = createAdmission(options.store.writeConcurrency);
  const counts = new Map<string, number>();
  const traceMetrics = new Map<TraceMetric, number>();
  const logMetrics = new Map<LogOutcome, number>();
  const storageIncidents = new Map<string, number>();
  let reloadFailures = 0;

  function release(context: Context) {
    if (context.responded && context.pending === 0 && !context.released) {
      context.released = true;
      clearTimeout(context.timer);
      if (active.delete(context)) admission.release(context.trace, context.ingest);
      if (active.size === 0) serverControl.scheduleIdleSweep();
    }
  }

  function recordRequestMetrics(
    route: string,
    methodRaw: string,
    status: number,
    startedAt: number,
    configuration: Configuration | undefined,
  ) {
    if (route === '/metrics') return;
    const method = knownHttpMethods.has(methodRaw) ? methodRaw : 'OTHER';
    const rmKey = `${route}\0${method}`;
    let labels = routeMethodLabels.get(rmKey);
    if (labels === undefined) {
      labels = `route=${JSON.stringify(route)},method=${JSON.stringify(method)}`;
      routeMethodLabels.set(rmKey, labels);
    }
    const reqKey = `${rmKey}\0${status}`;
    let requestLabels = requestLabelsCache.get(reqKey);
    if (requestLabels === undefined) {
      requestLabels = `${labels},status="${status}"`;
      requestLabelsCache.set(reqKey, requestLabels);
    }
    requests.set(requestLabels, (requests.get(requestLabels) ?? 0) + 1);
    if (configuration && configuration.revision > metricRevision) {
      metricRevision = configuration.revision;
      const desiredBuckets = configuration.limits.latency_buckets_ms;
      if (
        desiredBuckets.length !== metricBuckets.length ||
        desiredBuckets.some((value, index) => value !== metricBuckets[index])
      ) {
        durations.clear();
        metricBuckets = desiredBuckets;
      }
    }
    const duration = Math.max(0, performance.now() - startedAt) / 1000;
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
  }

  function buildErrorResponse(
    request: Request,
    error: HttpError,
    corsOrigin: string | undefined,
    isTrace: boolean,
    forceCloseConnection = false,
  ): Response {
    const definition = errorDefinition(error.code);
    const closeConnection = forceCloseConnection || (request.body !== null && !request.bodyUsed);
    const code =
      error.code !== 'storage_unavailable' && definition === errorDefinition('storage_unavailable')
        ? 'storage_unavailable'
        : error.code;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    if (isTrace) {
      if (error.outcome === 'unknown')
        traceMetrics.set('unknown', (traceMetrics.get('unknown') ?? 0) + 1);
      return applySecurityHeaders(
        buildTraceFailureResponse(
          request,
          definition.status,
          definition.message,
          error.retryAfterMs,
        ),
        corsOrigin,
        draining,
        true,
      );
    }
    const extraHeaders: Record<string, string> = {};
    if (error.retryAfterMs)
      extraHeaders['retry-after'] = String(Math.ceil(error.retryAfterMs / 1000));
    const response = jsonResponse(
      {
        request_id: getRequestId(request),
        error: {
          code,
          message: definition.message,
          retryable: definition.retryable,
          outcome: error.outcome,
          ...(error.items ? { items: error.items } : {}),
          ...(error.retryAfterMs ? { retry_after_ms: error.retryAfterMs } : {}),
        },
      },
      definition.status,
      extraHeaders,
    );
    return applySecurityHeaders(response, corsOrigin, draining, closeConnection);
  }

  function normalizeFailure(error: unknown): HttpError {
    if (
      error instanceof HttpError ||
      error instanceof StoreError ||
      error instanceof ProtocolError
    ) {
      return new HttpError(
        error.code,
        error instanceof StoreError || error instanceof HttpError ? error.outcome : 'not_committed',
        error.items,
        error instanceof HttpError ? error.retryAfterMs : undefined,
      );
    }
    return new HttpError('storage_unavailable');
  }

  app.use('*', async (c, next) => {
    const request = c.req.raw;
    const startedAt = performance.now();
    const matched = routePath(c, -1);
    const route = matched === '/*' || matched === '*' ? '/unmatched' : matched;
    const trace = role === 'collector' && request.method === 'POST' && route === '/v1/traces';

    if (request.signal.aborted) {
      const response = buildErrorResponse(
        request,
        new HttpError('storage_unavailable'),
        undefined,
        trace,
      );
      recordRequestMetrics(route, request.method, response.status, startedAt, undefined);
      c.res = response;
      return;
    }

    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      (route === '/live' || route === '/metrics')
    ) {
      await next();
      c.res = applySecurityHeaders(c.res, undefined, draining);
      recordRequestMetrics(route, request.method, c.res.status, startedAt, undefined);
      return;
    }

    let configuration: Configuration;
    try {
      configuration = options.config.current().value;
      requireCapabilities(options.store.capabilities, configuration.profile);
    } catch {
      const response = buildErrorResponse(
        request,
        new HttpError('storage_unavailable'),
        undefined,
        trace,
      );
      recordRequestMetrics(route, request.method, response.status, startedAt, undefined);
      c.res = response;
      return;
    }

    let corsOrigin: string | undefined;
    if (role === 'collector' && browserPaths.includes(route) && request.method === 'POST') {
      const origin = request.headers.get('origin') ?? undefined;
      if (
        request.headers.get('authorization') ||
        request.headers.get('cookie') ||
        !hasAllowedBrowserOrigin(configuration, origin)
      ) {
        const response = buildErrorResponse(request, new HttpError('forbidden'), undefined, false);
        recordRequestMetrics(route, request.method, response.status, startedAt, configuration);
        c.res = response;
        return;
      }
      corsOrigin = origin;
    }

    const deadlineAtMs = now() + configuration.limits.request_timeout_ms;
    const ingest =
      role === 'collector' &&
      request.method === 'POST' &&
      (trace ||
        route === '/v1/ingest/server' ||
        route === '/v1/ingest/browser' ||
        route === '/v1/ingest/replay');
    const ticket =
      draining && ingest
        ? false
        : admission.enter(configuration.limits, trace, request.signal, ingest);
    const queued = typeof ticket !== 'boolean';
    let accepted = queued ? await ticket : ticket;
    let remainingMs = configuration.limits.request_timeout_ms;
    if (queued && accepted) {
      accepted = admission.confirm(trace, () => {
        if (draining) return 'closed';
        if (request.signal.aborted) return 'cancelled';
        remainingMs = Math.min(
          remainingMs - Math.floor(performance.now() - startedAt),
          deadlineAtMs - now(),
        );
        if (remainingMs <= 0) return 'expired';
        const policy = options.config.status();
        if (!policy.valid || policy.active_revision !== configuration.revision) return 'stale';
        return 'admitted';
      });
    }
    if (!accepted) {
      const response = buildErrorResponse(request, new HttpError('overloaded'), corsOrigin, trace);
      recordRequestMetrics(route, request.method, response.status, startedAt, configuration);
      c.res = response;
      return;
    }

    const controller = new AbortController();
    const context: Context = {
      configuration,
      operation: {
        signal: controller.signal,
        deadlineAtMs,
      },
      controller,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      interrupt,
      pending: 0,
      responded: false,
      released: false,
      committingCount: 0,
      readingBody: false,
      trace,
      ingest,
      corsOrigin,
      bodyTimedOut: false,
      route,
      method: request.method,
      startedAt,
    };

    function interrupt() {
      request.signal.removeEventListener('abort', interrupt);
      if (!context.responded) {
        context.responded = true;
        const committing = context.committingCount > 0;
        const response = buildErrorResponse(
          request,
          new HttpError(
            committing ? 'confirmation_unknown' : 'storage_unavailable',
            committing ? 'unknown' : 'not_committed',
          ),
          context.corsOrigin,
          context.trace,
          context.readingBody,
        );
        recordRequestMetrics(route, request.method, response.status, startedAt, configuration);
        timeoutResolvers.get(request)?.(response);
      }
      controller.abort();
      release(context);
    }
    context.timer = setTimeout(interrupt, remainingMs);

    contexts.set(request, context);
    active.add(context);

    request.signal.addEventListener('abort', interrupt, { once: true });

    try {
      await next();
    } finally {
      request.signal.removeEventListener('abort', interrupt);
    }

    if (!context.responded) {
      context.responded = true;
      const finalResponse = applySecurityHeaders(c.res, context.corsOrigin, draining);
      recordRequestMetrics(route, request.method, finalResponse.status, startedAt, configuration);
      release(context);
      c.res = finalResponse;
      return;
    }

    release(context);
  });

  app.onError((error, c) => {
    const request = c.req.raw;
    const context = contexts.get(request);
    if (context?.responded) {
      return new Response(null, { status: context.bodyTimedOut ? 408 : 503 });
    }
    const matched = routePath(c, -1);
    const isTrace =
      context?.trace ??
      (role === 'collector' && request.method === 'POST' && matched === '/v1/traces');
    return buildErrorResponse(request, normalizeFailure(error), context?.corsOrigin, isTrace);
  });

  app.notFound((c) => {
    const request = c.req.raw;
    const context = contexts.get(request);
    return buildErrorResponse(request, new HttpError('not_found'), context?.corsOrigin, false);
  });

  app.get('/live', () => jsonResponse({ live: true }));
  app.get('/ready', async (c) => {
    const request = c.req.raw;
    const context = contexts.get(request)!;
    if (draining)
      return jsonResponse(
        { ready: false, profile: context.configuration.profile, ...options.config.status() },
        503,
      );
    const readiness = await operation(request, (operationOptions) =>
      options.store.readiness(operationOptions),
    );
    const status = options.config.status();
    const ready = readiness.ready && !draining && status.valid;
    return jsonResponse(
      { ready, profile: context.configuration.profile, ...status },
      ready ? 200 : 503,
    );
  });

  app.get('/metrics', () => {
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
    for (const [nodeId, pending] of options.store.pendingCleanup?.() ?? [])
      lines.push(`telemetry_storage_pending_cleanup{node=${JSON.stringify(nodeId)}} ${pending}`);
    for (const [outcome, count] of logMetrics)
      lines.push(`telemetry_logs_total{outcome="${outcome}"} ${count}`);
    for (const [key, value] of traceMetrics) lines.push(`telemetry_traces_${key}_total ${value}`);
    if (role === 'collector') lines.push(...admission.metrics());
    return new Response(`${lines.join('\n')}\n`, {
      status: 200,
      headers: { 'content-type': 'text/plain; version=0.0.4' },
    });
  });

  async function operation<T>(
    request: Request,
    work: (operationOptions: OperationOptions) => Promise<T>,
    write = false,
  ): Promise<T> {
    const context = contexts.get(request)!;
    if (context.operation.signal.aborted) throw new HttpError('storage_unavailable');
    context.pending += 1;
    if (write) context.committingCount += 1;
    try {
      return await work(context.operation);
    } finally {
      if (write) context.committingCount -= 1;
      context.pending -= 1;
      release(context);
    }
  }

  function onBodyTimeoutFor(request: Request, context: Context): () => void {
    return () => {
      context.bodyTimedOut = true;
      if (!context.responded) {
        context.responded = true;
        recordRequestMetrics(
          context.route,
          context.method,
          408,
          context.startedAt,
          context.configuration,
        );
        const abortedBody = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.error(undefined);
          },
        });
        timeoutResolvers.get(request)?.(
          applySecurityHeaders(
            new Response(abortedBody, { status: 408 }),
            context.corsOrigin,
            draining,
            true,
          ),
        );
        context.controller.abort();
        release(context);
        return;
      }
      context.controller.abort();
    };
  }

  async function readBody(request: Request, maxBytes: number): Promise<Buffer> {
    const context = contexts.get(request)!;
    context.readingBody = true;
    try {
      return await readBoundedBody(
        request,
        maxBytes,
        context.configuration.limits.body_timeout_ms,
        context.operation.signal,
        onBodyTimeoutFor(request, context),
      );
    } finally {
      context.readingBody = false;
    }
  }

  async function readJson(request: Request, maxBytes = ingestBodyLimitBytes): Promise<unknown> {
    requireJsonContentType(request);
    return parseJsonBody(await readBody(request, maxBytes));
  }

  const dispatch = app.fetch;
  app.fetch = async (input, env, executionCtx) => {
    const request = prepareRequest(input, env);
    serverControl.cancelIdleSweep();
    let resolveTimeout!: (response: Response) => void;
    const timeoutPromise = new Promise<Response>((resolve) => {
      resolveTimeout = resolve;
    });
    timeoutResolvers.set(request, resolveTimeout);
    try {
      const response = await Promise.race([dispatch(request, env, executionCtx), timeoutPromise]);
      return request.method === 'HEAD' && response.body ? new Response(null, response) : response;
    } finally {
      timeoutResolvers.delete(request);
      if (active.size === 0) serverControl.scheduleIdleSweep();
    }
  };

  const serverControl = createBunHttpServer(app, {
    maxRequestBodySize: maxServerBodyBytes,
    keepAliveMs,
    isIdle: () => active.size === 0,
    onClose() {
      draining = true;
      admission.close();
      for (const context of active) {
        clearTimeout(context.timer);
        context.interrupt();
      }
    },
  });

  options.onMetricsSink?.({
    recordIncident(incident) {
      const incidentKey = `code=${JSON.stringify(incident.code)},node=${JSON.stringify(incident.nodeId)}`;
      storageIncidents.set(incidentKey, (storageIncidents.get(incidentKey) ?? 0) + 1);
    },
    recordReloadFailure() {
      reloadFailures += 1;
    },
    startDraining() {
      draining = true;
      admission.cancelPending();
      serverControl.closeIdleSockets();
    },
  });

  return {
    app,
    httpApp: serverControl.httpApp,
    context(request) {
      return contexts.get(request)!;
    },
    readBody,
    readJson,
    operation,
    logMetric(outcome, count) {
      logMetrics.set(outcome, (logMetrics.get(outcome) ?? 0) + count);
    },
    traceMetric(name, amount) {
      if (Number.isFinite(amount) && amount > 0)
        traceMetrics.set(name, (traceMetrics.get(name) ?? 0) + amount);
    },
    now,
  };
}

export function createCollector(options: ApplicationOptions): HttpApplication {
  const instance = runtime(options, 'collector');
  const { app } = instance;
  registerTraceCollector(instance, options.store);
  registerOtlpCollector(instance, options.store);
  const consumeQuota = createTokenBucket();
  const browserIpBucketCapacity = 10_000;
  const consumeBrowserRequestQuota = createTokenBucket(undefined, browserIpBucketCapacity);
  const consumeBrowserIpQuota = createTokenBucket(undefined, browserIpBucketCapacity);

  for (const route of browserPaths)
    app.options(route, (c) => {
      const request = c.req.raw;
      const origin = request.headers.get('origin') ?? undefined;
      if (!hasAllowedBrowserOrigin(instance.context(request).configuration, origin))
        throw new HttpError('forbidden');
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': origin!,
          vary: 'Origin',
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'Content-Type, Content-Encoding',
          'access-control-expose-headers': 'Retry-After',
          'access-control-max-age': '600',
        },
      });
    });

  function browserRequest(request: Request) {
    const context = instance.context(request);
    const { configuration, corsOrigin } = context;
    const compiled = compileConfig(configuration);
    if (!corsOrigin) throw new HttpError('forbidden');
    const clientIp = resolveClientIp(
      { headers: request.headers, remoteAddress: getRequestRemoteAddress(request) },
      configuration,
    );
    if (clientIp) {
      const quota = compiled.browserRequestQuotasByOrigin.get(corsOrigin)!;
      consumeBrowserRequestQuota(
        configuration,
        corsOrigin + '\0' + clientIp,
        1,
        quota.events_per_second,
        quota.burst,
      );
    }
    return { context, compiled, configuration, clientIp, corsOrigin };
  }

  app.post('/v1/ingest/replay', async (c) => {
    const request = c.req.raw;
    const { context, compiled, configuration, clientIp, corsOrigin } = browserRequest(request);
    if (new URL(request.url).search) throw new HttpError('invalid_request');
    const parsed = replayEnvelopeSchema.safeParse(
      await decodeIngestJsonBody(instance, request, replayLimits.chunkBytes),
    );
    if (!parsed.success) throw new HttpError('invalid_request');
    const { project_key, environment, service, chunk } = parsed.data;
    const entry = compiled.browserKeysByKey.get(project_key);
    if (!entry || !entry.origins.has(corsOrigin)) {
      context.corsOrigin = undefined;
      throw new HttpError(entry ? 'forbidden' : 'unauthenticated');
    }
    if (
      !entry.key.allow_replay ||
      (!entry.key.allow_visual_replay && chunk.frames.some((f) => f.type === 'layout' && f.webp)) ||
      entry.key.environment !== environment ||
      entry.key.service !== service
    )
      throw new HttpError('forbidden');
    const { project } = entry;
    if (clientIp)
      consumeBrowserIpQuota(
        configuration,
        project.id + ':replay:' + clientIp,
        1,
        project.browser_ip_quota.events_per_second,
        project.browser_ip_quota.burst,
      );
    const chunks = project.resource_quotas?.replay_chunks;
    consumeQuota(
      configuration,
      project.id + ':replay',
      1,
      chunks?.per_second ?? project.quota.events_per_second,
      chunks?.burst ?? project.quota.burst,
    );
    const bytes = project.resource_quotas?.replay_bytes;
    if (bytes)
      consumeQuota(
        configuration,
        project.id + ':replay_bytes',
        Buffer.byteLength(JSON.stringify(parsed.data)),
        bytes.per_second,
        bytes.burst,
      );
    const replays = options.store.replays;
    if (!replays) throw new HttpError('storage_unavailable');
    const scope = {
      projectId: project.id,
      environment,
      service,
      retentionDays: Math.min(configuration.retention.event_days, replayLimits.retentionDays),
    };
    const receipt = await instance.operation(
      request,
      (op) => replays.append(scope, chunk, op),
      true,
    );
    return jsonResponse(receipt);
  });

  app.post('/v1/browser/rules', async (c) => {
    const request = c.req.raw;
    const { compiled, context, corsOrigin } = browserRequest(request);
    const input = visualRequest.safeParse(await instance.readJson(request, 1024));
    if (!input.success) throw new HttpError('invalid_request');
    const entry = compiled.browserKeysByKey.get(input.data.project_key);
    if (!entry || !entry.origins.has(corsOrigin)) {
      context.corsOrigin = undefined;
      throw new HttpError('forbidden');
    }
    return jsonResponse(visualRelease(entry.project.id, entry.project.visual_rules, input.data));
  });

  for (const source of ['browser', 'server'] as const)
    app.post(`/v1/ingest/${source}`, async (c) => {
      const request = c.req.raw;
      const context = instance.context(request);
      const configuration = context.configuration;
      const identity =
        source === 'server'
          ? authenticateAccount(configuration, request.headers.get('authorization') ?? undefined)
          : undefined;
      if (
        identity &&
        !identity.permissions.has('write:server') &&
        !identity.permissions.has('write:logs')
      )
        throw new HttpError('forbidden');
      const compiled = compileConfig(configuration);
      const peerRequest: PeerRequest = {
        headers: request.headers,
        remoteAddress: getRequestRemoteAddress(request),
      };
      const origin = context.corsOrigin;
      const clientIp =
        source === 'browser' ? resolveClientIp(peerRequest, configuration) : undefined;
      if (origin && clientIp) {
        const quota = compiled.browserRequestQuotasByOrigin.get(origin)!;
        consumeBrowserRequestQuota(
          configuration,
          `${origin}\0${clientIp}`,
          1,
          quota.events_per_second,
          quota.burst,
        );
      }
      const parsedBody = await decodeIngestJsonBody(instance, request, ingestBodyLimitBytes);
      const { envelope, eventCanonicals } = parseEnvelopeWithCanonicals(parsedBody, source);
      const isLog = envelope.events[0]!.kind === 'log';
      if (identity && !identity.permissions.has(isLog ? 'write:logs' : 'write:server'))
        throw new HttpError('forbidden');
      let project = identity?.project;
      if (source === 'browser') {
        const entry = envelope.project_key
          ? compiled.browserKeysByKey.get(envelope.project_key)
          : undefined;
        if (!entry) throw new HttpError('unauthenticated');
        project = entry.project;
        if (
          !origin ||
          !entry.origins.has(origin) ||
          (isLog && !entry.key.allow_logs) ||
          entry.key.environment !== envelope.environment ||
          entry.key.service !== envelope.service
        ) {
          if (!origin || !entry.origins.has(origin)) {
            context.corsOrigin = undefined;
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
      if (clientIp) {
        consumeBrowserIpQuota(
          configuration,
          `${project.id}:${clientIp}`,
          envelope.events.length,
          project.browser_ip_quota.events_per_second,
          project.browser_ip_quota.burst,
        );
      }
      const quota = isLog ? (project.log_quota ?? project.quota) : project.quota;
      consumeQuota(
        configuration,
        isLog ? `${project.id}:logs:${source}` : `${project.id}:${source}`,
        envelope.events.length,
        quota.events_per_second,
        quota.burst,
      );
      const dryRun = queryParam(request.url, 'dry_run') === 'true';
      let projected: TelemetryEvent[];
      try {
        projected = projectEvents(envelope, project, source);
      } catch (error) {
        if (error instanceof HttpError) {
          if (dryRun) {
            return jsonResponse({
              dry_run: true,
              valid: false,
              request_id: getRequestId(request),
              project_id: project.id,
              environment: envelope.environment,
              source,
              service: envelope.service,
              accepted_count: 0,
              rejected_count: error.items?.length ?? envelope.events.length,
              projected_events: [],
              errors: error.items ?? [{ index: 0, reason: error.code }],
            });
          }
          if (isLog) instance.logMetric('policy_rejected', envelope.events.length);
          else if (options.store.diagnostics && error.items?.length) {
            const policy = compiledProjectPolicy(project);
            const strictMode = project.policy_mode === 'strict';
            const toRecord = error.items.slice(0, 3);
            for (const item of toRecord) {
              const rawEvent = envelope.events[item.index];
              const types =
                rawEvent &&
                project.event_governance &&
                rawEvent.kind === 'event' &&
                rawEvent.name !== 'visual_signal'
                  ? { property_types: typeMap(rawEvent.properties, policy.redactKeys) }
                  : {};
              const safeSample = rawEvent
                ? rawEvent.name === 'visual_signal'
                  ? { kind: rawEvent.kind, name: rawEvent.name }
                  : strictMode
                    ? {
                        ...types,
                        kind: rawEvent.kind,
                        name: rawEvent.name,
                        property_keys: Object.keys(rawEvent.properties).slice(0, 32),
                      }
                    : {
                        ...types,
                        kind: rawEvent.kind,
                        name: rawEvent.name,
                        properties: redactProperties(rawEvent.properties, policy.redactKeys)
                          .properties,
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
      const automatic =
        source === 'browser'
          ? resolveRequestGeo(peerRequest, configuration, options.geoResolver, clientIp)
          : undefined;
      const automated =
        source === 'browser' && automatedAgentPattern.test(request.headers.get('user-agent') ?? '');
      for (const item of projected) {
        const { country, region, city, ...other } = item.context ?? {};
        if (
          automated ||
          (source === 'browser' && automatedAgentPattern.test(other.user_agent ?? ''))
        ) {
          other.device_type = 'bot';
          delete other.browser_fingerprint;
        }
        const reported = sanitizeGeoInfo({ country, region, city });
        const location = mergeGeo(reported, automatic?.geo);
        const context = {
          ...other,
          ...location,
          ...(automatic && item.kind === 'event' && !dryRun
            ? {
                geo_resolution: reported?.country
                  ? 'reported'
                  : automatic.geo?.country && !location?.country
                    ? 'conflict'
                    : automatic.resolution,
              }
            : {}),
        };
        if (Object.keys(context).length) item.context = context;
        else delete item.context;
      }
      if (dryRun) {
        return jsonResponse({
          dry_run: true,
          valid: true,
          request_id: getRequestId(request),
          project_id: project.id,
          environment: envelope.environment,
          source,
          service: envelope.service,
          accepted_count: projected.length,
          rejected_count: 0,
          projected_events: projected,
          errors: [],
        });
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
      const rules =
        identity &&
        !isLog &&
        project.profile_rules?.filter(
          (rule) =>
            rule.service === envelope.service &&
            projected.some(
              (e) => e.kind === 'event' && e.context?.user_id && e.name === rule.event,
            ),
        );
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
                credentialRef: identity
                  ? credentialRef('server', identity.account.key_id, identity.account.issued_at)
                  : credentialRef(
                      'browser',
                      envelope.project_key!,
                      compiled.browserKeysByKey.get(envelope.project_key!)!.key.issued_at,
                    ),
                release: envelope.release,
                buildId: envelope.build_id,
                policyVersion: String(configuration.revision),
                retentionDays: isLog
                  ? (configuration.retention.log_days ?? configuration.retention.event_days)
                  : configuration.retention.event_days,
                receiptDays: configuration.retention.receipt_days,
              },
              events,
              ...(identity && rules && rules.length
                ? { autoProfiles: { actor: identity.account.key_id, rules } }
                : {}),
            },
            operationOptions,
          ),
        true,
      );
      let ackJson = '[';
      for (let i = 0; i < receipt.acknowledged.length; i += 1) {
        const item = receipt.acknowledged[i]!;
        if (isLog) instance.logMetric(item.status, 1);
        if (i > 0) ackJson += ',';
        ackJson += `{"id":${JSON.stringify(item.id)},"status":"${item.status}","received_at":"${item.received_at}","retain_until":"${item.retain_until}"}`;
      }
      ackJson += ']';
      return jsonResponse(
        `{"request_id":${JSON.stringify(getRequestId(request))},"project_id":${JSON.stringify(project.id)},"environment":${JSON.stringify(envelope.environment)},"source":"${source}","service":${JSON.stringify(envelope.service)},"acknowledged":${ackJson}}`,
      );
    });

  for (const batch of [false, true]) {
    app.post(batch ? '/v1/profiles/batch' : '/v1/profiles/server', async (c) => {
      const request = c.req.raw;
      const { configuration } = instance.context(request);
      const { project, account, permissions, environments, services } = authenticateAccount(
        configuration,
        request.headers.get('authorization') ?? undefined,
      );
      if (!permissions.has('write:server')) throw new HttpError('forbidden');
      const profiles = options.store.profiles;
      if (!profiles || (batch && !profiles.mutateBatch)) throw new HttpError('storage_unavailable');
      const raw = await decodeIngestJsonBody(instance, request, ingestBodyLimitBytes);
      const key = request.headers.get('idempotency-key');
      if (
        (key !== null && !/^[A-Za-z0-9_.:-]{1,128}$/.test(key)) ||
        (batch && (!Array.isArray(raw) || !raw.length || raw.length > 20 || !key))
      )
        throw new HttpError('invalid_request');
      const mutations = (batch && Array.isArray(raw) ? raw : [raw]).map(parseProfileMutation);
      if (
        mutations.some(
          (m) =>
            !environments.has(m.environment) ||
            !services.size ||
            (m.service && !services.has(m.service)),
        )
      )
        throw new HttpError('forbidden');
      if (mutations.some((m) => m.environment !== mutations[0]!.environment))
        throw new HttpError('invalid_request');
      consumeQuota(
        configuration,
        `${project.id}:server`,
        mutations.length,
        project.quota.events_per_second,
        project.quota.burst,
      );
      const redactSet = compiledProjectPolicy(project).redactKeys;
      if (mutations.some((m) => m.increment && redactProperties(m.increment, redactSet).redacted))
        throw new HttpError('invalid_request');
      function cleanSets(input?: Record<string, string[]>) {
        if (!input) return;
        return Object.fromEntries(
          Object.entries(input).map(([field, values]) => [
            field,
            values.map((item) => {
              const safe = redactProperties({ [field]: item }, redactSet).properties[field];
              if (typeof safe !== 'string') throw new HttpError('invalid_request');
              return safe;
            }),
          ]),
        );
      }
      const sanitized = mutations.map((m) => ({
        ...m,
        set: m.set ? redactProperties(m.set, redactSet).properties : undefined,
        set_once: m.set_once ? redactProperties(m.set_once, redactSet).properties : undefined,
        add: cleanSets(m.add),
        remove: cleanSets(m.remove),
      }));
      if (queryParam(request.url, 'dry_run') === 'true')
        return jsonResponse({
          dry_run: true,
          valid: true,
          request_id: getRequestId(request),
          project_id: project.id,
          ...(batch ? { items: sanitized } : sanitized[0]),
        });
      const receipt = key
        ? {
            key: sha256Hex(key),
            digest: hash({ actor: account.key_id, batch, mutations }),
            days: configuration.retention.receipt_days,
          }
        : undefined;
      const inputs = sanitized.map((m) => ({
        actorKeyId: account.key_id,
        receipt,
        projectId: project.id,
        environment: m.environment,
        userId: m.user_id,
        deviceId: m.device_id,
        unlink: m.unlink,
        initialBinding: m.initial_binding,
        set: m.set,
        setOnce: m.set_once,
        increment: m.increment,
        unset: m.unset,
        add: m.add,
        remove: m.remove,
        expires: m.expires_at,
      }));
      const result = batch
        ? {
            profiles: await instance.operation(
              request,
              (op) => profiles.mutateBatch!(inputs, op),
              true,
            ),
          }
        : {
            profile: await instance.operation(
              request,
              (op) => profiles.mutate(inputs[0]!, op),
              true,
            ),
          };
      return jsonResponse({ request_id: getRequestId(request), ...result });
    });
  }

  return instance.httpApp;
}

export function createQueryApi(options: QueryApiOptions): HttpApplication {
  const instance = runtime(options, 'query');
  const { app } = instance;
  const consumeQueryQuota = createTokenBucket();
  if (options.console)
    registerConsole(
      {
        ...instance,
        store: options.store,
        config: options.config,
        cursorKeys: options.cursorKeys,
        consumeQueryQuota,
      },
      options.console,
    );
  registerTraceQueries(instance, options.store, options.cursorKeys, consumeQueryQuota);
  registerOtlpQueries(instance, options.store);
  registerProductRoutes({
    app,
    config: options.config,
    store: options.store,
    cursorKeys: options.cursorKeys,
    adminTokenSha256: options.adminTokenSha256,
    allowPrivateWebhooks: options.allowPrivateWebhooks,
    now: () => instance.now(),
    context: (request) => instance.context(request),
    readJson: (request, maxBytes) => instance.readJson(request, maxBytes),
    operation: (request, work, write) => instance.operation(request, work, write),
    consumeQueryQuota,
  });
  const codec = cursorCodec(options.cursorKeys, () => instance.now());

  app.get('/v1/doctor', (c) => {
    const request = c.req.raw;
    const { configuration } = instance.context(request);
    const { project, account } = queryAccount(configuration, request);
    consumeQueryQuota(
      configuration,
      project.id,
      1,
      project.query_quota.requests_per_second,
      project.query_quota.burst,
    );
    return jsonResponse({
      api_version: '1',
      project_id: project.id,
      environments: account.environments,
      services: account.services,
      permissions: account.permissions,
      profile: configuration.profile,
    });
  });

  function authorizeQueryIdentity(request: Request, kind: QueryAccess['queryKind']) {
    const { configuration } = instance.context(request);
    const identity = queryAccount(configuration, request);
    const permission = kind.startsWith('log')
      ? 'read:logs'
      : kind.startsWith('error')
        ? 'read:errors'
        : 'read:events';
    if (!identity.permissions.has(permission)) throw new HttpError('forbidden');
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
    request: Request,
    configuration: Configuration,
    identity: CompiledAccount,
    parameters: Record<string, string>,
    kind: QueryAccess['queryKind'],
  ): QueryAccess {
    if (!parameters.environment || !identity.environments.has(parameters.environment))
      throw new HttpError('forbidden');
    if (kind.endsWith('s') && parameters.service && !identity.services.has(parameters.service))
      throw new HttpError('forbidden');
    return {
      projectId: identity.project.id,
      environment: parameters.environment,
      allowedServices: identity.sortedServices,
      allowedKinds: kind.startsWith('log')
        ? ['log']
        : kind.startsWith('error')
          ? ['error']
          : identity.permissions.has('read:errors')
            ? ['error', 'event']
            : ['event'],
      actorKeyId: identity.account.key_id,
      requestId: getRequestId(request),
      queryKind: kind,
      queryDigest: '',
      auditRetentionDays: configuration.retention.audit_days,
    };
  }

  app.get('/v1/analytics/project-report', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeQueryIdentity(request, 'events');
    const input = parseQueryStrings(request.url, new Set(['environment', 'from', 'to', 'as_of']));
    const access = buildAccess(request, configuration, identity, input, 'events');
    return jsonResponse(
      await instance.operation(request, (op) =>
        runProjectReport(
          options.projectReports ?? [],
          options.store.reader,
          access,
          input,
          op,
          () => instance.now(),
          configuration.retention.event_days,
          identity.project.traffic_exclusions?.[access.environment],
        ),
      ),
    );
  });

  for (const [kind, detailKind, allowedSet] of [
    ['events', 'event', eventsFilterSet],
    ['errors', 'error', errorsFilterSet],
    ['logs', 'log', logsFilterSet],
  ] as const) {
    app.get(`/v1/${kind}`, async (c) => {
      const request = c.req.raw;
      const { configuration, identity } = authorizeQueryIdentity(request, kind);
      const parameters = parseQueryStrings(request.url, allowedSet);
      if (parameters.span_id) {
        try {
          parameters.span_id = traceId(parameters.span_id, 16);
          parameters.trace_id = traceId(parameters.trace_id);
        } catch {
          throw new HttpError('invalid_request');
        }
      }
      const access = buildAccess(request, configuration, identity, parameters, kind);
      if (parameters.kind !== undefined) {
        if (parameters.kind !== 'event') throw new HttpError('invalid_request');
        access.allowedKinds = ['event'];
        delete parameters.kind;
      }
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
        (parameters.level !== undefined &&
          !logLevels.some((level) => level === parameters.level)) ||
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
        kind !== 'errors'
          ? options.store.reader.findEvents(query, access, operationOptions)
          : options.store.reader.findErrors(query, access, operationOptions),
      );
      const nextToken = page.nextCursor
        ? codec.encode({ binding, after: page.nextCursor, from, to })
        : null;
      const serialized = `{"items":${page.itemsJson},"next_cursor":${nextToken ? JSON.stringify(nextToken) : 'null'},"query_id":${JSON.stringify(page.queryId)},"consistency":${JSON.stringify(page.consistency)},"range":{"from":${JSON.stringify(page.range.from)},"to":${JSON.stringify(page.range.to)}},"pagination":"live-pagination"}`;
      return jsonResponse(serialized);
    });

    app.get(`/v1/${kind}/:source/:id`, async (c) => {
      const request = c.req.raw;
      const { configuration, identity } = authorizeQueryIdentity(request, detailKind);
      const parameters = parseQueryStrings(request.url, detailFilterSet);
      const source = c.req.param('source');
      const id = c.req.param('id');
      if (
        !parameters.environment ||
        !parameters.service ||
        (source !== 'browser' && source !== 'server') ||
        !uuidSchema.safeParse(id).success
      )
        throw new HttpError('invalid_request');
      const access = buildAccess(request, configuration, identity, parameters, detailKind);
      access.queryDigest = hash({
        source,
        id,
        environment: access.environment,
        service: parameters.service,
      });
      const eventKey = {
        environment: access.environment,
        service: parameters.service,
        source: source as Source,
        id,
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
        return jsonResponse(JSON.stringify(resolved));
      }
      return jsonResponse(result.eventJson);
    });
  }

  return instance.httpApp;
}
