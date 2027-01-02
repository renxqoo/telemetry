import {
  canonicalize,
  parseDsn,
  parseEnvelope,
  projectIdSchema,
  resolveIngestEndpoint,
  resolveProfileEndpoint,
  utf8Bytes,
} from '../../protocol/src/index.js';
import {
  logLevels,
  type Envelope,
  type LogLevel,
  type PolicyMode,
  type Source,
} from '../../protocol/src/types.js';
import type {
  BrowserOptions,
  CommonOptions,
  Compression,
  DebugMode,
  Limits,
  PropertyDefinitions,
  ServerOptions,
} from './types.js';

export const maximumRetryBudgetMs = 60000;
export const maximumTimerDelayMs = 2 ** 31 - 1;

const defaults: Limits = {
  queueCapacity: 200,
  queueBytes: 262144,
  errorReserve: 50,
  batchSize: 20,
  batchBytes: 32768,
  flushIntervalMs: 1000,
  maxAttempts: 5,
  retryBudgetMs: maximumRetryBudgetMs,
  retryBaseMs: 1000,
  retryMaxMs: 16000,
  requestTimeoutMs: 10000,
  dedupeWindowMs: 1000,
  maxDeduplicatedErrors: 200,
};
export interface Configuration {
  source: Source;
  mode: PolicyMode;
  debug: DebugMode;
  captureStackFrames: boolean;
  captureSafeMessage: boolean;
  redactKeys: ReadonlySet<string>;
  envelope: Omit<Envelope, 'events'>;
  endpoints: readonly string[];
  profileEndpoints: readonly string[];
  token?: string;
  projectId?: string;
  events: Readonly<Record<string, PropertyDefinitions>>;
  logs: Readonly<Record<string, PropertyDefinitions>>;
  logLevel: LogLevel;
  errorProperties: PropertyDefinitions;
  errorCodes: readonly string[];
  safeMessages: Readonly<Record<string, string>>;
  sampleRate: { event: number; error: number; log: number };
  eventFilter?: CommonOptions['eventFilter'];
  browserDetails?: BrowserOptions['browserDetails'];
  compression: Compression;
  limits: Limits;
  transport: typeof fetch;
}

function definitions(input: PropertyDefinitions): void {
  if (Object.keys(input).length > 32) throw new Error('Invalid property definitions');
  for (const [key, rule] of Object.entries(input)) {
    if (
      !key ||
      key === '__proto__' ||
      key.includes('\0') ||
      utf8Bytes(key) > 128 ||
      !['string', 'number', 'boolean'].includes(rule.type)
    )
      throw new Error('Invalid property definition');
    if (
      rule.maxBytes !== undefined &&
      (!Number.isSafeInteger(rule.maxBytes) || rule.maxBytes < 1 || rule.maxBytes > 256)
    )
      throw new Error('Invalid property byte limit');
    if (rule.minimum !== undefined && !Number.isFinite(rule.minimum))
      throw new Error('Invalid property minimum');
    if (
      rule.maximum !== undefined &&
      (!Number.isFinite(rule.maximum) ||
        (rule.minimum !== undefined && rule.maximum < rule.minimum))
    )
      throw new Error('Invalid property maximum');
    for (const value of rule.enum ?? []) {
      if (value !== null && typeof value !== rule.type) throw new Error('Invalid property enum');
      if (
        typeof value === 'string' &&
        (value.includes('\0') || utf8Bytes(value) > (rule.maxBytes ?? 256))
      )
        throw new Error('Invalid property enum');
    }
  }
}

function parseDefinitions(input: CommonOptions['events']) {
  const result = JSON.parse(canonicalize(input ?? {})) as Record<string, PropertyDefinitions>;
  for (const [name, schema] of Object.entries(result)) {
    if (!/^[a-z][a-z0-9_.-]*$/.test(name) || utf8Bytes(name) > 64)
      throw new Error('Invalid registered event name');
    definitions(schema);
  }
  return result;
}

