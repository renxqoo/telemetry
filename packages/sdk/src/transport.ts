import * as z from 'zod/mini';
import { canonicalize, readBoundedBytes, utf8Bytes } from '../../protocol/src/index.js';
import { projectIdSchema, timestampSchema, uuidSchema } from '../../protocol/src/schema.js';
import type {
  ApiErrorBody,
  Envelope,
  IngestResponse,
  ProfileMutationRequest,
  Source,
} from '../../protocol/src/types.js';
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

const acknowledgementSchema = z
  .strictObject({
    id: uuidSchema,
    status: z.enum(['stored', 'already_present']),
    received_at: timestampSchema,
    retain_until: timestampSchema,
  })
  .check(z.refine((value) => value.retain_until > value.received_at));
const responseSchema = z.strictObject({
  request_id: uuidSchema,
  project_id: projectIdSchema,
  environment: z.string(),
  source: z.enum(['browser', 'server']),
  service: z.string(),
  acknowledged: z.array(acknowledgementSchema).check(z.maxLength(20)),
});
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

export async function sendAttempt(
  transport: typeof fetch,
  endpoint: string,
  envelope: Envelope,
  source: Source,
  token: string | undefined,
  projectId: string | undefined,
  controller: AbortController,
  onRateLimit: (retryAfterMs: number) => void,
  dryRun = false,
  compression: Compression = 'gzip',
): Promise<AttemptResult> {
  const targetUrl = dryRun ? `${endpoint}?dry_run=true` : endpoint;
  const serialized = canonicalize(envelope);
  const compressed = compression === 'gzip' ? await compressGzip(serialized) : null;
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
  const quotaResult: AttemptResult = { status: 429, retryAfterMs };
  if (response.status === 429) onRateLimit(retryAfterMs);
  let payload: unknown;
  try {
    payload = await readBody(response, controller.signal);
  } catch (error) {
    if (response.status === 429) return quotaResult;
    if ([400, 401, 403, 404, 413, 415].includes(response.status))
      return { status: response.status };
    throw error;
  }
  if (response.status === 200) {
    if (
      dryRun &&
      typeof payload === 'object' &&
      payload !== null &&
      (payload as { dry_run?: unknown }).dry_run === true
    ) {
      const p = payload as {
        valid?: unknown;
        accepted_count?: unknown;
        rejected_count?: unknown;
        errors?: { index: number; id?: string; reason: string }[];
      };
      return {
        status: 200,
        dryRun: {
          valid: Boolean(p.valid),
          acceptedCount: Number(p.accepted_count ?? 0),
          rejectedCount: Number(p.rejected_count ?? 0),
          errors: Array.isArray(p.errors) ? p.errors : [],
        },
      };
    }
    const result = responseSchema.safeParse(payload);
    if (!result.success) return { status: 0 };
    const data = result.data;
    const ids = new Set(envelope.events.map((event) => event.id));
    if (
      data.environment !== envelope.environment ||
      data.service !== envelope.service ||
      data.source !== source ||
      (projectId !== undefined && data.project_id !== projectId) ||
      data.acknowledged.length !== ids.size
    )
      return { status: 0 };
    for (const item of data.acknowledged) {
      if (!ids.delete(item.id)) return { status: 0 };
    }
    return { status: 200, acknowledgement: data };
  }
  const result = errorSchema.safeParse(payload);
  if (!result.success) {
    if (response.status === 429) return quotaResult;
    if ([400, 401, 403, 404, 413, 415].includes(response.status))
      return { status: response.status };
    return { status: response.status >= 500 ? response.status : 0 };
  }
  const data = result.data;
  const seen = new Set<number>();
  for (const item of data.error.items ?? []) {
    const event = envelope.events[item.index];
    if (!event || seen.has(item.index) || (item.id !== undefined && item.id !== event.id))
      return response.status === 429 ? quotaResult : { status: 0 };
    seen.add(item.index);
  }
  retryAfterMs = Math.max(retryAfterMs, data.error.retry_after_ms ?? 0);
  return { status: response.status, error: data, retryAfterMs };
}

export async function sendProfileMutation(
  transport: typeof fetch,
  endpoints: readonly string[],
  mutation: ProfileMutationRequest,
  token: string | undefined,
  timeoutMs: number,
  dryRun = false,
  compression: Compression = 'gzip',
): Promise<boolean> {
  if (!endpoints.length) return false;
  const serialized = canonicalize(mutation);
  const compressed = compression === 'gzip' ? await compressGzip(serialized) : null;
  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    try {
      const response = await transport(dryRun ? `${endpoint}?dry_run=true` : endpoint, {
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
      await response.body?.cancel?.().catch(() => undefined);
      if (response.status === 200) return true;
      if (response.status >= 400 && response.status < 500) return false;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}
