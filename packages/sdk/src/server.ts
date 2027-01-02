import { createHash } from 'node:crypto';
import { parseDsn } from '../../protocol/src/index.js';
import { forwardLogs, registerClientResolver, resolveInternalClient } from './adapters.js';
import { createServerClient } from './server-client.js';
import {
  buildLlmInitialAttributes,
  recordLlmUsage,
  type LlmSpanOptions,
  type LlmSpanUsage,
} from './tracing/llm.js';
import {
  createTracer,
  extractTraceContext,
  injectTraceContext,
  type Attributes,
  type SpanContext,
  type SpanHandle,
  type StartSpanOptions,
  type TraceFlushResult,
  type Tracer,
  type TracerLimits,
  type TraceStateRules,
} from './tracing/server.js';
import type {
  CaptureContext,
  Diagnostics,
  FlushOptions,
  FlushResult,
  LogMethods,
  ServerClient,
  ServerOptions,
  SuperProperties,
  TrackProperties,
} from './types.js';
import type { PropertyValue } from '../../protocol/src/types.js';

export { createServerClient };
export {
  parseReportPeriod,
  createReportParser,
  reportTimestamp,
  reportAccount,
  relatedReportEvents,
  type ReportLink,
  reportSnapshot,
  uniqueReportEvents,
  reportPageMeasurements,
  type ReportPeriod,
  type ReportEvent,
  type VisitRules,
} from './report-events.js';
export { readProjectReport } from './project-report.js';

export function readJourneyContext(headers: Pick<Headers, 'get'>): CaptureContext {
  const [requestId, sessionId, pageViewId] = ['request', 'session', 'page'].map((k) =>
    headers.get('x-telemetry-' + k),
  );
  if (
    !requestId ||
    !sessionId ||
    !pageViewId ||
    ![requestId, sessionId, pageViewId].every((id) =>
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id),
    )
  )
    return {};
  return { requestId, sessionId, pageViewId };
}

