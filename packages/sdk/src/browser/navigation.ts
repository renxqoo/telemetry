import { publicPageUrl, validPageTitle, navigationWindowMs } from '../../../protocol/src/page.js';
import type { BrowserIdentity, TrackProperties } from '../types.js';

export type Source = { id: string; identity: BrowserIdentity; page: { pageUrl?: string } };
type Intent = { id: string; nav: string; control: string; at: number; target?: string };
type Handoff = {
  view: string;
  session: string;
  device?: string;
  url: string;
  at: number;
  intent?: Intent;
  tab: string;
  sequence: number;
};
function fresh(at: number) {
  const ms = Date.now() - at;
  return Number.isSafeInteger(at) && ms >= 0 && ms <= navigationWindowMs;
}
function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}
function link(intent: Intent, view: string, type: string): TrackProperties {
  return {
    navigation_type: type,
    navigation_id: intent.nav,
    source_page_view_id: view,
    trigger_event_id: intent.id,
    trigger_element_id: intent.control,
    navigation_duration_ms: Date.now() - intent.at,
  };
}
export function navigation(scope?: string) {
  const key = '__oa_navigation:' + scope;
  let pending: { intent: Intent; source: string; event: WeakRef<MouseEvent> } | undefined;
  let shared: string | undefined;
  let navigating: string | undefined;
  function save(source: Source, tab: string, sequence: number, newTab: boolean, intent?: Intent) {
    if (!scope || !source.page.pageUrl) return;
    const entry: Handoff = {
      view: source.id,
      session: source.identity.sessionId,
      device: source.identity.deviceId,
      url: source.page.pageUrl,
      at: Date.now(),
      intent,
      tab,
      sequence,
    };
    try {
      const storage = newTab ? window.localStorage : window.sessionStorage;
      if (newTab) {
        const previous = storage.getItem(key);
        if (
          previous &&
          fresh(JSON.parse(previous).at) &&
          JSON.parse(previous).intent?.target === intent?.target
        )
          entry.intent = undefined;
      }
      const data = JSON.stringify(entry);
      storage.setItem(key, data);
      if (newTab) shared = data;
    } catch {}
  }
  function restore(identity: BrowserIdentity, pageUrl: string | undefined, newTab: boolean) {
    if (!scope) return;
    try {
      const storage = newTab ? window.localStorage : window.sessionStorage;
      const raw = storage.getItem(key);
      if (!raw) return;
      const entry = JSON.parse(raw) as Handoff;
      if (!newTab || !fresh(entry.at)) storage.removeItem(key);
      if (
        !pageUrl ||
        !fresh(entry.at) ||
        !uuid(entry.view) ||
        !uuid(entry.tab) ||
        !Number.isSafeInteger(entry.sequence) ||
        entry.sequence < 0 ||
        entry.sequence >= Number.MAX_SAFE_INTEGER - 1 ||
        !publicPageUrl(entry.url) ||
        !identity.deviceId ||
        identity.deviceId !== entry.device
      )
        return;
      const ref = document.referrer ? new URL(document.referrer) : undefined;
      const sameSource = ref && ref.origin + ref.pathname === entry.url;
      const reload = performance.getEntriesByType?.('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      if (!newTab && entry.session !== identity.sessionId) return;
      const properties: TrackProperties = {
        source_page_view_id: entry.view,
        navigation_type:
          reload?.type === 'reload'
            ? 'reload'
            : reload?.type === 'back_forward'
              ? 'history'
              : 'document',
      };
      if (reload?.type === 'reload' || reload?.type === 'back_forward') {
        if (!newTab && (entry.url === pageUrl || reload.type === 'back_forward'))
          return { entry, properties };
        return;
      }
      if (!sameSource) return;
      const i = entry.intent;
      if (
        i &&
        i.target === pageUrl &&
        uuid(i.nav) &&
        uuid(i.id) &&
        validPageTitle(i.control) &&
        fresh(i.at)
      ) {
        if (newTab) storage.removeItem(key);
        return {
          entry: newTab ? undefined : entry,
          properties: link(i, entry.view, newTab ? 'new_tab' : 'document'),
        };
      }
      if (!newTab) return { entry, properties };
    } catch {}
  }
  return {
    initial(identity: BrowserIdentity, url?: string) {
      return restore(identity, url, false) ?? restore(identity, url, true);
    },
    click(event: MouseEvent, source: Source, intent: Intent, newTab: boolean) {
      pending = undefined;
      if (newTab) {
        if (intent.target) save(source, crypto.randomUUID(), 0, true, intent);
      } else pending = { event: new WeakRef(event), source: source.id, intent };
    },
    arrive(source: Source, url?: string): TrackProperties {
      const p = pending;
      pending = undefined;
      if (!p || !url || p.source !== source.id || !fresh(p.intent.at)) return {};
      const sync = (p.event.deref()?.eventPhase ?? 0) !== Event.NONE;
      if (p.intent.target ? p.intent.target !== url : !sync) return {};
      return link(p.intent, p.source, sync ? 'click' : 'link');
    },
    hide(source: Source, tab: string, sequence: number) {
      save(
        source,
        tab,
        sequence,
        false,
        pending?.source === source.id ? pending.intent : undefined,
      );
      pending = undefined;
    },
    navigating(url?: string) {
      navigating = undefined;
      if (!pending || !url) return;
      const target = new URL(url, window.location.href);
      if (target.origin + target.pathname === pending.intent.target && fresh(pending.intent.at))
        navigating = pending.intent.id;
    },
    failure() {
      const p = pending;
      pending = undefined;
      if (p && p.intent.id === navigating && fresh(p.intent.at))
        return { navigation_id: p.intent.nav, trigger_event_id: p.intent.id };
    },
    cancel() {
      pending = undefined;
    },
    clear() {
      pending = undefined;
      if (!scope) return;
      try {
        window.sessionStorage.removeItem(key);
        if (shared && window.localStorage.getItem(key) === shared)
          window.localStorage.removeItem(key);
      } catch {}
      shared = undefined;
    },
  };
}
