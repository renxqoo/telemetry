import { webVitalEvent } from '../../../protocol/src/web-vitals.js';
import { observeExposure } from './exposure.js';
import {
  observeClicks,
  controlTarget,
  controlMarker,
  markedControl,
  inactive,
} from './gestures.js';
import { controls } from './controls.js';
import type { PropertyValue } from '../../../protocol/src/types.js';
import { getDefaultBrowserClient } from '../singleton.js';
import type { TelemetryClient, TrackProperties } from '../types.js';

export type PluginTarget = Pick<TelemetryClient, 'track'>;
export type WebVitalName = 'LCP' | 'CLS' | 'INP' | 'TTFB';
export type WebVitalRating = 'good' | 'needs_improvement' | 'poor';

export interface ExposurePluginOptions {
  attribute?: string;
  eventName?: string;
  threshold?: number;
  minDurationMs?: number;
  once?: boolean;
  root?: Element | Document | null;
}

export interface AutoClickPluginOptions {
  attribute?: string;
  eventName?: string;
  explicitOnly?: boolean;
  captureText?: boolean;
  allowElement?: (element: Element) => boolean;
}

export interface WebVitalsPluginOptions {
  eventName?: string;
  metrics?: readonly WebVitalName[];
}

export interface BrowserPluginsConfig {
  exposure?: boolean | ExposurePluginOptions;
  autoClick?: boolean | AutoClickPluginOptions;
  webVitals?: boolean | WebVitalsPluginOptions;
}

function resolveTarget(client?: PluginTarget | null): PluginTarget | null {
  return client ?? getDefaultBrowserClient();
}

function sanitizeText(raw: string | null | undefined, maxLen = 64): string | undefined {
  if (!raw) return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.slice(0, maxLen);
}

function rateVital(name: WebVitalName, value: number): WebVitalRating {
  if (name === 'LCP') return value <= 2500 ? 'good' : value <= 4000 ? 'needs_improvement' : 'poor';
  if (name === 'CLS') return value <= 0.1 ? 'good' : value <= 0.25 ? 'needs_improvement' : 'poor';
  if (name === 'INP') return value <= 200 ? 'good' : value <= 500 ? 'needs_improvement' : 'poor';
  return value <= 800 ? 'good' : value <= 1800 ? 'needs_improvement' : 'poor';
}

export function installExposurePlugin(
  client?: PluginTarget | null,
  options: ExposurePluginOptions = {},
): () => void {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof IntersectionObserver === 'undefined'
  ) {
    return () => undefined;
  }
  const owner = controls(client);
  const attribute = options.attribute ?? 'data-telemetry-expose';
  const eventName = options.eventName ?? 'element_expose';
  const threshold = Math.min(1, Math.max(0.01, options.threshold ?? 0.5));
  const minDurationMs = Math.max(0, options.minDurationMs ?? 300);
  const watcher = observeExposure({
    selector: `[${attribute}]`,
    attributes: [attribute],
    threshold,
    duration: minDurationMs,
    once: options.once,
    root: options.root,
    describe(el) {
      const key = el.getAttribute(attribute)?.trim();
      if (!key) return;
      return {
        key,
        emit(visible_ratio, duration_ms) {
          resolveTarget(client)?.track(eventName, {
            ...markedControl(el, true),
            element_id: key.slice(0, 128),
            visible_ratio,
            duration_ms,
          });
        },
      };
    },
  });
  if (owner) {
    owner.exposures++;
    owner.refresh?.();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    watcher.stop();
    if (owner) {
      owner.exposures--;
      owner.refresh?.();
    }
  };
}

export function installAutoClickPlugin(
  client?: PluginTarget | null,
  options: AutoClickPluginOptions = {},
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }
  const owner = controls(client);
  const attribute = options.attribute ?? 'data-telemetry-click';
  const eventName = options.eventName ?? 'element_click';
  const explicitOnly = options.explicitOnly ?? true;
  const captureText = options.captureText ?? false;

  return observeClicks(document, owner, (event, rawTarget) => {
    let element = rawTarget.closest(`[${attribute}]`);
    if (!element && !explicitOnly) {
      element = rawTarget.closest('a, button, [role="button"]');
    }
    if (!element) return;
    if (element.closest(inactive)) return;
    if (options.allowElement && !options.allowElement(element)) return;
    const target = resolveTarget(client);
    if (!target) return;

    const props: Record<string, PropertyValue | undefined> = {
      ...markedControl(element),
    };
    const explicitId = controlMarker(element, attribute) || element.id?.trim();
    if (explicitId) props.element_id = explicitId.slice(0, 128);
    if (captureText) {
      const text = sanitizeText(element.textContent, 64);
      if (text) props.text = text;
    }
    const capture = controls(client)?.capture;
    if (capture) capture(event, element, eventName, props);
    else {
      const { path, link } = controlTarget(element);
      delete props.href_path;
      delete props.href_host;
      if (path && link && !link.fragment) {
        props.href_host = link.url.host.slice(0, 128);
        props.href_path = path.slice(0, 256);
      }
      target.track(eventName, props as TrackProperties);
    }
  });
}

