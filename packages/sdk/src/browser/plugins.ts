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

function parseDataProps(element: Element): Record<string, PropertyValue> {
  const raw = element.getAttribute('data-telemetry-props');
  if (!raw || raw.length > 2048) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PropertyValue> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (count >= 24) break;
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
      if (typeof value === 'string') {
        out[key] = value.slice(0, 128);
        count += 1;
      } else if (
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean' ||
        value === null
      ) {
        out[key] = value;
        count += 1;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function sanitizeText(raw: string | null | undefined, maxLen = 64): string | undefined {
  if (!raw) return undefined;
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.slice(0, maxLen);
}

function isSensitiveElement(element: Element): boolean {
  return (
    element.closest(
      '[data-telemetry-ignore], input[type="password"], [autocomplete*="cc-"], [autocomplete="current-password"], [autocomplete="new-password"]',
    ) !== null
  );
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
  const attribute = options.attribute ?? 'data-telemetry-expose';
  const eventName = options.eventName ?? 'element_expose';
  const threshold = Math.min(1, Math.max(0.01, options.threshold ?? 0.5));
  const minDurationMs = Math.max(0, options.minDurationMs ?? 300);
  const once = options.once ?? true;
  const selector = `[${attribute}]`;

  const exposed = new WeakMap<Element, string>();
  let stopped = false;

  function alreadySeen(el: Element) {
    return once && exposed.has(el) && exposed.get(el) === el.getAttribute(attribute)?.trim();
  }
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();

  function clearPendingTimer(el: Element): void {
    const pending = timers.get(el);
    if (pending !== undefined) {
      clearTimeout(pending);
      timers.delete(el);
    }
  }

  function unobserveTree(rootNode: Element): void {
    clearPendingTimer(rootNode);
    io.unobserve(rootNode);
    const descendants = rootNode.querySelectorAll(selector);
    for (let i = 0; i < descendants.length; i += 1) {
      const el = descendants[i]!;
      clearPendingTimer(el);
      io.unobserve(el);
    }
  }

  function emitExposure(el: Element, ratio: number): void {
    timers.delete(el);
    if (stopped || document.hidden || el.isConnected === false) return;
    if (alreadySeen(el)) return;
    if (isSensitiveElement(el)) return;
    const exposeId = el.getAttribute(attribute)?.trim();
    if (!exposeId) return;
    const target = resolveTarget(client);
    if (!target) return;
    const extra = parseDataProps(el);
    target.track(eventName, {
      ...extra,
      element_id: exposeId.slice(0, 128),
      tag: el.tagName.toLowerCase(),
      visible_ratio: Math.round(ratio * 100) / 100,
      duration_ms: minDurationMs,
    });
    if (once) {
      exposed.set(el, exposeId);
      io.unobserve(el);
    }
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (stopped || document.hidden) return;
        const el = entry.target;
        if (entry.isIntersecting && entry.intersectionRatio >= threshold) {
          if (alreadySeen(el)) continue;
          if (timers.has(el)) continue;
          if (minDurationMs === 0) {
            emitExposure(el, entry.intersectionRatio);
          } else {
            const ratio = entry.intersectionRatio;
            const handle = setTimeout(() => emitExposure(el, ratio), minDurationMs);
            timers.set(el, handle);
          }
        } else {
          clearPendingTimer(el);
        }
      }
    },
    { root: options.root ?? null, threshold },
  );

  function observeTree(rootNode: ParentNode): void {
    if ('matches' in rootNode && typeof rootNode.matches === 'function') {
      const el = rootNode as Element;
      if (el.matches(selector) && !alreadySeen(el)) io.observe(el);
    }
    const nodes = rootNode.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i]!;
      if (!alreadySeen(el)) io.observe(el);
    }
  }

  function visibilityChanged() {
    for (const handle of timers.values()) clearTimeout(handle);
    timers.clear();
    io.takeRecords?.();
    io.disconnect();
    if (!stopped && !document.hidden) observeTree(document);
  }
  let mo: MutationObserver | undefined;
  function stop() {
    if (stopped) return;
    stopped = true;
    document.removeEventListener?.('visibilitychange', visibilityChanged);
    mo?.disconnect();
    visibilityChanged();
  }
  function mutationsChanged(mutations: MutationRecord[]) {
    if (stopped || document.hidden) return;
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') {
        const el = mutation.target as Element;
        if (mutation.oldValue === el.getAttribute(attribute)) continue;
        clearPendingTimer(el);
        io.unobserve(el);
        if (el.isConnected && el.matches(selector) && !alreadySeen(el)) io.observe(el);
        continue;
      }
      for (let i = 0; i < mutation.removedNodes.length; i += 1) {
        const node = mutation.removedNodes[i];
        if (node && node.nodeType === 1) unobserveTree(node as Element);
      }
      for (let i = 0; i < mutation.addedNodes.length; i += 1) {
        const node = mutation.addedNodes[i];
        if (node && node.nodeType === 1) observeTree(node as Element);
      }
    }
  }
  try {
    if (!document.hidden) observeTree(document);
    document.addEventListener?.('visibilitychange', visibilityChanged);
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      mo = new MutationObserver(mutationsChanged);
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributeFilter: [attribute],
        attributeOldValue: true,
      });
    }
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

