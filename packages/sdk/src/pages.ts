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

type Page = Pick<CaptureContext, 'pageKey' | 'contentId'> & { route: string };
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
export function trackPages(options: BrowserOptions, client: BrowserClient, touch: () => void) {
  const tabId = crypto.randomUUID();
  let sequence = 0;
  let active: Visit | undefined;
  let suspended: Page | undefined;
  let stopNavigation: (() => void) | undefined;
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
    pause(visit);
    if (options.autoPageLeave)
      emit('page_leave', {
        duration_ms: Math.round(visit.elapsed),
        ...(declared('page_leave', 'leave_reason') ? { leave_reason: reason } : {}),
        ...(next && declared('page_leave', 'next_route') ? { next_route: next.route } : {}),
      });
    active = undefined;
  }
  function enter(page: Page, continuation = false, from?: string) {
    if (stopped || !client.isEnabled()) return null;
    if (!continuation) touch();
    active = {
      page,
      id: crypto.randomUUID(),
      identity: client.getIdentity(),
      visible: visibleNow(),
      elapsed: 0,
    };
    if (options.autoPageView || options.manualPages || options.resolvePage) {
      if (continuation) return declared('page_segment') ? emit('page_segment', {}) : null;
      return emit(
        'page_view',
        from && declared('page_view', 'from_route') ? { from_route: from } : {},
      );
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
      previous.pageKey === next.pageKey &&
      previous.contentId === next.contentId
    )
      return null;
    close('route_change', next);
    if (next) return enter(next, false, previous?.route);
    return null;
  }
  function automatic() {
    const path = currentBrowserRoute();
    if (!path) return navigate(undefined);
    let page: Page | undefined;
    try {
      page = options.resolvePage ? descriptor(options.resolvePage(path)) : { route: path };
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
        stopNavigation = watchBrowserNavigation(automatic);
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
    rotate(reason: 'identity_change' | 'session_rotate') {
      if (!active || emitting) return;
      const { page } = active;
      if (declared('page_leave', 'leave_reason')) close(reason);
      else active = undefined;
      enter(page, true);
    },
    context(): Partial<CaptureContext> {
      if (!active) return options.resolvePage || options.manualPages ? { route: undefined } : {};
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
      active = undefined;
      suspended = undefined;
      stopNavigation?.();
      window.removeEventListener('pageshow', restore);
      if (typeof document !== 'undefined')
        document.removeEventListener?.('visibilitychange', visibility);
    },
  };
}
