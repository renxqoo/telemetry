import { readBoundedBytes, utf8Bytes } from '../../../protocol/src/index.js';
import {
  decodeTraceJsonResponse,
  attributesToOtlp,
  spanToOtlp,
} from '../../../protocol/src/traces/otlp-json.js';
import type { SpanData } from '../../../protocol/src/traces/types.js';
import { maximumTimerDelayMs } from '../config.js';
import { parseRetryAfterMs } from '../transport.js';
import type { ResolvedTracerOptions, TraceFlushResult, TracerLimits } from './types.js';
interface Entry {
  span: SpanData;
  bytes: number;
  sequence: number;
}
interface Batch {
  entries: Entry[];
  body: string;
  first: number;
  attempts: number;
  unknown: boolean;
  ready: number;
}
interface Observer {
  boundary: number;
  forced?: boolean;
  entries: Set<Entry>;
  result: {
    confirmedSpans: number;
    rejectedSpans: number;
    unconfirmedSpans: number;
    droppedSpans: number;
  };
  wake: () => void;
}
export function createExporter(
  options: ResolvedTracerOptions,
  limits: TracerLimits,
  count: (key: string, n?: number) => void,
) {
  const queue: Entry[] = [];
  const observers = new Set<Observer>();
  let bytes = 0,
    sequence = 0,
    stopped = false,
    closing = false,
    running = false,
    authorizationFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined,
    controller: AbortController | undefined,
    batch: Batch | undefined,
    endpoint = 0;
  let closePromise: Promise<TraceFlushResult> | undefined;
  let scheduledAt = Infinity;
  let cooldownUntil = 0;
  function envelopeFrame(first: SpanData) {
    const head = `{"resourceSpans":[{"resource":{"attributes":${JSON.stringify(attributesToOtlp(first.resource.attributes))}},"scopeSpans":[{"scope":${JSON.stringify({ name: first.scope.name, version: first.scope.version, attributes: attributesToOtlp(first.scope.attributes) })},"spans":[`;
    const tail = ']}]}]}';
    return { head, tail, overhead: utf8Bytes(head) + utf8Bytes(tail) };
  }
  function notify() {
    for (const observer of observers) observer.wake();
  }
  function settle(entries: Entry[], confirmed = 0, rejected = 0, unconfirmed = 0, dropped = 0) {
    for (const observer of observers)
      if (entries.every((entry) => observer.entries.has(entry))) {
        observer.result.confirmedSpans += confirmed;
        observer.result.rejectedSpans += rejected;
        observer.result.unconfirmedSpans += unconfirmed;
        observer.result.droppedSpans += dropped;
        for (const entry of entries) observer.entries.delete(entry);
      }
    for (const entry of entries) {
      const index = queue.indexOf(entry);
      if (index >= 0) {
        queue.splice(index, 1);
        bytes -= entry.bytes;
      }
    }
    count('confirmed', confirmed);
    count('rejected', rejected);
    count('unconfirmed', unconfirmed);
    count('dropped', dropped);
    notify();
  }
  function discard() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    scheduledAt = Infinity;
    const discarded = batch;
    batch = undefined;
    if (discarded) {
      const unknown = discarded.unknown || controller !== undefined;
      settle(
        discarded.entries,
        0,
        0,
        unknown ? discarded.entries.length : 0,
        unknown ? 0 : discarded.entries.length,
      );
    }
    for (const entry of queue.slice()) settle([entry], 0, 0, 0, 1);
    controller?.abort();
  }
  function schedule(delay = limits.flushIntervalMs) {
    if (stopped || running || !queue.length) return;
    const deadline = Math.max(
      cooldownUntil,
      batch?.ready ?? 0,
      performance.now() + Math.max(0, delay),
    );
    if (timer !== undefined && scheduledAt <= deadline) return;
    if (timer !== undefined) clearTimeout(timer);
    scheduledAt = deadline;
    timer = setTimeout(
      () => {
        timer = undefined;
        scheduledAt = Infinity;
        void drain();
      },
      Math.min(maximumTimerDelayMs, Math.max(0, deadline - performance.now())),
    );
    timer.unref?.();
  }
  async function drain() {
    if (running || stopped) return;
    running = true;
    try {
      while (queue.length && !stopped) {
        if (performance.now() < cooldownUntil) break;
        if (!batch) {
          let boundary = Infinity;
          for (const observer of observers)
            if (observer.entries.size > 0 && observer.boundary < boundary)
              boundary = observer.boundary;
          const entries: Entry[] = [];
          const serialized: string[] = [];
          const frame = envelopeFrame(queue[0].span);
          let totalBytes = frame.overhead;
          for (const entry of queue) {
            if (entries.length >= limits.batchSize || (entries.length && entry.sequence > boundary))
              break;
            const item = JSON.stringify(spanToOtlp(entry.span));
            const itemBytes = utf8Bytes(item) + (entries.length ? 1 : 0);
            if (totalBytes + itemBytes > limits.batchBytes) {
              if (!entries.length) {
                settle([entry], 0, 0, 0, 1);
              }
              break;
            }
            entries.push(entry);
            serialized.push(item);
            totalBytes += itemBytes;
          }
          if (!entries.length) continue;
          batch = {
            entries,
            body: `${frame.head}${serialized.join(',')}${frame.tail}`,
            first: performance.now(),
            attempts: 0,
            unknown: false,
            ready: 0,
          };
        }
        const current = batch;
        if (performance.now() < current.ready) break;
        if (
          performance.now() - current.first >= limits.retryBudgetMs ||
          current.attempts >= limits.maxAttempts
        ) {
          settle(
            current.entries,
            0,
            0,
            current.unknown ? current.entries.length : 0,
            current.unknown ? 0 : current.entries.length,
          );
          batch = undefined;
          continue;
        }
        controller = new AbortController();
        const signal = controller.signal;
        current.attempts++;
        const cutoff = Math.min(
          limits.requestTimeoutMs,
          limits.retryBudgetMs - (performance.now() - current.first),
        );
        let retryAfter = 0;
        let unknown = false;
        let status = 0;
        const timeout = setTimeout(() => controller?.abort(), cutoff);
        let rejectAbort: (() => void) | undefined;
        try {
          const aborted = new Promise<never>((_resolve, reject) => {
            rejectAbort = () => reject(new Error('aborted'));
            signal.addEventListener('abort', rejectAbort, { once: true });
          });
          const pending = (options.transport ?? fetch)(
            new URL('/v1/traces', options.endpoints[endpoint]),
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${options.writeToken}`,
                'X-OneAster-Environment': options.environment,
                'Content-Type': 'application/json',
              },
              body: current.body,
              signal,
              redirect: 'error',
              credentials: 'omit',
              cache: 'no-store',
            },
          ).then((response) => {
            if (signal.aborted) void response.body?.cancel().catch(() => undefined);
            return response;
          });
          const response = await Promise.race([pending, aborted]);
          status = response.status;
          if (stopped || batch !== current) {
            void response.body?.cancel().catch(() => undefined);
            break;
          }
          if (status === 200) {
            const payload = await Promise.race([
              readBoundedBytes(response, limits.responseBytes, signal),
              aborted,
            ]);
            if (stopped || batch !== current) break;
            const type = response.headers.get('content-type') ?? '';
            if (!/^application\/json(?:\s*;|$)/i.test(type)) throw new Error('invalid_response');
            const rejected = decodeTraceJsonResponse(payload, current.entries.length);
            settle(current.entries, current.entries.length - rejected, rejected);
            batch = undefined;
            continue;
          }
          void response.body?.cancel().catch(() => undefined);
          if ([500, 502, 503, 504].includes(status)) unknown = true;
          else if (status === 401 || status === 403) {
            authorizationFailed = true;
            settle(
              current.entries,
              0,
              current.unknown ? 0 : current.entries.length,
              current.unknown ? current.entries.length : 0,
            );
            batch = undefined;
            for (const queued of queue.slice()) settle([queued], 0, 1);
            continue;
          } else if (status !== 429) {
            settle(
              current.entries,
              0,
              current.unknown ? 0 : current.entries.length,
              current.unknown ? current.entries.length : 0,
            );
            batch = undefined;
            continue;
          }
          retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        } catch {
          unknown = true;
        } finally {
          clearTimeout(timeout);
          if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
          controller = undefined;
        }
        if (stopped || batch !== current) continue;
        current.unknown ||= unknown;
        if (status !== 429) endpoint = (endpoint + 1) % options.endpoints.length;
        const delay = Math.max(
          retryAfter,
          Math.random() *
            Math.min(limits.retryMaxMs, limits.retryBaseMs * 2 ** (current.attempts - 1)),
        );
        current.ready = performance.now() + delay;
        if (status === 429) cooldownUntil = Math.max(cooldownUntil, current.ready);
        if (
          current.ready - current.first >= limits.retryBudgetMs ||
          current.attempts >= limits.maxAttempts
        ) {
          settle(
            current.entries,
            0,
            0,
            current.unknown ? current.entries.length : 0,
            current.unknown ? 0 : current.entries.length,
          );
          batch = undefined;
          continue;
        }
        break;
      }
    } finally {
      running = false;
      notify();
      schedule(batch ? Math.max(0, batch.ready - performance.now()) : 0);
    }
  }
  function timeoutValue(options?: { timeoutMs?: number }) {
    const value = options?.timeoutMs ?? 5000;
    if (!Number.isInteger(value) || value < 1 || value > 30000)
      throw new Error('Invalid flush timeout');
    return value;
  }
  async function observe(timeout: number, isClose = false): Promise<TraceFlushResult> {
    const entries = new Set(queue);
    const observer: Observer = {
      entries,
      boundary: sequence,
      result: { confirmedSpans: 0, rejectedSpans: 0, unconfirmedSpans: 0, droppedSpans: 0 },
      wake: () => undefined,
    };
    observers.add(observer);
    const deadline = performance.now() + timeout;
    let timedOut = false;
    try {
      schedule(0);
      while (entries.size && !stopped) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          observer.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      if (isClose) {
        if (entries.size) timedOut = true;
        for (const waiting of observers) if (waiting.entries.size) waiting.forced = true;
        stopped = true;
        options.writeToken = '';
        cooldownUntil = 0;
        discard();
        notify();
      }
      return Object.freeze({
        ...observer.result,
        pendingSpans: entries.size,
        timedOut: timedOut || !!observer.forced || (stopped && entries.size > 0),
      });
    } finally {
      observers.delete(observer);
    }
  }
  return {
    discard,
    enqueue(span: SpanData) {
      const entry: Entry = {
        span,
        bytes: utf8Bytes(JSON.stringify(span)),
        sequence: ++sequence,
      };
      if (closing || stopped) {
        count('closing');
        return;
      }
      if (authorizationFailed) {
        count('authorization');
        return;
      }
      if (queue.length >= limits.queueCapacity || bytes + entry.bytes > limits.queueBytes) {
        count('queue_full');
        return;
      }
      queue.push(entry);
      bytes += entry.bytes;
      schedule(
        observers.size || queue.length >= limits.batchSize || bytes >= limits.batchBytes
          ? 0
          : limits.flushIntervalMs,
      );
    },
    isAuthorizationFailed() {
      return authorizationFailed;
    },
    flush(options?: { timeoutMs?: number }) {
      const timeout = timeoutValue(options);
      return observe(timeout);
    },
    close(options?: { timeoutMs?: number }) {
      if (closePromise) return closePromise;
      const timeout = timeoutValue(options);
      closing = true;
      closePromise = observe(timeout, true);
      return closePromise;
    },
    stats() {
      return { queuedSpans: queue.length, queuedBytes: bytes, closed: closing || stopped };
    },
  };
}
