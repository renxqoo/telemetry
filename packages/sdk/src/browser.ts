import { captureSource, createAttribution } from './browser/attribution.js';
import { createPageDeliveries } from './browser/details.js';
import { observeBrowserErrors } from './browser/error-listeners.js';
import { trackPages } from './pages.js';
import { configuration } from './config.js';
import { createClient } from './core.js';
import { captureAdapted, forwardLogs, registerClient, resolveInternalClient } from './adapters.js';
import {
  browserScope,
  createBrowserIdentityManager,
  createLocalQueueStorage,
  readDynamicBrowserContext,
  readStaticBrowserContext,
} from './browser-env.js';
import {
  getDefaultBrowserClient,
  pendingDefaultControls,
  registerDefaultBrowserFacade,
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
  PageDescriptor,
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
  visibility: (event?: PageTransitionEvent) => void;
}
interface ListenerRegistry {
  groups: Map<string, Subscription[]>;
  remove: () => void;
}
const registryKey = Symbol.for('oneaster.telemetry.browser.visibility');

function listen(
  client: BrowserClient,
  internal: InternalClient,
  key: string,
  captureGlobalErrors: boolean,
  flushPageLeave: (persisted: boolean) => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const target = globalThis as typeof globalThis & { [registryKey]?: ListenerRegistry };
  let registry = target[registryKey];
  if (!registry) {
    const groups = new Map<string, Subscription[]>();
    const onPageHide = (event: PageTransitionEvent) => {
      for (const subscriptions of groups.values()) subscriptions.at(-1)?.visibility(event);
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        for (const subscriptions of groups.values()) subscriptions.at(-1)?.visibility();
    };
    window.addEventListener('pagehide', onPageHide);
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', onVisibility);
    registry = {
      groups,
      remove() {
        window.removeEventListener('pagehide', onPageHide);
        if (typeof document !== 'undefined')
          document.removeEventListener('visibilitychange', onVisibility);
        delete target[registryKey];
      },
    };
    target[registryKey] = registry;
  }
  const stopErrors = captureGlobalErrors
    ? observeBrowserErrors(key, {
        exception: (error, mechanism) => {
          captureAdapted(client, error, undefined, mechanism, false);
        },
      })
    : undefined;
  const subscription: Subscription = {
    visibility: (event) => {
      if (event) flushPageLeave(event.persisted);
      internal.supplementWithKeepalive();
    },
  };
  const subscriptions = registry.groups.get(key) ?? [];
  subscriptions.push(subscription);
  registry.groups.set(key, subscriptions);
  return () => {
    stopErrors?.();
    const index = subscriptions.indexOf(subscription);
    if (index >= 0) subscriptions.splice(index, 1);
    if (subscriptions.length === 0) registry.groups.delete(key);
    if (registry.groups.size === 0) registry.remove();
  };
}

