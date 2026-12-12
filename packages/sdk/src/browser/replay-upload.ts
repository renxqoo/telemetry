import { readBoundedBytes } from '../../../protocol/src/schema.js';
import { parseRetryAfterMs } from '../transport.js';
import type { InternalClient } from '../types.js';

type Config = NonNullable<InternalClient['browserSession']>['config'];
export interface ReplayPart {
  seq: number;
  body: string;
  frames: number;
  keepalive: boolean;
}

function replayEndpoints(config: Config) {
  const suffix = '/v1/ingest/browser';
  return config.endpoints.map((endpoint) => {
    if (!endpoint.endsWith(suffix)) throw new Error('Unsupported replay endpoint');
    return endpoint.slice(0, -suffix.length) + '/v1/ingest/replay';
  });
}

type Outcome = 'stored' | 'rejected' | 'unacknowledged';

function wait(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, delay);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function replayUploader(config: Config, replayId: string, signal: AbortSignal) {
  const endpoints = replayEndpoints(config);
  const { transport, limits } = config;
  return async (part: ReplayPart): Promise<Outcome> => {
    const deadline = performance.now() + limits.retryBudgetMs;
    for (let attempt = 0; attempt < limits.maxAttempts && !signal.aborted; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(cancel, Math.min(limits.requestTimeoutMs, remaining));
      const aborted = new Promise<undefined>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
      });
      let retryAfter = 0;
      try {
        const response = await Promise.race([
          transport(endpoints[attempt % endpoints.length]!, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: part.body,
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            keepalive: part.keepalive,
            signal: controller.signal,
          }),
          aborted,
        ]);
        if (response?.status === 200) {
          const bytes = await Promise.race([
            readBoundedBytes(response, 4096, controller.signal),
            aborted,
          ]);
          if (bytes && !controller.signal.aborted) {
            const ack = JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(bytes),
            ) as Record<string, unknown>;
            if (
              ack.replay_id === replayId &&
              ack.seq === part.seq &&
              (ack.status === 'stored' || ack.status === 'already_present')
            )
              return 'stored';
          }
        } else if (response) {
          void response.body?.cancel().catch(() => undefined);
          if (response.status !== 408 && response.status !== 429 && response.status < 500)
            return 'rejected';
          retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        }
      } catch {
        if (signal.aborted) break;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      }
      const backoff = Math.min(limits.retryMaxMs, limits.retryBaseMs * 2 ** attempt);
      const delay = Math.max(retryAfter, backoff);
      if (attempt + 1 >= limits.maxAttempts || performance.now() + delay >= deadline) break;
      await wait(delay, signal);
    }
    return 'unacknowledged';
  };
}
