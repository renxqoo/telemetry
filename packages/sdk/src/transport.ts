import * as z from 'zod/mini';
import { canonicalize, readBoundedBytes, utf8Bytes } from '../../protocol/src/index.js';
import {
  parseIngestAcknowledgement,
  parseIngestDryRun,
} from '../../protocol/src/ingest-response.js';
import { uuidSchema } from '../../protocol/src/schema.js';
import type {
  ApiErrorBody,
  Envelope,
  IngestResponse,
  ProfileMutationRequest,
  Source,
} from '../../protocol/src/types.js';
import type { Configuration } from './config.js';
import type { Compression } from './types.js';

const gzipMinBytes = 512;
const utf8Encoder = new TextEncoder();

async function compressGzip(serialized: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const Compressor = (globalThis as { CompressionStream?: typeof CompressionStream })
    .CompressionStream;
  if (typeof Compressor !== 'function') return null;
  const raw = utf8Encoder.encode(serialized);
  if (raw.byteLength < gzipMinBytes) return null;
  try {
    const stream = new Compressor('gzip');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const [chunks] = await Promise.all([
      (async () => {
        const list: Uint8Array[] = [];
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          list.push(part.value);
        }
        return list;
      })(),
      writer.write(raw).then(() => writer.close()),
    ]);
    let total = 0;
    for (const chunk of chunks) total += chunk.byteLength;
    if (total === 0 || total >= raw.byteLength) return null;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}

const errorSchema = z.strictObject({
  request_id: uuidSchema,
  error: z.strictObject({
    code: z.string().check(z.maxLength(64)),
    message: z.string().check(z.maxLength(256)),
    retryable: z.boolean(),
    retry_after_ms: z.optional(z.number().check(z.gte(0), z.refine(Number.isSafeInteger))),
    outcome: z.enum(['not_committed', 'unknown']),
    items: z.optional(
      z
        .array(
          z.strictObject({
            index: z.number().check(z.gte(0), z.refine(Number.isSafeInteger)),
            id: z.optional(uuidSchema),
            reason: z.string().check(z.maxLength(64)),
          }),
        )
        .check(z.maxLength(20)),
    ),
  }),
});
export interface DryRunResult {
  projectId: string;
  valid: boolean;
  acceptedCount: number;
  rejectedCount: number;
  errors: readonly { index: number; id?: string; reason: string }[];
}
export interface AttemptResult {
  status: number;
  acknowledgement?: IngestResponse;
  dryRun?: DryRunResult;
  error?: ApiErrorBody;
  retryAfterMs?: number;
}

export function parseRetryAfterMs(header: string | null): number {
  if (header === null || utf8Bytes(header) >= 128) return 0;
  const trimmed = header.trim();
  if (!trimmed) return 0;
  const seconds = /^\d+(?:\.\d+)?$/.test(trimmed)
    ? Number(trimmed) * 1000
    : Date.parse(trimmed) - Date.now();
  return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
}

async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Missing response body');
  const bytes = await readBoundedBytes(response, 65536, signal);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function ingestRequestEndpoint(endpoint: string, dryRun: boolean): string {
  return dryRun ? `${endpoint}?dry_run=true` : endpoint;
}