function startBrowserClient(options: BrowserOptions, asDefault: boolean): BrowserClient {
  if (options.manualPages && (options.autoPageView || options.resolvePage))
    throw new Error('Choose automatic or manual page tracking');
  if (
    options.initialUserId !== undefined &&
    (typeof options.initialUserId !== 'string' ||
      !options.initialUserId ||
      options.initialUserId.includes('\0') ||
      utf8Bytes(options.initialUserId) > 128)
  )
    throw new Error('Invalid telemetry user ID');
  const config = configuration(options, 'browser');
  const automatic =
    config.mode === 'standard' &&
    options.autoContext !== false &&
    !options.manualPages &&
    !options.resolvePage;
  const pageOptions = {
    ...options,
    mode: config.mode,
    autoPageView: options.autoPageView ?? (automatic || !!options.resolvePage),
    autoPageLeave:
      options.autoPageLeave ??
      ((automatic || (config.mode === 'standard' && !!options.resolvePage)) &&
        options.autoPageView !== false),
  };
  const persistence: BrowserPersistence =
    options.persistence ?? (config.mode === 'standard' ? 'localStorage' : 'memory');
  const scope = browserScope(config);
  const useOfflineQueue =
    options.offlineQueue === true &&
    config.debug !== 'dry_run' &&
    persistence === 'localStorage' &&
    typeof window !== 'undefined';
  const queuePersistence = useOfflineQueue ? createLocalQueueStorage(config) : undefined;
  const internal = createClient(config, queuePersistence);
  const session: NonNullable<InternalClient['browserSession']> = {
    config,
    controls: asDefault ? pendingDefaultControls() : { exposures: 0 },
    plugins: new Map(),
    track: internal.captureInteraction,
  };
  function stopPlugins() {
    for (const stop of session.plugins.values()) stop();
  }
  internal.onClose(stopPlugins);
  internal.onClose(() => session.controls?.clicks?.stop());
  internal.browserSession = session;
  internal.onClose(() => session.notify?.('closed'));
  const enableDeviceId = config.mode === 'standard' || options.persistence !== undefined;
  const autoContext = options.autoContext ?? config.mode === 'standard';
  const identityManager = createBrowserIdentityManager({
    scope,
    persistence,
    enableDeviceId,
    sessionTimeoutMs: options.sessionTimeoutMs,
  });
  const attribution = createAttribution(
    persistence === 'localStorage' ? '__oa_telemetry_source:' + scope : undefined,
  );
  let userId = options.initialUserId;

  function getIdentity(): BrowserIdentity {
    const deviceId = identityManager.getDeviceId();
    return {
      sessionId: identityManager.getSessionId(),
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(userId !== undefined ? { userId } : {}),
    };
  }

  let pages: ReturnType<typeof trackPages> | undefined;
  const deliveries = createPageDeliveries(
    () => ({
      endpoint: new URL(config.endpoints[0]!, window.location.href).origin,
      credential: config.envelope.project_key,
      environment: config.envelope.environment,
    }),
    options.browserDetails,
  );
  function refreshSession() {
    const previous = identityManager.getSessionId();
    if (identityManager.touchSession() !== previous) pages?.rotate('session_rotate');
    session.notify?.();
  }
  const staticContext = autoContext ? readStaticBrowserContext(options.platform) : undefined;
  function snapshot() {
    if (!staticContext) return;
    const { tags } = attribution(identityManager.getSessionId(), captureSource());
    return { ...readDynamicBrowserContext(staticContext), ...tags };
  }
  internal.setContextProvider((interaction) => {
    if (!internal.isEnabled()) return {};
    if (!pages?.emitting) {
      deliveries.drain();
      refreshSession();
    }
    return {
      ...(interaction
        ? { deviceType: staticContext?.deviceType }
        : (pages?.viewContext ?? snapshot())),
      ...getIdentity(),
      ...pages?.context(),
    };
  });

  const client: BrowserClient = {
    ...forwardLogs(() => internal),
    viewPage(page) {
      return pages?.manual(page) ?? null;
    },
    track: internal.track,
    captureError: internal.captureError,
    registerProperties: internal.registerProperties,
    unregisterProperty: internal.unregisterProperty,
    getRegisteredProperties: internal.getRegisteredProperties,
    trackTimerStart: internal.trackTimerStart,
    trackTimerPause: internal.trackTimerPause,
    trackTimerResume: internal.trackTimerResume,
    trackTimerEnd: internal.trackTimerEnd,
    flush(options) {
      deliveries.drain();
      return internal.flush(options);
    },
    close(options) {
      deliveries.drain();
      return internal.close(options);
    },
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
    async journeyFetch(input, init) {
      const url = new URL(input, window.location.href);
      if (url.origin !== window.location.origin || !['http:', 'https:'].includes(url.protocol))
        throw new TypeError('Journey requests require the same origin');
      const headers = new Headers(init?.headers);
      if (internal.isEnabled()) refreshSession();
      const current = internal.isEnabled() ? pages?.request() : undefined;
      if (current) {
        const id = crypto.randomUUID();
        const sent = internal.track(
          'request_started',
          { trigger_event_id: current.trigger },
          { requestId: id },
        );
        const visit = current.visit();
        if (sent && visit && config.debug !== 'dry_run') {
          headers.set('x-telemetry-request', id);
          headers.set('x-telemetry-session', visit.identity.sessionId);
          headers.set('x-telemetry-page', visit.id);
        }
      }
      return window.fetch(url, { ...init, headers, redirect: 'error', mode: 'same-origin' });
    },
    logout() {
      if (userId && automatic && pageOptions.autoPageView && options.autoJourney !== false)
        internal.track('account_logout');
      client.reset({ resetDevice: true });
    },
    identify(id) {
      if (id !== null && (typeof id !== 'string' || id.includes('\0') || utf8Bytes(id) > 128))
        throw new Error('Invalid telemetry user ID');
      const changed = userId !== (id ?? undefined);
      if (changed) stopPlugins();
      if (changed && userId !== undefined) identityManager.rotateSession();
      userId = id ?? undefined;
      const previous = identityManager.getSessionId();
      identityManager.touchSession();
      if (changed || previous !== identityManager.getSessionId())
        pages?.rotate(changed ? 'identity_change' : 'session_rotate');
      session.notify?.();
    },
    reset(resetOptions?: ResetOptions) {
      userId = undefined;
      stopPlugins();
      identityManager.rotateSession();
      if (resetOptions?.resetDevice) identityManager.rotateDevice();
      pages?.rotate('identity_change');
      session.notify?.();
    },
    getIdentity,
  };
  registerClient(client, internal);
  internal.onClose(identityManager.observeDevice(() => client.reset()));
  function stopPageTracking() {
    deliveries.drain();
    pages?.stop();
    pages = undefined;
  }
  function refreshPageTracking() {
    stopPageTracking();
    if (
      internal.isEnabled() &&
      typeof window !== 'undefined' &&
      (pageOptions.autoPageView ||
        pageOptions.autoPageLeave ||
        options.manualPages ||
        options.resolvePage)
    ) {
      pages = trackPages(
        pageOptions,
        client,
        deliveries,
        snapshot,
        refreshSession,
        automatic && pageOptions.autoPageView && options.autoJourney !== false
          ? {
              owner: session.controls!,
              scope:
                persistence === 'localStorage' && config.debug !== 'dry_run'
                  ? JSON.stringify([scope, config.envelope.service])
                  : undefined,
              endpoints: config.endpoints,
            }
          : undefined,
      );
      pages.start();
    }
  }
  internal.onClose(stopPageTracking);
  internal.onClose(
    listen(
      client,
      internal,
      JSON.stringify([scope, config.envelope.service]),
      options.captureGlobalErrors !== false,
      (persisted) => pages?.hide(persisted),
    ),
  );
  if (asDefault) setDefaultBrowserClient(client);
  refreshPageTracking();
  return client;
}

