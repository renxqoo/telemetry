import { configuration } from './config.js';
import { createClient } from './core.js';
import { captureAdapted, registerClient } from './adapters.js';
import {
  createBrowserIdentityManager,
  createLocalQueueStorage,
  createUtmTracker,
  currentBrowserRoute,
  readDynamicBrowserContext,
  readStaticBrowserContext,
  watchBrowserRoutes,
  watchPageLeave,
} from './browser-env.js';
import { safeProperties } from './normalize.js';
import {
  getDefaultBrowserClient,
  setDefaultBrowserClient,
  setPendingDefaultUser,
} from './singleton.js';
import { sendProfileMutation } from './transport.js';
import { utf8Bytes } from '../../protocol/src/index.js';
import type { ProfileMutationRequest } from '../../protocol/src/types.js';
import type {
  BrowserClient,
  BrowserIdentity,
  BrowserOptions,
  BrowserPersistence,
  DefaultTelemetry,
  Diagnostics,
  FlushResult,
  InternalClient,
  ResetOptions,
  TrackProperties,
} from './types.js';

export type {
  BrowserClient,
  BrowserIdentity,
  BrowserOptions,
  BrowserPersistence,
  CaptureContext,
  CaptureEvent,
  Compression,
  DebugMode,
  DefaultTelemetry,
  Diagnostics,
  FlushOptions,
  FlushResult,
  PropertyDefinitions,
  PropertyRule,
  ResetOptions,
  SuperProperties,
  SuperPropertyValue,
  TrackProperties,
} from './types.js';

interface Subscription {
  captureGlobalErrors: boolean;
  capture: (error: unknown, mechanism: 'window_error' | 'unhandled_rejection') => void;
  visibility: () => void;
}
interface ListenerRegistry {
  groups: Map<string, Subscription[]>;
  remove: () => void;
}
const registryKey = Symbol.for('oneaster.telemetry.browser.listeners.v1');

function listen(
  client: BrowserClient,
  internal: InternalClient,
  transport: typeof fetch,
  key: string,
  captureGlobalErrors: boolean,
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const target = globalThis as typeof globalThis & { [registryKey]?: ListenerRegistry };
  let registry = target[registryKey];
  if (!registry) {
    const groups = new Map<string, Subscription[]>();
    function dispatch(error: unknown, mechanism: 'window_error' | 'unhandled_rejection'): void {
      for (const subscriptions of groups.values()) {
        let current: Subscription | undefined;
        for (let index = subscriptions.length - 1; index >= 0; index -= 1) {
          if (subscriptions[index]!.captureGlobalErrors) {
            current = subscriptions[index];
            break;
          }
        }
        current?.capture(error, mechanism);
      }
    }
    const onError = (event: ErrorEvent) => dispatch(event.error, 'window_error');
    const onRejection = (event: PromiseRejectionEvent) =>
      dispatch(event.reason, 'unhandled_rejection');
    const onPageHide = () => {
      for (const subscriptions of groups.values()) subscriptions.at(-1)?.visibility();
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') onPageHide();
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('pagehide', onPageHide);
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', onVisibility);
    registry = {
      groups,
      remove() {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onRejection);
        window.removeEventListener('pagehide', onPageHide);
        if (typeof document !== 'undefined')
          document.removeEventListener('visibilitychange', onVisibility);
        delete target[registryKey];
      },
    };
    target[registryKey] = registry;
  }
  const subscription: Subscription = {
    captureGlobalErrors,
    capture: (error, mechanism) => {
      captureAdapted(client, error, undefined, mechanism, false);
    },
    visibility: () => {
      internal.supplementWithBeacon((endpoint, body) => {
        void Promise.resolve(
          transport(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            keepalive: true,
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
          }),
        )
          .then((response) => response?.body?.cancel?.())
          .catch(() => undefined);
        return true;
      });
    },
  };
  const subscriptions = registry.groups.get(key) ?? [];
  subscriptions.push(subscription);
  registry.groups.set(key, subscriptions);
  return () => {
    const index = subscriptions.indexOf(subscription);
    if (index >= 0) subscriptions.splice(index, 1);
    if (subscriptions.length === 0) registry.groups.delete(key);
    if (registry.groups.size === 0) registry.remove();
  };
}

