import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';
import { validateEndpointUrl } from '../packages/protocol/src/index.js';
import { createServerClient } from '../packages/sdk/src/server.js';
const endpoint = z.string().refine((value) => {
  try {
    validateEndpointUrl(value, { requireRootPath: true });
    return true;
  } catch {
    return false;
  }
});
const schema = z.strictObject({
  collector_endpoints: z.array(endpoint).min(1).max(8),
  query_endpoints: z.array(endpoint).min(1).max(8),
  project_id: z.uuid(),
  environment: z.string().min(1),
  service: z.string().min(1),
  release: z.string().min(1),
  build_id: z.string().min(1),
  event_name: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  traces: z
    .strictObject({
      span_name: z.string().min(1).max(128),
    })
    .optional(),
  timeouts: z
    .strictObject({
      total_ms: z.number().int().positive().max(60000),
      write_ms: z.number().int().positive(),
    })
    .refine((value) => value.write_ms < value.total_ms)
    .default({ total_ms: 5000, write_ms: 3000 }),
});
async function readBoundedText(response: Response, signal: AbortSignal, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let body = '';
  let bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) throw new Error('Invalid probe response');
      body += decoder.decode(part.value, { stream: true });
    }
    body += decoder.decode();
    return body;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
function nonZeroHex(bytes: number): string {
  for (;;) {
    const value = randomBytes(bytes).toString('hex');
    if (!/^0+$/.test(value)) return value;
  }
}
export async function runProbe(
  input: unknown,
  secrets: {
    writeToken: string;
    readToken: string;
    traceWriteToken?: string;
    traceReadToken?: string;
  },
): Promise<{ success: boolean; durationMs: number; traceSuccess?: boolean }> {
  const configuration = schema.parse(input);
  const started = performance.now();
  const deadline = started + configuration.timeouts.total_ms;
  const writeDeadline = started + configuration.timeouts.write_ms;
  let confirmedId: string | undefined;
  for (const [index, base] of configuration.collector_endpoints.entries()) {
    const remaining = writeDeadline - performance.now();
    if (remaining <= 0) break;
    const attemptMs = Math.max(
      1,
      Math.floor(remaining / (configuration.collector_endpoints.length - index)),
    );
    const client = createServerClient({
      endpoints: [new URL('/v1/ingest/server', base).href],
      writeToken: secrets.writeToken,
      projectId: configuration.project_id,
      environment: configuration.environment,
      service: configuration.service,
      release: configuration.release,
      buildId: configuration.build_id,
      events: { [configuration.event_name]: {} },
      limits: { maxAttempts: 1, requestTimeoutMs: attemptMs, retryBudgetMs: attemptMs },
    });
    try {
      const id = client.track(configuration.event_name, {});
      if (id && (await client.flush({ timeoutMs: attemptMs })).acknowledgedIds.includes(id)) {
        confirmedId = id;
        break;
      }
    } finally {
      await client.close({ timeoutMs: 1 });
    }
  }
  let eventSuccess = false;
  if (confirmedId) {
    for (const [index, base] of configuration.query_endpoints.entries()) {
      const left = deadline - performance.now();
      if (left <= 0) break;
      const attemptMs = Math.max(
        1,
        Math.floor(left / (configuration.query_endpoints.length - index)),
      );
      const signal = AbortSignal.timeout(attemptMs);
      try {
        const url = new URL(`/v1/events/server/${confirmedId}`, base);
        url.searchParams.set('environment', configuration.environment);
        url.searchParams.set('service', configuration.service);
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${secrets.readToken}` },
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          continue;
        }
        const body = await readBoundedText(response, signal, 32768);
        if (body === undefined) continue;
        const event = JSON.parse(body) as {
          id?: string;
          project_id?: string;
          environment?: string;
          service?: string;
          source?: string;
        };
        if (
          !signal.aborted &&
          event.id === confirmedId &&
          event.project_id === configuration.project_id &&
          event.environment === configuration.environment &&
          event.service === configuration.service &&
          event.source === 'server'
        ) {
          eventSuccess = true;
          break;
        }
      } catch {
        continue;
      }
    }
  }
  if (!configuration.traces)
    return { success: eventSuccess, durationMs: performance.now() - started };
  const traceWriteToken = secrets.traceWriteToken ?? secrets.writeToken;
  const traceReadToken = secrets.traceReadToken ?? secrets.readToken;
  const traceId = nonZeroHex(16);
  const spanId = nonZeroHex(8);
  const nowNs = BigInt(Date.now()) * 1000000n;
  const tracePayload = JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: configuration.service } },
            {
              key: 'deployment.environment.name',
              value: { stringValue: configuration.environment },
            },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'oneaster.probe', version: '1', attributes: [] },
            spans: [
              {
                traceId,
                spanId,
                parentSpanId: '',
                traceState: '',
                name: configuration.traces.span_name,
                kind: 1,
                flags: 1,
                startTimeUnixNano: (nowNs - 1000n).toString(),
                endTimeUnixNano: nowNs.toString(),
                status: { code: 1, message: '' },
                attributes: [],
                events: [],
                links: [],
                droppedAttributesCount: 0,
                droppedEventsCount: 0,
                droppedLinksCount: 0,
              },
            ],
          },
        ],
      },
    ],
  });
  let traceConfirmed = false;
  for (const [index, base] of configuration.collector_endpoints.entries()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const attemptMs = Math.max(
      1,
      Math.floor(remaining / (configuration.collector_endpoints.length - index)),
    );
    const signal = AbortSignal.timeout(attemptMs);
    try {
      const response = await fetch(new URL('/v1/traces', base), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${traceWriteToken}`,
          'x-oneaster-environment': configuration.environment,
          'content-type': 'application/json',
        },
        body: tracePayload,
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const body = await readBoundedText(response, signal, 32768);
      if (body === undefined) continue;
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const partial = (parsed as { partialSuccess?: { rejectedSpans?: string | number } })
        .partialSuccess;
      const rejected = Number(partial?.rejectedSpans ?? 0);
      if (!signal.aborted && rejected === 0) {
        traceConfirmed = true;
        break;
      }
    } catch {
      continue;
    }
  }
  let traceSuccess = false;
  if (traceConfirmed) {
    for (const [index, base] of configuration.query_endpoints.entries()) {
      const left = deadline - performance.now();
      if (left <= 0) break;
      const attemptMs = Math.max(
        1,
        Math.floor(left / (configuration.query_endpoints.length - index)),
      );
      const signal = AbortSignal.timeout(attemptMs);
      try {
        const url = new URL(`/v1/traces/${traceId}`, base);
        url.searchParams.set('environment', configuration.environment);
        url.searchParams.set('service', configuration.service);
        const now = Date.now();
        url.searchParams.set('from', new Date(now - 60000).toISOString());
        url.searchParams.set('to', new Date(now + 60000).toISOString());
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${traceReadToken}` },
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          continue;
        }
        const body = await readBoundedText(response, signal, 65536);
        if (body === undefined) continue;
        const page = JSON.parse(body) as {
          items?: { trace_id?: string; span_id?: string; service?: string }[];
        };
        if (
          !signal.aborted &&
          Array.isArray(page.items) &&
          page.items.some(
            (item) =>
              item.trace_id === traceId &&
              item.span_id === spanId &&
              item.service === configuration.service,
          )
        ) {
          traceSuccess = true;
          break;
        }
      } catch {
        continue;
      }
    }
  }
  return {
    success: eventSuccess && traceSuccess,
    durationMs: performance.now() - started,
    traceSuccess,
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  let result: { success: boolean; durationMs: number; traceSuccess?: boolean } = {
    success: false,
    durationMs: 0,
  };
  try {
    const path = process.argv[2];
    const writeToken = process.env.TELEMETRY_PROBE_WRITE_TOKEN,
      readToken = process.env.TELEMETRY_PROBE_READ_TOKEN;
    if (!path || !writeToken || !readToken) throw new Error('Probe configuration required');
    result = await runProbe(JSON.parse(await readFile(path, 'utf8')), {
      writeToken,
      readToken,
      traceWriteToken: process.env.TELEMETRY_PROBE_TRACE_WRITE_TOKEN || undefined,
      traceReadToken: process.env.TELEMETRY_PROBE_TRACE_READ_TOKEN || undefined,
    });
  } catch {
    process.exitCode = 1;
  }
  let metrics = `telemetry_probe_success ${Number(result.success)}\ntelemetry_probe_duration_seconds ${result.durationMs / 1000}\n`;
  if (result.traceSuccess !== undefined)
    metrics += `telemetry_probe_trace_success ${Number(result.traceSuccess)}\n`;
  process.stdout.write(metrics);
  if (!result.success) process.exitCode = 1;
}
