import { loadProjectReports } from './project-report.js';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { z } from 'zod';
import { runAnalysisLoop } from './analytics-jobs.js';
import { createConfigManager, type ConfigManager, type Configuration } from './config.js';
import { withOperationDeadline } from './http.js';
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
const sha256HexPattern = /^[a-f0-9]{64}$/i;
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
    initialPoolWaitMs: positive.optional(),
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
import { consoleOptions } from './console-runtime.js';
export async function serviceSettings(env: Record<string, string | undefined>) {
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
  return secretSchema.parse(secrets);
}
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
  const settings = await serviceSettings(env);
  const defaultPort = role === 'collector' ? 4320 : role === 'query' ? 4321 : 4322;
  const port = Number(env.PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  if (role === 'query' && !settings.cursor_keys?.length)
    throw new Error('Query cursor keys required');
  if (
    env.TELEMETRY_ADMIN_TOKEN_SHA256 !== undefined &&
    env.TELEMETRY_ADMIN_TOKEN_SHA256 !== '' &&
    !sha256HexPattern.test(env.TELEMETRY_ADMIN_TOKEN_SHA256)
  )
    throw new Error('Invalid TELEMETRY_ADMIN_TOKEN_SHA256');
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

  const lifecycle = new AbortController();
  let activeConfig: ConfigManager | undefined;
  let shutdownTimeoutMs = 2000;
  let app: ReturnType<typeof createCollector> | undefined;
  let analysisLoop: Promise<void> | undefined;
  let workerInstance: ReturnType<typeof createAlertWorker> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  async function readInitialConfig(): Promise<unknown> {
    if (configSource === 'file') return initialParsed;
    const control = store.control;
    if (!control) throw new Error('Database control store required');
    return withOperationDeadline(
      5000,
      async (op) => {
        const snap = await control.loadSnapshot(op);
        if (snap) return snap.config;
        if (!initialParsed) throw new Error('Control plane snapshot not initialized in database');
        if (role !== 'query') return initialParsed;
        op.signal.throwIfAborted();
        return (
          await control.seedIfEmpty(initialParsed as Record<string, unknown>, 'bootstrap', op)
        ).config;
      },
      lifecycle.signal,
    );
  }

  function startConfigPolling(config: ConfigManager, configuration: Configuration) {
    let reloading = false;
    let lastText = initialText;
    function applyUpdate(parsed: unknown) {
      if (lifecycle.signal.aborted) return;
      if (
        parsed &&
        typeof parsed === 'object' &&
        'profile' in parsed &&
        parsed.profile !== configuration.profile
      )
        throw new Error('Configuration profile change refused');
      requireCapabilities(store.capabilities, configuration.profile);
      const updated = config.update(parsed);
      emitLog('info', 'config_reloaded', { service: role, revision: updated.value.revision });
    }
    async function refresh() {
      if (configSource === 'database') {
        const snap = await withOperationDeadline(
          3000,
          (op) => store.control!.loadSnapshot(op),
          lifecycle.signal,
        );
        if (snap && snap.revision > config.status().active_revision) applyUpdate(snap.config);
        return;
      }
      const text = await readFile(configPath!, { encoding: 'utf8', signal: lifecycle.signal });
      if (text !== lastText) {
        applyUpdate(JSON.parse(text));
        lastText = text;
      }
    }
    poll = setInterval(
      () => {
        if (lifecycle.signal.aborted || reloading) return;
        reloading = true;
        void refresh()
          .catch(() => {
            if (lifecycle.signal.aborted) return;
            metricsSink?.recordReloadFailure();
            emitLog('warn', 'config_reload_rejected', { service: role });
          })
          .finally(() => {
            reloading = false;
          });
      },
      configSource === 'database' ? 5000 : 15000,
    );
    poll.unref();
  }

  let shutdownPromise: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    shutdownPromise ??= performShutdown();
    return shutdownPromise;
  }
  async function performShutdown() {
    lifecycle.abort();
    clearInterval(poll);
    process.off('SIGINT', signal);
    process.off('SIGTERM', signal);
    metricsSink?.startDraining();
    let timeout = shutdownTimeoutMs;
    try {
      timeout = activeConfig?.current().value.limits.shutdown_timeout_ms ?? timeout;
    } catch {}
    const deadlineAtMs = Date.now() + timeout;
    const controller = new AbortController();
    const expired = new Promise<void>((resolve) =>
      controller.signal.addEventListener(
        'abort',
        () => {
          app?.forceClose();
          resolve();
        },
        { once: true },
      ),
    );
    const timer = setTimeout(() => controller.abort(), timeout);
    const stoppedWorker = workerInstance?.stop(controller.signal);
    try {
      await Promise.race([Promise.all([app?.close(), stoppedWorker, analysisLoop]), expired]);
    } finally {
      if (controller.signal.aborted) {
        clearTimeout(timer);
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
        try {
          await Promise.race([store.close({ signal: controller.signal, deadlineAtMs }), expired]);
        } finally {
          clearTimeout(timer);
        }
      }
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
    const config = createConfigManager(await readInitialConfig());
    lifecycle.signal.throwIfAborted();
    activeConfig = config;
    const configuration = config.current().value;
    if (configuration.profile !== initialProfile)
      throw new Error('Configuration profile mismatch with store profile');
    shutdownTimeoutMs = configuration.limits.shutdown_timeout_ms;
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
        projectReports: await loadProjectReports(env.TELEMETRY_PROJECT_REPORTS),
        console: consoleOptions(env, configSource),
        store,
        config,
        cursorKeys: settings.cursor_keys!,
        adminTokenSha256: env.TELEMETRY_ADMIN_TOKEN_SHA256,
        allowPrivateWebhooks: env.TELEMETRY_ALLOW_PRIVATE_WEBHOOKS === 'true',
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
    const readiness = await withOperationDeadline(
      configuration.limits.request_timeout_ms,
      (op) => store.readiness(op),
      lifecycle.signal,
    );
    if (!readiness.ready) throw new Error('Storage readiness unavailable');
    lifecycle.signal.throwIfAborted();
    await app.listen({ host: env.HOST ?? '127.0.0.1', port });
    lifecycle.signal.throwIfAborted();
    if (role === 'query' && store.jobs)
      analysisLoop = runAnalysisLoop(store, config, lifecycle.signal);
    workerInstance?.start();
    startConfigPolling(config, configuration);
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
