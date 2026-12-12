import type { BrowserClient } from '../types.js';
import { watchBrowserNavigation } from '../browser-env.js';
import { eligible, limit, pluginSession } from './visual-support.js';

export interface ClickDiagnosticsOptions {
  repeat?: boolean | { count?: number; windowMs?: number; radiusPx?: number };
  unresponsive?: boolean | { timeoutMs?: number };
}

export function installClickHeatmap(
  client: BrowserClient,
  options: { pageId: string },
): () => void {
  const { pageId } = options;
  if (typeof pageId !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(pageId))
    throw new Error('Invalid page identifier');
  const { session, signal, stop } = pluginSession(client, 'heatmap');
  document.addEventListener(
    'click',
    (event) => {
      if (
        !eligible(event.target) ||
        document.hidden ||
        window.innerWidth <= 0 ||
        window.innerHeight <= 0
      )
        return;
      const { clientX: x, clientY: y } = event;
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < 0 ||
        y < 0 ||
        x > window.innerWidth ||
        y > window.innerHeight
      )
        return;
      session.track('interaction_click', {
        page_id: pageId,
        x_ratio: x / window.innerWidth,
        y_ratio: y / window.innerHeight,
      });
    },
    { capture: true, passive: true, signal },
  );
  return stop;
}

export function installClickDiagnostics(
  client: BrowserClient,
  options: ClickDiagnosticsOptions = {},
): () => void {
  const repeat = typeof options.repeat === 'object' ? options.repeat : {};
  const dead = typeof options.unresponsive === 'object' ? options.unresponsive : {};
  const count = limit(repeat.count ?? 3, 2, 100);
  const windowMs = limit(repeat.windowMs ?? 1000, 1, 60000);
  const radius = limit(repeat.radiusPx ?? 24, 0, 1000);
  const timeoutMs = limit(dead.timeoutMs ?? 1500, 1, 60000);
  if (options.repeat === false && options.unresponsive === false) return () => undefined;
  if (options.unresponsive !== false && typeof MutationObserver === 'undefined')
    throw new Error('MutationObserver is required');
  const { session, signal, stop } = pluginSession(client, 'click-diagnostics');
  let anchor: WeakRef<Element> | undefined;
  let recent: { x: number; y: number; t: number }[] = [];
  let pending: ReturnType<typeof setTimeout> | undefined;
  let observer: MutationObserver | undefined;
  let unwatch: (() => void) | undefined;
  function cancel() {
    clearTimeout(pending);
    pending = undefined;
    observer?.disconnect();
  }
  function reset() {
    cancel();
    recent = [];
    anchor = undefined;
  }
  signal.addEventListener(
    'abort',
    () => {
      reset();
      unwatch?.();
    },
    { once: true },
  );
  const listener = { capture: true, passive: true, signal };
  try {
    unwatch = watchBrowserNavigation(reset);
    for (const type of ['pagehide', 'hashchange', 'scroll', 'blur'])
      window.addEventListener(type, reset, listener);
    document.addEventListener('visibilitychange', reset, listener);
    if (options.unresponsive !== false) observer = new MutationObserver(cancel);
    document.addEventListener(
      'click',
      (event) => {
        cancel();
        if (!eligible(event.target) || document.hidden) return reset();
        const target = event.target.closest('button,a,[role="button"]') ?? event.target;
        if (options.repeat !== false) {
          const { clientX: x, clientY: y } = event;
          const t = performance.now();
          if (anchor?.deref() !== target) recent = [];
          anchor = new WeakRef(target);
          recent = recent.filter(
            (p) => t - p.t <= windowMs && Math.hypot(p.x - x, p.y - y) <= radius,
          );
          recent.push({ x, y, t });
          if (recent.length >= count) {
            recent = [];
            session.track('rage_click', { click_count: count, window_ms: windowMs });
          }
        }
        if (!observer || signal.aborted) return;
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
        pending = setTimeout(() => {
          cancel();
          if (!signal.aborted && !document.hidden && eligible(target))
            session.track('dead_click', { delay_ms: timeoutMs });
        }, timeoutMs);
      },
      listener,
    );
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
