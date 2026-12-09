import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { createConfigManager } from './config.js';
import {
  createAlertWorker,
  createCollector,
  createQueryApi,
  loadMmdbGeoResolver,
  type ApplicationMetricsSink,
  type StorageIncidentRecord,
} from './index.js';
import { requireCapabilities, type TelemetryStore } from '../../storage-contract/src/index.js';
const positive = z.number().int().positive();
const instanceIdPattern = /^[a-zA-Z0-9_-]{1,16}$/;
const maxSecretsBytes = 1048576;
export function emitLog(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, string | number | boolean> = {},
): void {
  const payload = `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })}\n`;
  if (level === 'info') process.stdout.write(payload);
  else process.stderr.write(payload);
}
const secretSchema = z.strictObject({
  database_url: z.string().min(1),
  cursor_keys: z.array(z.strictObject({ id: z.string(), secret: z.string() })).optional(),
  cleanup_database_url: z.string().optional(),
  store_options: z.strictObject({
    instanceId: z.string().regex(instanceIdPattern),
    nodeId: z.string().min(1),
    maxConnections: positive.optional(),
    maxCleanupConnections: positive.optional(),
    poolWaitMs: positive.optional(),
    statementTimeoutMs: positive.optional(),
    lockTimeoutMs: positive.optional(),
    commitTimeoutMs: positive.optional(),
    responseReserveMs: positive.optional(),
    cleanupTimeoutMs: positive.optional(),
    maxPendingCleanup: positive.optional(),
    physicalNodes: z
      .array(
        z.strictObject({
          id: z.string().min(1),
          connectionString: z.string().min(1),
          cleanupConnectionString: z.string().min(1),
        }),
      )
      .optional(),
    requireTls: z.boolean().optional(),
  }),
});
export type ServiceStoreOptions = z.infer<typeof secretSchema>['store_options'] & {
  connectionString: string;
  cleanupConnectionString?: string;
  profile: 'development' | 'ha';
  role: 'collector' | 'query' | 'worker';
  onIncident?: (incident: StorageIncidentRecord) => void;
};
export async function startService(
  role: 'collector' | 'query' | 'worker',
  createStore: (options: ServiceStoreOptions) => TelemetryStore,
  env: Record<string, string | undefined> = process.env,
) {
  const configPath = env.TELEMETRY_CONFIG;
  const configSource = env.TELEMETRY_CONFIG_SOURCE ?? 'file';
  if (configSource !== 'file' && configSource !== 'database')
    throw new Error('Invalid TELEMETRY_CONFIG_SOURCE');
  if (configSource === 'file' && !configPath) throw new Error('TELEMETRY_CONFIG required');
  let secrets: unknown;
  if (env.TELEMETRY_SECRETS_FILE) {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(env.TELEMETRY_SECRETS_FILE, flags);
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        (info.mode & 0o777) !== 0o600 ||
        info.uid !== process.getuid?.() ||
        info.size > maxSecretsBytes
      )
        throw new Error('Secrets file requires regular file, owner, mode 0600, and bounded size');
      secrets = JSON.parse(await file.readFile('utf8'));
    } finally {
      await file.close();
    }
  } else {
    secrets = {
      database_url: env.DATABASE_URL,
      cleanup_database_url: env.TELEMETRY_CLEANUP_DATABASE_URL,
      cursor_keys: env.TELEMETRY_CURSOR_KEYS_JSON
        ? JSON.parse(env.TELEMETRY_CURSOR_KEYS_JSON)
        : undefined,
      store_options: env.TELEMETRY_STORE_OPTIONS_JSON
        ? JSON.parse(env.TELEMETRY_STORE_OPTIONS_JSON)
        : undefined,
    };
  }
  const settings = secretSchema.parse(secrets);
  const defaultPort = role === 'collector' ? 4320 : role === 'query' ? 4321 : 4322;
  const port = Number(env.PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  if (role === 'query' && !settings.cursor_keys?.length)
    throw new Error('Query cursor keys required');
  let metricsSink: ApplicationMetricsSink | undefined;
  const bufferedIncidents: StorageIncidentRecord[] = [];
  const instanceId = env.TELEMETRY_INSTANCE_ID ?? settings.store_options.instanceId;
  if (!instanceIdPattern.test(instanceId)) throw new Error('Invalid instanceId');

  let initialText = '';
  let initialParsed: unknown;
  let initialProfile: 'development' | 'ha' = env.TELEMETRY_PROFILE === 'ha' ? 'ha' : 'development';
  if (configPath) {
    initialText = await readFile(configPath, 'utf8');
    initialParsed = JSON.parse(initialText);
    if (
      initialParsed &&
      typeof initialParsed === 'object' &&
      'profile' in initialParsed &&
      (initialParsed.profile === 'development' || initialParsed.profile === 'ha')
    ) {
      initialProfile = initialParsed.profile;
    }
  }
  const store = createStore({
    ...settings.store_options,
    instanceId,
    connectionString: settings.database_url,
    cleanupConnectionString: settings.cleanup_database_url,
    profile: initialProfile,
    role,
    onIncident(incident) {
      emitLog('warn', 'storage_incident', {
        service: role,
        code: incident.code,
        node_id: incident.nodeId,
        pending: incident.pending,
      });
      if (metricsSink) metricsSink.recordIncident(incident);
      else if (bufferedIncidents.length < 64) bufferedIncidents.push(incident);
    },
  });

  if (configSource === 'database') {
    if (!store.control) throw new Error('Database control store required');
    const bootstrapOp = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 };
    const snap = await store.control.loadSnapshot(bootstrapOp);
    if (snap) {
      initialParsed = snap.config;
    } else if (initialParsed && role === 'query') {
      const seeded = await store.control.seedIfEmpty(
        initialParsed as Record<string, unknown>,
        'bootstrap',
        bootstrapOp,
      );
      initialParsed = seeded.config;
    } else if (!initialParsed) {
      throw new Error('Control plane snapshot not initialized in database');
    }
  }
  const config = createConfigManager(initialParsed);
  const configuration = config.current().value;
  let app: ReturnType<typeof createCollector> | undefined;
  let workerInstance: ReturnType<typeof createAlertWorker> | undefined;
  let closing = false;
  let reloading = false;
  let lastText = initialText;
  let lastRevision = configuration.revision;
  const pollMs = configSource === 'database' ? 5000 : 15000;
  const poll = setInterval(() => {
    if (closing || reloading) return;
    reloading = true;
    const refresh =
      configSource === 'database'
        ? Promise.resolve().then(async () => {
            if (!store.control) return;
            const snap = await store.control.loadSnapshot({
              signal: new AbortController().signal,
              deadlineAtMs: Date.now() + 3000,
            });
            if (snap && snap.revision > lastRevision) {
              const parsed = snap.config as { profile?: unknown };
              if (parsed.profile !== configuration.profile)
                throw new Error('Configuration profile change refused');
              requireCapabilities(store.capabilities, configuration.profile);
              const updated = config.update(parsed);
              lastRevision = updated.value.revision;
              emitLog('info', 'config_reloaded', {
                service: role,
                revision: updated.value.revision,
              });
            }
          })
        : readFile(configPath!, 'utf8').then((text) => {
            if (text !== lastText) {
              const parsed = JSON.parse(text) as { profile?: unknown };
              if (parsed && typeof parsed === 'object' && parsed.profile !== configuration.profile)
                throw new Error('Configuration profile change refused');
              if (parsed.profile === 'ha' || parsed.profile === 'development')
                requireCapabilities(store.capabilities, parsed.profile);
              const updated = config.update(parsed);
              lastText = text;
              lastRevision = updated.value.revision;
              emitLog('info', 'config_reloaded', {
                service: role,
                revision: updated.value.revision,
              });
            }
          });
    void refresh
      .catch(() => {
        metricsSink?.recordReloadFailure();
        emitLog('warn', 'config_reload_rejected', { service: role });
      })
      .finally(() => {
        reloading = false;
      });
  }, pollMs);
  poll.unref();
  let shutdownPromise: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    shutdownPromise ??= performShutdown();
    return shutdownPromise;
  }
  async function performShutdown() {
    closing = true;
    clearInterval(poll);
    workerInstance?.stop();
    process.off('SIGINT', signal);
    process.off('SIGTERM', signal);
    metricsSink?.startDraining();
    let timeout = configuration.limits.shutdown_timeout_ms;
    try {
      timeout = config.current().value.limits.shutdown_timeout_ms;
    } catch {}
    const deadlineAtMs = Date.now() + timeout;
    const controller = new AbortController();
    const expired = new Promise<void>((resolve) =>
      controller.signal.addEventListener(
        'abort',
        () => {
          app?.server.closeAllConnections();
          resolve();
        },
        { once: true },
      ),
    );
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      if (app) {
        const closingApp = app.close();
        void closingApp.catch(() => undefined);
        await Promise.race([closingApp, expired]);
      }
      if (controller.signal.aborted) {
        const storeTimeout = Math.min(timeout, 2000);
        const storeController = new AbortController();
        const storeExpired = new Promise<void>((resolve) =>
          storeController.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        const storeTimer = setTimeout(() => storeController.abort(), storeTimeout);
        try {
          const closingStore = store.close({
            signal: storeController.signal,
            deadlineAtMs: Date.now() + storeTimeout,
          });
          void closingStore.catch(() => undefined);
          await Promise.race([closingStore, storeExpired]);
        } finally {
          clearTimeout(storeTimer);
        }
      } else {
        const closingStore = store.close({ signal: controller.signal, deadlineAtMs });
        void closingStore.catch(() => undefined);
        await Promise.race([closingStore, expired]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  function signal() {
    void shutdown().catch(() => {
      emitLog('error', 'service_shutdown_failed', { service: role });
      process.exitCode = 1;
    });
  }
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  try {
    const onMetricsSink = (sink: ApplicationMetricsSink) => {
      metricsSink = sink;
      for (const incident of bufferedIncidents.splice(0)) sink.recordIncident(incident);
    };
    if (role === 'collector') {
      const geoResolver = env.TELEMETRY_GEOIP_DB_PATH
        ? await loadMmdbGeoResolver(env.TELEMETRY_GEOIP_DB_PATH)
        : undefined;
      app = createCollector({ store, config, onMetricsSink, geoResolver });
    } else if (role === 'query') {
      app = createQueryApi({
        store,
        config,
        cursorKeys: settings.cursor_keys!,
        adminTokenSha256: env.TELEMETRY_ADMIN_TOKEN_SHA256,
        onMetricsSink,
      });
    } else {
      workerInstance = createAlertWorker({
        store,
        config,
        allowPrivateWebhooks: env.TELEMETRY_ALLOW_PRIVATE_WEBHOOKS === 'true',
      });
      app = workerInstance.createHealthApp();
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), configuration.limits.request_timeout_ms);
    try {
      const readiness = await Promise.race([
        store.readiness({
          signal: controller.signal,
          deadlineAtMs: Date.now() + configuration.limits.request_timeout_ms,
        }),
        new Promise<never>((_resolve, reject) =>
          controller.signal.addEventListener(
            'abort',
            () => reject(new Error('Startup readiness deadline exceeded')),
            { once: true },
          ),
        ),
      ]);
      if (!readiness.ready) throw new Error('Storage readiness unavailable');
    } finally {
      clearTimeout(timer);
    }
    workerInstance?.start();
    await app.listen({ host: env.HOST ?? '127.0.0.1', port });
    return { app, config, close: shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
export async function runServiceEntrypoint(
  role: 'collector' | 'query' | 'worker',
  createStore: (options: ServiceStoreOptions) => TelemetryStore,
): Promise<void> {
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  function failFatal(kind: string) {
    emitLog('error', 'fatal_error', { service: role, kind });
    process.exitCode = 1;
    const timer = setTimeout(() => process.exit(1), 5000);
    timer.unref();
    void Promise.resolve(service?.close())
      .catch(() => undefined)
      .finally(() => process.exit(1));
  }
  process.once('unhandledRejection', () => failFatal('unhandled_rejection'));
  process.once('uncaughtException', () => failFatal('uncaught_exception'));
  try {
    service = await startService(role, createStore);
  } catch (error) {
    emitLog('error', 'service_startup_failed', {
      service: role,
      reason: error instanceof Error ? error.name : 'unknown',
    });
    process.exitCode = 1;
  }
}