export function deterministicEventId(businessKey: string): string {
  const hash = createHash('sha256').update(businessKey, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export type {
  ServerClient,
  ServerOptions,
  TelemetryClient,
  CaptureContext,
  CaptureEvent,
  Compression,
  DebugMode,
  FlushOptions,
  FlushResult,
  LogLevel,
  Diagnostics,
  PropertyDefinitions,
  PropertyRule,
  SuperProperties,
  TrackProperties,
} from './types.js';
export { extractTraceContext, injectTraceContext, recordLlmUsage };
export type { LlmSpanOptions, LlmSpanUsage };
export type {
  Attributes,
  SpanContext,
  SpanHandle,
  StartSpanOptions,
  TraceFlushResult,
  Tracer,
  TracerLimits,
  TraceStateRules,
};

export interface UnifiedTelemetryOptions extends ServerOptions {
  enableTracing?: boolean;
  traceSampleRate?: number;
  traceWriteToken?: string;
  resourceAttributes?: Attributes;
  scope?: { name: string; version?: string; attributes?: Attributes };
  traceStateRules?: TraceStateRules;
  traceLimits?: Partial<TracerLimits>;
}

export interface UnifiedTelemetry extends LogMethods {
  track(
    this: void,
    name: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ): string | null;
  captureError(this: void, error: unknown, context?: CaptureContext): string | null;
  registerProperties(this: void, properties: SuperProperties): void;
  unregisterProperty(this: void, key: string): void;
  getRegisteredProperties(this: void): Record<string, PropertyValue>;
  trackTimerStart(this: void, eventName: string): void;
  trackTimerPause(this: void, eventName: string): void;
  trackTimerResume(this: void, eventName: string): void;
  trackTimerEnd(
    this: void,
    eventName: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ): string | null;
  bindDevice(
    this: void,
    userId: string,
    deviceId: string,
    idempotencyKey?: string,
  ): Promise<boolean>;
  unlinkDevice(
    this: void,
    userId: string,
    deviceId: string,
    idempotencyKey?: string,
  ): Promise<boolean>;
  profileSet(this: void, userId: string, properties: TrackProperties): Promise<boolean>;
  profileSetOnce(this: void, userId: string, properties: TrackProperties): Promise<boolean>;
  profileIncrement(
    this: void,
    userId: string,
    deltas: Readonly<Record<string, number>>,
  ): Promise<boolean>;
  profileUnset(this: void, userId: string, keys: readonly string[]): Promise<boolean>;
  startSpan(this: void, options: StartSpanOptions): SpanHandle;
  withSpan<T>(this: void, options: StartSpanOptions, callback: (span: SpanHandle) => T): T;
  withLlmSpan<T>(
    this: void,
    options: LlmSpanOptions,
    callback: (span: SpanHandle, recordUsage: (usage: LlmSpanUsage) => void) => T,
  ): T;
  withStreamSpan: Tracer['withStreamSpan'];
  currentContext(this: void): SpanContext | undefined;
  extractTraceContext: typeof extractTraceContext;
  injectTraceContext: typeof injectTraceContext;
  setEnabled(this: void, enabled: boolean): void;
  isEnabled(this: void): boolean;
  flush(
    this: void,
    options?: FlushOptions,
  ): Promise<{ events: FlushResult; traces?: TraceFlushResult }>;
  close(
    this: void,
    options?: FlushOptions,
  ): Promise<{ events: FlushResult; traces?: TraceFlushResult }>;
  getDiagnostics(this: void): {
    events: Diagnostics;
    traces?: ReturnType<Tracer['getDiagnostics']>;
  };
  readonly client: ServerClient;
  readonly tracer?: Tracer;
}

function toRootOrigin(raw: string): string {
  const parsed = new URL(raw);
  return parsed.origin;
}

const disabledSpanContext: SpanContext = Object.freeze({
  traceId: '00000000000000000000000000000000',
  spanId: '0000000000000000',
  traceFlags: 0,
  traceState: '',
  isRemote: false,
});

const disabledSpanHandle: SpanHandle = Object.freeze({
  context: disabledSpanContext,
  setAttribute() {},
  addEvent() {},
  setStatus() {},
  end() {},
});

export function createTelemetry(options: UnifiedTelemetryOptions): UnifiedTelemetry {
  const parsedDsn = options.dsn !== undefined ? parseDsn(options.dsn) : undefined;
  const eventClient = createServerClient({
    mode: 'standard',
    ...options,
  });
  const closeEventClient = eventClient.close;
  const traceDryRun = options.debug === 'dry_run';
  let tracer: Tracer | undefined;
  if (options.enableTracing !== false && !traceDryRun) {
    const rawEndpoints = options.endpoints
      ? options.endpoints.map(toRootOrigin)
      : options.endpoint !== undefined
        ? [toRootOrigin(options.endpoint)]
        : parsedDsn
          ? [parsedDsn.endpoint]
          : [];
    tracer = createTracer({
      endpoints: rawEndpoints,
      environment: options.environment ?? parsedDsn?.environment,
      service: options.service ?? parsedDsn?.service,
      writeToken: options.traceWriteToken ?? options.writeToken ?? parsedDsn?.credential,
      sampleRate: options.traceSampleRate ?? 1,
      resourceAttributes: options.resourceAttributes,
      scope: options.scope,
      traceStateRules: options.traceStateRules,
      limits: options.traceLimits,
      transport: options.transport,
    });
    const setEventEnabled = eventClient.setEnabled;
    const traceClient = tracer;
    const setTraceEnabled = traceClient.setEnabled;
    traceClient.setEnabled = (enabled) => setTraceEnabled(enabled && eventClient.isEnabled());
    eventClient.setEnabled = (enabled) => {
      setEventEnabled(enabled);
      traceClient.setEnabled(eventClient.isEnabled());
    };
    eventClient.close = (closeOptions) => {
      traceClient.setEnabled(false);
      return closeEventClient(closeOptions);
    };
    resolveInternalClient(eventClient)!.setContextProvider(() => {
      const active = traceClient.currentContext();
      return active ? { traceId: active.traceId, spanId: active.spanId } : {};
    });
  }

  const unified: UnifiedTelemetry = {
    ...forwardLogs(() => eventClient),
    client: eventClient,
    tracer,
    extractTraceContext,
    injectTraceContext,
    track: eventClient.track,
    captureError: eventClient.captureError,
    registerProperties: eventClient.registerProperties,
    unregisterProperty: eventClient.unregisterProperty,
    getRegisteredProperties: eventClient.getRegisteredProperties,
    trackTimerStart: eventClient.trackTimerStart,
    trackTimerPause: eventClient.trackTimerPause,
    trackTimerResume: eventClient.trackTimerResume,
    trackTimerEnd: eventClient.trackTimerEnd,
    bindDevice: eventClient.bindDevice,
    unlinkDevice: eventClient.unlinkDevice,
    profileSet: eventClient.profileSet,
    profileSetOnce: eventClient.profileSetOnce,
    profileIncrement: eventClient.profileIncrement,
    profileUnset: eventClient.profileUnset,
    startSpan(spanOptions) {
      if (traceDryRun && options.enableTracing !== false) return disabledSpanHandle;
      if (!tracer) throw new Error('Tracing is disabled on this telemetry instance');
      if (!eventClient.isEnabled()) return disabledSpanHandle;
      return tracer.startSpan(spanOptions);
    },
    withSpan(spanOptions, callback) {
      if (traceDryRun && options.enableTracing !== false) return callback(disabledSpanHandle);
      if (!tracer) throw new Error('Tracing is disabled on this telemetry instance');
      if (!eventClient.isEnabled()) return callback(disabledSpanHandle);
      return tracer.withSpan(spanOptions, callback);
    },
    withLlmSpan(llmOptions, callback) {
      const spanOptions: StartSpanOptions = {
        name: llmOptions.name ?? `llm.${llmOptions.provider}`,
        kind: 3,
        parent: llmOptions.parent,
        attributes: buildLlmInitialAttributes(llmOptions),
      };
      if (traceDryRun && options.enableTracing !== false)
        return callback(disabledSpanHandle, () => {});
      if (!tracer) throw new Error('Tracing is disabled on this telemetry instance');
      if (!eventClient.isEnabled()) return callback(disabledSpanHandle, () => {});
      return tracer.withSpan(spanOptions, (span) =>
        callback(span, (usage) => recordLlmUsage(span, usage)),
      );
    },
    async withStreamSpan(spanOptions, callback) {
      if (!tracer || !eventClient.isEnabled()) return callback(disabledSpanHandle);
      return tracer.withStreamSpan(spanOptions, callback);
    },
    currentContext() {
      if (!eventClient.isEnabled()) return undefined;
      return tracer?.currentContext();
    },
    setEnabled: eventClient.setEnabled,
    isEnabled() {
      return eventClient.isEnabled();
    },
    async flush(flushOptions) {
      const timeoutMs = flushOptions?.timeoutMs;
      const [traces, events] = await Promise.all([
        tracer?.flush({ timeoutMs }),
        eventClient.flush({ timeoutMs }),
      ]);
      return traces ? { events, traces } : { events };
    },
    async close(closeOptions) {
      const timeoutMs = closeOptions?.timeoutMs;
      const [traces, events] = await Promise.all([
        tracer?.close({ timeoutMs }),
        closeEventClient({ timeoutMs }),
      ]);
      return traces ? { events, traces } : { events };
    },
    getDiagnostics() {
      return tracer
        ? { events: eventClient.getDiagnostics(), traces: tracer.getDiagnostics() }
        : { events: eventClient.getDiagnostics() };
    },
  };
  registerClientResolver(unified, () => eventClient);
  return unified;
}
