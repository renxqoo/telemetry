import { afterEach, expect, it, vi } from 'vitest';
import { createBrowserTelemetry, telemetry, type BrowserOptions } from '../../browser.js';
import { createPageAnalytics } from '../analytics.js';
import { installAutoClickPlugin } from '../plugins.js';

class Surface extends EventTarget {
  fail?: string;
  clicks = new Set<EventListenerOrEventListenerObject>();
  override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ) {
    if (type === this.fail) {
      this.fail = undefined;
      throw new Error('listener unavailable');
    }
    if (callback && type === 'click') this.clicks.add(callback);
    super.addEventListener(type, callback, options);
  }
  override removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ) {
    if (callback && type === 'click') this.clicks.delete(callback);
    super.removeEventListener(type, callback, options);
  }
}

function page() {
  const location = new URL('https://shop.example/products');
  const root = Object.assign(new Surface(), { location });
  const doc = Object.assign(new Surface(), {
    documentElement: {},
    querySelectorAll: () => [],
    visibilityState: 'visible',
    cookie: '',
    referrer: '',
  });
  class Button {
    readonly tagName = 'BUTTON';
    readonly isConnected = true;
    readonly ownerDocument = doc;
    constructor(readonly id: string) {}
    getAttribute(key: string) {
      return key === 'data-telemetry-click' && this.id === 'marked' ? this.id : null;
    }
    closest(selector: string) {
      return selector
        .split(',')
        .some(
          (part) =>
            part.trim() === 'button' ||
            (part.trim() === '[data-telemetry-click]' && this.id === 'marked'),
        )
        ? this
        : null;
    }
  }
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', root);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('Element', Button);
  vi.stubGlobal('HTMLButtonElement', Button);
  function press(surface: Surface, id: string) {
    const event = Object.assign(new Event('click'), { button: 0 });
    Object.defineProperty(event, 'target', { value: new Button(id) });
    surface.dispatchEvent(event);
  }
  return { root, doc, press };
}

afterEach(async () => {
  await telemetry.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['auxclick', 'scroll', 'pagehide', 'change'])(
  'property: observing again after %s registration failed leaves exactly one click subscription and no stale callbacks',
  (failed) => {
    const { root, doc, press } = page();
    const clicks: string[] = [];
    const analytics = createPageAnalytics({
      dsn: 'https://pub_example@collector.example/test/web',
      allowed: () => true,
      deviceCookie: 'device',
      events: {},
      errorCodes: [],
      monitor: () => ({ start() {}, clear() {}, suspend() {} }),
      journey: {
        scope: 'shop',
        pagePath: (item) => item.page_path,
        destination: (url) => url.pathname,
        onClick: ({ element }) => clicks.push(element.id),
      },
      resolvePage: (locale, path) => ({ locale, page_type: 'catalog', page_path: path }),
      content: () => ({}),
      dimensions: [],
      replayAllowed: () => false,
    });
    try {
      analytics.visit('en', '/products');
      (failed === 'change' ? doc : root).fail = failed;
      analytics.observe();
      analytics.observe();
      analytics.observe();
      press(root, 'first');
      analytics.pause('restoring');
      press(root, 'paused');
      analytics.visit('en', '/products', 'buyer');
      press(root, 'second');
    } finally {
      analytics.stop();
    }
    press(root, 'stopped');
    expect(clicks).toEqual(['first', 'second']);
    expect(root.clicks.size).toBe(0);
  },
);

function options(service: string, rows: unknown[]): BrowserOptions {
  return {
    dsn: `https://pub_example@collector.example/test/${service}`,
    persistence: 'memory',
    transport: async () => new Response('', { status: 400 }),
    eventFilter(event) {
      if (event.name === 'element_click') rows.push(event.properties.element_id);
      return true;
    },
  };
}

it.each(['omitted', 'facade', 'after-init', 'cancelled'])(
  'property: %s singleton plugin applies explicit clicks once without filtering other browser clients',
  async (mode) => {
    const { doc, press } = page();
    const rows: unknown[] = [];
    const independent: unknown[] = [];
    if (mode === 'after-init') telemetry.init(options('default', rows));
    const stop = installAutoClickPlugin(mode === 'facade' ? telemetry : undefined);
    if (mode === 'cancelled') stop();
    const other = createBrowserTelemetry(options('isolated', independent));
    try {
      telemetry.init(options('default', rows));
      press(doc, 'plain');
      press(doc, 'marked');
      stop();
      press(doc, 'restored');
      expect(independent).toEqual(['plain', 'marked', 'restored']);
      expect(rows).toEqual(mode === 'cancelled' ? independent : ['marked', 'restored']);
    } finally {
      stop();
      await other.close();
      await telemetry.close();
    }
    expect(doc.clicks.size).toBe(0);
  },
);

it.each(['subscribe', 'buy_now', 'trial-start'])(
  'property: automatic clicks on an exposure-only %s button use its declared ID',
  async (marker) => {
    const { doc } = page();
    const seen: unknown[] = [];
    const button = Object.assign(Object.create(Element.prototype) as Element, {
      tagName: 'BUTTON',
      id: 'slot',
      ownerDocument: doc,
      isConnected: true,
      closest: (selector: string) => (selector.split(',').includes('button') ? button : null),
      matches: () => true,
      getAttribute: (key: string) => (key === 'data-telemetry-expose' ? marker : null),
    });
    Object.assign(doc, { querySelectorAll: () => [button] });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly notify: (entries: unknown[]) => void) {}
        observe(target: Element) {
          this.notify([{ target, isIntersecting: true, intersectionRatio: 1 }]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const tracker = createBrowserTelemetry({
      ...options('shop', seen),
      eventFilter(e) {
        if (e.name === 'element_click' || e.name === 'element_expose')
          seen.push([e.name, e.properties.element_id]);
        return false;
      },
    });
    try {
      vi.advanceTimersByTime(301);
      const event = Object.assign(new Event('click'), { button: 0 });
      Object.defineProperty(event, 'target', { value: button });
      doc.dispatchEvent(event);
      expect(seen).toEqual([
        ['element_expose', marker],
        ['element_click', marker],
      ]);
    } finally {
      vi.useRealTimers();
      await tracker.close();
    }
  },
);
