import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTracer, injectTraceContext } from '../../packages/sdk/src/tracing/server.js';
import { createTestConfiguration } from '../support/config.js';
import { emptyTracePolicy, type SpanPage } from '../../packages/protocol/src/traces/types.js';
import type { EventPage } from '../../packages/protocol/src/types.js';

const execFileAsync = promisify(execFile);
const database = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!database) throw new Error('Run this test using bun run test:integration');

describe('Go SDK to Collector PostgreSQL Query API closed loop', () => {
  const fixture = createTestConfiguration();
  const project = fixture.configuration.projects[0]!;
  project.error_policy = {
    properties: {
      step: { type: 'string', nullable: false },
    },
    codes: ['expected_failure'],
    safe_messages: ['Controlled test error'],
  };
  project.service_accounts[0]!.permissions = ['write:server', 'write:traces'];
  project.service_accounts[1]!.permissions = ['read:events', 'read:errors', 'read:traces'];
  project.trace_policy = {
    ...structuredClone(emptyTracePolicy),
    span_names: ['ts.gateway.call', 'POST /go/checkout', 'go.db.query', 'GET /go/panic'],
    scope_names: ['oneaster.manual'],
    scope_versions: ['1'],
    span: {
      'http.request.method': { type: 'string', max_bytes: 16 },
      'http.route': { type: 'string', max_bytes: 64 },
      'http.response.status_code': { type: 'int' },
      'go.stage': { type: 'string', max_bytes: 32 },
    },
    tracestate_rules: {
      vendor: { safe_values: ['ok'], max_value_bytes: 16 },
    },
    safe_messages: ['panic'],
  };
  const config = createConfigManager(fixture.configuration);
  const collectorStore = createPostgresStore({
    connectionString: database,
    profile: 'development',
    role: 'collector',
    instanceId: 'go-sdk-write',
    nodeId: 'local',
  });
  const queryStore = createPostgresStore({
    connectionString: database,
    profile: 'development',
    role: 'query',
    instanceId: 'go-sdk-read',
    nodeId: 'local',
  });
  const collector = createCollector({ store: collectorStore, config });
  const query = createQueryApi({
    store: queryStore,
    config,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
  });
  let collectorUrl: string;
  let queryUrl: string;

  beforeAll(async () => {
    await migrate(database);
    collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });
    queryUrl = await query.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await Promise.all([collector.close(), query.close()]);
    const options = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 3000 };
    await Promise.all([collectorStore.close(options), queryStore.close(options)]);
  });

  it('ingests Go events, sanitized errors with Go frames, and cross-language TS-to-Go OTLP traces', async () => {
    const requestId = `go-loop-${randomUUID()}`;
    const tsTracer = createTracer({
      endpoints: [collectorUrl],
      environment: 'test',
      service: 'api',
      writeToken: fixture.writeToken,
      sampleRate: 1,
      traceStateRules: { vendor: { safe_values: ['ok'], max_value_bytes: 16 } },
    });
    const rootSpan = tsTracer.startSpan({ name: 'ts.gateway.call', kind: 3 });
    const headers = injectTraceContext(
      { ...rootSpan.context, traceState: 'vendor=ok' },
      { traceStateRules: { vendor: { safe_values: ['ok'], max_value_bytes: 16 } } },
    );

    try {
      await execFileAsync(
        'go',
        ['test', '-race', '-count=1', '-v', '-run', 'TestLiveCollectorClosedLoop', '.'],
        {
          cwd: resolve('sdk/go'),
          env: {
            ...process.env,
            TELEMETRY_GO_INTEGRATION_COLLECTOR: collectorUrl,
            TELEMETRY_GO_INTEGRATION_TOKEN: fixture.writeToken,
            TELEMETRY_GO_INTEGRATION_PROJECT_ID: fixture.projectId,
            TELEMETRY_GO_INTEGRATION_TRACEPARENT: headers.traceparent!,
            TELEMETRY_GO_INTEGRATION_TRACESTATE: headers.tracestate ?? '',
            TELEMETRY_GO_INTEGRATION_REQUEST_ID: requestId,
          },
          timeout: 30000,
        },
      ).catch((error: unknown) => {
        const execError = error as { stdout?: string; stderr?: string; message?: string };
        throw new Error(
          `${execError.message ?? 'go test failed'}\n${execError.stdout ?? ''}${execError.stderr ?? ''}`,
        );
      });
      rootSpan.end();
      const tsFlush = await tsTracer.close({ timeoutMs: 5000 });
      expect(tsFlush.confirmedSpans).toBe(1);
    } finally {
      await tsTracer.close({ timeoutMs: 1000 });
    }

    const from = new Date(Date.now() - 60000).toISOString();
    const to = new Date(Date.now() + 60000).toISOString();
    const auth = { authorization: `Bearer ${fixture.readToken}` };

    const eventsRes = await fetch(
      `${queryUrl}/v1/events?environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&request_id=${encodeURIComponent(requestId)}&name=smoke_event`,
      { headers: auth },
    );
    expect(eventsRes.status).toBe(200);
    const eventsBody = (await eventsRes.json()) as EventPage;
    expect(eventsBody.items).toHaveLength(1);
    expect(eventsBody.items[0]).toMatchObject({
      name: 'smoke_event',
      service: 'api',
      source: 'server',
      release: 'go-sdk-v1',
      properties: { action: 'go_checkout' },
      context: {
        request_id: requestId,
        route: '/go/checkout',
        trace_id: rootSpan.context.traceId,
      },
    });
    expect(eventsBody.items[0]!.context?.span_id).toMatch(/^[a-f0-9]{16}$/);

    const errorsRes = await fetch(
      `${queryUrl}/v1/errors?environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&request_id=${encodeURIComponent(requestId)}`,
      { headers: auth },
    );
    expect(errorsRes.status).toBe(200);
    const errorsRaw = await errorsRes.text();
    expect(errorsRaw).not.toContain('PRIVATE_GO_SECRET_MESSAGE');
    expect(errorsRaw).not.toContain('PRIVATE_GO_PANIC_SECRET');
    const errorsBody = JSON.parse(errorsRaw) as EventPage;
    expect(errorsBody.items).toHaveLength(2);
    const checkoutErr = errorsBody.items.find((item) => item.error?.type === 'CheckoutError');
    const panicErr = errorsBody.items.find((item) => item.error?.type === 'PanicError');
    expect(checkoutErr).toMatchObject({
      name: 'runtime.error',
      error: {
        type: 'CheckoutError',
        code: 'expected_failure',
        safe_message: 'Controlled test error',
        handled: true,
      },
    });
    expect(checkoutErr?.error?.frames.length).toBeGreaterThan(0);
    expect(checkoutErr?.fingerprint).toMatch(/^v2:[a-f0-9]{64}$/);
    expect(panicErr).toMatchObject({
      name: 'runtime.error',
      error: {
        type: 'PanicError',
        code: 'expected_failure',
        safe_message: 'Controlled test error',
        handled: false,
      },
    });

    const traceRes = await fetch(
      `${queryUrl}/v1/traces/${rootSpan.context.traceId}?environment=test`,
      { headers: auth },
    );
    expect(traceRes.status).toBe(200);
    const traceRaw = await traceRes.text();
    expect(traceRaw).not.toContain('PRIVATE_SPAN_ATTR');
    const traceBody = JSON.parse(traceRaw) as SpanPage;
    expect(traceBody.items).toHaveLength(4);
    const byName = new Map(traceBody.items.map((item) => [item.name, item]));
    const tsRoot = byName.get('ts.gateway.call');
    const goServer = byName.get('POST /go/checkout');
    const goChild = byName.get('go.db.query');
    const goPanic = byName.get('GET /go/panic');
    expect(tsRoot?.parent_span_id).toBeNull();
    expect(goServer?.parent_span_id).toBe(rootSpan.context.spanId);
    expect(goServer?.trace_state).toBe('vendor=ok');
    expect(goChild?.parent_span_id).toBe(goServer?.span_id);
    expect(goChild?.trace_state).toBe('vendor=ok');
    expect(goChild?.attributes).toContainEqual({
      key: 'go.stage',
      value: { type: 'string', value: 'commit' },
    });
    expect(goPanic?.status).toEqual({ code: 2, message: 'panic' });
  }, 40_000);
});
