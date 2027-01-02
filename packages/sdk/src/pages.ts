import { createPageLifecycle, type PageTransition } from './browser/page-lifecycle.js';
import type { createPageDeliveries } from './browser/details.js';
import { createPageSession } from './browser/visibility.js';
import { controls } from './browser/controls.js';
import { observeJourney, type JourneyOptions } from './browser/journey.js';
import { publicPageUrl, validPageTitle } from '../../protocol/src/page.js';
import { redactText, validPageField } from '../../protocol/src/index.js';
import { currentBrowserRoute, watchBrowserNavigation } from './browser-env.js';
import type {
  BrowserClient,
  BrowserOptions,
  BrowserIdentity,
  PageDescriptor,
  CaptureContext,
  TrackProperties,
} from './types.js';

type Page = Pick<CaptureContext, 'pageKey' | 'contentId' | 'pageUrl' | 'pageTitle'> & {
  route: string;
};
function title() {
  if (typeof document === 'undefined' || typeof document.title !== 'string') return;
  const value = document.title.trim().replace(/\s+/g, ' ');
  return validPageTitle(value) ? value : undefined;
}
function discover(path: string): Page {
  const origin = window.location.origin;
  if (!origin) return { route: path };
  const pageUrl = origin + path;
  if (!publicPageUrl(pageUrl)) return { route: '/[redacted]' };
  const segments = path.split('/').filter(Boolean);
  const contentId = segments.length > 1 ? decodeURIComponent(segments.pop()!) : undefined;
  const route = contentId
    ? '/' + segments.join('/') + '/[content]' + (path.endsWith('/') ? '/' : '')
    : path;
  return { pageUrl, contentId, pageTitle: title(), route };
}
type Visit = {
  page: Page;
  id: string;
  identity: BrowserIdentity;
  snapshot: Partial<CaptureContext> | undefined;
};
function descriptor(input: PageDescriptor | undefined): Page | undefined {
  if (!input) return;
  const { pageKey, contentId, route } = input;
  if (
    !validPageField('page_key', pageKey) ||
    (contentId !== undefined && !validPageField('content_id', contentId)) ||
    typeof route !== 'string' ||
    !/^\/[a-zA-Z0-9_./:[\]-]{0,255}$/.test(route) ||
    redactText(route).redacted
  )
    return;
  return { pageKey, contentId, route };
}
export function trackPages(
  options: BrowserOptions,
  client: BrowserClient,
  deliveries: ReturnType<typeof createPageDeliveries>,
  snapshot: () => Partial<CaptureContext> | undefined,
  touch: () => void,
  optionsJourney?: JourneyOptions,
) {
  const session = createPageSession<Visit, Page>({
    resume: touch,
    minimumDuration: options.events?.page_leave?.duration_ms?.minimum,
    checkpoint(_visit, duration_ms) {
      if (options.checkpointOnHide && !emitting) emit('page_checkpoint', { duration_ms });
    },
    leave(_visit, duration_ms, reason, next) {
      deliveries.drain();
      let evidence: TrackProperties | undefined;
      emitting = true;
      try {
        controls(client)?.vitals?.forEach((stop) => stop());
        evidence = journey?.end();
      } finally {
        emitting = false;
      }
      const rotating = reason === 'identity_change' || reason === 'session_rotate';
      const withReason = declared('page_leave', 'leave_reason');
      if (duration_ms !== undefined && options.autoPageLeave && (!rotating || withReason))
        emit('page_leave', {
          ...evidence,
          duration_ms,
          ...(withReason ? { leave_reason: reason } : {}),
          ...(next && declared('page_leave', 'next_route') ? { next_route: next.route } : {}),
        });
      if (reason === 'pagehide') lifecycle.hide();
    },
  });
  const journey =
    optionsJourney &&
    typeof document !== 'undefined' &&
    document.documentElement &&
    typeof document.querySelectorAll === 'function'
      ? observeJourney(client, optionsJourney, () => session.active)
      : undefined;
  const lifecycle = createPageLifecycle(journey?.nav);
  let suspended: Page | undefined;
  let stopNavigation: (() => void) | undefined;
  let staleTitle: string | undefined;
  let observer: MutationObserver | undefined;
  function updateTitle() {
    const { active } = session;
    if (!active?.page.pageUrl || stopped || emitting) return;
    const next = title();
    if (next === staleTitle) return;
    staleTitle = undefined;
    if (!next || active.page.pageTitle === next) return;
    active.page.pageTitle = next;
    emit('page_checkpoint', { duration_ms: session.duration() });
  }
  let emitting = false,
    stopped = false;
  function declared(event: string, property?: string) {
    if (options.mode === 'standard') return true;
    const schema = options.events?.[event];
    return !!schema && (!property || Object.hasOwn(schema, property));
  }
  function emit(name: string, properties: TrackProperties, context?: CaptureContext) {
    deliveries.drain();
    emitting = true;
    try {
      return client.track(name, properties, context);
    } finally {
      emitting = false;
    }
  }
  function view(properties: TrackProperties, occurredAt: Date) {
    const details = !options.manualPages && deliveries.prepare(!session.active?.identity.userId);
    if (!details) return emit('page_view', properties, { occurredAt });
    deliveries.submit(() => {
      if (stopped || !client.isEnabled()) return;
      emit('page_view', properties, { ...details(), occurredAt });
    });
    return null;
  }
  function enter(page: Page, reason: PageTransition = 'navigation', from?: string) {
    if (stopped || !client.isEnabled()) return null;
    if (reason === 'navigation') touch();
    const active = {
      page,
      id: crypto.randomUUID(),
      identity: client.getIdentity(),
      snapshot: snapshot(),
    };
    const occurredAt = new Date();
    session.begin(active);
    const begin = lifecycle.prepare(active, reason);
    const { first, arrival, segment } = begin(active.identity);
    if (options.autoPageView || options.manualPages) {
      const result = segment
        ? declared('page_segment')
          ? emit('page_segment', options.mode === 'standard' ? segment : {}, { occurredAt })
          : null
        : view(
            {
              ...(from && declared('page_view', 'from_route') ? { from_route: from } : {}),
              ...arrival,
            },
            occurredAt,
          );
      if (!stopped) journey?.begin(first);
      return result;
    }
    return null;
  }
  function navigate(next: Page | undefined) {
    if (stopped || emitting) return null;
    const previous = session.active?.page;
    if (
      previous &&
      next &&
      previous.route === next.route &&
      previous.pageUrl === next.pageUrl &&
      previous.pageKey === next.pageKey &&
      previous.contentId === next.contentId
    )
      return null;
    session.end('route_change', next);
    if (next) return enter(next, 'navigation', previous?.route);
    lifecycle.clear();
    return null;
  }
  function automatic() {
    const path = currentBrowserRoute();
    if (!path) return navigate(undefined);
    let page: Page | undefined;
    try {
      page = options.resolvePage
        ? descriptor(options.resolvePage(path))
        : options.mode === 'standard' && options.autoContext !== false
          ? discover(path)
          : {
              route:
                window.location.origin && !publicPageUrl(window.location.origin + path)
                  ? '/[redacted]'
                  : path,
            };
      const previous = session.active?.page ?? suspended;
      if (page?.pageUrl && previous) {
        if (
          page.pageTitle === staleTitle ||
          !previous.pageUrl ||
          (previous.pageUrl !== page.pageUrl && previous.pageTitle === page.pageTitle)
        ) {
          staleTitle = page.pageTitle;
          page.pageTitle = undefined;
        } else staleTitle = undefined;
      }
    } catch {
      page = undefined;
    }
    return navigate(page);
  }
  function restore(event: PageTransitionEvent) {
    if (!event.persisted || session.active) return;
    if (options.manualPages) {
      if (suspended) enter(suspended);
    } else automatic();
    suspended = undefined;
  }
  return {
    get viewContext() {
      return emitting ? session.active?.snapshot : undefined;
    },
    get emitting() {
      return emitting;
    },
    start() {
      window.addEventListener('pageshow', restore);
      if (!options.manualPages) {
        try {
          stopNavigation = watchBrowserNavigation(automatic);
        } catch {
          automatic();
          return;
        }
        if (
          options.autoPageView &&
          !options.resolvePage &&
          options.mode === 'standard' &&
          options.autoContext !== false &&
          typeof MutationObserver !== 'undefined' &&
          typeof document !== 'undefined' &&
          document.head
        ) {
          observer = new MutationObserver(updateTitle);
          observer.observe(document.head, { childList: true, subtree: true, characterData: true });
        }
        automatic();
      }
    },
    manual(page: PageDescriptor) {
      if (!options.manualPages) return null;
      return navigate(descriptor(page));
    },
    hide() {
      const { active } = session;
      if (!active || emitting) return;
      suspended = active.page;
      session.end('pagehide');
    },
    request() {
      const { active } = session;
      if (!active?.page.pageUrl || !journey || stopped || emitting) return;
      touch();
      return { page: active.id, trigger: journey.trigger() };
    },
    rotate(reason: 'identity_change' | 'session_rotate') {
      const { active } = session;
      if (!active || emitting) return;
      const { page } = active;
      session.end(reason);
      enter(page, reason);
    },
    context(): Partial<CaptureContext> {
      const { active } = session;
      if (!active) return { route: undefined };
      return {
        ...active.page,
        ...lifecycle.context(),
        pageViewId: active.id,
        ...(emitting ? { userId: undefined, deviceId: undefined, ...active.identity } : {}),
      };
    },
    stop() {
      stopped = true;
      journey?.stop();
      session.stop();
      suspended = undefined;
      observer?.disconnect();
      stopNavigation?.();
      window.removeEventListener('pageshow', restore);
    },
  };
}
