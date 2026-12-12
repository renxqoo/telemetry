import { configuration } from './config.js';
import { createClient } from './core.js';
import { captureAdapted, forwardLogs, registerClient, registerClientResolver } from './adapters.js';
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
import {
  getDefaultBrowserClient,
  setDefaultBrowserClient,
  setPendingDefaultUser,
} from './singleton.js';
import { utf8Bytes } from '../../protocol/src/index.js';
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
  LogLevel,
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
  visibility: (pageHide: boolean) => void;
}
interface ListenerRegistry {
  groups: Map<string, Subscription[]>;
  remove: () => void;
}
const registryKey = Symbol.for('oneaster.telemetry.browser.listeners.v1');

function listen(
  client: BrowserClient,
  internal: InternalClient,
  key: string,
  captureGlobalErrors: boolean,
  flushPageLeave: () => void,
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
      for (const subscriptions of groups.values()) subscriptions.at(-1)?.visibility(true);
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        for (const subscriptions of groups.values()) subscriptions.at(-1)?.visibility(false);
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
    visibility: (pageHide) => {
      if (pageHide) flushPageLeave();
      internal.supplementWithKeepalive();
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

export function createBrowserClient(options: BrowserOptions): BrowserClient {
  const config = configuration(options, 'browser');
  const persistence: BrowserPersistence =
    options.persistence ?? (config.mode === 'standard' ? 'localStorage' : 'memory');
  const useOfflineQueue =
    options.offlineQueue === true &&
    config.debug !== 'dry_run' &&
    persistence === 'localStorage' &&
    typeof window !== 'undefined';
  const queuePersistence = useOfflineQueue
    ? createLocalQueueStorage(
        JSON.stringify([
          config.envelope.project_key,
          config.envelope.environment,
          config.envelope.service,
          config.envelope.release,
          config.envelope.build_id,
          config.mode,
        ]),
      )
    : undefined;
  const internal = createClient(config, queuePersistence);
  const session: NonNullable<InternalClient['browserSession']> = {
    config,
    plugins: new Map(),
    track(name, properties) {
      if (internal.isEnabled()) syncIdentity(true);
      return internal.captureInteraction(name, properties);
    },
  };
  function stopPlugins() {
    for (const stop of session.plugins.values()) stop();
  }
  internal.onClose(stopPlugins);
  internal.browserSession = session;
  internal.onClose(() => session.notify?.('closed'));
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
    session.notify?.();
  }

  syncIdentity(false);

  if (autoContext) {
    const staticContext = readStaticBrowserContext(options.platform);
    internal.setContextProvider(() => readDynamicBrowserContext(staticContext, utmTracker));
  }

  const client: BrowserClient = {
    ...forwardLogs(() => {
      if (internal.isEnabled()) syncIdentity(true);
      return internal;
    }),
    track(name, properties, context) {
      if (internal.isEnabled()) syncIdentity(true);
      return internal.track(name, properties, context);
    },
    captureError(error, context) {
      if (internal.isEnabled()) syncIdentity(true);
      return internal.captureError(error, context);
    },
    registerProperties: internal.registerProperties,
    unregisterProperty: internal.unregisterProperty,
    getRegisteredProperties: internal.getRegisteredProperties,
    trackTimerStart: internal.trackTimerStart,
    trackTimerPause: internal.trackTimerPause,
    trackTimerResume: internal.trackTimerResume,
    trackTimerEnd(eventName, properties, context) {
      if (internal.isEnabled()) syncIdentity(true);
      return internal.trackTimerEnd(eventName, properties, context);
    },
    flush: internal.flush,
    close: internal.close,
    getDiagnostics: internal.getDiagnostics,
    setEnabled(enabled) {
      const before = internal.isEnabled();
      internal.setEnabled(enabled);
      if (!enabled) {
        session.notify?.('disabled');
        stopPlugins();
      }
      if (before !== internal.isEnabled()) refreshPageTracking();
    },
    isEnabled: internal.isEnabled,
    identify(id) {
      if (id !== null && (typeof id !== 'string' || id.includes('\0') || utf8Bytes(id) > 128))
        throw new Error('Invalid telemetry user ID');
      if (userId !== (id ?? undefined)) stopPlugins();
      userId = id ?? undefined;
      syncIdentity(true);
    },
    reset(resetOptions?: ResetOptions) {
      userId = undefined;
      stopPlugins();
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
  };
  registerClient(client, internal);
  let leave: ReturnType<typeof watchPageLeave> | undefined;
  let stopView: (() => void) | undefined;
  function stopPageTracking() {
    leave?.stop();
    stopView?.();
    leave = undefined;
    stopView = undefined;
  }
  function refreshPageTracking() {
    stopPageTracking();
    if (!internal.isEnabled() || typeof window === 'undefined') return;
    if (options.autoPageLeave) {
      leave = watchPageLeave((route, durationMs, nextRoute) => {
        client.track(
          'page_leave',
          { duration_ms: durationMs, ...(nextRoute ? { next_route: nextRoute } : {}) },
          { route },
        );
      });
    }
    if (options.autoPageView) {
      stopView = watchBrowserRoutes((toRoute, fromRoute) => {
        client.track('page_view', fromRoute ? { from_route: fromRoute } : {}, { route: toRoute });
      });
    }
  }
  refreshPageTracking();
  internal.onClose(stopPageTracking);
  internal.onClose(
    listen(
      client,
      internal,
      JSON.stringify([
        config.envelope.project_key,
        config.envelope.environment,
        config.envelope.service,
      ]),
      options.captureGlobalErrors !== false,
      () => leave?.flush(),
    ),
  );
  if (options.autoPageView && typeof window !== 'undefined') {
    const initialRoute = currentBrowserRoute();
    if (initialRoute) client.track('page_view', {}, { route: initialRoute });
  }
  return client;
}

export function createBrowserTelemetry(options: BrowserOptions): BrowserClient {
  return createBrowserClient({
    mode: 'standard',
    offlineQueue: options.mode !== 'strict',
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
  ...forwardLogs(getDefaultBrowserClient),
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
  identify(id) {
    const client = getDefaultBrowserClient();
    if (client) {
      client.identify(id);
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

registerClientResolver(telemetry, () => getDefaultBrowserClient() ?? undefined);
