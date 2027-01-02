import { publicPageUrl, validPageTitle } from '../../../protocol/src/page.js';
import { parseDataProps, type Controls } from './controls.js';
import { excluded, sensitive } from './exposure.js';
import type { navigation } from './navigation.js';

export const inactive = excluded + ',[disabled],[aria-disabled="true"]';

function controlPath(element: Element) {
  const path: number[] = [];
  for (
    let el: Element | null = element;
    el?.parentElement && path.length < 8;
    el = el.parentElement
  )
    path.unshift(Array.prototype.indexOf.call(el.parentElement.children, el) + 1);
  return path.join('.');
}

export function controlMarker(element: Element, attribute = 'data-telemetry-click') {
  return (
    element.getAttribute(attribute)?.trim() ||
    element.getAttribute('data-telemetry-expose')?.trim() ||
    element.getAttribute('data-telemetry-click')?.trim()
  );
}

export function controlDescription(
  element: Element,
  exposure: boolean,
  target?: { path: string | null; fragment: boolean },
) {
  const tag = element.tagName.toLowerCase();
  const position = ordinalOf(element, 'li,tr,article,[role="listitem"],[role="option"]');
  const marker =
    controlMarker(element, exposure ? 'data-telemetry-expose' : 'data-telemetry-click') ||
    (!target && element.id);
  const base =
    target && element instanceof HTMLButtonElement && element.form && element.type === 'submit'
      ? 'submit'
      : tag;
  const name = target?.path ? 'link.' + (target.path.split('/')[1] || 'home') : base;
  const element_id =
    marker && /^[a-zA-Z][\w.-]{0,63}$/.test(marker) && validPageTitle(marker)
      ? marker
      : target?.fragment
        ? 'link.anchor'
        : name + '.' + controlPath(element);
  return { tag, element_id, ...(position > 0 && { position }) };
}

export function markedControl(element: Element, exposure = false) {
  const name = element.getAttribute('data-telemetry-name')?.trim();
  const region = element.closest('[data-telemetry-region]')?.getAttribute('data-telemetry-region');
  return {
    ...parseDataProps(element),
    ...controlDescription(element, exposure),
    element_name: validPageTitle(name) ? name : undefined,
    region: validPageTitle(region) ? region : undefined,
  };
}
function ordinalOf(el: Element, selector: string) {
  const item = el.closest(selector);
  return item?.parentElement
    ? Array.prototype.indexOf.call(item.parentElement.children, item) + 1
    : 0;
}

export function listener(signal: AbortSignal) {
  return function listen(target: EventTarget, type: string, run: (event: Event) => void) {
    target.addEventListener(
      type,
      (event) => {
        try {
          run(event);
        } catch {}
      },
      { signal, capture: true, passive: true },
    );
  };
}

type Options = {
  nav: Pick<ReturnType<typeof navigation>, 'cancel' | 'navigating' | 'failure'>;
  signal: AbortSignal;
  selector: string;
  active: () => boolean;
  click: (event: MouseEvent, element: Element) => void;
  owner?: Controls;
  failure: (failure: { navigation_id: string; trigger_event_id: string }) => void;
  root: Window | Document;
};

export function gestures({ nav, signal, selector, active, click, failure, root, owner }: Options) {
  const listen = listener(signal);
  let depth = 0;
  const stopClicks = observeClicks(
    root,
    owner,
    (event, target) => {
      if (!active()) return;
      const el = target.closest(selector);
      if (el && !el.closest(inactive)) click(event, el);
    },
    nav.cancel,
  );
  signal.addEventListener('abort', stopClicks, { once: true });
  listen(window, 'scroll', (e) => {
    if (e.target !== window && e.target !== document) return;
    if (!active() || document.hidden) return;
    const height = document.documentElement.scrollHeight;
    if (height > window.innerHeight)
      depth = Math.max(
        depth,
        Math.min(100, Math.round(((window.scrollY + window.innerHeight) * 100) / height)),
      );
  });
  const browser = (window as Window & { navigation?: EventTarget }).navigation;
  if (browser) {
    listen(browser, 'navigate', (e) => {
      nav.navigating((e as Event & { destination?: { url?: string } }).destination?.url);
    });
    listen(browser, 'navigateerror', () => {
      const item = nav.failure();
      if (item) failure(item);
    });
  }
  return () => {
    const value = depth;
    depth = 0;
    return value;
  };
}

