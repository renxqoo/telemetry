import { inject } from './inject.js';
import { traceDefaults, emptyTracePolicy } from '../../../protocol/src/traces/types.js';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCollector,
  createConfigManager,
  createAlertWorker,
  createQueryApi,
  type Configuration,
} from '../index.js';
import { createTokenBucket } from '../security.js';
import type {
  CanonicalBatch,
  EventQuery,
  TelemetryStore,
} from '../../../storage-contract/src/index.js';
import { StoreError } from '../../../storage-contract/src/index.js';
import { createServerClient } from '../../../sdk/src/server.js';
import { sampleCases, arb, forAllAsync, samples } from '../../../../tests/support/property.js';
import type { AlertChannelType, AlertRule } from '../../../protocol/src/types.js';
import type { AlertDeliveryRecordInput } from '../../../storage-contract/src/index.js';
type CallableProperties<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R
    : T[K] extends object
      ? CallableProperties<T[K]>
      : T[K];
};
const now = Date.parse('2026-11-01T12:00:00.000Z');
const secret = 'x'.repeat(32);
const token = `reader.${secret}`;
const id = '44bf94dc-17a7-4462-9528-dd16b4978cad';
function configuration(): Configuration {
  return {
    schema_version: '2',
    revision: 1,
    created_at: '2026-11-01T00:00:00.000Z',
    not_before: '2026-11-01T00:00:00.000Z',
    expires_at: '2026-11-02T00:00:00.000Z',
    profile: 'development',
    endpoints: ['http://127.0.0.1:4320'],
    trusted_proxies: [],
    limits: {
      traces: { ...traceDefaults, max_concurrent: 1 },
      trace_queries: { page_bytes: 4194304 },
      max_concurrent: 10,
      request_timeout_ms: 3000,
      body_timeout_ms: 750,
      shutdown_timeout_ms: 15000,
      latency_buckets_ms: [10, 50, 100, 250, 500, 1000, 2000, 3000],
    },
    retention: { trace_days: 30, event_days: 30, receipt_days: 7, audit_days: 90 },
    projects: [
      {
        id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
        environments: ['production'],
        services: ['web', 'worker'],
        events: { model_viewed: { model_id: { type: 'string', nullable: false } } },
        error_policy: {
          properties: { operation: { type: 'string', nullable: false, values: ['generate'] } },
          codes: ['generation_failed'],
          safe_messages: ['Safe failure.'],
        },
        browser_keys: [
          {
            key: 'pub_example',
            environment: 'production',
            service: 'web',
            origins: ['https://example.com'],
          },
        ],
        service_accounts: [
          {
            key_id: 'writer',
            secret_sha256: createHash('sha256').update('w'.repeat(32)).digest('hex'),
            environments: ['production'],
            services: ['web'],
            permissions: ['write:server'],
          },
          {
            key_id: 'reader',
            secret_sha256: createHash('sha256').update(secret).digest('hex'),
            environments: ['production'],
            services: ['web'],
            permissions: ['read:events', 'read:errors'],
          },
        ],
        trace_policy: structuredClone(emptyTracePolicy),
        trace_quota: { spans_per_second: 2000, burst: 4000 },
        quota: { events_per_second: 1, burst: 20 },
        browser_ip_quota: { events_per_second: 60, burst: 120 },
        query_quota: { requests_per_second: 100, burst: 200 },
      },
    ],
  };
}
function storeFixture(): CallableProperties<TelemetryStore> {
  return {
    capabilities: {
      driver: 'test',
      contractVersion: 2,
      durability: 'single_node',
      idempotency: 'strict_receipt',
      readConsistency: 'primary_committed',
      auditedReadBarrier: true,
    },
    traces: {
      appendSpans: vi.fn(async () => {
        throw new Error('unexpected trace write');
      }),
      findSpans: vi.fn(async () => {
        throw new Error('unexpected trace query');
      }),
    },
    writer: {
      appendBatch: vi.fn(async (batch: CanonicalBatch) => ({
        acknowledged: batch.events.map(({ payload }) => ({
          id: payload.id,
          status: 'stored' as const,
          received_at: '2026-11-01T12:00:00.000Z',
          retain_until: '2026-12-01T12:00:00.000Z',
        })),
      })),
    },
    reader: {
      findEvents: vi.fn(async (query: EventQuery) => ({
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'query',
        consistency: 'primary_committed' as const,
        range: { from: query.from, to: query.to },
      })),
      findErrors: vi.fn(async (query: EventQuery) => ({
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'query',
        consistency: 'primary_committed' as const,
        range: { from: query.from, to: query.to },
      })),
      getEvent: vi.fn(async () => ({ status: 'absent' as const })),
    },
    readiness: vi.fn(async () => ({ ready: true })),
    close: vi.fn(async () => {}),
  };
}
function envelope(browser = false) {
  return {
    schema_version: '1',
    ...(browser ? { project_key: 'pub_example' } : {}),
    environment: 'production',
    service: 'web',
    release: '2026.11.01',
    build_id: 'web-build',
    events: [
      {
        id,
        occurred_at: '2026-11-01T12:00:00.000Z',
        kind: 'event',
        name: 'model_viewed',
        properties: { model_id: 'example' },
      },
    ],
  };
}
const apps: ReturnType<typeof createCollector>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
function setup(
  query = false,
  value = configuration(),
  clock = () => now,
  keepAliveTimeoutMs?: number,
) {
  const store = storeFixture();
  const config = createConfigManager(value, { now: clock });
  const app = query
    ? createQueryApi({
        store,
        config,
        cursorKeys: [{ id: 'current', secret: 's'.repeat(32) }],
        now: clock,
        keepAliveTimeoutMs,
      })
    : createCollector({ store, config, now: clock, keepAliveTimeoutMs });
  apps.push(app);
  return { app, store, config };
}
const headers = { authorization: `Bearer ${token}` };
const writeHeaders = { authorization: `Bearer writer.${'w'.repeat(32)}` };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe('versioned configuration', () => {
  it('atomically keeps valid policy when updates are invalid or rolled back', () => {
    const manager = createConfigManager(configuration(), { now: () => now });
    expect(() => manager.update({ ...configuration(), revision: 2, unknown: true })).toThrow();
    expect(manager.current().value.revision).toBe(1);
    manager.update({ ...configuration(), revision: 3 });
    expect(() => manager.update({ ...configuration(), revision: 2 })).toThrow();
    expect(manager.status().active_revision).toBe(3);
    expect(Object.isFrozen(manager.current().value.projects[0])).toBe(true);
  });
  it('rejects future validity, duplicate keys and unregistered account scope', () => {
    expect(() =>
      createConfigManager(
        { ...configuration(), not_before: '2026-11-01T13:00:00.000Z' },
        { now: () => now },
      ),
    ).toThrow();
    const value = configuration();
    value.projects[0]!.service_accounts[0]!.services = ['unregistered'];
    expect(() => createConfigManager(value, { now: () => now })).toThrow();
  });
  it.each(['event', 'error'] as const)(
    'property: %s marker declarations reject impossible rules before the collector drops every record',
    async (kind) => {
      const value = configuration();
      const project = value.projects[0]!;
      const rules =
        kind === 'event' ? project.events.model_viewed! : project.error_policy.properties;
      const active = {
        type: 'string' as const,
        required: true,
        nullable: false,
        values: ['internal', 'test'],
      };
      rules.traffic_type = active;
      project.logs = { diagnostic: { traffic_type: { type: 'number', nullable: false } } };
      for (const policy_mode of ['strict', 'standard'] as const) {
        project.policy_mode = policy_mode;
        const { app, config, store } = setup(false, value);
        value.revision++;
        for (const invalid of [
          { type: 'number' as const, required: true, nullable: false },
          { ...active, values: [] },
          { ...active, values: ['staff'] },
          { ...active, values: ['test', 'staff'] },
          { ...active, nullable: true },
        ]) {
          rules.traffic_type = invalid;
          expect(() => config.update(value)).toThrow();
        }
        rules.traffic_type = active;
        project.redact_keys = ['TRAFFIC_TYPE'];
        expect(() => config.update(value)).toThrow();
        delete project.redact_keys;
        const data = envelope();
        const send = (traffic_type?: string) =>
          inject(app, {
            method: 'POST',
            url: '/v1/ingest/server',
            headers: writeHeaders,
            payload: {
              ...data,
              events: [
                {
                  ...data.events[0],
                  kind,
                  ...(kind === 'error' && {
                    name: 'runtime.error',
                    error: { type: 'Error', mechanism: 'manual', handled: true, frames: [] },
                  }),
                  properties: { traffic_type },
                },
              ],
            },
          });
        expect((await send()).statusCode).toBe(422);
        expect((await send('automated')).statusCode).toBe(422);
        expect((await send('test')).statusCode).toBe(200);
        expect(
          vi.mocked(store.writer.appendBatch).mock.calls[0]![0].events[0]!.payload.properties,
        ).toEqual({ traffic_type: 'test' });
      }
    },
  );
  it('fails closed at expiry while live remains available', async () => {
    let time = now;
    const { app } = setup(false, configuration(), () => time);
    time = Date.parse('2026-11-02T00:00:00.000Z');
    expect((await inject(app, { url: '/ready' })).statusCode).toBe(503);
    expect((await inject(app, { url: '/live' })).statusCode).toBe(200);
    expect((await inject(app, { url: '/metrics' })).body).toContain('telemetry_config_valid 0');
  });
});
describe('collector authentication and ingestion', () => {
  it('acknowledges a server batch with authenticated immutable scope and a cancellable deadline', async () => {
    const { app, store } = setup();
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: envelope(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      project_id: configuration().projects[0]!.id,
      environment: 'production',
      source: 'server',
      service: 'web',
      acknowledged: [{ id, status: 'stored' }],
    });
    const [batch, operation] = vi.mocked(store.writer.appendBatch).mock.calls[0]!;
    expect(batch.scope).toMatchObject({
      source: 'server',
      policyVersion: '1',
      retentionDays: 30,
      receiptDays: 7,
    });
    expect(batch.events[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(operation.signal).toBeInstanceOf(AbortSignal);
    expect(operation.deadlineAtMs).toBe(now + 3000);
  });
  it('returns SDK-compatible UUID request IDs for successful and rejected HTTP ingestion', async () => {
    const { app } = setup();
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const accepted = await fetch(`${endpoint}/v1/ingest/server`, {
      method: 'POST',
      headers: { ...writeHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(envelope()),
    });
    const rejected = await fetch(`${endpoint}/v1/ingest/server`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope()),
    });
    const metadata = [
      { status: accepted.status, request_id: (await accepted.json()).request_id },
      { status: rejected.status, request_id: (await rejected.json()).request_id },
    ];
    expect(metadata.map((response) => response.status)).toEqual([200, 401]);
    for (const response of metadata)
      expect(response.request_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    expect(metadata[0]!.request_id).not.toBe(metadata[1]!.request_id);
  });
  it('lets the real SDK stop after a valid HTTP authorization rejection', async () => {
    const { app, store } = setup();
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const sdk = createServerClient({
      endpoints: [`${endpoint}/v1/ingest/server`],
      writeToken: 'writer.invalid',
      environment: 'production',
      service: 'web',
      release: '1',
      buildId: 'build',
    });
    try {
      const id = sdk.captureError(new Error('private'));
      expect(id).toBeTypeOf('string');
      expect(await sdk.flush({ timeoutMs: 500 })).toMatchObject({
        acknowledgedIds: [],
        pendingIds: [],
        droppedCount: 1,
        timedOut: false,
      });
      expect(sdk.getDiagnostics().dropped.authorization).toBe(1);
      expect(sdk.captureError(new Error('after rejection'))).toBeNull();
      expect(store.writer.appendBatch).not.toHaveBeenCalled();
    } finally {
      await sdk.close({ timeoutMs: 0 });
    }
  });
  it.each([undefined, 'Bearer reader.bad', `Bearer wrong.${secret}`])(
    'rejects invalid server credentials without invoking storage: %s',
    async (authorization) => {
      const { app, store } = setup();
      const response = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: authorization ? { authorization } : {},
        payload: envelope(),
      });
      expect(response.statusCode).toBe(401);
      expect(store.writer.appendBatch).not.toHaveBeenCalled();
      expect(response.body).not.toContain(secret);
    },
  );
  it('does not grant write permission to a read-only account', async () => {
    const value = configuration();
    value.projects[0]!.service_accounts[0]!.permissions = ['read:events'];
    const { app } = setup(false, value);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: writeHeaders,
          payload: envelope(),
        })
      ).statusCode,
    ).toBe(403);
  });
  it.each(['https://evil.example', 'null', undefined])(
    'rejects an unregistered browser Origin: %s',
    async (origin) => {
      const { app } = setup();
      const response = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: origin ? { origin } : {},
        payload: envelope(true),
      });
      expect(response.statusCode).toBe(403);
    },
  );
  it('binds browser identity to Origin and marks the source without trusting a payload source', async () => {
    const { app, store } = setup();
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: { origin: 'https://example.com' },
      payload: envelope(true),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('https://example.com');
    expect(vi.mocked(store.writer.appendBatch).mock.calls[0]![0].scope.source).toBe('browser');
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: { origin: 'https://example.com' },
          payload: { ...envelope(true), source: 'server' },
        })
      ).statusCode,
    ).toBe(400);
  });
  it.each([
    'Googlebot/2.1',
    'Mozilla/5.0 HEADLESSCHROME/145.2',
    'Chrome-Lighthouse',
    'GPTBot/1.0',
    'Mozilla/5.0 (compatible; Claude-SearchBot/1.0)',
    'ChatGPT-User/1.0',
  ])(
    'property: browser automation from HTTP or event metadata excludes anonymous fingerprints without changing the receipt digest (%s)',
    async (agent) => {
      const { app, store } = setup();
      const normal = 'Mozilla/5.0 (Android; CUBOT KingKong) Chrome/130 Mobile';
      const context = { device_type: 'mobile', browser_fingerprint: 'a'.repeat(64) };
      const browser = envelope(true);
      const send = async (ua: string, eventAgent?: string) => {
        const response = await inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: { origin: 'https://example.com', 'user-agent': ua },
          payload: {
            ...browser,
            events: [{ ...browser.events[0], context: { ...context, user_agent: eventAgent } }],
          },
        });
        expect(response.statusCode).toBe(200);
        return vi.mocked(store.writer.appendBatch).mock.calls.at(-1)![0].events[0]!;
      };
      const control = await send(normal);
      expect(control.payload.context).toMatchObject(context);
      const viaHeader = await send(agent);
      expect(viaHeader.digest).toBe(control.digest);
      expect(viaHeader.payload.context).not.toHaveProperty('user_agent');
      for (const item of [viaHeader, await send(normal, agent)]) {
        expect(item.payload.context?.device_type).toBe('bot');
        expect(item.payload.context).not.toHaveProperty('browser_fingerprint');
      }
      const server = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: { ...writeHeaders, 'user-agent': agent },
        payload: envelope(),
      });
      expect(server.statusCode).toBe(200);
      expect(
        vi.mocked(store.writer.appendBatch).mock.calls.at(-1)![0].events[0]!.payload.context
          ?.device_type,
      ).toBeUndefined();
    },
  );
  it('rejects browser ambient credentials and provides bounded preflight', async () => {
    const { app } = setup();
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: { origin: 'https://example.com', cookie: 'session=private' },
          payload: envelope(true),
        })
      ).statusCode,
    ).toBe(403);
    const preflight = await inject(app, {
      method: 'OPTIONS',
      url: '/v1/ingest/browser',
      headers: { origin: 'https://example.com' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();
  });
  it.each(['strict', 'standard'] as const)(
    'property: %s ingestion preserves valid traffic markers on events, errors and visual signals',
    async (policy_mode) => {
      const value = configuration();
      const project = value.projects[0]!;
      project.policy_mode = policy_mode;
      project.events.buy = {
        rule_id: { type: 'string', nullable: false },
        rule_version: { type: 'number', nullable: false },
      };
      project.visual_rules = {
        active_version: 1,
        versions: [
          { version: 1, rules: [{ id: 'buy', kind: 'click', selector: '#buy', to: 'buy' }] },
        ],
      };
      const { app, store } = setup(false, value);
      const data = envelope(true);
      const base = data.events[0]!;
      const send = (traffic_type: unknown) =>
        inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: { origin: 'https://example.com' },
          payload: {
            ...data,
            events: [
              { ...base, properties: { model_id: 'example', traffic_type } },
              {
                ...base,
                id: crypto.randomUUID(),
                kind: 'error',
                name: 'runtime.error',
                properties: { operation: 'generate', traffic_type },
                error: { type: 'Error', mechanism: 'manual', handled: true, frames: [] },
              },
              {
                ...base,
                id: crypto.randomUUID(),
                name: 'visual_signal',
                properties: { rule_id: 'buy', rule_version: 1, traffic_type },
              },
              {
                ...base,
                id: crypto.randomUUID(),
                name: 'visual_signal',
                properties: {
                  rule_id: 'buy',
                  rule_version: 1,
                  status: 'selector_missing',
                  traffic_type,
                },
              },
            ],
          },
        });
      for (const marker of ['test', 'internal', 'automated']) {
        expect((await send(marker)).statusCode).toBe(200);
        const [batch] = vi.mocked(store.writer.appendBatch).mock.calls.at(-1)!;
        expect(
          batch.events.map(({ payload }) => [payload.name, payload.properties.traffic_type]),
        ).toEqual([
          ['model_viewed', marker],
          ['runtime.error', marker],
          ['buy', marker],
          ['visual_signal', marker],
        ]);
      }
      const invalid = await send('staff');
      expect(invalid.statusCode).toBe(422);
      expect(invalid.json().error.items.map((item: { index: number }) => item.index)).toEqual([
        0, 1, 2, 3,
      ]);
    },
  );
  it.each(['strict', 'standard'] as const)(
    'property: %s rejects invalid traffic defaults before they can break ordinary event ingestion',
    async (policy_mode) => {
      const value = configuration();
      const project = value.projects[0]!;
      project.policy_mode = policy_mode;
      project.event_governance = { common_properties: { traffic_type: 'internal' } };
      const { app, store, config } = setup(false, value);
      value.revision++;
      for (const traffic_type of [null, 'staff', '', false, 1]) {
        project.event_governance.common_properties = { traffic_type };
        expect(() => config.update(value)).toThrow();
      }
      project.event_governance.common_properties = { traffic_type: 'test' };
      project.events.model_viewed!.traffic_type = {
        type: 'string',
        nullable: false,
        values: ['internal', 'automated'],
      };
      expect(() => config.update(value)).toThrow();
      const data = envelope();
      const event = data.events[0]!;
      const response = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: writeHeaders,
        payload: {
          ...data,
          events: [
            event,
            { ...event, id: crypto.randomUUID(), properties: { traffic_type: 'automated' } },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      expect(
        vi
          .mocked(store.writer.appendBatch)
          .mock.calls[0]![0].events.map(({ payload }) => payload.properties),
      ).toEqual([{ model_id: 'example', traffic_type: 'internal' }, { traffic_type: 'automated' }]);
    },
  );
  it.each(['enum', 'redacted'])(
    'rejects a marker conflicting with a stricter project policy (%s)',
    async (restriction) => {
      const value = configuration();
      if (restriction === 'redacted') {
        value.projects[0]!.policy_mode = 'standard';
        value.projects[0]!.redact_keys = ['TRAFFIC_TYPE'];
      } else
        value.projects[0]!.events.model_viewed!.traffic_type = {
          type: 'string',
          nullable: false,
          values: ['test'],
        };
      const { app, store } = setup(false, value);
      const data = envelope();
      const response = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: writeHeaders,
        payload: {
          ...data,
          events: [{ ...data.events[0]!, properties: { traffic_type: 'internal' } }],
        },
      });
      expect(response.statusCode).toBe(422);
      expect(store.writer.appendBatch).not.toHaveBeenCalled();
    },
  );
  it('rejects unregistered event properties with input index only', async () => {
    const { app, store } = setup();
    const data = envelope();
    data.events[0]!.properties = { secret: 'private' } as never;
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: data,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.items).toEqual([
      { index: 0, id, reason: 'unregistered_event_or_property' },
    ]);
    expect(response.body).not.toContain('private');
    expect(store.writer.appendBatch).not.toHaveBeenCalled();
  });
  it('rejects prototype property event names that were never registered', async () => {
    const { app, store } = setup();
    const data = envelope();
    data.events[0]!.name = 'constructor';
    data.events[0]!.properties = {} as never;
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: data,
    });
    expect(response.statusCode).toBe(422);
    expect(store.writer.appendBatch).not.toHaveBeenCalled();
  });
  it('applies safe error projection while preserving digest across policy revisions', async () => {
    const { app, store, config } = setup();
    const data = {
      ...envelope(),
      events: [
        {
          id,
          occurred_at: '2026-11-01T12:00:00.000Z',
          kind: 'error',
          name: 'runtime.error',
          properties: { operation: 'generate' },
          error: {
            type: 'Error',
            mechanism: 'manual',
            handled: true,
            safe_message: 'private message',
            frames: [{ file: '/app.js?secret=private#fragment', line: 1, column: 0 }],
          },
        },
      ],
    };
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: writeHeaders,
          payload: data,
        })
      ).statusCode,
    ).toBe(200);
    const value = configuration();
    value.revision = 2;
    value.projects[0]!.error_policy.safe_messages = ['private message'];
    config.update(value);
    await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: data,
    });
    const first = vi.mocked(store.writer.appendBatch).mock.calls[0]![0].events[0]!;
    const second = vi.mocked(store.writer.appendBatch).mock.calls[1]![0].events[0]!;
    expect(first.payload.error!.safe_message).toBeUndefined();
    expect(first.payload.error!.frames[0]!.file).toBe('/app.js');
    expect(second.payload.error!.safe_message).toBe('private message');
    expect(first.digest).toBe(second.digest);
    expect(first.fingerprint).toMatch(/^v2:[a-f0-9]{64}$/);
  });
  it('does not persist dangerous frame URLs while digest still identifies the original wire payload', async () => {
    const { app, store } = setup();
    const event = {
      id,
      occurred_at: '2026-11-01T12:00:00.000Z',
      kind: 'error',
      name: 'runtime.error',
      properties: {},
      error: {
        type: 'Error',
        mechanism: 'manual',
        handled: true,
        frames: [
          { file: 'data:text/javascript,PRIVATE_INLINE_SOURCE', line: 1, column: 0 },
          { file: 'blob:https://user:PRIVATE_PASSWORD@example.com/source', line: 2, column: 0 },
          { file: 'https://user:PRIVATE_PASSWORD@example.com/app.js', line: 3, column: 0 },
          { file: 'javascript:PRIVATE_INLINE_SOURCE', line: 4, column: 0 },
          { file: 'https://example.com/app.js?private=value#fragment', line: 5, column: 3 },
          { file: '/srv/server.js', line: 6, column: 0 },
        ],
      },
    };
    const send = (value: unknown) =>
      inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: writeHeaders,
        payload: { ...envelope(), events: [value] },
      });
    expect((await send(event)).statusCode).toBe(200);
    const modified = structuredClone(event);
    modified.error.frames[0]!.file = 'data:text/javascript,OTHER_PRIVATE_SOURCE';
    expect((await send(modified)).statusCode).toBe(200);
    expect((await send(event)).statusCode).toBe(200);
    const batches = vi
      .mocked(store.writer.appendBatch)
      .mock.calls.map(([batch]) => batch.events[0]!);
    expect(batches[0]!.payload.error!.frames).toEqual([
      { file: '/app.js', line: 5, column: 3 },
      { file: '/srv/server.js', line: 6, column: 0 },
    ]);
    expect(batches[1]!.payload).toEqual(batches[0]!.payload);
    expect(batches[1]!.digest).not.toBe(batches[0]!.digest);
    expect(batches[2]!.digest).toBe(batches[0]!.digest);
  });
  it('uses 429 for project rate limits and reports the per-instance scope', async () => {
    const { app } = setup();
    for (let index = 0; index < 20; index += 1)
      expect(
        (
          await inject(app, {
            method: 'POST',
            url: '/v1/ingest/server',
            headers: writeHeaders,
            payload: envelope(),
          })
        ).statusCode,
      ).toBe(200);
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: envelope(),
    });
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.json().error.message).toContain('Per-instance');
  });
  it('preserves explicit commit uncertainty without leaking storage error content', async () => {
    const { app, store } = setup();
    vi.mocked(store.writer.appendBatch).mockRejectedValue(
      new StoreError('confirmation_unknown', 'unknown'),
    );
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: envelope(),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({
      code: 'confirmation_unknown',
      outcome: 'unknown',
      retryable: true,
    });
  });
  it('accepts bounded gzip ingest payloads and rejects corrupt, unsupported, or oversized bodies without storage calls', async () => {
    const { app, store } = setup();
    const validGzip = gzipSync(Buffer.from(JSON.stringify(envelope())));
    const accepted = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: {
        ...writeHeaders,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: validGzip,
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().acknowledged).toHaveLength(1);
    expect(store.writer.appendBatch).toHaveBeenCalledTimes(1);

    const mutateProfile = vi.fn(async () => ({
      project_id: configuration().projects[0]!.id,
      environment: 'production',
      user_id: 'user-gzip-1',
      properties: { plan: 'pro' },
      linked_device_ids: ['dev-gzip-1'],
      first_seen_at: '2026-11-01T12:00:00.000Z',
      last_seen_at: '2026-11-01T12:00:00.000Z',
      updated_at: '2026-11-01T12:00:00.000Z',
    }));
    store.profiles = {
      mutate: mutateProfile,
      get: vi.fn(async () => null),
      timeline: vi.fn(async () => {
        throw new Error('unexpected timeline query');
      }),
    };
    const profilePayload = {
      schema_version: '1',
      environment: 'production',
      service: 'web',
      user_id: 'user-gzip-1',
      device_id: 'dev-gzip-1',
      set: { plan: 'pro' },
    };
    const profileAccepted = await inject(app, {
      method: 'POST',
      url: '/v1/profiles/server',
      headers: {
        ...writeHeaders,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: gzipSync(Buffer.from(JSON.stringify(profilePayload))),
    });
    expect(profileAccepted.statusCode).toBe(200);
    expect(mutateProfile).toHaveBeenCalledTimes(1);

    const browserAccepted = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://example.com',
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: gzipSync(Buffer.from(JSON.stringify(envelope(true)))),
    });
    expect(browserAccepted.statusCode).toBe(200);
    expect(browserAccepted.json().acknowledged).toHaveLength(1);
    expect(store.writer.appendBatch).toHaveBeenCalledTimes(2);

    const preflight = await inject(app, {
      method: 'OPTIONS',
      url: '/v1/ingest/browser',
      headers: { origin: 'https://example.com' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toBe(
      'Content-Type, Content-Encoding',
    );

    vi.mocked(store.writer.appendBatch).mockClear();
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: { ...writeHeaders, 'content-encoding': 'gzip' },
          payload: envelope(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: { ...writeHeaders, 'content-encoding': 'br' },
          payload: envelope(),
        })
      ).statusCode,
    ).toBe(415);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: {
            ...writeHeaders,
            'content-type': 'application/json',
            'content-encoding': 'gzip, gzip',
          },
          payload: validGzip,
        })
      ).statusCode,
    ).toBe(415);
    const gzipBomb = gzipSync(
      Buffer.from(JSON.stringify({ ...envelope(), extra: 'x'.repeat(40000) })),
    );
    expect(gzipBomb.byteLength).toBeLessThan(32 * 1024);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: {
            ...writeHeaders,
            'content-type': 'application/json',
            'content-encoding': 'gzip',
          },
          payload: gzipBomb,
        })
      ).statusCode,
    ).toBe(413);
    expect(
      (
        await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: writeHeaders,
          payload: { ...envelope(), extra: 'x'.repeat(40000) },
        })
      ).statusCode,
    ).toBe(413);
    expect(store.writer.appendBatch).not.toHaveBeenCalled();
  });

  it('property: event and profile ingestion enforce the same exact JSON byte cap for identity and gzip', async () => {
    await forAllAsync(
      arb.record({
        endpoint: arb.constantFrom('/v1/ingest/server', '/v1/profiles/server'),
        offset: arb.constantFrom(-1, 0, 1, 25),
        encoding: arb.constantFrom('identity', 'gzip', 'GZIP'),
      }),
      async ({ endpoint, offset, encoding }) => {
        const { app, store } = setup();
        const userId = 'budget-subject';
        const mutate = vi.fn(async () => ({
          project_id: configuration().projects[0]!.id,
          environment: 'production',
          user_id: userId,
          properties: {},
          linked_device_ids: [],
          first_seen_at: new Date(now).toISOString(),
          last_seen_at: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString(),
        }));
        store.profiles = {
          mutate,
          get: vi.fn(async () => null),
          timeline: vi.fn(async () => {
            throw new Error('unexpected timeline query');
          }),
        };
        const payload = endpoint.includes('profiles')
          ? {
              schema_version: '1',
              environment: 'production',
              service: 'web',
              user_id: userId,
              set: { plan: 'plus' },
            }
          : envelope();
        const json = JSON.stringify(payload);
        const raw = Buffer.from(json + ' '.repeat(32768 + offset - Buffer.byteLength(json)));
        const response = await inject(app, {
          method: 'POST',
          url: endpoint,
          headers: {
            ...writeHeaders,
            'content-type': 'application/json',
            'content-encoding': encoding,
          },
          payload: encoding === 'identity' ? raw : gzipSync(raw),
        });
        expect(response.statusCode).toBe(offset <= 0 ? 200 : 413);
        expect(
          mutate.mock.calls.length + vi.mocked(store.writer.appendBatch).mock.calls.length,
        ).toBe(offset <= 0 ? 1 : 0);
      },
      { seed: 987, runs: 28 },
    );
  });
  it('releases admission capacity after a client disconnects during an incomplete request body', async () => {
    const value = configuration();
    value.limits.max_concurrent = 1;
    value.limits.traces.max_concurrent = 1;
    value.limits.body_timeout_ms = 50;
    value.limits.request_timeout_ms = 100;
    const { app, store } = setup(false, value);
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint).port) });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(
        `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${writeHeaders.authorization}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
      );
      await vi.waitFor(async () => {
        const metrics = await fetch(`${endpoint}/metrics`);
        expect(await metrics.text()).toContain('telemetry_active_requests 1');
      });
      socket.destroy();
      await vi.waitFor(
        async () => {
          const metrics = await fetch(`${endpoint}/metrics`);
          expect(await metrics.text()).toContain('telemetry_active_requests 0');
        },
        { timeout: 500, interval: 10 },
      );
      expect((await fetch(`${endpoint}/ready`)).status).toBe(200);
      expect(store.writer.appendBatch).not.toHaveBeenCalled();
    } finally {
      socket.destroy();
    }
  });
  it('keeps a disconnected write in the admission budget until the store operation exits', async () => {
    const value = configuration();
    value.limits.max_concurrent = 1;
    value.limits.traces.max_concurrent = 1;
    const { app, store } = setup(false, value);
    let release: (() => void) | undefined;
    vi.mocked(store.writer.appendBatch).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ acknowledged: [] });
        }),
    );
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint).port) });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      const body = JSON.stringify(envelope());
      socket.write(
        `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${writeHeaders.authorization}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      await vi.waitFor(() => expect(store.writer.appendBatch).toHaveBeenCalledTimes(1));
      socket.destroy();
      await vi.waitFor(() => {
        expect(vi.mocked(store.writer.appendBatch).mock.calls[0]![1].signal.aborted).toBe(true);
      });
      expect((await fetch(`${endpoint}/ready`)).status).toBe(503);
      release!();
      await vi.waitFor(async () => {
        const metrics = await fetch(`${endpoint}/metrics`);
        expect(await metrics.text()).toContain('telemetry_active_requests 0');
      });
      expect((await fetch(`${endpoint}/ready`)).status).toBe(200);
    } finally {
      release?.();
      socket.destroy();
    }
  });
  it('keeps an unfinished timed-out write in the concurrency budget', async () => {
    const value = configuration();
    value.limits.max_concurrent = 1;
    value.limits.traces.max_concurrent = 1;
    value.limits.body_timeout_ms = 10;
    value.limits.request_timeout_ms = 20;
    const { app, store } = setup(false, value);
    let release!: () => void;
    vi.mocked(store.writer.appendBatch).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ acknowledged: [] });
        }),
    );
    const response = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: envelope(),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.outcome).toBe('unknown');
    expect(vi.mocked(store.writer.appendBatch).mock.calls[0]![1].signal.aborted).toBe(true);
    expect((await inject(app, { url: '/ready' })).json().error.code).toBe('overloaded');
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect((await inject(app, { url: '/ready' })).statusCode).toBe(200);
  });
});
describe('scoped project reports', () => {
  const url =
    '/v1/analytics/project-report?environment=production&from=2026-10-31T00:00:00.000Z&to=2026-11-01T00:00:00.000Z';
  function reportApp(
    service = 'web',
    clock = () => now,
    trafficKey?: (event: unknown) => string | null,
    evidence?: { names: string[]; field: string }[],
  ) {
    const store = storeFixture();
    const generate = vi.fn((rows: unknown[], range: { asOf: number }) => ({
      title: 'Totals',
      summary: [['Count', rows.length]],
      notices: [],
      sections: [{ title: 'Time', columns: ['Cutoff'], rows: [[range.asOf]] }],
    }));
    const config = createConfigManager(configuration(), { now: () => now });
    const app = createQueryApi({
      store,
      config,
      now: clock,
      cursorKeys: [{ id: 'current', secret: 's'.repeat(32) }],
      projectReports: [
        {
          project_id: configuration().projects[0]!.id,
          environment: 'production',
          sources: [{ service, source: evidence ? 'server' : 'browser' }],
          trafficKey,
          evidence,
          generate,
        },
      ],
    });
    apps.push(app);
    return { app, generate, store };
  }
  it.each([4999, 5000])(
    'property: report evidence for %i requests fits the input budget across pages',
    async (count) => {
      const { app, store } = reportApp('web', undefined, undefined, [
        { names: ['start', 'end'], field: 'key' },
      ]);
      vi.mocked(store.reader.findEvents).mockImplementation(async (query) => {
        const offset = Number(query.after?.id ?? 0);
        const next = Math.min(offset + query.limit, 2 * count);
        const rows = query.reportHistory
          ? []
          : Array.from({ length: next - offset }, (_, index) => {
              const n = offset + index;
              return {
                service: 'web',
                source: 'server',
                kind: 'event',
                id: String(n),
                name: n % 2 ? 'start' : 'end',
                properties: { key: String(Math.floor(n / 2)) },
                received_at: query.from,
                occurred_at: query.from,
              };
            });
        return {
          itemsJson: JSON.stringify(rows),
          range: { from: query.from, to: query.to },
          queryId: 'q',
          consistency: 'primary_committed',
          nextCursor:
            !query.reportHistory && next < 2 * count
              ? { received_at: query.from, service: 'web', source: 'server', id: String(next) }
              : null,
        };
      });
      expect((await inject(app, { url, headers })).json()).toMatchObject({
        report: { summary: [['Count', 2 * count]] },
      });
    },
  );
  it.each([0, 1])(
    'property: %i rows without business keys do not require historical traffic to be available',
    async (n) => {
      const { app, store } = reportApp('web', undefined, () => null);
      vi.mocked(store.reader.findEvents).mockImplementation(async (query) => {
        if (query.reportHistory) throw Error('History unavailable');
        return {
          itemsJson: JSON.stringify(
            Array.from({ length: n }, () => ({
              id: 'view',
              source: 'browser',
              kind: 'event',
              occurred_at: query.from,
              received_at: query.from,
            })),
          ),
          queryId: 'q',
          consistency: 'primary_committed',
          range: { from: query.from, to: query.to },
          nextCursor: null,
        };
      });
      expect((await inject(app, { url, headers })).json()).toMatchObject({
        report: { summary: [['Count', n]] },
      });
    },
  );
  it.each(sampleCases(2817, 4, arb.int(1, 12), 1, 12))(
    'project reports count only included traffic across %i distinct marked events',
    async (n) => {
      const { app, store } = reportApp();
      vi.mocked(store.reader.findEvents).mockImplementation(async (query) => ({
        itemsJson: JSON.stringify(
          [
            ...Array.from({ length: n }, (_, i) => ({
              source: 'browser',
              kind: 'event',
              name: 'visit',
              id: String(i),
              context: { device_type: 'bot' },
              properties: i % 2 === 0 ? { traffic_type: 'test' } : {},
            })),
            { source: 'browser', kind: 'event', properties: { traffic_type: 'test' } },
            { source: 'browser', kind: 'event', properties: { traffic_type: 'internal' } },
            { source: 'browser', kind: 'event', properties: { channel: 'internal' } },
            { source: 'browser', kind: 'event', context: { device_type: 'unknown' } },
          ].map((row) => ({ ...row, occurred_at: query.from, received_at: query.from })),
        ),
        queryId: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
        nextCursor: null,
      }));
      const response = await inject(app, { url, headers });
      expect(response.json()).toMatchObject({
        excluded: { automated: n, test: 1, internal: 1 },
        report: { summary: [['Count', 2]] },
      });
    },
  );
  it.each(['automated', 'internal', 'test'] as const)(
    'property: %s evidence excludes the same business fact across report pages in either order',
    async (marker) => {
      for (const first of [true, false]) {
        const { app, store } = reportApp('web', undefined, (row) => (row as { key: string }).key);
        vi.mocked(store.reader.findEvents).mockImplementation(async (query) => {
          const marked = !query.after === first;
          return {
            itemsJson: JSON.stringify(
              [
                {
                  id: marked ? 'start' : 'end',
                  key: 'order',
                  source: 'browser',
                  kind: 'event',
                  properties: marker !== 'internal' && marked ? { traffic_type: marker } : {},
                },
                {
                  id: query.after ? 'a' : 'b',
                  key: query.after ? 'a' : 'b',
                  source: 'browser',
                  kind: 'event',
                },
                ...(marked ? [{ id: 'end', source: 'browser', kind: 'event', key: null }] : []),
              ].map((row) => ({ ...row, occurred_at: query.from, received_at: query.from })),
            ),
            accountExclusions:
              marker === 'internal' && marked ? [{ index: 0, reason: marker }] : [],
            queryId: 'q',
            consistency: 'primary_committed',
            range: { from: query.from, to: query.to },
            nextCursor: query.after
              ? null
              : {
                  received_at: '2026-10-31T12:30:00.000Z',
                  service: 'web',
                  source: 'browser' as const,
                  id,
                },
          };
        });
        const response = await inject(app, { url, headers });
        expect(response.json()).toMatchObject({
          excluded: { [marker]: 3 },
          report: { summary: [['Count', 2]] },
        });
      }
    },
  );
  it('binds to the authenticated project, pages only authorized events and returns aggregates', async () => {
    const { app, store } = reportApp();
    const read = vi.mocked(store.reader.findEvents);
    const nextCursor = {
      received_at: '2026-10-31T12:30:00.000Z',
      service: 'web',
      source: 'browser' as const,
      id,
    };
    read.mockImplementation(async (query) => ({
      itemsJson: JSON.stringify([
        { name: 'private', received_at: query.from, occurred_at: query.from },
      ]),
      queryId: 'q',
      consistency: 'primary_committed',
      range: { from: query.from, to: query.to },
      nextCursor: query.after ? null : nextCursor,
    }));
    const response = await inject(app, { url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      report: { summary: [['Count', 2]], sections: [{ rows: [[now]] }] },
    });
    expect(JSON.stringify(response.json())).not.toContain('private');
    expect(read.mock.calls[1]?.[0]).toMatchObject({
      service: 'web',
      source: 'browser',
      after: nextCursor,
    });
    expect(read.mock.calls[0]?.[1].allowedKinds).toEqual(['event']);
  });
  it.each(['empty', 'repeated'])(
    'property: %s report cursors cannot publish a partial aggregate',
    async (failure) => {
      const { app, store, generate } = reportApp();
      vi.mocked(store.reader.findEvents).mockImplementation(async (query) => ({
        itemsJson:
          failure === 'empty'
            ? '[]'
            : JSON.stringify([{ id: 'saved', received_at: query.from, occurred_at: query.from }]),
        nextCursor: {
          received_at: '2026-10-31T12:30:00.000Z',
          service: 'web',
          source: 'browser' as const,
          id,
        },
        queryId: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
      }));
      const response = await inject(app, { url, headers });
      expect(response.statusCode).toBe(503);
      expect(response.json()).not.toHaveProperty('report');
      expect(generate).not.toHaveBeenCalled();
    },
  );
  it('property: all readers observe the same effective time bounds and late cutoff', async () => {
    const day = 86400000;
    const { app } = reportApp();
    for (const lag of [-3600000, -1, 0, 1, 7 * day - 1, 7 * day, 7 * day + 1, 31 * day]) {
      const end = now - lag;
      const from = new Date(end - 7 * day).toISOString();
      const to = new Date(end).toISOString();
      const query =
        '/v1/analytics/project-report?' +
        new URLSearchParams({ environment: 'production', from, to });
      const result = await inject(app, { url: query, headers });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        from,
        to: lag < 0 ? new Date(now).toISOString() : to,
        as_of: lag > 7 * day ? new Date(end + 7 * day).toISOString() : new Date(now).toISOString(),
      });
      const cutoff = await inject(app, { url: query + '&as_of=' + to, headers });
      if (lag < 0) expect(cutoff.statusCode).toBe(400);
      else expect(cutoff.json()).toMatchObject({ from, to, as_of: to });
    }
  });
  it('does not load events if service, permission or time boundaries fail', async () => {
    const { app, store } = reportApp('worker');
    expect((await inject(app, { url, headers })).statusCode).toBe(403);
    expect((await inject(app, { url, headers: writeHeaders })).statusCode).toBe(403);
    expect(store.reader.findEvents).not.toHaveBeenCalled();
    const allowed = reportApp();
    expect(
      (await inject(allowed.app, { url: url + '&as_of=2026-10-30T12:00:00.000Z', headers }))
        .statusCode,
    ).toBe(400);
    expect(allowed.store.reader.findEvents).not.toHaveBeenCalled();
  });
  it('property: invalid report windows are rejected even when the project has no report', async () => {
    const day = 86400000;
    const end = now - 10 * day;
    const iso = (ms: number) => new Date(ms).toISOString();
    const validRange = '&from=' + iso(end - day) + '&to=' + iso(end);
    const invalid = sampleCases(2731, 8, arb.int(1, day), 1, day).flatMap((excess) => [
      '&from=' + iso(end - 31 * day - excess) + '&to=' + iso(end),
      validRange + '&as_of=' + iso(end + 7 * day + excess),
      validRange + '&as_of=' + iso(end - excess),
    ]);
    for (const { app, store } of [setup(true), reportApp()]) {
      for (const interval of [
        ...invalid,
        '',
        '&from=invalid&to=invalid',
        '&from=2026-10-31T00:00:00.000Z&to=2026-10-31T00:00:00.000Z',
        '&from=2026-09-01T00:00:00.000Z&to=2026-11-01T00:00:00.000Z',
      ]) {
        const response = await inject(app, { url: url.split('&from=')[0] + interval, headers });
        expect(response.statusCode).toBe(400);
      }
      expect(store.reader.findEvents).not.toHaveBeenCalled();
    }
  });
  it('property: a fast browser clock cannot advance a live report or fabricate a future snapshot', async () => {
    const { app, generate, store } = reportApp();
    const unbound = setup(true).app;
    const skews = sampleCases(2732, 10, arb.int(1, 86400000), 1, 16000, 60000, 3600000);
    for (const skew of skews) {
      const end = new Date(now + skew).toISOString();
      const live = url.split('&to=')[0] + '&to=' + end;
      expect((await inject(unbound, { url: live, headers })).json()).toEqual({ report: null });
      const response = await inject(app, { url: live, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json().as_of).toBe(new Date(now).toISOString());
      expect(generate.mock.calls.at(-1)?.[1]).toMatchObject({ to: now, asOf: now });
      expect(vi.mocked(store.reader.findEvents).mock.calls.at(-1)?.[0].to).toBe(
        new Date(now).toISOString(),
      );
      for (const invalid of [
        live + '&as_of=' + end,
        live.replace('2026-10-31T00:00:00.000Z', new Date(now).toISOString()),
        live.replace('2026-10-31T00:00:00.000Z', new Date(now - 31 * 86400000).toISOString()),
      ]) {
        expect((await inject(app, { url: invalid, headers })).statusCode).toBe(400);
      }
    }
    expect(store.reader.findEvents).toHaveBeenCalledTimes(skews.length);
  });
  it('property: synchronous aggregation may only publish before the request deadline', async () => {
    let time = now;
    const { app, generate } = reportApp('web', () => time);
    const budget = configuration().limits.request_timeout_ms;
    const durations = sampleCases(
      2733,
      12,
      arb.int(0, 2 * budget),
      budget - 1,
      budget,
      budget + 1,
      86400000,
    );
    for (const elapsed of durations) {
      time = now;
      generate.mockImplementationOnce(() => {
        time += elapsed;
        return {
          title: 'Measured',
          summary: [['Count', 1]],
          notices: [],
          sections: [{ title: 'Time', columns: ['Cutoff'], rows: [[1]] }],
        };
      });
      const response = await inject(app, { url, headers });
      if (elapsed < budget) {
        expect(response.statusCode).toBe(200);
        expect(response.json().report.title).toBe('Measured');
      } else {
        expect(response.statusCode).toBe(503);
        expect(response.json()).not.toHaveProperty('report');
      }
    }
  });
  it('property: every permissible receipt instant belongs to exactly one bounded slice per source', async () => {
    const { app, store } = reportApp();
    const read = vi.mocked(store.reader.findEvents);
    const day = 86400000;
    await forAllAsync(
      (rng) => ({ duration: rng.int(1, 31 * day), delay: rng.int(0, 7 * day) }),
      async ({ duration, delay }) => {
        read.mockClear();
        const end = now - delay,
          start = end - duration;
        const range = new URLSearchParams({
          environment: 'production',
          from: new Date(start).toISOString(),
          to: new Date(end).toISOString(),
        });
        const result = await inject(app, {
          url: '/v1/analytics/project-report?' + range.toString(),
          headers,
        });
        expect(result.statusCode).toBe(200);
        let boundary = start;
        for (const [q, access] of read.mock.calls) {
          expect(Date.parse(q.from)).toBe(boundary);
          boundary = Date.parse(q.to);
          expect(boundary).toBeGreaterThan(Date.parse(q.from));
          expect(boundary - Date.parse(q.from)).toBeLessThanOrEqual(7 * day);
          expect(q).toMatchObject({ source: 'browser', service: 'web' });
          expect(access.allowedKinds).toEqual(['event']);
        }
        expect(boundary).toBe(now);
      },
      { runs: 36 },
    );
  });
  it('returns a distinct unconfigured state', async () => {
    const { app, store } = setup(true);
    expect((await inject(app, { url, headers })).json()).toEqual({ report: null });
    expect(store.reader.findEvents).not.toHaveBeenCalled();
  });
});

