import { replayLimits, type ReplayBox, type ReplayFrame } from '../../../protocol/src/replay.js';
import { captureVisual } from './replay-visual.js';
import { watchBrowserNavigation } from '../browser-env.js';

const excluded = [
  '[data-telemetry-ignore]',
  '[data-telemetry-mask]',
  '[data-telemetry-sensitive]',
  '[contenteditable]',
  '[autocomplete]',
  '[hidden]',
  '[inert]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="form"]',
  'form',
  'label',
  'input',
  'textarea',
  'select',
  'option',
  'fieldset',
  'output',
  'datalist',
  'iframe',
  'object',
  'embed',
  'script',
  'style',
  'noscript',
  'template',
  'head',
].join(',');
const kinds = new Map<string, ReplayBox['kind']>([
  ['A', 'link'],
  ['BUTTON', 'button'],
  ['NAV', 'nav'],
  ['P', 'text'],
  ['SPAN', 'text'],
  ['IMG', 'media'],
  ['VIDEO', 'media'],
  ['CANVAS', 'media'],
  ['SVG', 'media'],
]);
const maxElements = 800;

function pixel(value: number, max: number) {
  return Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : 0;
}

function scrollPosition() {
  return {
    x: pixel(window.scrollX, replayLimits.scroll),
    y: pixel(window.scrollY, replayLimits.scroll),
  };
}

type Layout = Extract<ReplayFrame, { type: 'layout' }>;

function geometry(node: Element) {
  if (typeof window.getComputedStyle !== 'function') return;
  const style = window.getComputedStyle(node);
  const color = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(style.backgroundColor);
  const tone = color
    ? color.slice(1).reduce((value, v) => value * 4 + Math.round(Number(v) / 85), 0)
    : undefined;
  const radius = pixel(parseFloat(style.borderTopLeftRadius), 64);
  return { tone, radius, fixed: style.position === 'fixed' ? (true as const) : undefined };
}
export function captureLayout(t: number, visual: boolean): Layout {
  const width = Math.max(1, pixel(window.innerWidth, replayLimits.viewport));
  const height = Math.max(1, pixel(window.innerHeight, replayLimits.viewport));
  const boxes: ReplayBox[] = [];
  const scroll = scrollPosition();
  const frame = {
    type: 'layout' as const,
    t,
    width,
    height,
    scroll_x: scroll.x,
    scroll_y: scroll.y,
    boxes,
  };
  if (visual && document.visibilityState !== 'hidden') {
    const webp = captureVisual(width, height, excluded, maxElements);
    if (webp) return { ...frame, webp };
  }
  const root = document.documentElement;
  let node: Element | null = document.visibilityState === 'hidden' ? null : root;
  for (let count = 0; node && count < maxElements && boxes.length < replayLimits.boxes; count++) {
    if (!node.matches(excluded)) {
      if (
        node !== root &&
        node !== document.body &&
        node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false
      ) {
        const rect = node.getBoundingClientRect();
        const x = pixel(rect.left, width);
        const y = pixel(rect.top, height);
        const w = pixel(rect.right, width) - x;
        const h = pixel(rect.bottom, height) - y;
        if (w > 0 && h > 0) {
          const tag = node.tagName.toUpperCase();
          const kind = kinds.get(tag) ?? (/^H[1-6]$/.test(tag) ? 'heading' : 'block');
          boxes.push({ kind, x, y, w, h, ...geometry(node) });
        }
      }
      if (node.firstElementChild) {
        node = node.firstElementChild;
        continue;
      }
    }
    while (node && node !== root && !node.nextElementSibling) node = node.parentElement;
    node = node === root ? null : (node?.nextElementSibling ?? null);
  }
  return frame;
}

interface Capture {
  initial: Layout;
  visual: boolean;
  signal: AbortSignal;
  current: () => boolean;
  layoutIntervalMs: number;
  moveIntervalMs: number;
  now: () => number;
  emit: (frame: ReplayFrame) => void;
  hide: () => void;
  leave: () => void;
  fail: () => void;
}

