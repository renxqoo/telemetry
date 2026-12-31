import { traceDefaults, emptyTracePolicy } from '../../../protocol/src/traces/types.js';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startService, type ServiceStoreOptions } from '../runtime.js';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
import { sampleCases, arb, forAllAsync } from '../../../../tests/support/property.js';
type CallableProperties<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R
    : T[K] extends object
      ? CallableProperties<T[K]>
      : T[K];
};
const directories: string[] = [];
const services: Awaited<ReturnType<typeof startService>>[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'telemetry-runtime-'));
  directories.push(directory);
  const created = new Date(Date.now() - 60000).toISOString();
  const expires = new Date(Date.now() + 3600000).toISOString();
  const configuration = {
    schema_version: '2',
    revision: 1,
    created_at: created,
    not_before: created,
    expires_at: expires,
    profile: 'development',
    endpoints: ['http://127.0.0.1:4320'],
    trusted_proxies: [],
    limits: {
      traces: { ...traceDefaults, max_concurrent: 1 },
      trace_queries: { page_bytes: 4194304 },
      max_concurrent: 2,
      request_timeout_ms: 100,
      body_timeout_ms: 50,
      shutdown_timeout_ms: 100,
      latency_buckets_ms: [10, 100],
    },
    retention: { trace_days: 30, event_days: 30, receipt_days: 7, audit_days: 90 },
    projects: [
      {
        id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
        environments: ['production'],
        services: ['web'],
        events: {},
        error_policy: { properties: {}, codes: [], safe_messages: [] },
        browser_keys: [],
        service_accounts: [],
        trace_policy: structuredClone(emptyTracePolicy),
        trace_quota: { spans_per_second: 2000, burst: 4000 },
        quota: { events_per_second: 100, burst: 100 },
      },
    ],
  };
  const configPath = join(directory, 'config.json');
  await writeFile(configPath, JSON.stringify(configuration));
  const secretsPath = join(directory, 'secrets.json');
  await writeFile(
    secretsPath,
    JSON.stringify({
      database_url: 'postgres://private.example/database',
      store_options: { instanceId: 'instance', nodeId: 'node' },
    }),
    { mode: 0o600 },
  );
  const store: CallableProperties<TelemetryStore> = {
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
      appendBatch: vi.fn(async () => {
        throw new Error('unexpected write');
      }),
    },
    reader: {
      findEvents: vi.fn(async () => {
        throw new Error('unexpected read');
      }),
      findErrors: vi.fn(async () => {
        throw new Error('unexpected read');
      }),
      getEvent: vi.fn(async () => {
        throw new Error('unexpected read');
      }),
    },
    readiness: vi.fn(async () => ({ ready: true })),
    close: vi.fn(async () => {}),
  };
  const factory = vi.fn((_options: ServiceStoreOptions) => store);
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  const env = {
    TELEMETRY_CONFIG: configPath,
    TELEMETRY_SECRETS_FILE: secretsPath,
    PORT: String(port),
  };
  return { configuration, configPath, secretsPath, store, factory, env };
}
it('starts a real HTTP listener only after readiness and closes the owned store', async () => {
  const { factory, env, store } = await fixture();
  const service = await startService('collector', factory, {
    ...env,
    TELEMETRY_INSTANCE_ID: 'collector-0',
  });
  services.push(service);
  expect(factory.mock.calls).toEqual([
    [
      expect.objectContaining({
        instanceId: 'collector-0',
        role: 'collector',
        profile: 'development',
      }),
    ],
  ]);
  expect(store.readiness).toHaveBeenCalledTimes(1);
  const response = await fetch(`http://127.0.0.1:${env.PORT}/live`);
  expect(response.status).toBe(200);
  const before = Date.now();
  await service.close();
  const after = Date.now();
  expect(store.close).toHaveBeenCalledTimes(1);
  const deadline = vi.mocked(store.close).mock.calls[0]![0].deadlineAtMs;
  expect(deadline).toBeGreaterThanOrEqual(before + 100);
  expect(deadline).toBeLessThanOrEqual(after + 100);
});
it('rejects unsafe secrets before constructing a driver and supports injected secrets', async () => {
  const { factory, env, secretsPath } = await fixture();
  await writeFile(secretsPath, await readFile(secretsPath), { mode: 0o644 });
  const handle = await import('node:fs/promises');
  await handle.chmod(secretsPath, 0o644);
  await expect(startService('collector', factory, env)).rejects.toThrow('0600');
  expect(factory).not.toHaveBeenCalled();
  const service = await startService('collector', factory, {
    TELEMETRY_CONFIG: env.TELEMETRY_CONFIG,
    PORT: env.PORT,
    DATABASE_URL: 'postgres://private.example/database',
    TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({
      instanceId: 'injected',
      nodeId: 'node',
      physicalNodes: [
        {
          id: 'node',
          connectionString: 'postgres://node',
          cleanupConnectionString: 'postgres://cleanup',
        },
      ],
    }),
  });
  services.push(service);
  expect(factory.mock.calls[0]).toEqual([
    expect.objectContaining({
      instanceId: 'injected',
      physicalNodes: [
        {
          id: 'node',
          connectionString: 'postgres://node',
          cleanupConnectionString: 'postgres://cleanup',
        },
      ],
    }),
  ]);
});
it('cleans up startup resources when readiness fails or a key is invalid', async () => {
  const { factory, env, store, secretsPath } = await fixture();
  vi.mocked(store.readiness).mockResolvedValue({ ready: false });
  await expect(startService('collector', factory, env)).rejects.toThrow('readiness');
  expect(store.close).toHaveBeenCalledTimes(1);
  await writeFile(
    secretsPath,
    JSON.stringify({
      database_url: 'postgres://private.example/database',
      cursor_keys: [{ id: 'key', secret: 'short' }],
      store_options: { instanceId: 'instance', nodeId: 'node' },
    }),
  );
  await expect(startService('query', factory, env)).rejects.toThrow('signing');
  expect(store.close).toHaveBeenCalledTimes(2);
});
it('bounds a stalled startup readiness check and aborts the store operation', async () => {
  const { factory, env, store } = await fixture();
  vi.mocked(store.readiness).mockImplementation(
    (options) =>
      new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        }),
      ),
  );
  await expect(startService('collector', factory, env)).rejects.toThrow();
  expect(vi.mocked(store.readiness).mock.calls[0]![0].signal.aborted).toBe(true);
  expect(store.close).toHaveBeenCalledTimes(1);
});

