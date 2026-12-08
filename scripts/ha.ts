import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { sendAttempt } from '../packages/sdk/src/transport.js';
import { validateEndpointUrl } from '../packages/protocol/src/index.js';
import type { Envelope } from '../packages/protocol/src/types.js';
const command = z.strictObject({ binary: z.string().min(1), args: z.array(z.string()) });
const schema = z.strictObject({
  collector_endpoints: z.array(z.url()).min(2),
  query_endpoints: z.array(z.url()).min(2),
  project_id: z.uuid(),
  environment: z.string().min(1),
  service: z.string().min(1),
  release: z.string().min(1),
  build_id: z.string().min(1),
  event_name: z.string().min(1),
  event_properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  fault_domains: z.array(z.string().min(1)).length(3),
  fault: command,
  recover: command,
  observe: command,
  fault_target_domain: z.string().min(1),
  request_timeout_ms: z.number().int().positive().max(30000).default(3000),
  response_bytes: z.number().int().positive().max(1048576).default(65536),
  command_output_bytes: z.number().int().positive().max(1048576).default(65536),
  recovery_budget_ms: z.number().int().positive().max(30000),
  command_timeout_ms: z.number().int().positive().max(60000),
  confirmed_events: z.number().int().min(20).max(10000),
  confirmed_spans: z.number().int().min(1).max(1000).optional(),
});
const configPath = process.argv[2];
const execute = process.argv[3];
const output = resolve(process.argv[4] ?? 'artifacts/ha.json');
if (!configPath || execute !== '--execute-faults')
  throw new Error(
    'Usage: bun run test:ha CONFIG_JSON --execute-faults [REPORT_JSON]. This command executes the configured fault and recovery commands.',
  );
const configuration = schema.parse(JSON.parse(await readFile(configPath, 'utf8')));
if (
  new Set(configuration.fault_domains).size !== 3 ||
  !configuration.fault_domains.includes(configuration.fault_target_domain)
)
  throw new Error('Three distinct fault domains required');
for (const endpoint of [...configuration.collector_endpoints, ...configuration.query_endpoints]) {
  try {
    validateEndpointUrl(endpoint, { allowLoopbackHttp: false, requireRootPath: true });
  } catch {
    throw new Error('HA endpoints require credential-free HTTPS');
  }
}
const writeToken = process.env.TELEMETRY_HA_WRITE_TOKEN,
  readToken = process.env.TELEMETRY_HA_READ_TOKEN,
  traceWriteToken = process.env.TELEMETRY_HA_TRACE_WRITE_TOKEN || writeToken,
  traceReadToken = process.env.TELEMETRY_HA_TRACE_READ_TOKEN || readToken;
if (!writeToken || !readToken)
  throw new Error('TELEMETRY_HA_WRITE_TOKEN and TELEMETRY_HA_READ_TOKEN required');