type Handler = (event: MouseEvent, target: Element) => void;

function clickSource(root: Document | Window) {
  let automatic: { handle: Handler; cancel: () => void } | undefined;
  const plugins = new Set<Handler>();
  function capture(raw: Event) {
    const event = raw as MouseEvent;
    if (event.button !== (event.type === 'click' ? 0 : 1)) return;
    automatic?.cancel();
    const target = event.target;
    if (!(target instanceof Element) || target.closest(sensitive)) return;
    for (const run of plugins.size ? plugins : automatic ? [automatic.handle] : []) {
      try {
        run(event, target);
      } catch {}
    }
  }
  try {
    root.addEventListener('click', capture, true);
    root.addEventListener('auxclick', capture, true);
  } catch (error) {
    stop();
    throw error;
  }
  function stop() {
    automatic = undefined;
    plugins.clear();
    root.removeEventListener('click', capture, true);
    root.removeEventListener('auxclick', capture, true);
  }
  return {
    stop,
    add(handle: Handler, cancel?: () => void) {
      if (cancel) automatic = { handle, cancel };
      else plugins.add(handle);
    },
    remove(handle: Handler) {
      if (automatic?.handle === handle) automatic = undefined;
      else plugins.delete(handle);
      if (plugins.size || automatic) return false;
      stop();
      return true;
    },
  };
}

export type ClickSource = ReturnType<typeof clickSource>;

export function observeClicks(
  root: Document | Window,
  owner: Controls | undefined,
  handle: Handler,
  cancel?: () => void,
) {
  const source = owner?.clicks ?? clickSource(root);
  if (owner) owner.clicks = source;
  source.add(handle, cancel);
  return () => {
    if (source.remove(handle) && owner?.clicks === source) owner.clicks = undefined;
  };
}

export function resolveLink(href: string, destination?: TargetPolicy['destination']) {
  if (typeof window === 'undefined' || !href.trim()) return;
  const current = URL.parse(window.location.href);
  const url = current && URL.parse(href, current);
  if (!current || !url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
  const sameOrigin = url.origin === current.origin;
  const fragment =
    sameOrigin &&
    url.href.includes('#') &&
    url.pathname === current.pathname &&
    url.search === current.search;
  const path = !sameOrigin
    ? null
    : destination
      ? destination(url)
      : publicPageUrl(url.origin + url.pathname)
        ? url.pathname
        : null;
  return { url, sameOrigin, fragment, path };
}

type TargetPolicy = {
  destination: (url: URL) => string | null;
  actionPath?: (element: Element) => string | null;
};

export function controlTarget(element: Element, policy?: TargetPolicy) {
  const anchor = element.tagName === 'A' ? (element as HTMLAnchorElement) : undefined;
  const href = anchor?.getAttribute('href')?.trim();
  const link =
    href && anchor?.getAttribute('download') === null
      ? resolveLink(anchor.href || href, policy?.destination)
      : undefined;
  const path = anchor ? (link?.path ?? null) : (policy?.actionPath?.(element) ?? null);
  return { anchor, link, path, fragment: !!link?.fragment };
}

export function clickTarget(event: MouseEvent, element: Element, policy?: TargetPolicy) {
  const target = controlTarget(element, policy);
  const newTab =
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.button === 1 ||
    element.getAttribute('target')?.toLowerCase() === '_blank';
  const { path, fragment } = target;
  const destination =
    path && !fragment && (policy || newTab || path !== location.pathname) ? path : undefined;
  const fields = {
    navigation_id: crypto.randomUUID(),
    ...(destination && { navigation_target: newTab ? 'new_tab' : 'same_tab' }),
    ...(destination && { href_host: location.host, href_path: destination }),
  };
  return { ...target, newTab, destination, fields };
}
