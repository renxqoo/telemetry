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
  visible: number | null;
  elapsed: number;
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
function visibleNow() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
    ? performance.now()
    : null;
}
export function trackPages(
  options: BrowserOptions,
  client: BrowserClient,
  touch: () => void,
  optionsJourney?: JourneyOptions,
) {
  let tabId = crypto.randomUUID();
  let sequence = 0;
  let active: Visit | undefined;
  const journey =
    optionsJourney &&
    typeof document !== 'undefined' &&
    document.documentElement &&
    typeof document.querySelectorAll === 'function'
      ? observeJourney(client, optionsJourney, () => active)
      : undefined;
  let initial = true;
  let suspended: Page | undefined;
  let stopNavigation: (() => void) | undefined;
  let staleTitle: string | undefined;
  let observer: MutationObserver | undefined;
  function updateTitle() {
    if (!active?.page.pageUrl || stopped || emitting) return;
    const next = title();
    if (next === staleTitle) return;
    staleTitle = undefined;
    if (!next || active.page.pageTitle === next) return;
    active.page.pageTitle = next;
    const duration =
      active.elapsed +
      (active.visible === null ? 0 : Math.max(0, performance.now() - active.visible));
    emit('page_checkpoint', { duration_ms: Math.round(duration) });
  }
  let emitting = false,
    stopped = false;
  function declared(event: string, property?: string) {
    if (options.mode === 'standard') return true;
    const schema = options.events?.[event];
    return !!schema && (!property || Object.hasOwn(schema, property));
  }
  function emit(name: string, properties: TrackProperties) {
    emitting = true;
    try {
      return client.track(name, properties);
    } finally {
      emitting = false;
    }
  }
  function pause(visit: Visit) {
    if (visit.visible === null) return;
    visit.elapsed += Math.max(0, performance.now() - visit.visible);
    visit.visible = null;
  }
  function close(reason: string, next?: Page) {
    const visit = active;
    if (!visit) return;
    let evidence: TrackProperties | undefined;
    emitting = true;
    try {
      evidence = journey?.end();
    } finally {
      emitting = false;
    }
    pause(visit);
    if (options.autoPageLeave)
      emit('page_leave', {
        ...evidence,
        duration_ms: Math.round(visit.elapsed),
        ...(declared('page_leave', 'leave_reason') ? { leave_reason: reason } : {}),
        ...(next && declared('page_leave', 'next_route') ? { next_route: next.route } : {}),
      });
    if (reason === 'pagehide') journey?.nav.hide(visit, tabId, sequence);
    active = undefined;
  }
  function enter(page: Page, continuation = false, from?: string, link?: TrackProperties) {
    if (stopped || !client.isEnabled()) return null;
    if (!continuation) touch();
    active = {
      page,
      id: crypto.randomUUID(),
      identity: client.getIdentity(),
      visible: visibleNow(),
      elapsed: 0,
    };
    const first = initial;
    initial = false;
    if (first) {
      const restored = journey?.nav.initial(active.identity, page.pageUrl);
      if (restored?.entry) {
        tabId = restored.entry.tab;
        sequence = restored.entry.sequence;
      }
      link = restored?.properties;
    }
    if (options.autoPageView || options.manualPages) {
      const result = continuation
        ? declared('page_segment')
          ? emit('page_segment', options.mode === 'standard' ? (link ?? {}) : {})
          : null
        : emit('page_view', {
            ...(from && declared('page_view', 'from_route') ? { from_route: from } : {}),
            ...link,
          });
      if (!stopped) journey?.begin(first);
      return result;
    }
    return null;
  }
  function navigate(next: Page | undefined) {
    if (stopped || emitting) return null;
    const previous = active?.page;
    if (
      previous &&
      next &&
      previous.route === next.route &&
      previous.pageUrl === next.pageUrl &&
      previous.pageKey === next.pageKey &&
      previous.contentId === next.contentId
    )
      return null;
    const link = active ? journey?.nav.arrive(active, next?.pageUrl) : undefined;
    close('route_change', next);
    if (next) return enter(next, false, previous?.route, link);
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
      const previous = active?.page ?? suspended;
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
  function visibility() {
    if (!active || emitting) return;
    if (document.visibilityState === 'hidden') {
      if (active.visible === null) return;
      pause(active);
      if (options.checkpointOnHide)
        emit('page_checkpoint', { duration_ms: Math.round(active.elapsed) });
    } else if (active.visible === null) active.visible = performance.now();
  }
  function restore(event: PageTransitionEvent) {
    if (!event.persisted || active) return;
    if (options.manualPages) {
      if (suspended) enter(suspended);
    } else automatic();
    suspended = undefined;
  }
  return {
    get emitting() {
      return emitting;
    },
    start() {
      window.addEventListener('pageshow', restore);
      if (typeof document !== 'undefined')
        document.addEventListener('visibilitychange', visibility);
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
      if (!active || emitting) return;
      suspended = active.page;
      close('pagehide');
    },
    request() {
      if (!active?.page.pageUrl || !journey || stopped || emitting) return;
      touch();
      return { page: active.id, trigger: journey.trigger() };
    },
    rotate(reason: 'identity_change' | 'session_rotate') {
      if (!active || emitting) return;
      journey?.nav.clear();
      const { page, identity, id } = active;
      const next = client.getIdentity();
      const login =
        reason === 'identity_change' &&
        !identity.userId &&
        next.userId &&
        next.deviceId === identity.deviceId &&
        next.sessionId === identity.sessionId;
      if (declared('page_leave', 'leave_reason')) close(reason);
      else active = undefined;
      enter(page, true, undefined, {
        segment_reason:
          reason === 'session_rotate'
            ? 'session_rotate'
            : login
              ? 'login'
              : next.userId
                ? 'switch'
                : 'logout',
        ...(login ? { source_page_view_id: id } : {}),
      });
    },
    context(): Partial<CaptureContext> {
      if (!active) return { route: undefined };
      return {
        ...active.page,
        tabId,
        tabSeq: ++sequence,
        pageViewId: active.id,
        ...(emitting ? { userId: undefined, deviceId: undefined, ...active.identity } : {}),
      };
    },
    stop() {
      stopped = true;
      journey?.stop();
      active = undefined;
      suspended = undefined;
      observer?.disconnect();
      stopNavigation?.();
      window.removeEventListener('pageshow', restore);
      if (typeof document !== 'undefined')
        document.removeEventListener?.('visibilitychange', visibility);
    },
  };
}
