import { browserNow } from '../event-clock.js';
import { publicPageUrl, validPageTitle, navigationWindowMs } from '../../../protocol/src/page.js';
import type { BrowserIdentity } from '../types.js';

type Identity = Partial<BrowserIdentity>;
export type Source = { id: string; identity: Identity; page: { pageUrl?: string } };
type Intent = { id: string; nav: string; control: string; at: number; target?: string };
type Handoff = {
  view: string;
  session?: string;
  device?: string;
  user?: string;
  url?: string;
  at: number;
  intent?: Intent;
  ambiguousTarget?: string;
  nonce?: string;
  tab: string;
  sequence: number;
};
type Policy = {
  destination: (url: URL) => string | null;
  useNonce?: (path: string) => boolean;
};
const maxHandoffs = 16;
function fresh(at: number) {
  const ms = browserNow() - at;
  return Number.isSafeInteger(at) && ms >= 0 && ms <= navigationWindowMs;
}
function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}
function validSequence(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER - 1;
}
function link(intent: Intent, view: string, type: string) {
  return {
    navigation_type: type,
    navigation_id: intent.nav,
    source_page_view_id: view,
    trigger_event_id: intent.id,
    trigger_element_id: intent.control,
    navigation_duration_ms: browserNow() - intent.at,
  };
}
export function navigation(scope?: string, policy?: Policy) {
  const key = '__oa_navigation:' + scope;
  const tabsKey = key + ':tabs';
  const sequencesKey = key + ':sequences';
  const markers = new Set<() => void>();
  let pending: { intent: Intent; source: string; event: WeakRef<MouseEvent> } | undefined;
  let hiddenView: string | undefined;
  let shared: string | undefined;
  let navigating: string | undefined;
  let pendingDevice = false;
  function destination(raw: string) {
    const url = URL.parse(raw, window.location.href);
    if (!url || url.origin !== window.location.origin) return;
    if (!policy) return url.origin + url.pathname;
    const path = policy.destination(url);
    if (path) return url.origin + path;
  }
  function storeTabs(storageKey: string, entries: Handoff[]) {
    if (entries.length) window.localStorage.setItem(storageKey, JSON.stringify(entries));
    else window.localStorage.removeItem(storageKey);
  }
  function tabs(storageKey: string): Handoff[] {
    const data = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]');
    if (!Array.isArray(data)) return [];
    const active = data.filter(
      (item) => item && fresh(item.at) && (storageKey !== tabsKey || uuid(item.nonce)),
    );
    if (active.length !== data.length) storeTabs(storageKey, active);
    return active;
  }
  function mark(anchor: HTMLAnchorElement, entry: Handoff) {
    const href = anchor.getAttribute('href');
    if (
      !href ||
      !entry.device ||
      !entry.intent?.target ||
      !anchor.relList.contains('noreferrer') ||
      href.includes('#') ||
      !policy?.useNonce?.(new URL(entry.intent.target).pathname)
    )
      return false;
    const nonce = crypto.randomUUID();
    storeTabs(tabsKey, [...tabs(tabsKey).slice(1 - maxHandoffs), { ...entry, nonce }]);
    const marked = href + '#oa-open=' + nonce;
    anchor.setAttribute('href', marked);
    const restore = () => {
      clearTimeout(timeout);
      markers.delete(restore);
      if (anchor.getAttribute('href') === marked) anchor.setAttribute('href', href);
    };
    const timeout = setTimeout(restore, 0);
    markers.add(restore);
    return true;
  }
  function exchangeSequence(tab: string, next?: number) {
    const storage = window.sessionStorage;
    const data = JSON.parse(storage.getItem(sequencesKey) ?? '[]');
    const saved = new Map<string, number>();
    if (Array.isArray(data))
      for (const pair of data.slice(-maxHandoffs))
        if (Array.isArray(pair) && uuid(pair[0]) && validSequence(pair[1]))
          saved.set(pair[0], pair[1]);
    const previous = saved.get(tab);
    saved.delete(tab);
    if (next !== undefined) saved.set(tab, next);
    if (saved.size) storage.setItem(sequencesKey, JSON.stringify([...saved].slice(-maxHandoffs)));
    else storage.removeItem(sequencesKey);
    return previous;
  }
  function saveHandoff(entry: Handoff) {
    window.sessionStorage.setItem(key, JSON.stringify(entry));
    hiddenView = entry.view;
    exchangeSequence(entry.tab, entry.sequence);
  }
  function save(
    source: Source,
    tab: string,
    sequence: number,
    newTab: boolean,
    intent?: Intent,
    anchor?: HTMLAnchorElement,
  ) {
    if (!scope || (!policy && !source.page.pageUrl)) return;
    const entry: Handoff = {
      view: source.id,
      session: source.identity.sessionId,
      device: source.identity.deviceId,
      user: source.identity.userId,
      url: source.page.pageUrl,
      at: browserNow(),
      intent,
      tab,
      sequence,
    };
    try {
      if (anchor && mark(anchor, entry)) return;
      if (!newTab) return saveHandoff(entry);
      if (!entry.device) pendingDevice = true;
      const entries = tabs(key);
      const others = entries.filter(
        (item) => (item.intent?.target ?? item.ambiguousTarget) !== intent?.target,
      );
      if (entries.length !== others.length) {
        entry.ambiguousTarget = intent?.target;
        entry.intent = undefined;
      }
      if (others.length < maxHandoffs) storeTabs(key, [...others, entry]);
    } catch {}
  }
  function read(newTab: boolean, pageUrl?: string, nonce?: string) {
    if (nonce) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      );
      const entries = tabs(tabsKey);
      storeTabs(
        tabsKey,
        entries.filter((item) => item.nonce !== nonce),
      );
      return entries.find((item) => item.nonce === nonce);
    }
    if (newTab) return tabs(key).find((item) => item.intent?.target === pageUrl);
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return;
    window.sessionStorage.removeItem(key);
    return JSON.parse(raw) as Handoff;
  }
  function restore(
    identity: Identity,
    pageUrl: string | undefined,
    newTab: boolean,
    nonce?: string,
  ) {
    if (!scope) return;
    try {
      const entry = read(newTab, pageUrl, nonce);
      if (
        !entry ||
        !fresh(entry.at) ||
        !uuid(entry.view) ||
        !uuid(entry.tab) ||
        !validSequence(entry.sequence) ||
        (!policy && (!publicPageUrl(entry.url) || !pageUrl || !identity.deviceId)) ||
        identity.userId !== entry.user ||
        identity.deviceId !== entry.device ||
        (!newTab && entry.session !== identity.sessionId) ||
        (nonce && (!entry.device || !pageUrl || !policy?.useNonce?.(new URL(pageUrl).pathname)))
      )
        return;
      const timing = performance.getEntriesByType?.('navigation')[0] as
        | PerformanceNavigationTiming
        | undefined;
      const properties = {
        source_page_view_id: entry.view,
        navigation_type:
          timing?.type === 'reload'
            ? 'reload'
            : timing?.type === 'back_forward'
              ? 'history'
              : 'document',
      };
      if (timing?.type === 'reload' || timing?.type === 'back_forward') {
        if (!newTab && ((pageUrl && entry.url === pageUrl) || timing.type === 'back_forward'))
          return { entry, properties };
        return;
      }
      if (
        !nonce &&
        (!entry.url || !document.referrer || destination(document.referrer) !== entry.url)
      )
        return;
      const i = entry.intent;
      if (
        pageUrl &&
        i &&
        i.target === pageUrl &&
        uuid(i.nav) &&
        uuid(i.id) &&
        validPageTitle(i.control) &&
        (!policy || /^[a-z][a-z0-9_.-]{0,95}$/.test(i.control)) &&
        fresh(i.at)
      ) {
        if (newTab && !nonce)
          storeTabs(
            key,
            tabs(key).filter((item) => item.intent?.id !== i.id),
          );
        return {
          entry: newTab ? undefined : entry,
          properties: link(i, entry.view, newTab ? 'new_tab' : 'document'),
        };
      }
      if (!newTab && !policy) return { entry, properties };
    } catch {}
  }
  function syncSequence(tab: string, current: number, reason: 'event' | 'resume') {
    const step = reason === 'event' ? 1 : 0;
    const view = hiddenView;
    if (!view) return current + step;
    hiddenView = undefined;
    try {
      const entry = read(false);
      const saved = exchangeSequence(tab);
      const matching = entry?.tab === tab && uuid(entry.view) && validSequence(entry.sequence);
      if (!matching && saved === undefined) return;
      current = Math.max(current, saved ?? 0, matching ? entry.sequence : 0);
      if (reason === 'event' && matching && entry.view === view)
        saveHandoff({ ...entry, sequence: current + step });
      return current + step;
    } catch {
      return;
    }
  }
  function cancel() {
    pending = undefined;
    navigating = undefined;
  }
  function release() {
    hiddenView = undefined;
    cancel();
    for (const restore of markers) restore();
  }
  return {
    resolveDevice(view: string, identity: Identity) {
      if (!pendingDevice || !identity.deviceId) return;
      try {
        const entries = tabs(key);
        let updated = false;
        for (const item of entries) {
          if (item.view === view && !item.device && item.user === identity.userId) {
            item.device = identity.deviceId;
            updated = true;
          }
        }
        if (updated) storeTabs(key, entries);
        pendingDevice = entries.some((item) => !item.device);
      } catch {}
    },
    initial(identity: Identity, url?: string) {
      if (policy?.useNonce && window.location.hash.startsWith('#oa-open=')) {
        const nonce = window.location.hash.slice('#oa-open='.length);
        if (uuid(nonce)) return restore(identity, url, true, nonce);
      }
      const arrival = restore(identity, url, false) ?? restore(identity, url, true);
      if (arrival?.entry) {
        try {
          exchangeSequence(arrival.entry.tab);
        } catch {}
      }
      return arrival;
    },
    click(
      event: MouseEvent,
      source: Source,
      link: Omit<Intent, 'at'>,
      newTab: boolean,
      anchor?: HTMLAnchorElement,
    ) {
      const intent = { ...link, at: browserNow() };
      cancel();
      if (newTab) {
        if (intent.target) save(source, (shared ??= crypto.randomUUID()), 0, true, intent, anchor);
      } else pending = { event: new WeakRef(event), source: source.id, intent };
    },
    arrive(source: Source, url?: string) {
      const p = pending;
      cancel();
      if (!p || !url || p.source !== source.id || !fresh(p.intent.at)) return {};
      const sync = (p.event.deref()?.eventPhase ?? 0) !== Event.NONE;
      if (p.intent.target ? p.intent.target !== url : !sync) return {};
      return link(p.intent, p.source, sync ? 'click' : 'link');
    },
    syncSequence,
    hide(source: Source, tab: string, sequence: number) {
      save(
        source,
        tab,
        sequence,
        false,
        pending?.source === source.id ? pending.intent : undefined,
      );
      cancel();
    },
    navigating(this: void, url?: string) {
      navigating = undefined;
      if (!pending || !url) return;
      const target = destination(url);
      if (target && target === pending.intent.target && fresh(pending.intent.at))
        navigating = pending.intent.id;
    },
    failure(this: void) {
      const p = pending;
      const matched = p && p.intent.id === navigating && fresh(p.intent.at);
      cancel();
      if (matched) return { navigation_id: p.intent.nav, trigger_event_id: p.intent.id };
    },
    cancel,
    release,
    clear() {
      release();
      if (!scope) return;
      try {
        window.sessionStorage.removeItem(key);
        window.sessionStorage.removeItem(sequencesKey);
      } catch {}
      if (!shared) return;
      for (const storageKey of [key, tabsKey]) {
        try {
          storeTabs(
            storageKey,
            tabs(storageKey).filter((item) => item.tab !== shared),
          );
        } catch {}
      }
      shared = undefined;
    },
  };
}
