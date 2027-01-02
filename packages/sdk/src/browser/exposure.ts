export const sensitive =
  '[data-telemetry-mask],[data-telemetry-sensitive],[data-telemetry-ignore],[hidden],[inert],[contenteditable],input[type="password"],[autocomplete*="cc-"],[autocomplete="current-password"],[autocomplete="new-password"]';

export const excluded = sensitive + ',[aria-hidden="true"]';

interface Exposure {
  key: string;
  oncePerPage?: boolean;
  anyHeight?: boolean;
  emit: (ratio: number, duration: number) => void;
}
export function createExposureHistory() {
  return { seen: new WeakMap<Element, string>(), reported: new Set<string>() };
}
interface ExposureOptions {
  selector: string;
  attributes: readonly string[];
  describe: (el: Element) => Exposure | undefined;
  threshold?: number;
  duration?: number;
  once?: boolean;
  root?: Element | Document | null;
  limit?: number;
  allowTall?: boolean;
  history?: ReturnType<typeof createExposureHistory>;
}

const privacyAttributes = [
  'data-telemetry-ignore',
  'data-telemetry-mask',
  'data-telemetry-sensitive',
  'hidden',
  'inert',
  'aria-hidden',
  'contenteditable',
  'autocomplete',
  'type',
];

export function observeExposure(options: ExposureOptions) {
  const { selector, threshold = 0.5, duration = 300, once = true } = options;
  const history = options.history ?? createExposureHistory();
  const timers = new Map<Element, ReturnType<typeof setTimeout>>();
  const watching = new Map<Element, string>();
  let stopped = false;
  let overflow = false;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let changes: MutationObserver | undefined;

  function describe(el: Element) {
    if (stopped || document.hidden || el.isConnected === false || el.closest(excluded)) return;
    if (!el.matches(selector)) return;
    const item = options.describe(el);
    if (
      !item ||
      history.seen.get(el) === item.key ||
      (item.oncePerPage && history.reported.has(item.key))
    )
      return;
    return item;
  }
  function cancel(el: Element) {
    clearTimeout(timers.get(el));
    timers.delete(el);
  }
  function forget(el: Element) {
    cancel(el);
    if (watching.delete(el)) observer.unobserve(el);
  }
  function scheduleScan() {
    if (!stopped && refresh === undefined) refresh = setTimeout(scan, 80);
  }
  function emit(el: Element, key: string, ratio: number) {
    timers.delete(el);
    const item = describe(el);
    if (!item || item.key !== key) {
      forget(el);
      scheduleScan();
      return;
    }
    item.emit(Math.round(ratio * 100) / 100, duration);
    if (once && !stopped) {
      if (item.oncePerPage) history.reported.add(key);
      else history.seen.set(el, key);
      forget(el);
      if (overflow) scheduleScan();
    }
  }
  function intersect(rows: IntersectionObserverEntry[]) {
    for (const row of rows) {
      const el = row.target;
      const item = row.isIntersecting && describe(el);
      if (
        !item ||
        !(item.anyHeight ? row.intersectionRect.height > 0 : row.intersectionRatio >= threshold)
      ) {
        cancel(el);
        continue;
      }
      if (watching.get(el) !== item.key) {
        cancel(el);
        watching.set(el, item.key);
      }
      if (timers.has(el)) continue;
      const send = () => emit(el, item.key, row.intersectionRatio);
      if (duration === 0) send();
      else timers.set(el, setTimeout(send, duration));
    }
  }
  const observer = new IntersectionObserver(intersect, {
    root: options.root ?? null,
    threshold: options.allowTall ? [0, 0.01, threshold] : threshold,
  });
  function revalidate() {
    for (const [el, key] of watching) {
      if (describe(el)?.key !== key) forget(el);
    }
  }
  function scan() {
    clearTimeout(refresh);
    refresh = undefined;
    overflow = false;
    if (stopped) return;
    revalidate();
    if (document.hidden) return;
    for (const el of document.querySelectorAll(selector)) {
      if (options.limit && watching.size >= options.limit) {
        overflow = true;
        break;
      }
      if (watching.has(el)) continue;
      const item = describe(el);
      if (!item) continue;
      watching.set(el, item.key);
      observer.observe(el);
    }
  }
  function visibilityChanged() {
    for (const el of timers.keys()) cancel(el);
    watching.clear();
    observer.takeRecords?.();
    observer.disconnect();
    if (!stopped && !document.hidden) scan();
  }
  function stop() {
    stopped = true;
    clearTimeout(refresh);
    document.removeEventListener?.('visibilitychange', visibilityChanged);
    changes?.disconnect();
    visibilityChanged();
  }
  function mutated(records: MutationRecord[]) {
    if (stopped || document.hidden) return;
    for (const record of records) {
      for (const node of record.removedNodes ?? []) {
        if (node.nodeType !== 1) continue;
        forget(node as Element);
        for (const el of (node as Element).querySelectorAll(selector)) forget(el);
      }
    }
    revalidate();
    scheduleScan();
  }
  try {
    scan();
    document.addEventListener?.('visibilitychange', visibilityChanged);
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      changes = new MutationObserver(mutated);
      changes.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [...privacyAttributes, ...options.attributes],
      });
    }
    return { stop, scan, restart: visibilityChanged };
  } catch (error) {
    stop();
    throw error;
  }
}
