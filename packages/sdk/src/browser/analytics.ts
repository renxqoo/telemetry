import { viewEvent, leaveEvent } from '../../../protocol/src/page.js';
import { browserEventTime } from '../event-clock.js';
import { pageEvents, type EventOptions } from '../analytics.js';
import type * as Browser from '../types.js';
import type { BrowserDiagnostic as Diagnostic } from './errors.js';
import type { PageTransition } from './page-lifecycle.js';
import type { Visit, JourneyOptions } from './interaction.js';
import { createAttribution, captureSource } from './attribution.js';
import { createBrowserIdentity, sharedDevice } from './shared-device.js';
import { parseDsn } from '../../../protocol/src/dsn.js';
import { createPageDeliveries } from './details.js';
import { createRecording } from './recording.js';
import { configuration } from '../config.js';
import { clearLocalQueue, readStaticBrowserContext } from '../browser-env.js';
import { createJourneyNavigation, observeJourneyControls } from './interaction.js';
import { createBrowserClient } from '@oneaster/telemetry/browser';
import { createPageSession } from './visibility.js';
import { installWebVitalsPlugin } from './plugins.js';

export { browserErrorCodes, createBrowserErrorMonitor, type BrowserDiagnostic } from './errors.js';
export type { JourneyClick, JourneyOptions } from './interaction.js';
export { resolveLink } from './gestures.js';

type Page = Visit['page'];
type PageFields = { page_type: string; page_path: string; locale: string } & Record<string, string>;
type Monitor = { start: () => void; suspend: () => void; clear: () => void };
interface AnalyticsOptions<T extends Monitor> extends EventOptions {
  dsn: string | null;
  trafficType?: Browser.BrowserOptions['trafficType'];
  allowed: () => boolean;
  browserDetails?: () => boolean;
  reloading?: () => boolean;
  deviceCookie: string;
  release?: string;
  buildId?: string;
  errorCodes: readonly string[];
  monitor: (report: (error: Diagnostic) => void) => T;
  journey: JourneyOptions;
  resolvePage: (locale: string, path: string) => PageFields | null;
  content: (page: Page) => Pick<Browser.CaptureContext, 'contentId' | 'pageTitle'>;
  dimensions: readonly string[];
  replayAllowed: (path: string) => boolean;
}
type Options = AnalyticsOptions<Monitor>;

function runSafely(run: () => void) {
  try {
    run();
  } catch {
    return;
  }
}

function closeClient(client: Browser.BrowserClient) {
  runSafely(() => {
    void Promise.resolve(client.close()).catch(() => {});
  });
}

function eventContext(occurredAt: Date) {
  return { ...safeValue(() => readStaticBrowserContext(undefined, true), {}), occurredAt };
}

function pageContext(page: Page, occurredAt: Date, options: Options) {
  const path = options.journey.pagePath(page);
  return {
    ...eventContext(occurredAt),
    route: page.page_path,
    pageViewId: page.page_view_id,
    pageKey: page.page_type,
    ...options.content(page),
    pageUrl: path ? location.origin + path : undefined,
    traceId: page.page_view_id.replaceAll('-', ''),
    locale: page.locale,
  };
}

function deliverError(
  client: Browser.BrowserClient,
  error: Diagnostic,
  context: ReturnType<typeof pageContext>,
) {
  const { name, code, message, stack } = error;
  client.captureError(
    { name, code, message, stack },
    {
      ...context,
      operation: error.operation,
      handled: error.handled,
    },
  );
}

function safeValue<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

interface SenderClient {
  device?: string | undefined;
  client?: Browser.BrowserClient;
}

function browserClient(options: Options, dsn: string, allowed: () => boolean) {
  const { buildId, release, errorCodes } = options;
  const transport = globalThis.fetch;
  return createBrowserClient({
    dsn,
    mode: 'strict',
    trafficType: options.trafficType,
    events: options.events,
    buildId,
    release,
    persistence: 'localStorage',
    captureStackFrames: true,
    captureSafeMessage: true,
    errorCodes,
    errorProperties: { operation: { type: 'string', maxBytes: 64 } },
    autoContext: false,
    browserDetails: options.browserDetails,
    captureGlobalErrors: false,
    offlineQueue: true,
    transport: (url, init) => {
      if (!allowed()) return Promise.reject(new Error('Analytics disabled'));
      return transport(url, { ...init, referrerPolicy: 'no-referrer' });
    },
  });
}

