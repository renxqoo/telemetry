import * as z from 'zod/mini';
import { canonicalize, utf8Bytes } from '../../protocol/src/index.js';
import { projectIdSchema, timestampSchema, uuidSchema } from '../../protocol/src/schema.js';
import type { ApiErrorBody, Envelope, IngestResponse, Source } from '../../protocol/src/types.js';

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
export interface AttemptResult {
  status: number;
  acknowledgement?: IngestResponse;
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

export async function readBoundedBytes(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    for (;;) {
      if (signal.aborted) throw new Error('Aborted');
      const chunk = await reader.read();
      if (signal.aborted) throw new Error('Aborted');
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new Error('Oversized response');
      chunks.push(chunk.value);
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Missing response body');
  const bytes = await readBoundedBytes(response, signal, 65536);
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
): Promise<AttemptResult> {
  const response = await transport(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: canonicalize(envelope),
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
    if ([401, 403, 404, 413, 415].includes(response.status)) return { status: response.status };
    throw error;
  }
  if (response.status === 200) {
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
    if ([401, 403, 404, 413, 415].includes(response.status)) return { status: response.status };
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