export function installWebVitalsPlugin(
  client?: PluginTarget | null,
  options: WebVitalsPluginOptions = {},
): () => void {
  if (typeof window === 'undefined' || typeof performance === 'undefined') {
    return () => undefined;
  }
  const eventName = options.eventName ?? webVitalEvent;
  const enabled = new Set<WebVitalName>(options.metrics ?? ['LCP', 'CLS', 'INP', 'TTFB']);
  const reported = new Set<WebVitalName>();
  const observers = new Map<PerformanceObserver, (entries: PerformanceEntry[]) => void>();

  let lcpValue: number | null = null;
  let clsValue = 0;
  let hasCls = false;
  let inpValue: number | null = null;

  function emitMetric(name: WebVitalName, rawValue: number): void {
    if (reported.has(name) || !Number.isFinite(rawValue) || rawValue < 0) return;
    const target = resolveTarget(client);
    if (!target) return;
    reported.add(name);
    const value =
      name === 'CLS' ? Math.round(rawValue * 10000) / 10000 : Math.round(rawValue * 100) / 100;
    target.track(eventName, {
      metric: name,
      value,
      rating: rateVital(name, value),
    });
  }

  if (enabled.has('TTFB') && typeof performance.getEntriesByType === 'function') {
    const navEntries = performance.getEntriesByType('navigation');
    const nav = navEntries[0] as
      | (PerformanceEntry & { responseStart?: number; requestStart?: number })
      | undefined;
    if (nav && typeof nav.responseStart === 'number' && nav.responseStart >= 0) {
      const ttfb =
        typeof nav.requestStart === 'number' && nav.responseStart >= nav.requestStart
          ? nav.responseStart - nav.requestStart
          : nav.responseStart;
      emitMetric('TTFB', ttfb);
    }
  }

  function observe(
    name: WebVitalName,
    type: string,
    collect: (entries: PerformanceEntry[]) => void,
  ) {
    if (!enabled.has(name) || typeof PerformanceObserver === 'undefined') return;
    try {
      const observer = new PerformanceObserver((list) => collect(list.getEntries()));
      observer.observe({ type, buffered: true });
      observers.set(observer, collect);
    } catch {}
  }
  observe('LCP', 'largest-contentful-paint', (entries) => {
    const last = entries.at(-1);
    if (typeof last?.startTime === 'number') lcpValue = last.startTime;
  });
  observe('CLS', 'layout-shift', (entries) => {
    for (const entry of entries as Array<
      PerformanceEntry & { value?: number; hadRecentInput?: boolean }
    >) {
      if (!entry.hadRecentInput && typeof entry.value === 'number') {
        clsValue += entry.value;
        hasCls = true;
      }
    }
  });
  observe('INP', 'event', (entries) => {
    for (const entry of entries as Array<PerformanceEntry & { interactionId?: number }>) {
      if (
        typeof entry.interactionId === 'number' &&
        entry.interactionId > 0 &&
        typeof entry.duration === 'number'
      )
        inpValue = Math.max(inpValue ?? 0, entry.duration);
    }
  });
  function flushVitals() {
    for (const [observer, collect] of observers) {
      try {
        collect(observer.takeRecords());
      } catch {}
    }
    if (lcpValue !== null) emitMetric('LCP', lcpValue);
    if (hasCls) emitMetric('CLS', clsValue);
    if (inpValue !== null) emitMetric('INP', inpValue);
  }

  const owner = controls(client);
  if (owner) (owner.vitals ??= new Set()).add(stop);

  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushVitals();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange, true);
  }
  window.addEventListener('pagehide', flushVitals);

  function stop() {
    owner?.vitals?.delete(stop);
    flushVitals();
    for (const obs of observers.keys()) obs.disconnect();
    observers.clear();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange, true);
    }
    window.removeEventListener('pagehide', flushVitals);
  }
  return stop;
}

export function installBrowserPlugins(
  client?: PluginTarget | null,
  config: BrowserPluginsConfig = {},
): () => void {
  const cleanups: Array<() => void> = [];
  if (config.exposure) {
    cleanups.push(
      installExposurePlugin(client, typeof config.exposure === 'object' ? config.exposure : {}),
    );
  }
  if (config.autoClick) {
    cleanups.push(
      installAutoClickPlugin(client, typeof config.autoClick === 'object' ? config.autoClick : {}),
    );
  }
  if (config.webVitals) {
    cleanups.push(
      installWebVitalsPlugin(client, typeof config.webVitals === 'object' ? config.webVitals : {}),
    );
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}