function eventFields(
  options: Options,
  name: string,
  properties: Record<string, string | number>,
  context: { page: Page; channel: string; reset: boolean; detached: boolean },
) {
  if (name === viewEvent || name === leaveEvent) {
    const omitArrival =
      context.reset || (context.detached && properties.navigation_type === 'new_tab');
    const fields: Record<string, string | number> = {
      ...context.page,
      ...(name === leaveEvent || !omitArrival ? properties : {}),
    };
    delete fields.page_view_id;
    return { ...fields, channel: context.channel };
  }
  for (const key of options.dimensions) {
    if (context.page[key] && Object.hasOwn(options.events[name] ?? {}, key))
      properties = { ...properties, [key]: context.page[key] };
  }
  return properties;
}

function createSender(
  options: Options,
  allowed: () => boolean,
  nav: Navigation,
  nextContext: ReturnType<typeof createPageSession<Visit>>['context'],
) {
  const { dsn } = options;
  const state: SenderClient = {};
  const deliveries = createPageDeliveries(() => parseDsn(dsn!), options.browserDetails);
  let attribution = createAttribution(options.journey.scope + '_source');
  let identify = createBrowserIdentity(options.journey.scope);
  let generation = 0;
  async function send(
    name: string | Diagnostic,
    properties: Record<string, string | number>,
    visit: Visit | Pick<Visit, 'userId' | 'deviceId'>,
    meta: { eventId?: string; begin?: ReturnType<Navigation['arrive']>; redirect?: boolean } = {},
  ) {
    if (!dsn || !allowed()) return;
    const current = generation;
    const occurredAt = browserEventTime();
    try {
      const source = meta.begin && captureSource();
      const details = name === viewEvent ? deliveries.prepare(!visit.userId) : undefined;
      if (!state.client && !meta.redirect) await Promise.resolve();
      if (current !== generation || !allowed()) return;
      const client = (state.client ??= browserClient(options, dsn, allowed));
      deliveries.submit(() =>
        runSafely(() => {
          if (current !== generation || !allowed()) return;
          if (!('page' in visit)) {
            const { identity } = identify(client, visit);
            if (typeof name === 'string')
              client.track(name, properties, {
                ...eventContext(occurredAt),
                ...identity,
                eventId: meta.eventId,
              });
            return;
          }
          let reset = false;
          let detached = false;
          if (meta.begin && source) {
            const resolved = identify(client, visit);
            const { identity } = resolved;
            visit.snapshot = { identity, source: attribution(identity.sessionId, source) };
            state.device = identity.deviceId;
            reset = resolved.reset;
            detached = resolved.detached;
            const { arrival, segment } = meta.begin(identity);
            name = segment ? 'page_segment' : viewEvent;
            properties = segment ?? { ...arrival };
          }
          if (!visit.snapshot) return;
          const { tab, resumed } = nextContext();
          const { page, snapshot } = resumed ?? visit;
          if (!snapshot) return;
          const {
            identity,
            source: { channel, tags },
          } = snapshot;
          const context = {
            ...pageContext(page, resumed ? browserEventTime() : occurredAt, options),
            ...identity,
            ...tab,
            eventId: meta.eventId,
          };
          if (typeof name !== 'string') return deliverError(client, name, context);
          client.track(
            name,
            eventFields(options, name, properties, { page, channel, reset, detached }),
            { ...context, ...tags, ...details?.() },
          );
        }),
      );
      if (meta.redirect) deliveries.drain();
    } catch {
      return;
    }
  }
  const recording = createRecording(
    async (current) => {
      if (!dsn || !current()) return null;
      const client = (state.client ??= browserClient(options, dsn, allowed));
      return new Promise<Browser.BrowserClient>((resolve) =>
        deliveries.submit(() => resolve(client)),
      );
    },
    allowed,
    () => state.device,
  );
  function stop() {
    recording.cancel();
    deliveries.drain();
    nav.stop();
    generation++;
    attribution = createAttribution(options.journey.scope + '_source');
    identify = createBrowserIdentity(options.journey.scope);
    if (!allowed() && dsn) {
      nav.clear();
      state.client?.setEnabled(false);
      const { release, buildId } = options;
      runSafely(() =>
        clearLocalQueue(configuration({ dsn, release, buildId, mode: 'strict' }, 'browser')),
      );
    }
    if (state.client) closeClient(state.client);
    state.client = undefined;
    state.device = undefined;
  }
  function expired(visit: Visit) {
    const { client } = state;
    if (!client || !visit.snapshot || !allowed()) return false;
    client.identify(visit.userId ?? null);
    return client.getIdentity().sessionId !== visit.snapshot.identity.sessionId;
  }
  function enter(visit: Visit, reason: PageTransition) {
    const begin = nav.arrive(visit, reason);
    void send(reason === 'navigation' ? viewEvent : 'page_segment', {}, visit, { begin });
  }
  return { send, enter, expired, stop, replay: recording.start, cancelRecording: recording.cancel };
}