export function observeReplay({
  initial,
  visual,
  signal,
  current,
  layoutIntervalMs,
  moveIntervalMs,
  now,
  emit,
  hide,
  leave,
  fail,
}: Capture) {
  const cleanups: (() => void)[] = [];
  let layoutTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMove = -Infinity;
  let lastClick = -Infinity;
  let lastScroll = -Infinity;
  let currentUrl = window.location?.href;
  let visible = document.visibilityState !== 'hidden';
  let needsLayout = !visible;
  let previous = initial;
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(layoutTimer);
      clearTimeout(scrollTimer);
      for (const cleanup of cleanups) cleanup();
    },
    { once: true },
  );
  function listen(target: EventTarget, type: string, fn: EventListener) {
    const safe = (event: Event) => {
      if (signal.aborted || !current()) return;
      try {
        fn(event);
      } catch {
        fail();
      }
    };
    target.addEventListener(type, safe, { capture: true, passive: true });
    cleanups.push(() => target.removeEventListener(type, safe, true));
  }
  function refresh(t = now()) {
    clearTimeout(layoutTimer);
    layoutTimer = undefined;
    if (!visible || signal.aborted || !current()) return;
    try {
      const frame = captureLayout(t, visual);
      if (
        !needsLayout &&
        previous.webp === frame.webp &&
        previous.width === frame.width &&
        previous.height === frame.height &&
        previous.scroll_x === frame.scroll_x &&
        previous.scroll_y === frame.scroll_y &&
        previous.boxes.length === frame.boxes.length &&
        previous.boxes.every((box, index) => {
          const next = frame.boxes[index]!;
          return (
            box.kind === next.kind &&
            box.tone === next.tone &&
            box.fixed === next.fixed &&
            box.radius === next.radius &&
            box.x === next.x &&
            box.y === next.y &&
            box.w === next.w &&
            box.h === next.h
          );
        })
      )
        return;
      previous = frame;
      needsLayout = false;
      emit(frame);
    } catch {
      fail();
    }
  }
  function layout() {
    if (signal.aborted || !visible || layoutTimer !== undefined || !current()) return;
    layoutTimer = setTimeout(refresh, layoutIntervalMs);
  }
  function pointer(event: Event) {
    if (!visible) return;
    const t = now();
    const click = event.type === 'click';
    if (click ? t - lastClick < 20 : t - lastMove < moveIntervalMs) return;
    if (
      !(event.target instanceof Element) ||
      event.target.closest(excluded) ||
      event.target.shadowRoot ||
      event.target.tagName.includes('-')
    )
      return;
    const { clientX, clientY } = event as MouseEvent;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    if (needsLayout || (visual && click && layoutTimer !== undefined)) refresh(t);
    if (click) lastClick = t;
    else lastMove = t;
    emit({
      type: click ? 'click' : 'move',
      t,
      x: pixel(clientX, replayLimits.viewport),
      y: pixel(clientY, replayLimits.viewport),
    });
  }
  function scroll() {
    scrollTimer = undefined;
    if (!visible || signal.aborted || !current()) return;
    lastScroll = now();
    emit({ type: 'scroll', t: lastScroll, ...scrollPosition() });
  }
  function navigate() {
    if (signal.aborted || !visible || !current()) return;
    const url = window.location?.href;
    if (url === currentUrl) return;
    currentUrl = url;
    needsLayout = true;
    emit({ type: 'navigate', t: now() });
    layout();
  }
  listen(document, 'pointermove', pointer);
  listen(document, 'mousemove', pointer);
  listen(document, 'click', pointer);
  listen(window, 'scroll', (event) => {
    if (!visible || (event.target instanceof Element && event.target.closest(excluded))) return;
    layout();
    if (scrollTimer !== undefined) return;
    const delay = lastScroll + moveIntervalMs - now();
    if (delay <= 0) scroll();
    else scrollTimer = setTimeout(scroll, delay);
  });
  listen(window, 'resize', layout);
  if (visual) {
    listen(document, 'load', layout);
    listen(document, 'transitionend', layout);
    listen(document, 'animationend', layout);
    if (document.fonts) listen(document.fonts, 'loadingdone', layout);
  }
  listen(window, 'pagehide', leave);
  listen(window, 'hashchange', navigate);
  listen(document, 'visibilitychange', () => {
    const changed = document.visibilityState !== 'hidden';
    if (changed === visible) return;
    visible = changed;
    emit({ type: visible ? 'visible' : 'hidden', t: now() });
    if (visible) {
      navigate();
      refresh();
    } else hide();
  });
  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(layout);
    cleanups.push(() => observer.disconnect());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  }
  cleanups.push(watchBrowserNavigation(navigate));
  return () => {
    if (needsLayout || layoutTimer !== undefined) refresh();
  };
}
