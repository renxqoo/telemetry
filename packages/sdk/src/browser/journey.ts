import { clickTarget, markedControl, gestures } from './gestures.js';
import { observeExposure } from './exposure.js';
import { validPageTitle } from '../../../protocol/src/page.js';
import type { BrowserClient, TrackProperties } from '../types.js';
import { eligible } from './visual-support.js';
import type { Controls } from './controls.js';
import { navigation, type Source } from './navigation.js';

export type JourneyOptions = { owner: Controls; scope?: string; endpoints: readonly string[] };
const selector = 'a[href],button,[role="button"],[role="link"],[data-telemetry-click]';
const exposureSelector = selector + ',[data-telemetry-expose]';
const maxControls = 256;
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
function exposures(client: BrowserClient, owner: Controls) {
  if (typeof IntersectionObserver === 'undefined') return;
  const watcher = observeExposure({
    selector: exposureSelector,
    attributes: ['data-telemetry-expose', 'data-telemetry-click', 'role', 'href', 'id'],
    limit: maxControls,
    describe(el) {
      if (owner.exposures || !eligible(el)) return;
      const props = markedControl(el, true);
      return {
        key: props.element_id,
        emit(visible_ratio, duration_ms) {
          client.track('element_expose', { ...props, duration_ms, visible_ratio });
        },
      };
    },
  });
  owner.refresh = watcher.scan;
  return () => {
    owner.refresh = undefined;
    watcher.stop();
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
    const details = markedControl(element);
    const { anchor, destination, newTab, fields } = clickTarget(event, element);
    const target = destination ? location.origin + destination : undefined;
    const control =
      typeof properties.element_id === 'string' && validPageTitle(properties.element_id)
        ? properties.element_id
        : details.element_id;
    const at = Date.now();
    const payload: Record<string, unknown> = {
      ...details,
      ...properties,
      element_id: control,
      ...fields,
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
    if (id && live?.page.pageUrl && name === 'element_click' && (!anchor || target))
      nav.click(event, live, { nav: fields.navigation_id, id, at, target, control }, newTab);
  }
  let scrollDepth: () => number;
  try {
    scrollDepth = gestures({
      root: document,
      owner,
      nav,
      signal,
      selector,
      active: () => !!current()?.page.pageUrl,
      click(event, el) {
        capture(event, el, 'element_click', {});
      },
      failure: (item) => client.track('navigation_failed', item),
    });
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
  } catch {
    lifetime.abort();
    return;
  }
  owner.capture = capture;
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
      const depth = scrollDepth();
      if (depth && current()?.page.pageUrl) client.track('scroll_depth', { depth });
      if (skipped) client.track('journey_limit', { skipped });
      const evidence = current()?.page.pageUrl
        ? { journey_clicks: attempts, journey_drops: Math.max(0, dropped() - drops) }
        : {};
      sent = skipped = attempts = 0;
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