export function sendKeepalive(
  transport: typeof fetch,
  endpoint: string,
  envelope: Envelope,
  dryRun: boolean,
  signal: AbortSignal,
  onRateLimit: (delay: number) => void,
): void {
  const response = transport(ingestRequestEndpoint(endpoint, dryRun), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: canonicalize(envelope),
    keepalive: true,
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  void Promise.resolve(response)
    .then((result) => {
      if (!signal.aborted && result.status === 429)
        onRateLimit(parseRetryAfterMs(result.headers.get('retry-after')));
      return result.body?.cancel();
    })
    .catch(() => undefined);
}

export async function sendAttempt(
  transport: typeof fetch,
  endpoint: string,
  envelope: Envelope,
  source: Source,
  token: string | undefined,
  projectId: string | undefined,
  controller: AbortController,
  onRejection: (result: AttemptResult) => void,
  dryRun = false,
  compression: Compression = 'gzip',
  prepare?: (batch: Envelope) => Envelope,
): Promise<AttemptResult> {
  const targetUrl = ingestRequestEndpoint(endpoint, dryRun);
  let serialized = canonicalize(envelope);
  let compressed = compression === 'gzip' ? await compressGzip(serialized) : null;
  controller.signal.throwIfAborted();
  const batch = prepare?.(envelope) ?? envelope;
  if (!batch.events.length) return { status: 0 };
  if (batch !== envelope) {
    envelope = batch;
    serialized = canonicalize(batch);
    compressed = null;
  }
  controller.signal.throwIfAborted();
  const response = await transport(targetUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(compressed ? { 'content-encoding': 'gzip' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: compressed ?? serialized,
    signal: controller.signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
  });
  let retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
  const status = response.status;
  if ([400, 401, 403, 404, 415].includes(status)) {
    void response.body?.cancel().catch(() => undefined);
    return { status };
  }
  const fallback: AttemptResult = status === 429 ? { status, retryAfterMs } : { status };
  if (status === 429 || status === 413) onRejection(fallback);
  let payload: unknown;
  try {
    payload = await readBody(response, controller.signal);
  } catch (error) {
    if (status === 429 || status === 413) return fallback;
    throw error;
  }
  if (response.status === 200) {
    if (dryRun) {
      const p = parseIngestDryRun(payload, envelope, source, projectId);
      if (!p) return { status: 0 };
      return {
        status: 200,
        dryRun: {
          projectId: p.project_id,
          valid: p.valid,
          acceptedCount: p.accepted_count,
          rejectedCount: p.rejected_count,
          errors: p.errors,
        },
      };
    }
    const acknowledgement = parseIngestAcknowledgement(payload, envelope, source, projectId);
    return acknowledgement ? { status: 200, acknowledgement } : { status: 0 };
  }
  const result = errorSchema.safeParse(payload);
  if (!result.success) {
    if (status === 429 || status === 413 || status >= 500) return fallback;
    return { status: 0 };
  }
  const data = result.data;
  const seen = new Set<number>();
  for (const item of data.error.items ?? []) {
    const event = envelope.events[item.index];
    if (!event || seen.has(item.index) || (item.id !== undefined && item.id !== event.id))
      return status === 429 || status === 413 ? fallback : { status: 0 };
    seen.add(item.index);
  }
  retryAfterMs = Math.max(retryAfterMs, data.error.retry_after_ms ?? 0);
  return { status: response.status, error: data, retryAfterMs };
}

export function waitForRetry(delay: number, signal: AbortSignal) {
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

export async function sendProfileMutation(
  config: Configuration,
  mutation: ProfileMutationRequest | readonly ProfileMutationRequest[],
  lifetime: AbortSignal,
  idempotencyKey?: string,
  remainingMs?: () => number,
): Promise<boolean | 'conflict'> {
  const { transport, profileEndpoints: endpoints, token, limits } = config;
  const dryRun = config.debug === 'dry_run';
  if (
    !endpoints.length ||
    (idempotencyKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey))
  )
    return false;
  const retryDevice = !!idempotencyKey && !dryRun;
  const serialized = canonicalize(mutation);
  const compressed = config.compression === 'gzip' ? await compressGzip(serialized) : null;
  const attempts = retryDevice ? limits.maxAttempts : endpoints.length;
  const deadline = retryDevice ? performance.now() + limits.retryBudgetMs : Infinity;
  for (let attempt = 0; attempt < attempts && !lifetime.aborted; attempt++) {
    const remaining = Math.min(deadline - performance.now(), remainingMs?.() ?? Infinity);
    if (remaining <= 0) break;
    const profileEndpoint = endpoints[attempt % endpoints.length]!;
    const endpoint = Array.isArray(mutation)
      ? new URL('batch', profileEndpoint).href
      : profileEndpoint;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime]);
    const timeout = Math.min(remaining, limits.requestTimeoutMs);
    const timer = setTimeout(() => controller.abort(), timeout);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    let retryAfter = 0;
    try {
      const pending = transport(ingestRequestEndpoint(endpoint, dryRun), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(compressed ? { 'content-encoding': 'gzip' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(retryDevice ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: compressed ?? serialized,
        signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      }).then((response) => {
        if (signal.aborted) void response.body?.cancel().catch(() => undefined);
        return response;
      });
      const response = await Promise.race([pending, aborted]);
      if (lifetime.aborted) return false;
      signal.throwIfAborted();
      if (
        !dryRun &&
        (response.status >= 500 || (retryDevice && [408, 429].includes(response.status)))
      ) {
        retryAfter = parseRetryAfterMs(response.headers.get('retry-after'));
        const parsed = errorSchema.safeParse(
          await Promise.race([readBody(response, signal), aborted]),
        );
        if (parsed.success) {
          if (
            !parsed.data.error.retryable ||
            (!retryDevice && parsed.data.error.outcome !== 'not_committed')
          )
            return false;
          retryAfter = Math.max(retryAfter, parsed.data.error.retry_after_ms ?? 0);
        } else if (!retryDevice) return false;
      } else {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 200) return true;
        if (response.status === 409 && Array.isArray(mutation)) return 'conflict';
        if (!dryRun || (response.status >= 400 && response.status < 500)) return false;
      }
    } catch {
      if (!dryRun && !retryDevice) return false;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    if (retryDevice && attempt + 1 < attempts) {
      const delay = Math.max(
        retryAfter,
        Math.min(limits.retryMaxMs, limits.retryBaseMs * 2 ** attempt),
      );
      if (performance.now() + delay >= deadline || delay >= (remainingMs?.() ?? Infinity)) break;
      await waitForRetry(delay, lifetime);
    }
  }
  return false;
}
