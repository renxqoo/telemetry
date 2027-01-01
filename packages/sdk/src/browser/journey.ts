import { publicPageUrl, validPageTitle } from '../../../protocol/src/page.js';
import type { BrowserClient, TrackProperties } from '../types.js';
import { eligible } from './visual-support.js';
import { parseDataProps, type Controls } from './controls.js';
import { navigation, type Source } from './navigation.js';

export type JourneyOptions = { owner: Controls; scope?: string; endpoints: readonly string[] };
const selector = 'a[href],button,[role="button"],[role="link"],[data-telemetry-click]';
const exposureSelector = selector + ',[data-telemetry-expose]';
const maxControls = 256;
const minVisibleMs = 300;
const maxPerformanceEvents = 20;
function compact(props: TrackProperties): TrackProperties {
  const entries = Object.entries(props).filter(([, v]) => v !== undefined);
  if (entries.length <= 32) return Object.fromEntries(entries);
  const essential = new Set([
    'navigation_id',
    'element_id',
    'element_name',
    'tag',
    'position',
    'region',
    'href_path',
    'href_host',
    'navigation_target',
  ]);
  return Object.fromEntries(
    entries.sort(([a], [b]) => Number(essential.has(b)) - Number(essential.has(a))).slice(0, 32),
  );
}
function description(element: Element, exposure = false) {
  const name = element.getAttribute('data-telemetry-name')?.trim();
  const marker =
    (exposure && element.getAttribute('data-telemetry-expose')?.trim()) ||
    element.getAttribute('data-telemetry-click')?.trim();
  const tag = element.tagName.toLowerCase();
  const id = marker || element.id;
  const item = element.closest('li,[role="listitem"],[role="option"]');
  const parent = item?.parentElement;
  const position =
    item && parent ? Array.prototype.indexOf.call(parent.children, item) + 1 : undefined;
  const path: number[] = [];
  for (
    let el: Element | null = element;
    el?.parentElement && path.length < 8;
    el = el.parentElement
  )
    path.unshift(Array.prototype.indexOf.call(el.parentElement.children, el) + 1);
  const element_id =
    id && /^[a-zA-Z][\w.-]{0,63}$/.test(id) && validPageTitle(id) ? id : tag + '.' + path.join('.');
  const region = element.closest('[data-telemetry-region]')?.getAttribute('data-telemetry-region');
  return {
    tag,
    position,
    ...parseDataProps(element),
    element_id,
    element_name: validPageTitle(name) ? name : undefined,
    region: validPageTitle(region) ? region : undefined,
  };
}
function exposures(client: BrowserClient, owner: Controls) {
  if (typeof IntersectionObserver === 'undefined') return;
  const watching = new Map<Element, string>();
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();
  const seen = new WeakMap<Element, string>();
  let stopped = false;
  function cancel(element: Element) {
    clearTimeout(timers.get(element));
    timers.delete(element);
  }
  function revalidate(el: Element) {
    const id = watching.get(el);
    if (id === undefined) return;
    if (!document.hidden && !owner.exposures && eligible(el) && el.matches(exposureSelector)) {
      const props = description(el, true);
      if (props.element_id === id) return props;
    }
    cancel(el);
    io.unobserve(el);
    watching.delete(el);
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const el = e.target;
        cancel(el);
        if (
          stopped ||
          !e.isIntersecting ||
          e.intersectionRatio < 0.5 ||
          document.hidden ||
          !watching.has(el)
        )
          continue;
        timers.set(
          el,
          setTimeout(() => {
            timers.delete(el);
            if (stopped) return;
            const props = revalidate(el);
            if (!props) return refreshSoon();
            if (seen.get(el) === props.element_id) return;
            seen.set(el, props.element_id);
            io.unobserve(el);
            watching.delete(el);
            if (overflow) refreshSoon();
            client.track('element_expose', {
              ...props,
              duration_ms: minVisibleMs,
              visible_ratio: Math.round(e.intersectionRatio * 100) / 100,
            });
          }, minVisibleMs),
        );
      }
    },
    { threshold: 0.5 },
  );
  let overflow = false;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  function scan() {
    clearTimeout(refresh);
    refresh = undefined;
    overflow = false;
    if (stopped) return;
    for (const el of watching.keys()) revalidate(el);
    if (document.hidden || owner.exposures) return;
    for (const el of document.querySelectorAll(exposureSelector)) {
      if (watching.size >= maxControls) {
        overflow = true;
        break;
      }
      if (watching.has(el) || !eligible(el)) continue;
      const id = description(el, true).element_id;
      if (seen.get(el) !== id) {
        watching.set(el, id);
        io.observe(el);
      }
    }
  }
  function refreshSoon() {
    if (!stopped && refresh === undefined) refresh = setTimeout(scan, 80);
  }
  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          for (const el of timers.keys()) revalidate(el);
          refreshSoon();
        })
      : undefined;
  observer?.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-telemetry-expose',
      'data-telemetry-click',
      'data-telemetry-ignore',
      'data-telemetry-mask',
      'data-telemetry-sensitive',
      'hidden',
      'inert',
      'contenteditable',
      'autocomplete',
      'role',
      'href',
      'id',
    ],
  });
  owner.refresh = scan;
  document.addEventListener('visibilitychange', scan);
  scan();
  return () => {
    stopped = true;
    owner.refresh = undefined;
    clearTimeout(refresh);
    document.removeEventListener('visibilitychange', scan);
    observer?.disconnect();
    io.disconnect();
    for (const el of timers.keys()) cancel(el);
    watching.clear();
  };
}
export function observeJourney(
  client: BrowserClient,
  { owner, scope, endpoints }: JourneyOptions,
  current: () => Source | undefined,
) {
  const nav = navigation(scope);
  let attempts = 0;
  let prior: { event: WeakRef<MouseEvent>; id: string; control: string; at: number } | undefined;
  let drops = 0;
  function dropped() {
    return Object.values(client.getDiagnostics().dropped).reduce((sum, count) => sum + count, 0);
  }
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let stopExposure: (() => void) | undefined;
  let start = performance.now(),
    depth = 0,
    sent = 0,
    skipped = 0;
  const performanceObserver =
    typeof PerformanceObserver !== 'undefined'
      ? new PerformanceObserver((list) => {
          if (!current()?.page.pageUrl || signal.aborted) return;
          for (const entry of list.getEntries()) {
            if (entry.startTime < start) continue;
            if (entry.entryType === 'longtask') {
              metric('ui_stall', { duration_ms: Math.round(entry.duration) });
              continue;
            }
            const r = entry as PerformanceResourceTiming;
            if (
              !['fetch', 'xmlhttprequest'].includes(r.initiatorType) ||
              endpoints.some((endpoint) => r.name.startsWith(endpoint)) ||
              r.name.includes('/v1/ingest/')
            )
              continue;
            const url = URL.parse(r.name);
            if (!url || url.origin !== location.origin) continue;
            metric('api_timing', {
              transport: r.initiatorType,
              ...(prior && r.startTime >= prior.at && r.startTime - prior.at <= 1000
                ? { after_click_id: prior.id, after_element_id: prior.control }
                : {}),
              duration_ms: Math.round(r.duration),
              status_code: r.responseStatus || undefined,
            });
          }
        })
      : undefined;
  function metric(name: string, props: TrackProperties) {
    if (!current()?.page.pageUrl) return;
    if (sent >= maxPerformanceEvents) {
      skipped++;
      return;
    }
    sent++;
    client.track(name, props);
  }
  function capture(event: MouseEvent, element: Element, name: string, properties: TrackProperties) {
    const source = current();
    if (!source?.page.pageUrl || !eligible(event.target) || !eligible(element)) return;
    const details = description(element);
    const url =
      element instanceof HTMLAnchorElement && !element.download && !element.hasAttribute('download')
        ? URL.parse(element.href)
        : null;
    const newTab =
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.button === 1 ||
      element.getAttribute('target')?.toLowerCase() === '_blank';
    const target =
      url &&
      url.origin === location.origin &&
      publicPageUrl(url.origin + url.pathname) &&
      (newTab || url.pathname !== location.pathname)
        ? url.origin + url.pathname
        : undefined;
    const navId = crypto.randomUUID();
    const control =
      typeof properties.element_id === 'string' && validPageTitle(properties.element_id)
        ? properties.element_id
        : details.element_id;
    const at = Date.now();
    const payload: Record<string, unknown> = {
      ...details,
      ...properties,
      element_id: control,
      navigation_id: navId,
      ...(target
        ? {
            href_path: url!.pathname,
            href_host: url!.host,
            navigation_target: newTab ? 'new_tab' : 'same_tab',
          }
        : {}),
    };
    if (!target) {
      delete payload.href_path;
      delete payload.href_host;
      delete payload.navigation_target;
    }
    if (name === 'element_click') attempts++;
    const time = performance.now();
    const id = client.track(name, compact(payload as TrackProperties));
    if (id && name === 'element_click')
      prior = { event: new WeakRef(event), id, control, at: time };
    const live = current();
    if (id && live?.page.pageUrl && name === 'element_click' && (!url || target))
      nav.click(event, live, { nav: navId, id, at, target, control }, newTab);
  }
  owner.capture = capture;
  function click(event: MouseEvent) {
    nav.cancel();
    if (owner.clicks || !eligible(event.target) || event.button > 1) return;
    const el = event.target.closest(selector);
    if (el) capture(event, el, 'element_click', {});
  }
  document.addEventListener('click', click, { capture: true, signal });
  document.addEventListener('auxclick', click, { capture: true, signal });
  window.addEventListener(
    'scroll',
    () => {
      if (!current()?.page.pageUrl || document.hidden) return;
      const height = document.documentElement.scrollHeight;
      if (height > window.innerHeight)
        depth = Math.max(
          depth,
          Math.min(100, Math.round(((window.scrollY + window.innerHeight) * 100) / height)),
        );
    },
    { signal, passive: true },
  );
  window.addEventListener(
    'error',
    (event) => {
      if (
        event.target instanceof Element &&
        ['SCRIPT', 'LINK', 'IMG'].includes(event.target.tagName) &&
        !event.target.closest(
          '[data-telemetry-ignore],[data-telemetry-mask],[data-telemetry-sensitive],form',
        )
      )
        metric('resource_failure', { tag: event.target.tagName.toLowerCase() });
    },
    { capture: true, signal },
  );
  const browserNavigation = (window as Window & { navigation?: EventTarget }).navigation;
  browserNavigation?.addEventListener(
    'navigate',
    (e) => nav.navigating((e as Event & { destination?: { url?: string } }).destination?.url),
    { signal },
  );
  browserNavigation?.addEventListener(
    'navigateerror',
    () => {
      const failure = nav.failure();
      if (failure) client.track('navigation_failed', failure);
    },
    { signal },
  );
  return {
    nav,
    trigger() {
      return prior?.event.deref()?.eventPhase ? prior.id : undefined;
    },
    begin(initial: boolean) {
      if (!current()?.page.pageUrl) return;
      start = performance.now();
      drops = dropped();
      if (initial) {
        const load = performance.getEntriesByType?.('navigation')[0] as
          | PerformanceNavigationTiming
          | undefined;
        if (load && load.responseStatus >= 400)
          metric('page_load_failure', { status_code: load.responseStatus });
      }
      stopExposure = exposures(client, owner);
      try {
        performanceObserver?.observe({ entryTypes: ['longtask', 'resource'] });
      } catch {}
    },
    end() {
      stopExposure?.();
      stopExposure = undefined;
      performanceObserver?.disconnect();
      if (depth && current()?.page.pageUrl) client.track('scroll_depth', { depth });
      if (skipped) client.track('journey_limit', { skipped });
      const evidence = current()?.page.pageUrl
        ? { journey_clicks: attempts, journey_drops: Math.max(0, dropped() - drops) }
        : {};
      depth = sent = skipped = attempts = 0;
      prior = undefined;
      return evidence;
    },
    stop() {
      lifetime.abort();
      owner.capture = undefined;
      stopExposure?.();
      performanceObserver?.disconnect();
      nav.clear();
    },
  };
}