export function createBrowserClient(options: BrowserOptions): BrowserClient {
  return startBrowserClient(options, false);
}

function standardOptions(options: BrowserOptions): BrowserOptions {
  return {
    mode: 'standard',
    offlineQueue: options.mode !== 'strict',
    ...options,
  };
}

export function createBrowserTelemetry(options: BrowserOptions): BrowserClient {
  return startBrowserClient(standardOptions(options), false);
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
  viewPage(page) {
    return getDefaultBrowserClient()?.viewPage(page) ?? null;
  },
  init(options: BrowserOptions): BrowserClient {
    const existing = getDefaultBrowserClient();
    if (existing) {
      const original = resolveInternalClient(existing)?.browserSession?.config;
      const next = configuration(standardOptions(options), 'browser');
      if (
        !original ||
        browserScope(original) !== browserScope(next) ||
        original.trafficType !== next.trafficType ||
        original.envelope.service !== next.envelope.service
      )
        throw new Error(
          'Different browser scope: use createBrowserTelemetry for an independent client',
        );
      return existing;
    }
    return startBrowserClient(standardOptions(options), true);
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
  journeyFetch(input, init) {
    const client = getDefaultBrowserClient();
    return client
      ? client.journeyFetch(input, init)
      : window.fetch(input, { ...init, mode: 'same-origin', redirect: 'error' });
  },
  logout() {
    setPendingDefaultUser(null);
    getDefaultBrowserClient()?.logout();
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

registerDefaultBrowserFacade(telemetry);