async function run(
  commandValue: z.infer<typeof command>,
  deadlineMs = configuration.command_timeout_ms,
): Promise<string> {
  const child = spawn(commandValue.binary, commandValue.args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: false,
    detached: process.platform !== 'win32',
  });
  function terminate(signal: NodeJS.Signals) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let oversized = false;
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > configuration.command_output_bytes) {
      oversized = true;
      terminate('SIGKILL');
    } else if (!oversized) chunks.push(chunk);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    terminate('SIGTERM');
  }, deadlineMs);
  const hard = setTimeout(() => terminate('SIGKILL'), deadlineMs + 1000);
  try {
    const status = await new Promise<number | null>((resolveStatus, reject) => {
      child.once('error', reject);
      child.once('close', resolveStatus);
    });
    if (timedOut || oversized || status !== 0) throw new Error('Scenario command failed');
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    clearTimeout(timer);
    clearTimeout(hard);
    terminate('SIGKILL');
  }
}
const topologySchema = z.strictObject({
  members: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        fault_domain: z.string().min(1),
        state: z.enum(['running', 'unreachable']),
        role: z.enum(['primary', 'replica', 'unknown']),
        synchronous: z.boolean(),
      }),
    )
    .length(3),
});
type Topology = z.infer<typeof topologySchema>;
const observations: { before?: Topology; fault?: Topology; recovered?: Topology } = {};
async function observe(phase: 'before' | 'fault' | 'recovered', deadlineMs?: number) {
  const output = await run(configuration.observe, deadlineMs);
  let topology: Topology;
  try {
    topology = topologySchema.parse(JSON.parse(output));
  } catch {
    throw new Error('Topology observation is invalid');
  }
  observations[phase] = topology;
  if (
    new Set(topology.members.map((member) => member.id)).size !== 3 ||
    new Set(topology.members.map((member) => member.fault_domain)).size !== 3 ||
    topology.members.some((member) => !configuration.fault_domains.includes(member.fault_domain))
  )
    throw new Error('Topology member identities or fault domains do not match');
  if (
    observations.before &&
    topology.members.some(
      (member) =>
        !observations.before!.members.some(
          (prior) => prior.id === member.id && prior.fault_domain === member.fault_domain,
        ),
    )
  )
    throw new Error('Topology member identities changed during verification');
  const running = topology.members.filter((member) => member.state === 'running');
  const primary = running.filter((member) => member.role === 'primary');
  if (
    primary.length !== 1 ||
    running.some((member) => member.role === 'unknown') ||
    !running.some((member) => member.role === 'replica' && member.synchronous)
  )
    throw new Error('Topology does not provide a unique primary and synchronous replica');
  if (
    topology.members.some((member) => {
      const lost = phase === 'fault' && member.fault_domain === configuration.fault_target_domain;
      return lost
        ? member.state !== 'unreachable' || member.role !== 'unknown' || member.synchronous
        : member.state !== 'running';
    })
  )
    throw new Error('Configured fault or recovery is not observable');
  const beforePrimary = observations.before?.members.find((member) => member.role === 'primary');
  if (
    phase === 'fault' &&
    beforePrimary?.fault_domain === configuration.fault_target_domain &&
    primary[0]!.id === beforePrimary.id
  )
    throw new Error('Primary did not change after losing its fault domain');
}
const acknowledged = new Set<string>();
const acknowledgedSpans: { traceId: string; spanId: string }[] = [];
const missingSpans = new Set<string>();
let missingSpansAfterFault: number | null = null;
let missingSpansAfterRecovery: number | null = null;
let faultStarted = false;
let recoveredMs: number | null = null;
const missing = new Set<string>();
let missingAfterFault: number | null = null;
let missingAfterRecovery: number | null = null;
function nonZeroHex(bytes: number): string {
  for (;;) {
    const value = randomBytes(bytes).toString('hex');
    if (!/^0+$/.test(value)) return value;
  }
}
async function readBoundedResponse(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing HA response body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > configuration.response_bytes) throw new Error('HA response too large');
      chunks.push(chunk.value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
async function ingestSpan(): Promise<void> {
  const traceId = nonZeroHex(16);
  const spanId = nonZeroHex(8);
  const nowNs = BigInt(Date.now()) * 1000000n;
  const body = JSON.stringify({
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
            scope: { name: 'oneaster.ha', version: '1', attributes: [] },
            spans: [
              {
                traceId,
                spanId,
                parentSpanId: '',
                traceState: '',
                name: 'ha.verify',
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
  for (const endpoint of configuration.collector_endpoints) {
    const signal = AbortSignal.timeout(configuration.request_timeout_ms);
    try {
      const response = await fetch(new URL('/v1/traces', endpoint), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${traceWriteToken}`,
          'x-oneaster-environment': configuration.environment,
          'content-type': 'application/json',
        },
        body,
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 400 && response.status < 500) break;
        continue;
      }
      const parsed = JSON.parse(await readBoundedResponse(response, signal)) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const partial = (parsed as { partialSuccess?: { rejectedSpans?: string | number } })
        .partialSuccess;
      if (!signal.aborted && Number(partial?.rejectedSpans ?? 0) === 0) {
        acknowledgedSpans.push({ traceId, spanId });
        return;
      }
    } catch {
      continue;
    }
  }
  throw new Error('No collector safely confirmed a trace span');
}
async function verifyConfirmedSpans(): Promise<number> {
  if (!acknowledgedSpans.length) return 0;
  let absent = 0;
  for (const item of acknowledgedSpans) {
    let found = false;
    for (const endpoint of configuration.query_endpoints) {
      try {
        const url = new URL(`/v1/traces/${item.traceId}`, endpoint);
        url.searchParams.set('environment', configuration.environment);
        url.searchParams.set('service', configuration.service);
        const now = Date.now();
        url.searchParams.set('from', new Date(now - 3600000).toISOString());
        url.searchParams.set('to', new Date(now + 60000).toISOString());
        const signal = AbortSignal.timeout(configuration.request_timeout_ms);
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${traceReadToken}` },
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          continue;
        }
        const page = JSON.parse(await readBoundedResponse(response, signal)) as {
          items?: { trace_id?: string; span_id?: string; service?: string }[];
        };
        if (
          !signal.aborted &&
          Array.isArray(page.items) &&
          page.items.some(
            (span) =>
              span.trace_id === item.traceId &&
              span.span_id === item.spanId &&
              span.service === configuration.service,
          )
        ) {
          found = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!found) {
      absent += 1;
      missingSpans.add(`${item.traceId}:${item.spanId}`);
    }
  }
  return absent;
}
async function ingest(): Promise<void> {
  const id = randomUUID();
  const payload: Envelope = {
    schema_version: '1',
    environment: configuration.environment,
    service: configuration.service,
    release: configuration.release,
    build_id: configuration.build_id,
    events: [
      {
        id,
        occurred_at: new Date().toISOString(),
        kind: 'event',
        name: configuration.event_name,
        properties: configuration.event_properties,
      },
    ],
  };
  for (const endpoint of configuration.collector_endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), configuration.request_timeout_ms);
    try {
      const result = await sendAttempt(
        fetch,
        new URL('/v1/ingest/server', endpoint).href,
        payload,
        'server',
        writeToken,
        configuration.project_id,
        controller,
        () => controller.abort(),
      );
      if (result.status === 200 && result.acknowledgement) {
        acknowledged.add(id);
        return;
      }
      if (result.status >= 400 && result.status < 500) break;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  throw new Error('No collector safely confirmed an event');
}
async function verifyConfirmed(): Promise<number> {
  const absent: string[] = [];
  for (const id of acknowledged) {
    let found = false;
    for (const endpoint of configuration.query_endpoints) {
      try {
        const url = new URL(`/v1/events/server/${id}`, endpoint);
        url.searchParams.set('environment', configuration.environment);
        url.searchParams.set('service', configuration.service);
        const signal = AbortSignal.timeout(configuration.request_timeout_ms);
        const response = await fetch(url, {
          headers: { authorization: `Bearer ${readToken}` },
          signal,
          redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          continue;
        }
        const reader = response.body?.getReader();
        if (!reader) continue;
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        const abort = () => {
          void reader.cancel().catch(() => undefined);
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        let body: string;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > configuration.response_bytes) throw new Error('HA response too large');
            chunks.push(chunk.value);
          }
          body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        } finally {
          signal.removeEventListener('abort', abort);
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        const event = JSON.parse(body) as {
          id?: string;
          project_id?: string;
          environment?: string;
          service?: string;
          source?: string;
        };
        if (
          !signal.aborted &&
          event.id === id &&
          event.project_id === configuration.project_id &&
          event.environment === configuration.environment &&
          event.service === configuration.service &&
          event.source === 'server'
        ) {
          found = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!found) {
      absent.push(id);
      missing.add(id);
    }
  }
  return absent.length;
}
let failure: string | undefined;
function recordFailure(message: string) {
  failure = failure ? `${failure}; ${message}` : message;
  process.exitCode = 1;
}
try {
  await observe('before');
  for (let index = 0; index < configuration.confirmed_events; index++) await ingest();
  for (let index = 0; index < (configuration.confirmed_spans ?? 0); index++) await ingestSpan();
  faultStarted = true;
  const start = performance.now();
  await run(configuration.fault);
  while (performance.now() - start < configuration.recovery_budget_ms) {
    try {
      await observe(
        'fault',
        Math.max(
          1,
          Math.min(
            configuration.command_timeout_ms,
            configuration.recovery_budget_ms - (performance.now() - start),
          ),
        ),
      );
      await ingest();
      if (configuration.confirmed_spans) await ingestSpan();
      recoveredMs = performance.now() - start;
      break;
    } catch {
      await delay(100);
    }
  }
  if (recoveredMs === null || recoveredMs > configuration.recovery_budget_ms)
    throw new Error('Recovery exceeded the configured budget');
  missingAfterFault = await verifyConfirmed();
  if (missingAfterFault) throw new Error('Acknowledged events missing after fault');
  if (configuration.confirmed_spans) {
    missingSpansAfterFault = await verifyConfirmedSpans();
    if (missingSpansAfterFault) throw new Error('Acknowledged spans missing after fault');
  }
} catch (error) {
  recordFailure(error instanceof Error ? error.message : 'HA verification failed');
} finally {
  if (faultStarted)
    try {
      await run(configuration.recover);
      await observe('recovered');
      missingAfterRecovery = await verifyConfirmed();
      if (missingAfterRecovery) recordFailure('Acknowledged events missing after recovery');
      if (configuration.confirmed_spans) {
        missingSpansAfterRecovery = await verifyConfirmedSpans();
        if (missingSpansAfterRecovery) recordFailure('Acknowledged spans missing after recovery');
      }
    } catch {
      recordFailure('Recovery or post-recovery verification failed; operator action required');
    }
  await mkdir(dirname(output), { recursive: true });
  await writeFile(
    output,
    JSON.stringify(
      {
        fault_domains: configuration.fault_domains,
        confirmed_ids: [...acknowledged],
        missing_confirmed_ids:
          missingAfterFault === null && missingAfterRecovery === null ? null : missing.size,
        missing_ids: [...missing],
        missing_after_fault: missingAfterFault,
        missing_after_recovery: missingAfterRecovery,
        ...(configuration.confirmed_spans
          ? {
              confirmed_span_ids: acknowledgedSpans.map((s) => `${s.traceId}:${s.spanId}`),
              missing_confirmed_spans:
                missingSpansAfterFault === null && missingSpansAfterRecovery === null
                  ? null
                  : missingSpans.size,
              missing_spans_after_fault: missingSpansAfterFault,
              missing_spans_after_recovery: missingSpansAfterRecovery,
            }
          : {}),
        recovered_ms: recoveredMs,
        recovery_budget_ms: configuration.recovery_budget_ms,
        passed: !failure,
        observations,
        production_ha_verified: false,
        fencing_verified: false,
        n_minus_one_capacity_verified: false,
        ...(failure ? { failure } : {}),
        scope:
          'One observed configured fault-domain loss and recovery; physical fault-domain independence, fencing, sustained N-1 capacity, backups and rolling SLO are not verified.',
      },
      null,
      2,
    ) + '\n',
  );
  process.stdout.write(`${failure ?? 'Configured HA scenario passed'}; report: ${output}\n`);
}