describe('audited queries and signed cursors', () => {
  it('passes every fixed event filter and the current service/category scope', async () => {
    const { app, store } = setup(true);
    const response = await inject(app, {
      url: '/v1/events?environment=production&from=2026-11-01T00:00:00.000Z&to=2026-11-01T12:00:00.000Z&source=server&name=model_viewed&service=web&release=v1&request_id=req&trace_id=trace&user_id=user&limit=7',
      headers,
    });
    expect(response.statusCode).toBe(200);
    const [query, access] = vi.mocked(store.reader.findEvents).mock.calls[0]!;
    expect(query).toMatchObject({
      limit: 7,
      source: 'server',
      name: 'model_viewed',
      service: 'web',
      release: 'v1',
      request_id: 'req',
      trace_id: 'trace',
      user_id: 'user',
    });
    expect(access).toMatchObject({
      allowedServices: ['web'],
      allowedKinds: ['error', 'event'],
      actorKeyId: 'reader',
      queryKind: 'events',
      auditRetentionDays: 90,
    });
    expect(access.queryDigest).toMatch(/^[a-f0-9]{64}$/);
  });
  it('restricts error-only permissions to errors and error details', async () => {
    const value = configuration();
    value.projects[0]!.service_accounts[1]!.permissions = ['read:errors'];
    const { app, store } = setup(true, value);
    expect(
      (await inject(app, { url: '/v1/events?environment=production', headers })).statusCode,
    ).toBe(403);
    expect(
      (
        await inject(app, {
          url: '/v1/errors?environment=production&code=generation_failed&fingerprint=v1:abc',
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(vi.mocked(store.reader.findErrors).mock.calls[0]![1].allowedKinds).toEqual(['error']);
  });
  it.each([
    '&from=2026-10-01T00:00:00.000Z',
    '&limit=501',
    '&limit=0',
    '&source=trusted',
    '&sql=select',
    '&name=x&name=y',
  ])('rejects unsupported or unbounded filters: %s', async (suffix) => {
    const { app, store } = setup(true);
    expect(
      (await inject(app, { url: `/v1/events?environment=production${suffix}`, headers }))
        .statusCode,
    ).toBe(400);
    expect(store.reader.findEvents).not.toHaveBeenCalled();
  });
  it('hides out-of-service details and requires all identity dimensions', async () => {
    const { app, store } = setup(true);
    expect(
      (
        await inject(app, {
          url: `/v1/errors/server/${id}?environment=production&service=worker`,
          headers,
        })
      ).statusCode,
    ).toBe(404);
    expect(store.reader.getEvent).toHaveBeenCalledTimes(1);
    expect(store.reader.getEvent).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'worker' }),
      expect.objectContaining({ allowedServices: ['web'] }),
      expect.anything(),
    );
    expect(
      (await inject(app, { url: `/v1/errors/server/${id}?environment=production`, headers }))
        .statusCode,
    ).toBe(400);
    expect(store.reader.getEvent).toHaveBeenCalledTimes(1);
  });
  it('maps audited expired/absent results to 410/404 and does not mask audit failure', async () => {
    const { app, store } = setup(true);
    const path = `/v1/errors/server/${id}?environment=production&service=web`;
    vi.mocked(store.reader.getEvent).mockResolvedValueOnce({ status: 'expired' });
    expect((await inject(app, { url: path, headers })).statusCode).toBe(410);
    expect((await inject(app, { url: path, headers })).statusCode).toBe(404);
    vi.mocked(store.reader.getEvent).mockRejectedValueOnce(new StoreError('audit_unavailable'));
    expect((await inject(app, { url: path, headers })).json().error.code).toBe('audit_unavailable');
  });
  it('signs pagination and rejects changed filters, tampering, expiry and changed permissions', async () => {
    let time = now;
    const { app, store, config } = setup(true, configuration(), () => time);
    vi.mocked(store.reader.findEvents).mockImplementation(async (query) => ({
      itemsJson: '[]',
      nextCursor: {
        received_at: '2026-11-01T01:00:00.000Z',
        service: 'web',
        source: 'server',
        id,
      },
      queryId: 'page',
      consistency: 'primary_committed',
      range: { from: query.from, to: query.to },
    }));
    const first = await inject(app, { url: '/v1/events?environment=production', headers });
    const cursor = first.json().next_cursor as string;
    expect(cursor).not.toContain(secret);
    expect(
      (
        await inject(app, {
          url: `/v1/events?environment=production&cursor=${encodeURIComponent(cursor)}`,
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect(vi.mocked(store.reader.findEvents).mock.calls[1]![0].after).toMatchObject({
      id,
      source: 'server',
    });
    expect(
      (
        await inject(app, {
          url: `/v1/events?environment=production&limit=99&cursor=${encodeURIComponent(cursor)}`,
          headers,
        })
      ).json().error.code,
    ).toBe('invalid_cursor');
    expect(
      (
        await inject(app, {
          url: `/v1/events?environment=production&cursor=${encodeURIComponent(cursor)}x`,
          headers,
        })
      ).statusCode,
    ).toBe(400);
    const changed = configuration();
    changed.revision = 2;
    changed.projects[0]!.service_accounts[1]!.services.push('worker');
    config.update(changed);
    expect(
      (
        await inject(app, {
          url: `/v1/events?environment=production&cursor=${encodeURIComponent(cursor)}`,
          headers,
        })
      ).statusCode,
    ).toBe(400);
    time += 15 * 60 * 1000;
    expect(
      (
        await inject(app, {
          url: `/v1/events?environment=production&cursor=${encodeURIComponent(cursor)}`,
          headers,
        })
      ).statusCode,
    ).toBe(400);
  });
  it('returns doctor scope without credentials and checks readiness dependency', async () => {
    const { app, store } = setup(true);
    const response = await inject(app, { url: '/v1/doctor', headers });
    expect(response.json()).toMatchObject({
      services: ['web'],
      permissions: ['read:events', 'read:errors'],
    });
    expect(response.body).not.toContain(secret);
    vi.mocked(store.readiness).mockResolvedValue({
      ready: false,
      reason: 'private connection string',
    });
    const readiness = await inject(app, { url: '/ready' });
    expect(readiness.statusCode).toBe(503);
    expect(readiness.body).not.toContain('private');
  });
});
it('exports bounded route/status counters, latency buckets, expiry and digest without query values', async () => {
  const { app, store, config } = setup(true);
  await inject(app, {
    url: '/v1/events?environment=production&user_id=private-user-query',
    headers,
  });
  vi.mocked(store.reader.findEvents).mockRejectedValueOnce(
    new StoreError('private-database-failure'),
  );
  const failed = await inject(app, { url: '/v1/events?environment=production', headers });
  expect(failed.json().error.code).toBe('storage_unavailable');
  const metrics = (await inject(app, { url: '/metrics' })).body;
  expect(metrics).toContain(
    'telemetry_requests_total{route="/v1/events",method="GET",status="200"} 1',
  );
  expect(metrics).toContain(
    'telemetry_requests_total{route="/v1/events",method="GET",status="503"} 1',
  );
  expect(metrics).toContain(
    'telemetry_request_duration_seconds_bucket{route="/v1/events",method="GET",le="+Inf"} 2',
  );
  expect(metrics).toContain(
    'telemetry_request_duration_seconds_bucket{route="/v1/events",method="GET",le="1"}',
  );
  expect(metrics).toContain(`telemetry_config_info{digest="${config.status().digest}"} 1`);
  expect(metrics).toContain(
    `telemetry_config_expires_at_seconds ${Date.parse(config.status().expires_at) / 1000}`,
  );
  expect(metrics).not.toContain('private-user-query');
  expect(metrics).not.toContain('private-database-failure');
});
it('property: older in-flight requests cannot reset current latency histograms', async () => {
  for (const buckets of [
    [30],
    [50, 100],
    [300, 750, 2500],
    ...samples(7103, 5, (rng) =>
      [...new Set(arb.array(arb.int(1, 5000), 2, 8)(rng))].sort((a, b) => a - b),
    ),
  ]) {
    const { app, store, config } = setup(true);
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (started = resolve));
    const finish = new Promise<void>((resolve) => (release = resolve));
    const find = vi.mocked(store.reader.findEvents);
    const getPage = find.getMockImplementation()!;
    find.mockImplementationOnce(async (...args) => {
      started();
      await finish;
      return getPage(...args);
    });
    const input = { url: '/v1/events?environment=production', headers };
    const older = Promise.resolve(inject(app, input));
    try {
      await pending;
      const next = configuration();
      next.revision++;
      next.limits.latency_buckets_ms = buckets;
      config.update(next);
      expect((await inject(app, input)).statusCode).toBe(200);
    } finally {
      release();
      expect((await older).statusCode).toBe(200);
    }
    const metric = 'telemetry_request_duration_seconds_bucket{route="/v1/events",method="GET",le=';
    const metrics = (await inject(app, { url: '/metrics' })).body;
    const rows = metrics.split('\n').filter((line) => line.startsWith(metric));
    expect(rows.map((row) => row.slice(metric.length).split('}')[0])).toEqual([
      ...buckets.map((boundary) => JSON.stringify(boundary / 1000 + '')),
      '"+Inf"',
    ]);
    expect(rows.at(-1)).toBe(`${metric}"+Inf"} 2`);
  }
});
it('returns only an audited found detail and carries the observed clock difference', async () => {
  const { app, store } = setup(true);
  vi.mocked(store.reader.getEvent).mockResolvedValue({
    status: 'found',
    eventJson: JSON.stringify({
      ...envelope().events[0]!,
      kind: 'event',
      project_id: configuration().projects[0]!.id,
      environment: 'production',
      service: 'web',
      source: 'server',
      release: 'v1',
      build_id: 'build',
      received_at: '2026-11-01T12:00:01.000Z',
      retain_until: '2026-12-01T12:00:01.000Z',
      policy_version: '1',
      clock_skew_ms: 1000,
    }),
  });
  const response = await inject(app, {
    url: `/v1/events/server/${id}?environment=production&service=web`,
    headers,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ id, clock_skew_ms: 1000 });
});
it('rejects a configuration key that combines write and read credentials', () => {
  const value = configuration();
  value.projects[0]!.service_accounts[0]!.permissions = ['write:server', 'read:events'];
  expect(() => createConfigManager(value, { now: () => now })).toThrow();
});

it.each([
  ['event_days', 3661],
  ['receipt_days', 0],
  ['receipt_days', 3661],
  ['audit_days', 3661],
] as const)(
  'regression: unsupported %s=%s cannot activate a configuration that makes requests fail',
  (key, days) => {
    const value = configuration();
    value.retention[key] = days;
    expect(() => createConfigManager(value, { now: () => now })).toThrow();
    const active = createConfigManager(configuration(), { now: () => now });
    expect(() => active.update({ ...value, revision: 2 })).toThrow();
    expect(active.current().value.retention).toEqual({
      trace_days: 30,
      event_days: 30,
      receipt_days: 7,
      audit_days: 90,
    });
    expect(active.status().active_revision).toBe(1);
  },
);

it.each([
  ['019a3f9d-7400-7000-8000-000000000001', false],
  ['019a3f9d-7400-7000-8000-000000000001', true],
  ['0FCFF045-B764-4F86-A82D-5B999B4B8A4F', true],
  ...Array.from({ length: 8 }, (_, index) => index + 1).flatMap((version) =>
    [false, true].flatMap((expected) => {
      const id = `dfcaa731-ac19-${version}fc1-9df2-12a0ffeb76f9`;
      return [[id, expected] as const, [id.toUpperCase(), expected] as const];
    }),
  ),
] as const)(
  'property: every supported project UUID %s receives a usable acknowledgement with expected identity %s',
  async (projectId, expected) => {
    const value = configuration();
    value.projects[0]!.id = projectId;
    const { app, store } = setup(false, value);
    const statuses: number[] = [];
    const client = createServerClient({
      endpoints: ['https://collector.example/v1/ingest/server'],
      writeToken: `writer.${'w'.repeat(32)}`,
      ...(expected ? { projectId } : {}),
      environment: 'production',
      service: 'web',
      release: 'v1',
      buildId: 'build',
      events: { model_viewed: { model_id: { type: 'string' } } },
      limits: { maxAttempts: 1 },
      transport: async (_url, init) => {
        const response = await inject(app, {
          method: 'POST',
          url: '/v1/ingest/server',
          headers: init!.headers as Record<string, string>,
          payload: init!.body as string,
        });
        statuses.push(response.statusCode);
        return new Response(response.body, { status: response.statusCode });
      },
    });
    try {
      const eventId = client.track('model_viewed', { model_id: 'example' });
      const result = await client.flush({ timeoutMs: 1000 });
      expect(statuses).toEqual([200]);
      expect(result.acknowledgedIds).toEqual([eventId]);
      expect(result.droppedCount).toBe(0);
      expect(store.writer.appendBatch).toHaveBeenCalledTimes(1);
      expect(vi.mocked(store.writer.appendBatch).mock.calls[0]![0].scope.projectId).toBe(projectId);
    } finally {
      await client.close({ timeoutMs: 0 });
    }
  },
);

describe('production hardening regressions', () => {
  it('property: every fetch entry enforces deadlines for reused requests and strips HEAD response bodies', async () => {
    await forAllAsync(
      arb.record({
        method: arb.constantFrom('GET', 'HEAD'),
        callers: arb.int(2, 5),
      }),
      async ({ method, callers }) => {
        const value = configuration();
        value.limits.request_timeout_ms = 20;
        value.limits.body_timeout_ms = 20;
        const { app, store } = setup(false, value);
        const work = deferred<{ ready: boolean }>();
        vi.mocked(store.readiness).mockReturnValue(work.promise);
        const request = new Request('http://localhost/ready', { method });
        const replies = Promise.all(
          Array.from({ length: callers }, (_, index) =>
            Promise.resolve(index % 2 === 0 ? app.fetch(request) : app.app.request(request)),
          ),
        );
        const timeout = setTimeout(() => work.resolve({ ready: true }), 100);
        try {
          const responses = await replies;
          const ids = new Set<string>();
          for (const response of responses) {
            expect(response.status).toBe(503);
            if (method === 'HEAD') {
              expect(response.body).toBeNull();
            } else {
              const body = await response.json();
              expect(body.error.code).toBe('storage_unavailable');
              expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
              ids.add(body.request_id);
            }
          }
          if (method === 'GET') expect(ids.size).toBe(callers);
          expect(vi.mocked(store.readiness).mock.calls).toHaveLength(callers);
          expect(vi.mocked(store.readiness).mock.calls.every(([op]) => op.signal.aborted)).toBe(
            true,
          );
        } finally {
          clearTimeout(timeout);
          work.resolve({ ready: true });
        }
      },
      { seed: 639, runs: 10 },
    );
  });

  it('property: aborted in-process requests do not start or wait for storage', async () => {
    await forAllAsync(
      arb.constantFrom('before dispatch', 'during storage', 'force close'),
      async (when) => {
        const { app, store } = setup();
        const controller = new AbortController();
        const work = deferred<{ ready: boolean }>();
        const started = deferred<void>();
        vi.mocked(store.readiness).mockImplementation(() => {
          started.resolve();
          return work.promise;
        });
        if (when === 'before dispatch') controller.abort();
        const pending = app.request('/ready', { signal: controller.signal });
        if (when !== 'before dispatch') {
          await started.promise;
          if (when === 'during storage') controller.abort();
          else app.forceClose();
        }
        const timeout = setTimeout(() => work.resolve({ ready: true }), 100);
        try {
          expect((await pending).status).toBe(503);
          if (when === 'before dispatch') expect(store.readiness).not.toHaveBeenCalled();
          else expect(vi.mocked(store.readiness).mock.calls[0]![0].signal.aborted).toBe(true);
        } finally {
          clearTimeout(timeout);
          work.resolve({ ready: true });
        }
      },
      { seed: 1059, runs: 9 },
    );
  });

  it('property: Bun keep-alive inactivity cannot cut short an admitted request', async () => {
    const value = configuration();
    value.limits.request_timeout_ms = 8500;
    const { app, store } = setup(false, value, () => now, 50);
    vi.mocked(store.readiness).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5500));
      return { ready: true };
    });
    const endpoint = await app.listen({ port: 0 });
    const methods = ['GET', 'HEAD', ...samples(7080, 4, arb.constantFrom('GET', 'HEAD'))];
    const responses = await Promise.all(
      methods.map((method) =>
        fetch(`${endpoint}/ready`, { method, signal: AbortSignal.timeout(9000) }),
      ),
    );
    expect(responses.map(({ status }) => status)).toEqual(methods.map(() => 200));
    expect(await responses[0]!.json()).toMatchObject({ ready: true });
    expect(responses[1]!.body).toBeNull();
    for (const [index, response] of responses.entries()) {
      if (index < 2) continue;
      if (methods[index] === 'HEAD') expect(response.body).toBeNull();
      else expect(await response.json()).toMatchObject({ ready: true });
    }
  });

  it('property: early HTTP rejection closes connections with an unread request body', async () => {
    const { app, store } = setup();
    const endpoint = await app.listen({ port: 0 });
    await forAllAsync(
      arb.record({
        authorized: arb.boolean(),
        pendingBytes: arb.int(8, 400),
      }),
      async ({ authorized, pendingBytes }) => {
        const socket = createConnection({
          host: '127.0.0.1',
          port: Number(new URL(endpoint).port),
        });
        let buffer = '';
        try {
          const completed = new Promise<void>((resolve, reject) => {
            socket.on('data', (chunk: Buffer) => {
              buffer += chunk.toString('utf8');
            });
            socket.once('error', reject);
            socket.once('close', () => resolve());
          });
          const timeout = setTimeout(
            () => socket.destroy(new Error('response left the connection open')),
            750,
          );
          try {
            socket.write(
              `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: ${pendingBytes}\r\n${authorized ? `Authorization: ${writeHeaders.authorization}\r\n` : ''}\r\n{`,
            );
            await completed;
            expect(buffer).toMatch(new RegExp(`^HTTP/1\\.1 ${authorized ? 400 : 401} `));
            expect(buffer).toMatch(/\r\nconnection: close\r\n/i);
          } finally {
            clearTimeout(timeout);
          }
        } finally {
          socket.destroy();
        }
        expect(store.writer.appendBatch).not.toHaveBeenCalled();
      },
      { seed: 652, runs: 8 },
    );
  });

  it('property: one application owns one live listener and never reopens after close', async () => {
    const bun = (
      globalThis as unknown as {
        Bun: { serve: (...args: unknown[]) => { stop(force: boolean): Promise<void> } };
      }
    ).Bun;
    const serve = vi.spyOn(bun, 'serve');
    try {
      for (const role of [
        'collector',
        'query',
        'worker',
        ...samples(7081, 4, arb.constantFrom('collector', 'worker', 'query')),
      ]) {
        const { app: service, config, store } = setup(role === 'query');
        const app =
          role === 'worker' ? createAlertWorker({ store, config }).createHealthApp() : service;
        try {
          const first = await app.listen({ port: 0 });
          for (let attempt = 0; attempt < 3; attempt++)
            await expect(app.listen({ port: 0 })).rejects.toThrow('already listening');
          expect((await fetch(`${first}/live`)).status).toBe(200);
          await app.close();
          await expect(fetch(`${first}/live`)).rejects.toThrow();
          for (let attempt = 0; attempt < 3; attempt++)
            await expect(app.listen({ port: 0 })).rejects.toThrow('closed');
        } finally {
          await app.close();
        }
      }
    } finally {
      for (const result of serve.mock.results)
        if (result.type === 'return') await result.value.stop(true);
      serve.mockRestore();
    }
  });

  it('property: an expired worker reports unready and does not claim alerts', async () => {
    const value = configuration();
    const expiresAt = Date.parse(value.expires_at!);
    await forAllAsync(
      arb.int(0, 60000),
      async (elapsed) => {
        let clock = now;
        const { store, config } = setup(false, value, () => clock);
        const claimOutbox = vi.fn(async () => []);
        store.alerts = { claimOutbox } as unknown as NonNullable<TelemetryStore['alerts']>;
        const worker = createAlertWorker({ store, config, now: () => clock });
        const app = worker.createHealthApp();
        apps.push(app);
        expect((await app.request('/ready')).status).toBe(200);
        clock = expiresAt + elapsed;
        expect((await app.request('/live')).status).toBe(200);
        const unready = await app.request('/ready');
        expect(unready.status).toBe(503);
        expect(await unready.json()).toMatchObject({ ready: false, valid: false });
        expect(store.readiness).toHaveBeenCalledTimes(1);
        await expect(worker.runOnce()).rejects.toThrow();
        expect(claimOutbox).not.toHaveBeenCalled();
      },
      { seed: 794, runs: 10 },
    );
  });

  it('property: shutdown drains the current alert only and a replacement resumes its unfinished channels', async () => {
    await forAllAsync(
      arb.record({ count: arb.int(7, 10), elapsed: arb.int(4300, 4750), restart: arb.boolean() }),
      async ({ count, elapsed, restart }, rng) => {
        let clock = now;
        const timestamp = new Date(clock).toISOString();
        const { config, store } = setup(false, configuration(), () => clock);
        const channels = Array.from({ length: count }, (_, index) => ({
          type: 'webhook' as const,
          url: `https://alerts.example.com/channel-${index}`,
        }));
        const rule: AlertRule = {
          id,
          project_id: config.current().value.projects[0]!.id,
          environment: 'production',
          name: 'Delivery test',
          enabled: true,
          kind: 'new_issue',
          source: 'server',
          channels,
          cooldown_seconds: 120,
          window_seconds: 60,
          created_at: timestamp,
          updated_at: timestamp,
        };
        const job = {
          id,
          project_id: rule.project_id,
          environment: rule.environment,
          service: 'web',
          kind: 'new_issue',
          source: 'server',
          payload: {},
          created_at: timestamp,
          claim_token: id,
        };
        const completedChannels = new Set<string>();
        const entered = deferred<void>();
        const finish = deferred<void>();
        let accepted = false;
        let claims = 0;
        const claimOutbox = vi.fn(async () => {
          claims += 1;
          return accepted || claims > 2 ? [] : [job];
        });
        const threshold = vi.fn(async () => ({ acquired: false }));
        const renewOutbox = vi.fn(async () => completedChannels.size === 0 || claims === 2);
        store.alerts = {
          claimOutbox,
          renewOutbox,
          listMatchingRulesForWorker: async () => [rule],
          getDeliveryState: async () => ({
            cooling: false,
            completedChannels: [...completedChannels],
          }),
          recordDelivery: async (delivery: AlertDeliveryRecordInput) => {
            completedChannels.add(delivery.outbox!.channel);
          },
          completeOutbox: async () => {
            entered.resolve();
            await finish.promise;
            accepted = true;
            return true;
          },
          withLeaderLease: threshold,
        } as unknown as NonNullable<TelemetryStore['alerts']>;
        const delivered: string[] = [];
        const fetchAlert: typeof fetch = async (input, init) => {
          const destination = new URL(input instanceof Request ? input.url : input);
          destination.host = new Headers(init?.headers).get('host')!;
          delivered.push(destination.href);
          clock += elapsed;
          return new Response(null, { status: 204 });
        };
        const options = {
          store,
          config,
          fetch: fetchAlert,
          now: () => clock,
          resolveHost: async () => ['93.184.216.34'],
        };
        const interrupted = createAlertWorker(options);
        await expect(interrupted.runOnce()).rejects.toThrow('lease lost');
        expect(delivered).toEqual([channels[0]!.url]);
        rule.channels = rng.shuffle(channels);
        const replacement = createAlertWorker(options);
        const run = replacement.runOnce();
        try {
          await Promise.race([entered.promise, run]);
          const stopped = replacement.stop();
          if (restart) replacement.start();
          finish.resolve();
          await stopped;
          expect(await run).toMatchObject({ outboxClaimed: 1, sent: count - 1 });
        } finally {
          finish.resolve();
          await replacement.stop();
        }
        expect(delivered).toEqual([
          channels[0]!.url,
          ...rule.channels.filter(({ url }) => url !== channels[0]!.url).map(({ url }) => url),
        ]);
        expect(clock - now).toBeGreaterThan(30000);
        expect(claimOutbox).toHaveBeenCalledTimes(2);
        expect(threshold).not.toHaveBeenCalled();
      },
      { seed: 295, runs: 8 },
    );
  });

  function thresholdAlert(types: AlertChannelType[], observed = 2) {
    const config = createConfigManager(configuration(), { now: () => now });
    const store = storeFixture();
    const rule: AlertRule = {
      id,
      project_id: config.current().value.projects[0]!.id,
      environment: 'production',
      name: 'Threshold test',
      enabled: true,
      kind: 'event_threshold',
      source: 'server',
      channels: types.map((type) => ({ type, url: `https://alerts.example.com/${type}` })),
      window_seconds: 60,
      cooldown_seconds: 0,
      threshold_value: 1,
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    };
    const recordDelivery = vi.fn<NonNullable<TelemetryStore['alerts']>['recordDelivery']>();
    const alerts: Partial<NonNullable<TelemetryStore['alerts']>> = {
      claimOutbox: async () => [],
      withLeaderLease: async (_name, work) => ({
        acquired: true,
        result: await work(() => Promise.resolve(true)),
      }),
      listEnabledThresholdRules: async () => [rule],
      evaluateThresholdRule: async () => ({ rule, breached: true, observed_value: observed }),
      recordDelivery,
    };
    store.alerts = alerts as NonNullable<TelemetryStore['alerts']>;
    return { config, store, recordDelivery };
  }

  it.each(sampleCases(7036, 3, arb.int(3, 800), 2))(
    'regression: DingTalk receives the Markdown message type and content in the robot request (%i)',
    async (observed) => {
      const { config, store } = thresholdAlert(['dingtalk'], observed);
      const requests: unknown[] = [];
      const worker = createAlertWorker({
        config,
        store,
        resolveHost: async () => ['93.184.216.34'],
        fetch: async (_, options) => {
          requests.push(typeof options?.body === 'string' ? JSON.parse(options.body) : null);
          return Response.json({ errcode: 0 });
        },
      });
      try {
        await worker.runOnce();
        expect(requests).toMatchObject([
          {
            msgtype: 'markdown',
            markdown: {
              title: expect.stringContaining('Threshold test'),
              text: expect.stringContaining(observed + ' events'),
            },
          },
        ]);
      } finally {
        await worker.stop();
      }
    },
  );

  it('property: HTTP 200 cannot mark rejected or malformed robot responses as sent across alert channels', async () => {
    const { config, store, recordDelivery } = thresholdAlert([
      'feishu',
      'dingtalk',
      'slack',
      'webhook',
    ]);
    const fetchAlert = vi.fn<typeof fetch>();
    const worker = createAlertWorker({
      config,
      store,
      resolveHost: async () => ['93.184.216.34'],
      fetch: fetchAlert,
    });
    const success = '{"errcode":0,"code":0,"msg":"成功"}';
    const maximum = success + ' '.repeat(65536 - Buffer.byteLength(success));
    try {
      await forAllAsync(
        arb.record({ error: arb.int(1, 999999), split: arb.int(1, 32) }),
        async ({ error, split }) => {
          const cases: [string, AlertChannelType[]][] = [
            [JSON.stringify({ code: error, errcode: 0 }), ['dingtalk']],
            [JSON.stringify({ errcode: error, code: 0 }), ['feishu']],
            ['{"code":0}', ['feishu']],
            ['{"errcode":0}', ['dingtalk']],
            ['{"code":9499,"errcode":310000}', []],
            ['{"code":"0","errcode":false}', []],
            ['{}', []],
            [success.slice(0, -1), []],
            [maximum, ['feishu', 'dingtalk']],
            [maximum + ' ', []],
          ];
          for (const [body, bots] of cases) {
            const bytes = Buffer.from(body);
            fetchAlert.mockImplementation(
              async () =>
                new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.enqueue(bytes.subarray(0, split));
                      if (bytes.length > split) controller.enqueue(bytes.subarray(split));
                      controller.close();
                    },
                  }),
                ),
            );
            recordDelivery.mockClear();
            const summary = await worker.runOnce();
            expect(summary).toMatchObject({ sent: 2 + bots.length, failed: 2 - bots.length });
            const deliveries = recordDelivery.mock.calls.map(([item]) => item);
            expect(deliveries).toHaveLength(4);
            expect(Object.fromEntries(deliveries.map((d) => [d.channel_type, d.status]))).toEqual({
              slack: 'sent',
              webhook: 'sent',
              feishu: bots.includes('feishu') ? 'sent' : 'failed',
              dingtalk: bots.includes('dingtalk') ? 'sent' : 'failed',
            });
            for (const delivery of deliveries) expect(delivery.last_http_status).toBe(200);
          }
        },
        { seed: 850, runs: 6 },
      );
    } finally {
      await worker.stop();
    }
  });

  it.each([
    'request',
    'DNS resolution',
    'robot acknowledgement',
    'oversized acknowledgement',
  ] as const)(
    'regression: a cancelled webhook does not keep the worker alive during %s',
    async (stage) => {
      for (const extra of stage === 'oversized acknowledgement'
        ? [0, ...samples(7075, 3, arb.int(1, 16000))]
        : [0]) {
        const { config, store, recordDelivery } = thresholdAlert([
          stage.endsWith('acknowledgement') ? 'feishu' : 'webhook',
        ]);
        const entered = deferred<void>();
        const resolution = deferred<string[]>();
        const fetchAlert: typeof fetch = async (_input, options) => {
          if (stage === 'oversized acknowledgement') {
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(65537 + extra));
                },
                async cancel() {
                  entered.resolve();
                  await resolution.promise;
                },
              }),
            );
          }
          if (stage === 'robot acknowledgement') {
            return new Response(
              new ReadableStream(
                {
                  pull() {
                    entered.resolve();
                  },
                },
                { highWaterMark: 0 },
              ),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            options!.signal!.addEventListener('abort', () => reject(new Error('cancelled')), {
              once: true,
            });
            entered.resolve();
          });
        };
        const worker = createAlertWorker({
          config,
          store,
          fetch: fetchAlert,
          now: () => now,
          resolveHost: async () => {
            if (stage !== 'DNS resolution') return ['93.184.216.34'];
            entered.resolve();
            return resolution.promise;
          },
        });
        const run = worker.runOnce().then(
          () => 'completed',
          () => 'aborted',
        );
        await Promise.race([entered.promise, run]);
        const stopped = worker.stop(AbortSignal.abort());
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            run,
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('retry still pending'), 100);
            }),
          ]);
          expect(result).toBe('aborted');
          expect(recordDelivery).not.toHaveBeenCalled();
        } finally {
          clearTimeout(timer);
          resolution.resolve(['93.184.216.34']);
          await stopped;
        }
      }
    },
  );

  it.each(sampleCases(7086, 2, arb.int(75, 180), 120))(
    'regression: idle keep-alive socket closes instead of leaking after response (%i)',
    async (idle) => {
      const store = storeFixture();
      const config = createConfigManager(configuration(), { now: () => now });
      const app = createCollector({
        store,
        config,
        now: () => now,
        keepAliveTimeoutMs: idle,
      } as Parameters<typeof createCollector>[0]);
      apps.push(app);
      const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
      const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint).port) });
      socket.resume();
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('error', reject);
        });
        const closed = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 700);
          socket.once('close', () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        socket.write('GET /live HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
        expect(await closed).toBe(true);
      } finally {
        socket.destroy();
      }
    },
  );

  it('regression: slow-drip request body closes within body_timeout_ms', async () => {
    const value = configuration();
    value.limits.body_timeout_ms = 80;
    value.limits.request_timeout_ms = 1500;
    const { app } = setup(false, value);
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(endpoint).port);

    const bodySocket = createConnection({ host: '127.0.0.1', port });
    bodySocket.resume();
    let bodyInterval: ReturnType<typeof setInterval> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        bodySocket.once('connect', resolve);
        bodySocket.once('error', reject);
      });
      const bodyClosed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 450);
        bodySocket.once('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      bodySocket.write(
        `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${writeHeaders.authorization}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{`,
      );
      bodyInterval = setInterval(() => {
        if (!bodySocket.destroyed) bodySocket.write(' ');
      }, 25);
      expect(await bodyClosed).toBe(true);
    } finally {
      clearInterval(bodyInterval);
      bodySocket.destroy();
    }
  });

  it.each(sampleCases(7087, 3, arb.int(0, 6), 3))(
    'regression: NUL byte in event and trace query filters returns 400 instead of 503 (%i)',
    async (position) => {
      const value = configuration();
      const nul = (word: string, index: number) => word.slice(0, index) + '%00' + word.slice(index);
      value.projects[0]!.service_accounts[1]!.permissions.push('read:traces');
      const { app, store } = setup(true, value);
      const eventResponse = await inject(app, {
        url: '/v1/events?environment=production&request_id=' + nul('abcdef', position),
        headers,
      });
      expect(eventResponse.statusCode).toBe(400);
      expect(eventResponse.json().error.code).toBe('invalid_request');
      expect(store.reader.findEvents).not.toHaveBeenCalled();

      const spanResponse = await inject(app, {
        url: '/v1/spans?environment=production&name=' + nul('opbad', Math.max(0, position - 1)),
        headers,
      });
      expect(spanResponse.statusCode).toBe(400);
      expect(spanResponse.json().error.code).toBe('invalid_request');
      expect(store.traces.findSpans).not.toHaveBeenCalled();
    },
  );

  it.each(sampleCases(1801, 6, arb.int(3, 23), 1, 2, 7))(
    'property: %i storage integrity failures are non-retryable and each increments the metric once',
    async (count) => {
      const { app, store } = setup(true);
      vi.mocked(store.reader.getEvent).mockRejectedValue(new StoreError('storage_integrity_error'));
      for (let i = 1; i <= count; i++) {
        const response = await inject(app, {
          url: `/v1/events/server/${id}?environment=production&service=web`,
          headers,
        });
        expect(response.statusCode).toBe(503);
        expect(response.json().error).toMatchObject({
          code: 'storage_integrity_error',
          retryable: false,
        });
        const metrics = (await inject(app, { url: '/metrics' })).body;
        expect(metrics.split('\n')).toContain(
          `telemetry_rejections_total{code="storage_integrity_error"} ${i}`,
        );
      }
    },
  );

  it.each(['browser', 'server'] as const)(
    'property: rejected %s events and dry runs spend their full quota independently of the other source',
    async (source) => {
      for (const invalidCount of new Set([1, 2, 10, 19, 20, ...samples(1802, 6, arb.int(3, 18))])) {
        for (const dryRun of [true, false]) {
          const config = configuration();
          config.projects[0]!.quota = { events_per_second: 0.001, burst: 20 };
          const { app, store } = setup(false, config);
          function send(browser: boolean, n: number, invalid = false) {
            const body = envelope(browser);
            const events = Array.from({ length: n }, (_, index) => ({
              ...body.events[0]!,
              id: crypto.randomUUID(),
              name: invalid && index === n - 1 ? 'unregistered_event_name' : 'model_viewed',
            }));
            return inject(app, {
              method: 'POST',
              url: `/v1/ingest/${browser ? 'browser' : 'server'}${invalid && dryRun ? '?dry_run=true' : ''}`,
              headers: browser ? { origin: 'https://example.com' } : writeHeaders,
              payload: { ...body, events },
            });
          }
          const browser = source === 'browser';
          const rejected = await send(browser, invalidCount, true);
          expect(rejected.statusCode).toBe(dryRun ? 200 : 422);
          if (dryRun) expect(rejected.json()).toMatchObject({ valid: false, accepted_count: 0 });
          expect(store.writer.appendBatch).not.toHaveBeenCalled();
          if (invalidCount < 20)
            expect((await send(browser, 20 - invalidCount)).statusCode).toBe(200);
          expect((await send(browser, 1)).statusCode).toBe(429);
          expect((await send(!browser, 20)).statusCode).toBe(200);
          expect((await send(!browser, 1)).statusCode).toBe(429);
        }
      }
    },
  );

  it.each(sampleCases(7088, 3, arb.int(21, 46), 20))(
    'regression: public browser quota exhaustion does not block authenticated server ingest (%i)',
    async (burst) => {
      const value = configuration();
      value.projects[0]!.quota.burst = burst;
      const { app } = setup(false, value);
      for (let index = 0; index < burst; index += 1) {
        const ok = await inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: { origin: 'https://example.com' },
          payload: envelope(true),
        });
        expect(ok.statusCode).toBe(200);
      }
      const browserLimited = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: { origin: 'https://example.com' },
        payload: envelope(true),
      });
      expect(browserLimited.statusCode).toBe(429);
      expect(browserLimited.headers['access-control-allow-origin']).toBe('https://example.com');
      expect(browserLimited.headers['access-control-expose-headers']).toContain('Retry-After');

      const serverOk = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: writeHeaders,
        payload: envelope(false),
      });
      expect(serverOk.statusCode).toBe(200);
    },
  );

  it.each(sampleCases(7089, 3, arb.int(40001, 100000), 40000))(
    'regression: cross-origin browser early errors include CORS headers and pre-parse rejects unregistered origins (%i)',
    async (bytes) => {
      const { app } = setup();
      const oversized = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: { origin: 'https://example.com', 'content-type': 'application/json' },
        payload: JSON.stringify({ ...envelope(true), pad: 'x'.repeat(bytes) }),
      });
      expect(oversized.statusCode).toBe(413);
      expect(oversized.headers['access-control-allow-origin']).toBe('https://example.com');
      expect(oversized.headers['access-control-expose-headers']).toContain('Retry-After');

      const badJson = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: { origin: 'https://example.com', 'content-type': 'application/json' },
        payload: '{bad',
      });
      expect(badJson.statusCode).toBe(400);
      expect(badJson.headers['access-control-allow-origin']).toBe('https://example.com');

      const evilMalformed = await inject(app, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        payload: '{bad',
      });
      expect(evilMalformed.statusCode).toBe(403);
      expect(evilMalformed.headers['access-control-allow-origin']).toBeUndefined();
    },
  );

  it.each(sampleCases(7090, 3, arb.int(1, 17), 2))(
    'regression: query API enforces authentication before validation and applies per-project query_quota (%i)',
    async (burst) => {
      const value = configuration();
      Object.assign(value.projects[0]!, { query_quota: { requests_per_second: 1, burst } });
      const { app } = setup(true, value);
      const unauthBad = await inject(app, { url: '/v1/events?sql=1' });
      expect(unauthBad.statusCode).toBe(401);
      for (let n = 0; n < burst; n++)
        expect(
          (await inject(app, { url: '/v1/events?environment=production', headers })).statusCode,
        ).toBe(200);
      const limited = await inject(app, { url: '/v1/events?environment=production', headers });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('quota_exceeded');
    },
  );

  it.each(sampleCases(1803, 7, arb.int(3, 37), 1, 2, 5, 17))(
    'property: empty trace requests consume exactly one unit of a %i-unit burst and return gRPC code 8 on exhaustion',
    async (burst) => {
      const value = configuration();
      value.projects[0]!.service_accounts[0]!.permissions.push('write:traces');
      value.limits.traces.max_spans = 1;
      value.projects[0]!.trace_quota = { spans_per_second: 1, burst };
      const { app } = setup(false, value);
      const traceHeaders = {
        ...writeHeaders,
        'x-oneaster-environment': 'production',
        'content-type': 'application/json',
      };
      const request = () =>
        inject(app, {
          method: 'POST',
          url: '/v1/traces',
          headers: traceHeaders,
          payload: '{}',
        });
      for (let i = 0; i < burst; i++) expect((await request()).statusCode).toBe(200);
      const exhausted = await request();
      expect(exhausted.statusCode).toBe(429);
      expect(exhausted.json().code).toBe(8);
    },
  );

  it.each([0, ...samples(7091, 5, arb.int(1, 99999999))])(
    'regression: configuration rejects invalid trusted_proxies, credentialed endpoints, and overflowing timeouts (%i)',
    (delta) => {
      const badProxy = configuration();
      badProxy.trusted_proxies = ['not-an-ip'];
      expect(() => createConfigManager(badProxy, { now: () => now })).toThrow();

      const badEndpoint = configuration();
      badEndpoint.endpoints = ['https://user:pass@collector.example'];
      expect(() => createConfigManager(badEndpoint, { now: () => now })).toThrow();

      const badTimeout = configuration();
      badTimeout.limits.request_timeout_ms = 2147483648 + delta;
      expect(() => createConfigManager(badTimeout, { now: () => now })).toThrow();
    },
  );

  it.each(sampleCases(7092, 2, arb.int(135, 340), 220))(
    'regression: valid requests taking longer than body_timeout_ms but within request_timeout_ms succeed over TCP (%i)',
    async (delay) => {
      const value = configuration();
      value.limits.body_timeout_ms = 80;
      value.limits.request_timeout_ms = 1500;
      const { app, store } = setup(false, value);
      store.readiness = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return { ready: true, details: {} };
      });
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      try {
        const response = await fetch(`${base}/ready`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ready: true });
      } finally {
        await app.close();
      }
    },
  );

  it('regression: the Collector does not expose browser profile mutations', async () => {
    const value = configuration();
    Object.assign(value.projects[0]!, { allow_browser_profiles: true });
    const { app, config } = setup(false, value);
    expect(config.current().value.projects[0]).not.toHaveProperty('allow_browser_profiles');
    for (const origin of [
      'https://example.com',
      ...samples(7076, 4, (rng) => 'https://host-' + arb.hex(10)(rng) + '.example'),
    ])
      for (const method of ['OPTIONS', 'POST'] as const) {
        const response = await inject(app, {
          method,
          url: '/v1/profiles/browser',
          headers: { origin, 'content-type': 'application/json' },
        });
        expect(response.statusCode).toBe(404);
      }
  });

  it.each(sampleCases(7077, 3, arb.int(2, 9), 1))(
    'regression: malformed browser requests consume the request budget before body decoding (%i)',
    async (burst) => {
      const value = configuration();
      value.trusted_proxies = ['loopback'];
      value.projects[0]!.browser_ip_quota = { events_per_second: 0.001, burst };
      const { app, store } = setup(false, value);
      const send = (ip: string, payload: string | ReturnType<typeof envelope>) =>
        inject(app, {
          method: 'POST',
          url: '/v1/ingest/browser',
          headers: {
            origin: 'https://example.com',
            'content-type': 'application/json',
            'x-forwarded-for': ip,
          },
          payload,
        });
      for (let i = 0; i < burst; i++)
        expect((await send('203.0.113.10', '{')).statusCode).toBe(400);
      const limited = await send('203.0.113.10', envelope(true));
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['access-control-allow-origin']).toBe('https://example.com');
      expect((await send('203.0.113.20', envelope(true))).statusCode).toBe(200);
      expect(store.writer.appendBatch).toHaveBeenCalledOnce();
    },
  );

  it('regression: invalid events consume quota before validation and browser_ip_quota isolates abusive IPs with bounded LRU', async () => {
    let fakeNs = 1_000_000_000n;
    const bounded = createTokenBucket(() => fakeNs, 2);
    const cfg = configuration();
    bounded(cfg, 'ip-1', 2, 1, 2);
    bounded(cfg, 'ip-2', 1, 1, 2);
    bounded(cfg, 'ip-1', 0, 1, 2);
    bounded(cfg, 'ip-3', 1, 1, 2);
    expect(() => bounded(cfg, 'ip-1', 1, 1, 2)).toThrow();
    bounded(cfg, 'ip-2', 2, 1, 2);

    const value = configuration();
    value.trusted_proxies = ['loopback'];
    value.projects[0]!.quota = { events_per_second: 1, burst: 20 };
    value.projects[0]!.browser_ip_quota = { events_per_second: 0.001, burst: 2 };
    const { app } = setup(false, value);

    const makeInvalidPayload = (n: number) => ({
      schema_version: '1',
      project_key: 'pub_example',
      environment: 'production',
      service: 'web',
      release: '1.0.0',
      build_id: 'b1',
      events: Array.from({ length: n }, () => ({
        id: crypto.randomUUID(),
        occurred_at: '2026-11-01T12:00:00.000Z',
        kind: 'event',
        name: 'unregistered_event_name',
        properties: {},
      })),
    });

    const firstBad = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://example.com',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10',
      },
      payload: makeInvalidPayload(2),
    });
    expect(firstBad.statusCode).toBe(422);

    const blockedAbuser = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://example.com',
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.77, 203.0.113.10',
      },
      payload: makeInvalidPayload(1),
    });
    expect(blockedAbuser.statusCode).toBe(429);
    expect(blockedAbuser.json().error.code).toBe('quota_exceeded');

    const otherIpOk = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://example.com',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.20',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_example',
        environment: 'production',
        service: 'web',
        release: '1.0.0',
        build_id: 'b1',
        events: [
          {
            id: crypto.randomUUID(),
            occurred_at: '2026-11-01T12:00:00.000Z',
            kind: 'event',
            name: 'model_viewed',
            properties: { model_id: 'm1' },
          },
        ],
      },
    });
    expect(otherIpOk.statusCode).toBe(200);
  });

  it.each([
    [20, 4],
    [79, 4],
    [80, 5],
    [128, 8],
    ...samples(7046, 5, (rng) => {
      const slots = rng.int(5, 10);
      return [slots * 16 + rng.int(0, 15), slots] as const;
    }),
  ] as const)(
    'property: with %i concurrent requests, %i heavy queries fill only the analytics budget and release it on completion',
    async (limit, capacity) => {
      const value = configuration();
      value.limits.max_concurrent = limit;
      const { app, store } = setup(true, value);
      const waiters: (() => void)[] = [];
      store.analytics = {
        facts: vi.fn(),
        heatmap: vi.fn(),
        model: vi.fn(),
        audience: vi.fn(),
        timeseries: vi.fn(),
        top: vi.fn(),
        retention: vi.fn(),
        breakdown: vi.fn(),
        query: vi.fn(),
        sql: vi.fn(),
        path: vi.fn(),
        sessions: vi.fn(),
        distribution: vi.fn(),
        interval: vi.fn(),
        funnel: vi.fn(
          async () =>
            new Promise((resolve) => {
              waiters.push(() =>
                resolve({
                  range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-01T12:00:00.000Z' },
                  window_seconds: 3600,
                  steps: [
                    {
                      step: 1,
                      name: 'a',
                      users: 10,
                      conversion_from_previous: 1,
                      conversion_from_start: 1,
                    },
                    {
                      step: 2,
                      name: 'b',
                      users: 5,
                      conversion_from_previous: 0.5,
                      conversion_from_start: 0.5,
                    },
                  ],
                }),
              );
            }),
        ),
      } as NonNullable<TelemetryStore['analytics']>;

      const payload = {
        environment: 'production',
        steps: [{ name: 'a' }, { name: 'b' }],
      };
      const inFlight = Array.from({ length: capacity }, () =>
        inject(app, {
          method: 'POST',
          url: '/v1/analytics/funnel',
          headers: { ...headers, 'content-type': 'application/json' },
          payload,
        }),
      );
      await vi.waitFor(() => expect(waiters).toHaveLength(capacity));

      const overflow = await inject(app, {
        method: 'POST',
        url: '/v1/analytics/funnel',
        headers: { ...headers, 'content-type': 'application/json' },
        payload,
      });
      expect(overflow.statusCode).toBe(503);
      expect(overflow.json().error.code).toBe('overloaded');

      const opEvents = await inject(app, {
        method: 'GET',
        url: '/v1/events?environment=production&limit=10',
        headers,
      });
      expect(opEvents.statusCode).toBe(200);

      for (const release of waiters) release();
      const settled = await Promise.all(inFlight);
      expect(settled.every((res) => res.statusCode === 200)).toBe(true);

      const afterDrain = inject(app, {
        method: 'POST',
        url: '/v1/analytics/funnel',
        headers: { ...headers, 'content-type': 'application/json' },
        payload,
      });
      await vi.waitFor(() => expect(waiters).toHaveLength(capacity + 1));
      waiters[capacity]!();
      expect((await afterDrain).statusCode).toBe(200);
    },
  );

  it('regression: request timeout preserves full JSON and OTLP response bodies when abort-aware store rejects synchronously', async () => {
    const value = configuration();
    value.limits.request_timeout_ms = 30;
    value.limits.body_timeout_ms = 20;
    value.projects[0]!.service_accounts[0]!.permissions.push('write:traces');
    const { app, store } = setup(false, value);
    const abortAwareHang = (operation: { signal: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        operation.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    vi.mocked(store.readiness).mockImplementation(abortAwareHang);
    vi.mocked(store.writer.appendBatch).mockImplementation((_batch, op) => abortAwareHang(op));
    vi.mocked(store.traces.appendSpans).mockImplementation((_batch, op) => abortAwareHang(op));

    const ready = await inject(app, { url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.headers['content-type']).toContain('application/json');
    expect(ready.json().error).toMatchObject({
      code: 'storage_unavailable',
      outcome: 'not_committed',
    });

    const ingest = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: writeHeaders,
      payload: envelope(),
    });
    expect(ingest.statusCode).toBe(503);
    expect(ingest.headers['content-type']).toContain('application/json');
    expect(ingest.json().error).toMatchObject({
      code: 'confirmation_unknown',
      outcome: 'unknown',
    });

    const trace = await inject(app, {
      method: 'POST',
      url: '/v1/traces',
      headers: {
        ...writeHeaders,
        'x-oneaster-environment': 'production',
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'web' } },
                { key: 'deployment.environment.name', value: { stringValue: 'production' } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: 'app' },
                spans: [
                  {
                    traceId: '11111111111111111111111111111111',
                    spanId: '2222222222222222',
                    name: 'op',
                    kind: 1,
                    startTimeUnixNano: '1761998400000000000',
                    endTimeUnixNano: '1761998400001000000',
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(trace.statusCode).toBe(503);
    expect(trace.headers['content-type']).toBe('application/json');
    expect(trace.headers['x-request-id']).toBeTruthy();
    expect(trace.json()).toMatchObject({ code: 14 });
  });

  it('regression: percent-encoded paths cannot bypass browser CORS/cookie/auth gates, trace concurrency cap, or OTLP error format', async () => {
    const value = configuration();
    value.limits.max_concurrent = 4;
    value.limits.traces.max_concurrent = 1;
    value.projects[0]!.service_accounts[0]!.permissions.push('write:traces');
    const { app, store } = setup(false, value);

    const encodedWithCookie = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/%62rowser',
      headers: {
        origin: 'https://example.com',
        cookie: 'session=secret',
        authorization: writeHeaders.authorization,
      },
      payload: envelope(true),
    });
    expect(encodedWithCookie.statusCode).toBe(403);
    expect(encodedWithCookie.headers['access-control-allow-origin']).toBeUndefined();

    const encodedEvilBadJson = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/%62rowser',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      payload: '{bad',
    });
    expect(encodedEvilBadJson.statusCode).toBe(403);
    expect(encodedEvilBadJson.headers['access-control-allow-origin']).toBeUndefined();

    const encodedTraceUnauth = await inject(app, {
      method: 'POST',
      url: '/v1/%74races',
      headers: {
        'x-oneaster-environment': 'production',
        'content-type': 'application/x-protobuf',
      },
      payload: Buffer.alloc(0),
    });
    expect(encodedTraceUnauth.statusCode).toBe(401);
    expect(encodedTraceUnauth.headers['content-type']).toBe('application/x-protobuf');

    let releaseTrace!: () => void;
    vi.mocked(store.traces.appendSpans).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseTrace = () => resolve({ rejectedSpans: 0 });
        }),
    );
    const traceBody = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'web' } },
              { key: 'deployment.environment.name', value: { stringValue: 'production' } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'app' },
              spans: [
                {
                  traceId: '11111111111111111111111111111111',
                  spanId: '2222222222222222',
                  name: 'op',
                  kind: 1,
                  startTimeUnixNano: '1761998400000000000',
                  endTimeUnixNano: '1761998400001000000',
                },
              ],
            },
          ],
        },
      ],
    });
    const traceHeaders = {
      ...writeHeaders,
      'x-oneaster-environment': 'production',
      'content-type': 'application/json',
    };
    const firstTrace = inject(app, {
      method: 'POST',
      url: '/v1/%74races',
      headers: traceHeaders,
      payload: traceBody,
    });
    while (!releaseTrace) await new Promise((r) => setTimeout(r, 5));
    const secondTrace = await inject(app, {
      method: 'POST',
      url: '/v1/%74races',
      headers: traceHeaders,
      payload: traceBody,
    });
    expect(secondTrace.statusCode).toBe(503);
    expect(secondTrace.json()).toMatchObject({ code: 14 });
    releaseTrace();
    expect((await firstTrace).statusCode).toBe(200);
  });

  it('regression: stalled partial body past body_timeout_ms aborts cleanly without parsing truncated JSON or consuming quota', async () => {
    const value = configuration();
    value.limits.body_timeout_ms = 50;
    value.limits.request_timeout_ms = 1000;
    value.projects[0]!.quota = { events_per_second: 0.001, burst: 20 };
    const { app, store } = setup(false, value);
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(endpoint).port);
    const validJson = JSON.stringify(envelope());
    const socket = createConnection({ host: '127.0.0.1', port });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      const closed = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 500);
        socket.once('close', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      socket.write(
        `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${writeHeaders.authorization}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(validJson) + 50}\r\n\r\n${validJson}`,
      );
      expect(await closed).toBe(true);
      expect(store.writer.appendBatch).not.toHaveBeenCalled();

      for (let i = 0; i < 20; i += 1) {
        const legitimate = await fetch(`${endpoint}/v1/ingest/server`, {
          method: 'POST',
          headers: { ...writeHeaders, 'content-type': 'application/json' },
          body: validJson,
        });
        expect(legitimate.status).toBe(200);
      }
    } finally {
      socket.destroy();
    }
  });

  it('regression: forceClose terminates an in-flight close() and aborts active store operations', async () => {
    const value = configuration();
    value.limits.request_timeout_ms = 5000;
    const { app, store } = setup(false, value);
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(store.readiness).mockImplementation(
      (op) =>
        new Promise((_resolve, reject) => {
          capturedSignal = op.signal;
          op.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const endpoint = await app.listen({ host: '127.0.0.1', port: 0 });
    const inflight = fetch(`${endpoint}/ready`).catch(() => undefined);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    const closing = app.close();
    await new Promise((r) => setTimeout(r, 20));
    app.forceClose();
    const settled = await Promise.race([
      closing.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 500)),
    ]);
    expect(settled).toBe(true);
    expect(capturedSignal!.aborted).toBe(true);
    await inflight;
  });

  it('regression: request_timeout_ms firing mid-body includes Connection close header', async () => {
    const value = configuration();
    value.limits.request_timeout_ms = 40;
    value.limits.body_timeout_ms = 40;
    const { app } = setup(false, value);
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
      },
    });
    const res = await app.fetch(
      new Request('http://localhost/v1/ingest/server', {
        method: 'POST',
        headers: {
          ...writeHeaders,
          'content-type': 'application/json',
          'content-length': '200',
        },
        body: stalledStream,
      }),
      { remoteAddress: '127.0.0.1' },
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('connection')).toBe('close');
    expect((await res.json()).error.code).toBe('storage_unavailable');
  });
});

