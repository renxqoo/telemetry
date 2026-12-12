import type { Instrumentation } from 'next';
import { captureAdapted, type AdaptableTelemetryClient } from '../adapters.js';
import type { CaptureContext, FlushOptions } from '../types.js';

export { createServerClient } from '../server-client.js';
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
