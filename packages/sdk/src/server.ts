import { parseDsn } from '../../protocol/src/index.js';
import type { Properties } from '../../protocol/src/types.js';
import { createServerClient } from './server-client.js';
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
  ServerOptions,
  TelemetryClient,
} from './types.js';

export { createServerClient };

export type {
  ServerOptions,
  TelemetryClient,
  CaptureContext,
  CaptureEvent,
  FlushOptions,
  FlushResult,
  Diagnostics,
  PropertyDefinitions,
  PropertyRule,
} from './types.js';
export { extractTraceContext, injectTraceContext };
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

export interface UnifiedTelemetry {
  track(this: void, name: string, properties?: Properties, context?: CaptureContext): string | null;
  captureError(this: void, error: unknown, context?: CaptureContext): string | null;
  startSpan(this: void, options: StartSpanOptions): SpanHandle;
  withSpan<T>(this: void, options: StartSpanOptions, callback: (span: SpanHandle) => T): T;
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
  readonly client: TelemetryClient;
  readonly tracer?: Tracer;
}

function toRootOrigin(raw: string): string {
  const parsed = new URL(raw);
  return parsed.origin;
}

export function createTelemetry(options: UnifiedTelemetryOptions): UnifiedTelemetry {
  const parsedDsn = options.dsn !== undefined ? parseDsn(options.dsn) : undefined;
  const eventClient = createServerClient({
    mode: 'standard',
    captureStackFrames: true,
    captureSafeMessage: true,
    ...options,
  });
  let tracer: Tracer | undefined;
  if (options.enableTracing !== false) {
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
  }

  function mergeTraceContext(context?: CaptureContext): CaptureContext | undefined {
    const activeSpan = tracer?.currentContext();
    if (!activeSpan) return context;
    if (context?.traceId !== undefined || context?.spanId !== undefined) return context;
    return {
      ...context,
      traceId: activeSpan.traceId,
      spanId: activeSpan.spanId,
    };
  }

  return {
    client: eventClient,
    tracer,
    extractTraceContext,
    injectTraceContext,
    track(name, properties, context) {
      return eventClient.track(name, properties, mergeTraceContext(context));
    },
    captureError(error, context) {
      return eventClient.captureError(error, mergeTraceContext(context));
    },
    startSpan(spanOptions) {
      if (!tracer) throw new Error('Tracing is disabled on this telemetry instance');
      return tracer.startSpan(spanOptions);
    },
    withSpan(spanOptions, callback) {
      if (!tracer) throw new Error('Tracing is disabled on this telemetry instance');
      return tracer.withSpan(spanOptions, callback);
    },
    currentContext() {
      return tracer?.currentContext();
    },
    setEnabled(enabled) {
      eventClient.setEnabled(enabled);
    },
    isEnabled() {
      return eventClient.isEnabled();
    },
    async flush(flushOptions) {
      const [events, traces] = await Promise.all([
        eventClient.flush(flushOptions),
        tracer ? tracer.flush(flushOptions) : Promise.resolve(undefined),
      ]);
      return traces ? { events, traces } : { events };
    },
    async close(closeOptions) {
      const [events, traces] = await Promise.all([
        eventClient.close(closeOptions),
        tracer ? tracer.close(closeOptions) : Promise.resolve(undefined),
      ]);
      return traces ? { events, traces } : { events };
    },
    getDiagnostics() {
      return tracer
        ? { events: eventClient.getDiagnostics(), traces: tracer.getDiagnostics() }
        : { events: eventClient.getDiagnostics() };
    },
  };
}