it('property: startup cannot reopen a listener after SIGTERM or SIGINT closes the store', async () => {
  await forAllAsync(
    arb.record({
      role: arb.constantFrom('collector' as const, 'query' as const, 'worker' as const),
      signal: arb.constantFrom('SIGTERM' as const, 'SIGINT' as const),
    }),
    async ({ role, signal }) => {
      const { factory, env, store } = await fixture();
      const existing = new Set(process.listeners(signal));
      let release!: () => void;
      vi.mocked(store.readiness).mockImplementation(
        () =>
          new Promise((done) => {
            release = () => done({ ready: true });
          }),
      );
      const startup = startService(role, factory, {
        ...env,
        TELEMETRY_SECRETS_FILE: undefined,
        DATABASE_URL: 'postgres://private.example/database',
        TELEMETRY_CURSOR_KEYS_JSON: JSON.stringify([{ id: 'active', secret: 'x'.repeat(32) }]),
        TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({ instanceId: 'test', nodeId: 'local' }),
      }).then(
        (service) => {
          services.push(service);
          return { opened: true };
        },
        () => ({ opened: false }),
      );
      await vi.waitFor(() => expect(release).toBeDefined(), { interval: 5 });
      const shutdown = process.listeners(signal).find((listener) => !existing.has(listener));
      expect(shutdown).toBeDefined();
      try {
        shutdown!(signal);
        await vi.waitFor(() => expect(store.close).toHaveBeenCalledTimes(1), { interval: 5 });
        expect(vi.mocked(store.readiness).mock.calls[0]![0].signal.aborted).toBe(true);
      } finally {
        release();
        await startup;
      }
      expect(await startup).toEqual({ opened: false });
      await expect(fetch(`http://127.0.0.1:${env.PORT}/live`)).rejects.toThrow();
    },
    { seed: 1025, runs: 8 },
  );
});

