import type { Instrumentation } from 'next';
import { after, type NextRequest, type NextResponse } from 'next/server.js';
import type { createDeviceCookies } from '../identity/server.js';
import { createServerClient } from '../server-client.js';
import { navigationClockMetric } from '../event-clock.js';
import { captureAdapted, type AdaptableTelemetryClient } from '../adapters.js';
import type { CaptureContext, FlushOptions, ServerOptions } from '../types.js';

export { createServerClient };
export type {
  ServerClient,
  ServerOptions,
  TelemetryClient,
  CaptureContext,
  CaptureEvent,
  LogLevel,
} from '../types.js';

export type FlushableTelemetryClient = AdaptableTelemetryClient & {
  flush(this: void, options?: FlushOptions): Promise<unknown>;
};

export function createOnRequestError(
  client: FlushableTelemetryClient,
  options: FlushOptions = {},
): Instrumentation.onRequestError {
  return async (error, _request, context) => {
    try {
      const id = captureAdapted(client, error, { route: context.routePath }, 'next_request', false);
      if (id) await client.flush({ timeoutMs: options.timeoutMs ?? 2000 });
    } catch {
      return;
    }
  };
}

export function captureHandledResult(
  client: AdaptableTelemetryClient,
  error: unknown,
  context?: CaptureContext,
): string | null {
  return captureAdapted(client, error, context, 'handled_result', true);
}

function isPrefetch(headers: Headers) {
  return (
    headers.has('next-router-prefetch') ||
    ['purpose', 'sec-purpose'].some((name) =>
      headers
        .get(name)
        ?.split(/[,;]/)
        .some((value) => value.trim().toLowerCase() === 'prefetch'),
    )
  );
}

export function ensureDeviceCookies(
  request: NextRequest,
  response: NextResponse,
  cookies: ReturnType<typeof createDeviceCookies>,
) {
  try {
    if (request.method !== 'GET' || response.status !== 200 || isPrefetch(request.headers)) return;
    if (!cookies.read(request.cookies)) {
      const issued = cookies.issue();
      response.headers.set('Cache-Control', 'private, no-store');
      for (const { name, value, options } of issued) response.cookies.set(name, value, options);
    }
    if (request.headers.get('sec-fetch-dest') !== 'document' || request.headers.get('rsc') === '1')
      return;
    if (
      /(?:^|,)\s*no-(?:cache|store)\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '')
    ) {
      response.headers.append('Server-Timing', `${navigationClockMetric};desc="${Date.now()}"`);
    }
  } catch {
    console.warn('[telemetry] Device initialization unavailable');
  }
}

export function captureAfterResponse(
  options: Pick<ServerOptions, 'dsn' | 'trafficType'> & {
    errorCodes: readonly string[];
    allowed?: Promise<boolean>;
  },
  diagnostic: { name: string; message: string; code: string; operation: string },
) {
  try {
    const { dsn, errorCodes, trafficType } = options;
    if (!dsn) return;
    const { name, message, code, operation } = diagnostic;
    after(async () => {
      try {
        if (options.allowed && !(await options.allowed)) return;
        const client = createServerClient({
          dsn,
          trafficType,
          mode: 'strict',
          captureSafeMessage: true,
          captureStackFrames: false,
          errorCodes,
          errorProperties: { operation: { type: 'string', maxBytes: 64 } },
        });
        try {
          client.captureError({ name, message, code }, { operation, handled: true });
        } finally {
          await client.close({ timeoutMs: 1000 });
        }
      } catch {
        console.warn('[telemetry] Transport unavailable');
      }
    });
  } catch {
    return;
  }
}