export function installAutoClickPlugin(
  client?: PluginTarget | null,
  options: AutoClickPluginOptions = {},
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => undefined;
  }
  const attribute = options.attribute ?? 'data-telemetry-click';
  const eventName = options.eventName ?? 'element_click';
  const explicitOnly = options.explicitOnly ?? true;
  const captureText = options.captureText ?? false;

  const onClick = (event: MouseEvent): void => {
    const rawTarget = event.target;
    if (!rawTarget || !(rawTarget instanceof Element)) return;
    let element = rawTarget.closest(`[${attribute}]`);
    if (!element && !explicitOnly) {
      element = rawTarget.closest('a, button, [role="button"]');
    }
    if (!element) return;
    if (isSensitiveElement(element)) return;
    if (options.allowElement && !options.allowElement(element)) return;
    const target = resolveTarget(client);
    if (!target) return;

    const props: Record<string, PropertyValue | undefined> = {
      ...parseDataProps(element),
      tag: element.tagName.toLowerCase(),
    };
    const explicitId = element.getAttribute(attribute)?.trim() || element.id?.trim();
    if (explicitId) props.element_id = explicitId.slice(0, 128);
    if (element.tagName.toLowerCase() === 'a') {
      const href = element.getAttribute('href');
      if (href) {
        try {
          const parsed = new URL(href, window.location.href);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            props.href_host = parsed.host.slice(0, 128);
            props.href_path = parsed.pathname.slice(0, 256);
          }
        } catch {
          props.href_path = href.slice(0, 256);
        }
      }
    }
    if (captureText) {
      const text = sanitizeText(element.textContent, 64);
      if (text) props.text = text;
    }
    target.track(eventName, props as TrackProperties);
  };

  document.addEventListener('click', onClick, true);
  return () => {
    document.removeEventListener('click', onClick, true);
  };
}

export function installWebVitalsPlugin(
  client?: PluginTarget | null,
  options: WebVitalsPluginOptions = {},
): () => void {
  if (typeof window === 'undefined' || typeof performance === 'undefined') {
    return () => undefined;
  }
  const eventName = options.eventName ?? 'web_vital';
  const enabled = new Set<WebVitalName>(options.metrics ?? ['LCP', 'CLS', 'INP', 'TTFB']);
  const reported = new Set<WebVitalName>();
  const observers: PerformanceObserver[] = [];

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

  if (typeof PerformanceObserver !== 'undefined') {
    if (enabled.has('LCP')) {
      try {
        const obs = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          const last = entries[entries.length - 1];
          if (last && typeof last.startTime === 'number') lcpValue = last.startTime;
        });
        obs.observe({ type: 'largest-contentful-paint', buffered: true });
        observers.push(obs);
      } catch {
        void 0;
      }
    }
    if (enabled.has('CLS')) {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<
            PerformanceEntry & { value?: number; hadRecentInput?: boolean }
          >) {
            if (!entry.hadRecentInput && typeof entry.value === 'number') {
              clsValue += entry.value;
              hasCls = true;
            }
          }
        });
        obs.observe({ type: 'layout-shift', buffered: true });
        observers.push(obs);
      } catch {
        void 0;
      }
    }
    if (enabled.has('INP')) {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<
            PerformanceEntry & { interactionId?: number; duration?: number }
          >) {
            if (
              typeof entry.interactionId === 'number' &&
              entry.interactionId > 0 &&
              typeof entry.duration === 'number'
            ) {
              if (inpValue === null || entry.duration > inpValue) inpValue = entry.duration;
            }
          }
        });
        obs.observe({ type: 'event', buffered: true });
        observers.push(obs);
      } catch {
        void 0;
      }
    }
  }

  const flushVitals = (): void => {
    if (lcpValue !== null) emitMetric('LCP', lcpValue);
    if (hasCls) emitMetric('CLS', clsValue);
    if (inpValue !== null) emitMetric('INP', inpValue);
  };

  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushVitals();
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  window.addEventListener('pagehide', flushVitals);

  return () => {
    flushVitals();
    for (const obs of observers) obs.disconnect();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    window.removeEventListener('pagehide', flushVitals);
  };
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