export function configuration(
  options: CommonOptions & Partial<BrowserOptions & ServerOptions>,
  source: Source,
): Configuration {
  const parsedDsn = options.dsn !== undefined ? parseDsn(options.dsn) : undefined;
  const rawEndpoints = options.endpoints
    ? [...options.endpoints]
    : options.endpoint !== undefined
      ? [options.endpoint]
      : parsedDsn
        ? [parsedDsn.endpoint]
        : [];
  if (rawEndpoints.length < 1 || rawEndpoints.length > 8)
    throw new Error('Expected one to eight endpoints');
  const endpoints = [...rawEndpoints];
  const allowRelativeOrigin =
    source === 'browser' ? (typeof location !== 'undefined' ? location.origin : '') : undefined;
  const suffix = source === 'browser' ? '/v1/ingest/browser' : '/v1/ingest/server';
  for (const [index, endpoint] of endpoints.entries()) {
    try {
      endpoints[index] = resolveIngestEndpoint(endpoint, suffix, { allowRelativeOrigin });
    } catch {
      throw new Error('Invalid telemetry endpoint');
    }
  }
  const writeToken =
    options.writeToken ?? (source === 'server' ? parsedDsn?.credential : undefined);
  const projectKey =
    options.projectKey ?? (source === 'browser' ? parsedDsn?.credential : undefined);
  if (
    source === 'server' &&
    (typeof writeToken !== 'string' || !writeToken || /[^\x21-\x7e]/.test(writeToken))
  )
    throw new Error('Missing write token');
  if (source === 'server' && options.projectKey !== undefined)
    throw new Error('Server clients cannot use a browser project key');
  if (source === 'browser' && options.writeToken !== undefined)
    throw new Error('Browser clients cannot use a write token');
  const environment = options.environment ?? parsedDsn?.environment ?? '';
  const service = options.service ?? parsedDsn?.service ?? '';
  const release = options.release !== undefined ? options.release : 'unknown';
  const buildId = options.buildId !== undefined ? options.buildId : 'unknown';
  const mode: PolicyMode = options.mode ?? 'strict';
  if (mode !== 'standard' && mode !== 'strict') throw new Error('Invalid telemetry mode');
  const debug: DebugMode = options.debug ?? false;
  if (debug !== false && debug !== true && debug !== 'dry_run')
    throw new Error('Invalid debug mode');
  const profileEndpoints =
    source === 'server'
      ? endpoints.map(resolveProfileEndpoint).filter((ep): ep is string => Boolean(ep))
      : [];
  const captureStackFrames = options.captureStackFrames ?? mode === 'standard';
  const captureSafeMessage = options.captureSafeMessage ?? mode === 'standard';
  const redactKeys = new Set((options.redactKeys ?? []).map((key) => key.toLowerCase()));
  const envelope: Omit<Envelope, 'events'> = {
    schema_version: '1',
    environment,
    service,
    release,
    build_id: buildId,
    ...(source === 'browser' ? { project_key: projectKey } : {}),
  };
  parseEnvelope(
    {
      ...envelope,
      events: [
        {
          id: '00000000-0000-4000-8000-000000000000',
          occurred_at: '2026-01-01T00:00:00.000Z',
          kind: 'event',
          name: 'config',
          properties: {},
        },
      ],
    },
    source,
  );
  if (options.projectId !== undefined && !projectIdSchema.safeParse(options.projectId).success)
    throw new Error('Invalid expected project ID');
  const limits = { ...defaults, ...options.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < (key === 'errorReserve' ? 0 : 1))
      throw new Error('Invalid telemetry limit');
  }
  if (
    limits.queueCapacity > 200 ||
    limits.queueBytes > 262144 ||
    limits.errorReserve > limits.queueCapacity ||
    limits.batchSize > 20 ||
    limits.batchBytes > 32768 ||
    limits.maxAttempts > 5 ||
    limits.retryBudgetMs > maximumRetryBudgetMs ||
    limits.retryMaxMs > 16000
  )
    throw new Error('Telemetry limit exceeds protocol bounds');
  const events = parseDefinitions(options.events);
  const logs = parseDefinitions(options.logs);
  const logLevel = options.logLevel ?? 'INFO';
  if (!logLevels.includes(logLevel)) throw new Error('Invalid log level');
  const errorProperties = JSON.parse(
    canonicalize(options.errorProperties ?? {}),
  ) as PropertyDefinitions;
  definitions(errorProperties);
  const errorCodes = JSON.parse(canonicalize(options.errorCodes ?? [])) as string[];
  if (
    errorCodes.length > 256 ||
    errorCodes.some((code) => typeof code !== 'string' || !code || utf8Bytes(code) > 64)
  )
    throw new Error('Invalid registered error code');
  const safeMessages = JSON.parse(canonicalize(options.safeMessages ?? {})) as Record<
    string,
    string
  >;
  if (
    Object.entries(safeMessages).some(
      ([code, message]) =>
        !errorCodes.includes(code) || typeof message !== 'string' || utf8Bytes(message) > 256,
    )
  )
    throw new Error('Invalid safe message');
  const sampleRate = {
    event: options.sampleRate?.event ?? 1,
    error: options.sampleRate?.error ?? 1,
    log: options.logSampleRate ?? 1,
  };
  if (Object.values(sampleRate).some((rate) => !Number.isFinite(rate) || rate < 0 || rate > 1))
    throw new Error('Invalid sample rate');
  if (options.eventFilter !== undefined && typeof options.eventFilter !== 'function')
    throw new Error('Invalid event filter');
  const compression: Compression = options.compression ?? 'gzip';
  if (compression !== 'gzip' && compression !== 'none') throw new Error('Invalid compression mode');
  const transport = options.transport ?? globalThis.fetch;
  if (typeof transport !== 'function' || typeof globalThis.crypto?.randomUUID !== 'function')
    throw new Error('Telemetry requires fetch and Web Crypto');
  return {
    source,
    mode,
    debug,
    captureStackFrames,
    captureSafeMessage,
    redactKeys,
    envelope,
    endpoints,
    profileEndpoints,
    token: writeToken,
    projectId: options.projectId,
    events,
    logs,
    logLevel,
    errorProperties,
    errorCodes,
    safeMessages,
    sampleRate,
    eventFilter: options.eventFilter,
    browserDetails: source === 'browser' ? options.browserDetails : undefined,
    compression,
    limits,
    transport,
  };
}