it.each(
  (['collector', 'query'] as const).flatMap((role) =>
    sampleCases(7030, 2, arb.int(1, 86400000), 0).map((lag) => [role, lag] as const),
  ),
)(
  'property: %s cannot report ready after expiry or draining during a storage check (%s)',
  async (role, lag) => {
    for (const change of ['unchanged', 'expired', 'draining'] as const) {
      const value = configuration();
      let clock = now;
      let drain!: () => void;
      const options = {
        config: createConfigManager(value, { now: () => clock }),
        now: () => clock,
        store: storeFixture(),
        onMetricsSink: (sink: { startDraining(): void }) => {
          drain = () => sink.startDraining();
        },
      };
      const app =
        role === 'collector'
          ? createCollector(options)
          : createQueryApi({ ...options, cursorKeys: [{ id: 'current', secret }] });
      apps.push(app);
      const entered = deferred<void>();
      const done = deferred<{ ready: boolean }>();
      options.store.readiness = () => {
        entered.resolve();
        return done.promise;
      };
      const response = app.request('/ready');
      await entered.promise;
      if (change === 'expired') clock = Date.parse(value.expires_at!) + lag;
      if (change === 'draining') drain();
      done.resolve({ ready: true });
      const result = await response;
      expect.soft(result.status, change).toBe(change === 'unchanged' ? 200 : 503);
      expect
        .soft(await result.json(), change)
        .toMatchObject({ ready: change === 'unchanged', valid: change !== 'expired' });
    }
  },
);