it('property: invalid bootstrap configuration never leaves an owned store open', async () => {
  await forAllAsync(
    arb.record({ source: arb.constantFrom('file', 'database'), revision: arb.int(-20, 0) }),
    async ({ source, revision }) => {
      const { factory, env, store, configPath, configuration } = await fixture();
      await writeFile(configPath, JSON.stringify({ ...configuration, revision }));
      await expect(
        startService('collector', factory, { ...env, TELEMETRY_CONFIG_SOURCE: source }),
      ).rejects.toThrow();
      expect(store.close).toHaveBeenCalledTimes(factory.mock.calls.length);
    },
    { seed: 519, runs: 6 },
  );
});
it('atomically reloads only valid newer configurations and keeps expiry visible', async () => {
  const { factory, env, configuration, configPath } = await fixture();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const service = await startService('collector', factory, env);
  services.push(service);
  await writeFile(configPath, JSON.stringify({ ...configuration, revision: 2 }));
  await vi.advanceTimersByTimeAsync(15000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(service.config.status().active_revision).toBe(2);
  await writeFile(configPath, JSON.stringify({ ...configuration, revision: 1 }));
  await vi.advanceTimersByTimeAsync(15000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(service.config.status().active_revision).toBe(2);
  expect(
    stderr.mock.calls.some(([line]) => {
      try {
        return (JSON.parse(String(line)) as { event?: string }).event === 'config_reload_rejected';
      } catch {
        return false;
      }
    }),
  ).toBe(true);
});
it('rejects missing config, invalid port, and missing query signing keys before opening a store', async () => {
  const { factory, env } = await fixture();
  await expect(startService('collector', factory, {})).rejects.toThrow('TELEMETRY_CONFIG');
  await expect(startService('collector', factory, { ...env, PORT: '0' })).rejects.toThrow('PORT');
  await expect(startService('query', factory, env)).rejects.toThrow('cursor keys');
  expect(factory).not.toHaveBeenCalled();
});

it.each(sampleCases(7093, 2, arb.int(10, 110), 30))(
  'regression: graceful shutdown with active keep-alive request completes promptly without hanging full shutdown_timeout_ms (%i)',
  async (delay) => {
    const { factory, env, store, configPath, configuration } = await fixture();
    configuration.limits.shutdown_timeout_ms = 2000;
    configuration.limits.request_timeout_ms = 500;
    await writeFile(configPath, JSON.stringify(configuration));
    let releaseReady!: () => void;
    let readinessCalls = 0;
    vi.mocked(store.readiness).mockImplementation(async () => {
      readinessCalls += 1;
      if (readinessCalls === 1) return { ready: true };
      await new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      return { ready: true };
    });
    const service = await startService('collector', factory, env);
    services.push(service);
    const socket = createConnection({ host: '127.0.0.1', port: Number(env.PORT) });
    socket.resume();
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write('GET /ready HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
      await vi.waitFor(() => expect(readinessCalls).toBe(2));
      const started = performance.now();
      const closing = service.close();
      setTimeout(() => releaseReady(), delay);
      await closing;
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(800);
      expect(store.close).toHaveBeenCalledTimes(1);
    } finally {
      releaseReady?.();
      socket.destroy();
    }
  },
);

it.each(sampleCases(7094, 2, arb.int(3, 16), 2))(
  'regression: runtime wires onIncident to structured JSON logs and metrics, rejects symlinked secrets, and refuses profile changes on reload (%i)',
  async (pending) => {
    const { factory, env, configuration, configPath, secretsPath, store } = await fixture();
    store.pendingCleanup = () => new Map([['node-a', pending]]);
    const linkPath = `${secretsPath}.link`;
    await symlink(secretsPath, linkPath);
    await expect(
      startService('collector', factory, { ...env, TELEMETRY_SECRETS_FILE: linkPath }),
    ).rejects.toThrow();
    expect(factory).not.toHaveBeenCalled();

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const service = await startService('collector', factory, env);
    services.push(service);
    const storeOptions = factory.mock.calls[0]![0];
    expect(typeof storeOptions.onIncident).toBe('function');
    storeOptions.onIncident?.({ code: 'backend_cleanup_failed', nodeId: 'node-a', pending });
    const metrics = await (await fetch(`http://127.0.0.1:${env.PORT}/metrics`)).text();
    expect(metrics).toContain(
      'telemetry_storage_incidents_total{code="backend_cleanup_failed",node="node-a"} 1',
    );
    expect(metrics).toContain('telemetry_storage_pending_cleanup{node="node-a"} ' + pending);

    await writeFile(
      configPath,
      JSON.stringify({
        ...configuration,
        revision: 2,
        profile: 'ha',
        endpoints: ['https://collector.example'],
      }),
    );
    await vi.advanceTimersByTimeAsync(15000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.config.status().active_revision).toBe(1);
    const afterReload = await (await fetch(`http://127.0.0.1:${env.PORT}/metrics`)).text();
    expect(afterReload).toContain('telemetry_config_reload_failures_total 1');
    const loggedLines = stderr.mock.calls.map(([line]) => String(line));
    expect(
      loggedLines.some((line) => {
        try {
          const parsed = JSON.parse(line) as { event?: string; code?: string };
          return parsed.event === 'storage_incident' && parsed.code === 'backend_cleanup_failed';
        } catch {
          return false;
        }
      }),
    ).toBe(true);
  },
);

it('property: pending cleanup can fall to zero independently per node without erasing historical incidents', async () => {
  const { factory, env, store } = await fixture();
  const current = new Map([
    ['node-a', 2],
    ['node-b', 1],
  ]);
  store.pendingCleanup = () => current;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  services.push(await startService('collector', factory, env));
  for (const [nodeId, pending] of current)
    factory.mock.calls[0]![0].onIncident?.({ code: 'backend_cleanup_failed', nodeId, pending });
  await forAllAsync(
    arb.int(0, 8),
    async (other) => {
      current.set('node-a', 0);
      current.set('node-b', other);
      const text = await (await fetch(`http://127.0.0.1:${env.PORT}/metrics`)).text();
      const lines = text.split('\n');
      expect(lines).toContain('telemetry_storage_pending_cleanup{node="node-a"} 0');
      expect(lines).toContain(`telemetry_storage_pending_cleanup{node="node-b"} ${other}`);
      for (const node of current.keys()) {
        expect(lines).toContain(
          `telemetry_storage_incidents_total{code="backend_cleanup_failed",node="${node}"} 1`,
        );
      }
    },
    { runs: 12 },
  );
});