function stableStorageKey(parts: readonly (string | undefined)[]): string {
  const joined = parts.filter(Boolean).join(':');
  let hash = 5381;
  for (let i = 0; i < joined.length; i += 1) {
    hash = ((hash << 5) + hash + joined.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

export function createBrowserClient(options: BrowserOptions): BrowserClient {
  const config = configuration(options, 'browser');
  const persistence: BrowserPersistence =
    options.persistence ?? (config.mode === 'standard' ? 'localStorage' : 'memory');
  const useOfflineQueue =
    options.offlineQueue === true &&
    persistence === 'localStorage' &&
    typeof window !== 'undefined';
  const queuePersistence = useOfflineQueue
    ? createLocalQueueStorage(
        stableStorageKey([
          config.envelope.project_key,
          config.envelope.environment,
          config.envelope.service,
        ]),
      )
    : undefined;
  const internal = createClient(config, queuePersistence);
  const enableDeviceId = config.mode === 'standard' || options.persistence !== undefined;
  const autoContext = options.autoContext ?? config.mode === 'standard';
  const identityManager = createBrowserIdentityManager({
    persistence,
    enableDeviceId,
    sessionTimeoutMs: options.sessionTimeoutMs,
  });
  const utmTracker = autoContext ? createUtmTracker(persistence) : undefined;
  let userId: string | undefined;

  function syncIdentity(touch = false): void {
    const sid = touch ? identityManager.touchSession() : identityManager.getSessionId();
    internal.setBrowserContext(userId, sid, identityManager.getDeviceId());
  }

  syncIdentity(false);

  if (autoContext) {
    const staticContext = readStaticBrowserContext(options.platform);
    internal.setContextProvider(() => readDynamicBrowserContext(staticContext, utmTracker));
  }

  async function mutateProfile(
    patch: Omit<
      ProfileMutationRequest,
      'schema_version' | 'project_key' | 'environment' | 'service' | 'user_id' | 'device_id'
    >,
  ): Promise<boolean> {
    if (!internal.isEnabled() || !userId || !config.profileEndpoints.length) return false;
    const deviceId = identityManager.getDeviceId();
    const mutation: ProfileMutationRequest = {
      schema_version: '1',
      ...(config.envelope.project_key ? { project_key: config.envelope.project_key } : {}),
      environment: config.envelope.environment,
      service: config.envelope.service,
      user_id: userId,
      ...(deviceId ? { device_id: deviceId } : {}),
      ...patch,
    };
    return sendProfileMutation(
      config.transport,
      config.profileEndpoints,
      mutation,
      undefined,
      config.limits.requestTimeoutMs,
      config.debug === 'dry_run',
      config.compression,
    );
  }

  const client: BrowserClient = {
    track(name, properties, context) {
      syncIdentity(true);
      return internal.track(name, properties, context);
    },
    captureError(error, context) {
      syncIdentity(true);
      return internal.captureError(error, context);
    },
    registerProperties: internal.registerProperties,
    unregisterProperty: internal.unregisterProperty,
    getRegisteredProperties: internal.getRegisteredProperties,
    trackTimerStart: internal.trackTimerStart,
    trackTimerPause: internal.trackTimerPause,
    trackTimerResume: internal.trackTimerResume,
    trackTimerEnd(eventName, properties, context) {
      syncIdentity(true);
      return internal.trackTimerEnd(eventName, properties, context);
    },
    flush: internal.flush,
    close: internal.close,
    getDiagnostics: internal.getDiagnostics,
    setEnabled: internal.setEnabled,
    isEnabled: internal.isEnabled,
    identify(id, traits) {
      if (id !== null && (typeof id !== 'string' || id.includes('\0') || utf8Bytes(id) > 128))
        throw new Error('Invalid telemetry user ID');
      userId = id ?? undefined;
      syncIdentity(true);
      if (userId && traits) {
        const sanitized = safeProperties(traits, {}, 'standard', config.redactKeys);
        const firstTouch = utmTracker?.getFirstTouchProperties();
        if (sanitized && Object.keys(sanitized.properties).length > 0) {
          void mutateProfile({
            set: sanitized.properties,
            ...(firstTouch && Object.keys(firstTouch).length ? { set_once: firstTouch } : {}),
          });
        }
      }
    },
    reset(resetOptions?: ResetOptions) {
      userId = undefined;
      identityManager.rotateSession();
      if (resetOptions?.resetDevice) identityManager.rotateDevice();
      syncIdentity(false);
    },
    getIdentity(): BrowserIdentity {
      const deviceId = identityManager.getDeviceId();
      return {
        sessionId: identityManager.getSessionId(),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(userId !== undefined ? { userId } : {}),
      };
    },
    async profileSet(properties: TrackProperties): Promise<boolean> {
      const sanitized = safeProperties(properties, {}, 'standard', config.redactKeys);
      if (!sanitized || !Object.keys(sanitized.properties).length) return false;
      const firstTouch = utmTracker?.getFirstTouchProperties();
      return mutateProfile({
        set: sanitized.properties,
        ...(firstTouch && Object.keys(firstTouch).length ? { set_once: firstTouch } : {}),
      });
    },
    async profileSetOnce(properties: TrackProperties): Promise<boolean> {
      const sanitized = safeProperties(properties, {}, 'standard', config.redactKeys);
      if (!sanitized || !Object.keys(sanitized.properties).length) return false;
      return mutateProfile({ set_once: sanitized.properties });
    },
    async profileIncrement(deltas: Readonly<Record<string, number>>): Promise<boolean> {
      const valid: Record<string, number> = {};
      for (const [k, v] of Object.entries(deltas)) {
        if (
          k &&
          k !== '__proto__' &&
          !k.includes('\0') &&
          utf8Bytes(k) <= 128 &&
          typeof v === 'number' &&
          Number.isFinite(v)
        ) {
          valid[k] = v;
        }
      }
      if (!Object.keys(valid).length) return false;
      return mutateProfile({ increment: valid });
    },
    async profileUnset(keys: readonly string[]): Promise<boolean> {
      const valid = keys.filter(
        (k) =>
          typeof k === 'string' &&
          k &&
          k !== '__proto__' &&
          !k.includes('\0') &&
          utf8Bytes(k) <= 128,
      );
      if (!valid.length) return false;
      return mutateProfile({ unset: valid });
    },
  };
  registerClient(client, internal);
  if (options.autoPageLeave && typeof window !== 'undefined') {
    internal.onClose(
      watchPageLeave((route, durationMs, nextRoute) => {
        client.track(
          'page_leave',
          { duration_ms: durationMs, ...(nextRoute ? { next_route: nextRoute } : {}) },
          { route },
        );
      }),
    );
  }
  internal.onClose(
    listen(
      client,
      internal,
      config.transport,
      JSON.stringify([
        config.envelope.project_key,
        config.envelope.environment,
        config.envelope.service,
      ]),
      options.captureGlobalErrors !== false,
    ),
  );
  if (options.autoPageView && typeof window !== 'undefined') {
    const initialRoute = currentBrowserRoute();
    if (initialRoute) client.track('page_view', {}, { route: initialRoute });
    internal.onClose(
      watchBrowserRoutes((toRoute, fromRoute) => {
        client.track('page_view', fromRoute ? { from_route: fromRoute } : {}, { route: toRoute });
      }),
    );
  }
  return client;
}

export function createBrowserTelemetry(options: BrowserOptions): BrowserClient {
  return createBrowserClient({
    mode: 'standard',
    captureStackFrames: true,
    captureSafeMessage: true,
    autoContext: true,
    persistence: 'localStorage',
    offlineQueue: true,
    ...options,
  });
}

const emptyFlushResult: FlushResult = {
  acknowledgedIds: [],
  pendingIds: [],
  droppedCount: 0,
  timedOut: false,
};

const emptyDiagnostics: Diagnostics = {
  dropped: {},
  queuedEvents: 0,
  queuedBytes: 0,
  state: 'closed',
};

export const telemetry: DefaultTelemetry = {
  init(options: BrowserOptions): BrowserClient {
    const existing = getDefaultBrowserClient();
    if (existing) return existing;
    const client = createBrowserTelemetry(options);
    setDefaultBrowserClient(client);
    return client;
  },
  getClient() {
    return getDefaultBrowserClient();
  },
  track(name, properties, context) {
    return getDefaultBrowserClient()?.track(name, properties, context) ?? null;
  },
  captureError(error, context) {
    return getDefaultBrowserClient()?.captureError(error, context) ?? null;
  },
  registerProperties(properties) {
    getDefaultBrowserClient()?.registerProperties(properties);
  },
  unregisterProperty(key) {
    getDefaultBrowserClient()?.unregisterProperty(key);
  },
  getRegisteredProperties() {
    return getDefaultBrowserClient()?.getRegisteredProperties() ?? {};
  },
  trackTimerStart(eventName) {
    getDefaultBrowserClient()?.trackTimerStart(eventName);
  },
  trackTimerPause(eventName) {
    getDefaultBrowserClient()?.trackTimerPause(eventName);
  },
  trackTimerResume(eventName) {
    getDefaultBrowserClient()?.trackTimerResume(eventName);
  },
  trackTimerEnd(eventName, properties, context) {
    return getDefaultBrowserClient()?.trackTimerEnd(eventName, properties, context) ?? null;
  },
  identify(id, traits) {
    const client = getDefaultBrowserClient();
    if (client) {
      client.identify(id, traits);
      return;
    }
    if (id !== null && (typeof id !== 'string' || id.includes('\0') || utf8Bytes(id) > 128))
      throw new Error('Invalid telemetry user ID');
    setPendingDefaultUser(id);
  },
  reset(resetOptions) {
    setPendingDefaultUser(null);
    getDefaultBrowserClient()?.reset(resetOptions);
  },
  getIdentity() {
    return getDefaultBrowserClient()?.getIdentity() ?? { sessionId: '' };
  },
  async profileSet(properties) {
    return (await getDefaultBrowserClient()?.profileSet(properties)) ?? false;
  },
  async profileSetOnce(properties) {
    return (await getDefaultBrowserClient()?.profileSetOnce(properties)) ?? false;
  },
  async profileIncrement(deltas) {
    return (await getDefaultBrowserClient()?.profileIncrement(deltas)) ?? false;
  },
  async profileUnset(keys) {
    return (await getDefaultBrowserClient()?.profileUnset(keys)) ?? false;
  },
  setEnabled(enabled) {
    getDefaultBrowserClient()?.setEnabled(enabled);
  },
  isEnabled() {
    return getDefaultBrowserClient()?.isEnabled() ?? false;
  },
  async flush(flushOptions) {
    const client = getDefaultBrowserClient();
    return client ? client.flush(flushOptions) : { ...emptyFlushResult };
  },
  async close(closeOptions) {
    setPendingDefaultUser(null);
    const client = getDefaultBrowserClient();
    if (!client) return { ...emptyFlushResult };
    try {
      return await client.close(closeOptions);
    } finally {
      setDefaultBrowserClient(undefined);
    }
  },
  getDiagnostics() {
    return getDefaultBrowserClient()?.getDiagnostics() ?? { ...emptyDiagnostics };
  },
};