it('governance cannot show an expired comparison window as zero previous events or zero drift', async () => {
  const config = configuration();
  const current = Date.now();
  config.created_at = config.not_before = new Date(current - 1000).toISOString();
  config.expires_at = new Date(current + 60000).toISOString();
  const { app, store } = setup(true, config, () => current);
  store.diagnostics = {
    recordRejection: vi.fn(),
    listRejections: async () => ({ items: [], summary: [] }),
  };
  const cutoff = current - config.retention.event_days * 86400000;
  const at = new Date(cutoff + 30000).toISOString();
  const event = {
    ...envelope().events[0],
    project_id: config.projects[0]!.id,
    environment: 'production',
    service: 'web',
    source: 'server',
    received_at: at,
    occurred_at: at,
    release: 'r',
  };
  store.reader.findEvents = async ({ from, to }) => ({
    itemsJson: JSON.stringify(
      Date.parse(from) <= Date.parse(at) && Date.parse(at) < Date.parse(to) ? [event] : [],
    ),
    nextCursor: null,
    queryId: 'q',
    consistency: 'primary_committed',
    range: { from, to },
  });
  await forAllAsync(
    arb.int(-59000, 29000),
    async (offset) => {
      const response = await inject(app, {
        method: 'POST',
        url: '/v1/analytics/governance',
        headers,
        payload: {
          environment: 'production',
          from: new Date(cutoff + offset).toISOString(),
          to: new Date(cutoff + offset + 90000).toISOString(),
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        partial: offset < 0,
        baseline: { partial: true },
        quality: [
          {
            name: 'model_viewed',
            count: 1,
            previous_count: null,
            volume_change: null,
            fields: [{ key: 'model_id', drift: null }],
          },
        ],
      });
    },
    { runs: 9 },
  );
});