type Navigation = ReturnType<typeof createJourneyNavigation>;

function trackRoutes<T extends Monitor>(
  sender: ReturnType<typeof createSender>,
  nav: Navigation,
  options: AnalyticsOptions<T>,
  minimum: number,
) {
  let controls: ReturnType<typeof observeJourneyControls> | undefined;
  let watching = false;
  let first = true;
  let stopVitals: (() => void) | undefined;
  let lastPage: string | null = null;
  const monitor = options.monitor((error) => record(error, {}));
  const session = createPageSession<Visit>({
    handoff: nav,
    resume: refresh,
    restart: (visit) => restart(visit, 'resume'),
    heartbeatMs: 15000,
    observeExit: true,
    minimumDuration: minimum,
    checkpoint(visit, duration_ms, reason) {
      if (reason !== 'heartbeat') controls?.checkpoint();
      void sender.send('page_checkpoint', { duration_ms }, visit);
    },
    leave(visit, duration_ms, leave_reason) {
      stopVitals?.();
      stopVitals = undefined;
      controls?.checkpoint();
      if (duration_ms !== undefined)
        void sender.send(leaveEvent, { duration_ms, leave_reason }, visit);
    },
  });

  function refresh() {
    const { active } = session;
    if (!active || !sender.expired(active)) return;
    session.end('session_rotate');
    restart(active, 'session_rotate');
  }
  function restart({ page, userId, deviceId }: Visit, reason: 'resume' | 'session_rotate') {
    const next = { page: { ...page, page_view_id: crypto.randomUUID() }, userId, deviceId };
    sender.enter(next, reason);
    session.begin(next);
    controls?.restartVisibility();
  }
  function record(
    name: string | Diagnostic,
    fields: Record<string, string | number>,
    eventId?: string,
  ) {
    runSafely(() => {
      if (name !== 'scroll_depth') refresh();
      if (session.active) void sender.send(name, fields, session.active, { eventId });
    });
  }
  function observe() {
    watching = true;
    const visit = session.active;
    if (!visit || controls) return;
    controls = observeJourneyControls(nav, record, options.journey);
    if (!first) return;
    first = false;
    if (performance.getEntriesByType?.('navigation').length)
      stopVitals = installWebVitalsPlugin({
        track(name, props) {
          if (
            typeof props?.metric === 'string' &&
            typeof props.value === 'number' &&
            typeof props.rating === 'string'
          )
            void sender.send(
              name,
              {
                metric: props.metric,
                value: props.value,
                rating: props.rating,
              },
              session.active ?? visit,
            );
          return null;
        },
      });
  }

  function pause(reason: 'route_change' | 'identity_change' | 'unmount' | 'restoring') {
    if (reason === 'unmount') {
      watching = false;
      monitor.clear();
    } else monitor.suspend();
    if (reason === 'restoring') session.pause();
    else session.end(reason);
    controls?.stop();
    controls = undefined;
  }
  function start(visit: Visit) {
    session.begin(visit);
    monitor.start();
    if (watching) runSafely(observe);
  }
  function visit(locale: string, pathname: string, userId?: string) {
    const [path] = pathname.split(/[?#]/, 1);
    const key = `${locale}:${path}`;
    const changed = lastPage !== key;
    const deviceId = safeValue(() => sharedDevice(options.deviceCookie), null);
    const active = session.current;
    if (!changed && active && active.userId === userId && active.deviceId === deviceId) {
      if (!session.active) start(active);
      else refresh();
      return false;
    }
    pause(changed ? 'route_change' : 'identity_change');
    lastPage = key;
    const fields = safeValue(() => options.resolvePage(locale, path), null);
    const page: Page | null =
      fields && typeof globalThis.crypto?.randomUUID === 'function'
        ? { ...fields, page_view_id: crypto.randomUUID() }
        : null;
    if (!page) {
      nav.clear();
      return changed;
    }
    const current = { page, userId, deviceId };
    sender.enter(current, changed ? 'navigation' : 'identity_change');
    start(current);
    return changed;
  }
  function stop() {
    pause('unmount');
    lastPage = null;
  }
  return {
    observe,
    context: session.context,
    record,
    active: () => session.active,
    current: () => session.current,
    pause,
    monitor,
    visit,
    stop,
  };
}

export function createPageAnalytics<T extends Monitor>(options: AnalyticsOptions<T>) {
  const allowed = () => !!options.dsn && safeValue(options.allowed, false);
  const nav = createJourneyNavigation(options.journey);
  const events = pageEvents(options);
  const sender = createSender({ ...options, events }, allowed, nav, () => pages.context());
  const pages = trackRoutes(sender, nav, options, events.page_leave.duration_ms.minimum);

  function loginOnRedirect(userId: string) {
    if (!userId || !allowed()) return;
    pause('identity_change');
    account = { userId, deviceId: safeValue(() => sharedDevice(options.deviceCookie), null) };
    void sender.send('account_login', {}, account, { redirect: true });
  }
  let publicRoute = false;
  let account: Pick<Visit, 'userId' | 'deviceId'> | undefined;
  const reported = new Set<string>();
  let consent: (() => boolean) | undefined;
  function replay(authorized: () => boolean) {
    const current = () => publicRoute && safeValue(authorized, false);
    consent = current;
    if (publicRoute && pages.active()) sender.replay(current);
    return () => {
      if (consent !== current) return;
      consent = undefined;
      sender.cancelRecording();
    };
  }
  function visit(locale: string, pathname: string, id?: string, transition?: 'login' | 'logout') {
    return safeValue(() => {
      if (!allowed()) {
        stop();
        return false;
      }
      const previous = pages.current() ?? account;
      if (transition === 'logout' && !id && previous?.userId)
        void sender.send('account_logout', {}, previous);
      const wasPublic = publicRoute;
      const reloading = !!options.reloading && safeValue(options.reloading, false);
      if (reloading) pause('route_change');
      const changed = !reloading && pages.visit(locale, pathname, id);
      publicRoute = !!pages.active() && safeValue(() => options.replayAllowed(pathname), false);
      if (changed) reported.clear();
      const active = pages.active();
      account = id
        ? {
            userId: id,
            deviceId: active
              ? active.deviceId
              : safeValue(() => sharedDevice(options.deviceCookie), null),
          }
        : undefined;
      if (transition === 'login' && account)
        void sender.send('account_login', {}, active ?? account);
      if (
        previous?.userId !== id ||
        previous?.deviceId !== pages.active()?.deviceId ||
        !publicRoute
      )
        sender.cancelRecording();
      if (!wasPublic && publicRoute && consent) sender.replay(consent);
      return changed;
    }, false);
  }
  function pause(reason: 'route_change' | 'identity_change' | 'restoring' = 'identity_change') {
    runSafely(sender.cancelRecording);
    runSafely(() => pages.pause(reason));
  }
  function stop() {
    publicRoute = false;
    account = undefined;
    reported.clear();
    consent = undefined;
    runSafely(pages.stop);
    runSafely(sender.stop);
  }
  function record(name: string, properties: Record<string, string | number>) {
    pages.record(name, properties);
  }
  function recordOnce(name: string, properties: Record<string, string | number>) {
    if (!allowed() || !pages.active()) return;
    const key = JSON.stringify([
      name,
      Object.keys(properties)
        .sort()
        .map((field) => [field, properties[field]]),
    ]);
    if (reported.has(key)) return;
    reported.add(key);
    record(name, properties);
  }
  return {
    visit,
    loginOnRedirect,
    record,
    recordOnce,
    replay,
    observe: () => runSafely(pages.observe),
    pause,
    stop,
    currentPage: () => (allowed() ? pages.active()?.page.page_type : undefined),
    monitor: pages.monitor,
  };
}
