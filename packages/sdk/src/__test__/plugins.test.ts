import { samples, arb, forAll } from '../../../../tests/support/property.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installAutoClickPlugin,
  installBrowserPlugins,
  installExposurePlugin,
  installWebVitalsPlugin,
  type PluginTarget,
} from '../browser/plugins.js';
import type { CaptureContext, TrackProperties } from '../types.js';

interface FakeNode {
  tagName: string;
  id: string;
  textContent: string;
  attrs: Record<string, string>;
  parent?: FakeNode;
  children: FakeNode[];
  nodeType: number;
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
  closest(selector: string): FakeNode | null;
  querySelectorAll(selector: string): FakeNode[];
}

function makeFakeElement(
  tag: string,
  attrs: Record<string, string> = {},
  text = '',
  parent?: FakeNode,
): FakeNode {
  const el: FakeNode = {
    tagName: tag.toUpperCase(),
    id: attrs.id ?? '',
    textContent: text,
    attrs,
    parent,
    children: [],
    nodeType: 1,
    getAttribute(name: string) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
    },
    matches(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      for (const part of parts) {
        if (part.startsWith('[') && part.endsWith(']')) {
          const inner = part.slice(1, -1);
          if (inner.includes('*=')) {
            const [k, v] = inner.split('*=');
            const val = this.getAttribute(k!.trim());
            const needle = v!.trim().replace(/^"|"$/g, '');
            if (val && val.includes(needle)) return true;
          } else if (inner.includes('=')) {
            const [k, v] = inner.split('=');
            const val = this.getAttribute(k!.trim());
            const expected = v!.trim().replace(/^"|"$/g, '');
            if (val === expected) return true;
          } else if (this.getAttribute(inner) !== null) {
            return true;
          }
        } else if (part.includes('[')) {
          const [tagPart, attrPart] = part.split('[');
          const attrSel = `[${attrPart}`;
          if (this.tagName.toLowerCase() === tagPart!.toLowerCase() && this.matches(attrSel))
            return true;
        } else if (this.tagName.toLowerCase() === part.toLowerCase()) {
          return true;
        }
      }
      return false;
    },
    closest(selector: string) {
      let cur: FakeNode | undefined = el;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      const result: FakeNode[] = [];
      const visit = (node: FakeNode) => {
        for (const child of node.children) {
          if (child.matches(selector)) result.push(child);
          visit(child);
        }
      };
      visit(this);
      return result;
    },
  };
  if (parent) parent.children.push(el);
  return el;
}

describe('browser optional plugins', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalElement = globalThis.Element;
  const originalIO = globalThis.IntersectionObserver;
  const originalMO = globalThis.MutationObserver;
  const originalPO = globalThis.PerformanceObserver;
  const originalPerf = globalThis.performance;

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true });
    Object.defineProperty(globalThis, 'Element', { value: originalElement, configurable: true });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      value: originalIO,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: originalMO,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'PerformanceObserver', {
      value: originalPO,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'performance', { value: originalPerf, configurable: true });
  });

  it('property: standalone click tracking never sends external, private or malformed destinations', () => {
    const handlers = new Set<(event: unknown) => void>();
    class ElementStub {}
    vi.stubGlobal('Element', ElementStub);
    vi.stubGlobal('window', { location: new URL('https://shop.example/') });
    vi.stubGlobal('document', {
      addEventListener(type: string, handler: (event: unknown) => void) {
        if (type === 'click') handlers.add(handler);
      },
      removeEventListener(_type: string, handler: (event: unknown) => void) {
        handlers.delete(handler);
      },
    });
    const events: TrackProperties[] = [];
    const stop = installAutoClickPlugin({
      track(_name, props) {
        if (props) events.push(props);
        return 'id';
      },
    });
    try {
      for (const id of samples(4189, 8, arb.int(1, 1000))) {
        const token = 'private-' + id;
        const paths = [
          '/pricing?token=' + token,
          '/orders/' + token,
          'https://other.example/' + token,
          'https://[bad/' + token,
        ];
        for (const href of paths) {
          const target = Object.assign(
            new ElementStub(),
            makeFakeElement('a', { href, 'data-telemetry-click': 'pricing' }),
          );
          for (const handler of handlers) handler({ type: 'click', button: 0, target });
        }
        expect(events.splice(0).map((event) => [event.href_host, event.href_path])).toEqual([
          ['shop.example', '/pricing'],
          [undefined, undefined],
          [undefined, undefined],
          [undefined, undefined],
        ]);
      }
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it.each(['hidden', 'recycled', 'stopped', 'masked', 'inert'] as const)(
    'property: local exposure cannot borrow dwell across %s boundaries',
    (cause) => {
      vi.useFakeTimers();
      forAll(
        arb.record({ dwell: arb.int(20, 700), part: arb.int(1, 9), once: arb.boolean() }),
        ({ dwell, part, once }) => {
          const attr = 'data-telemetry-expose';
          const container = makeFakeElement('div');
          const card = makeFakeElement('div', { [attr]: 'before' }, '', container);
          const page = Object.assign(new EventTarget(), {
            hidden: false,
            documentElement: {},
            querySelectorAll: () => [card],
          });
          let intersect!: () => void;
          let change!: (target?: FakeNode, key?: string) => void;
          vi.stubGlobal('document', page);
          vi.stubGlobal('window', {});
          vi.stubGlobal(
            'IntersectionObserver',
            class {
              constructor(cb: (entries: unknown[]) => void) {
                intersect = () =>
                  cb([{ target: card, isIntersecting: true, intersectionRatio: 1 }]);
              }
              observe() {}
              unobserve() {}
              disconnect() {}
            },
          );
          vi.stubGlobal(
            'MutationObserver',
            class {
              constructor(cb: (entries: unknown[]) => void) {
                change = (target = card, key = attr) =>
                  cb([
                    {
                      type: 'attributes',
                      target,
                      attributeName: key,
                      oldValue: null,
                      addedNodes: [],
                      removedNodes: [],
                    },
                  ]);
              }
              observe() {}
              disconnect() {}
            },
          );
          const seen: unknown[] = [];
          const stop = installExposurePlugin(
            {
              track: (_name, props) => {
                seen.push(props?.element_id);
                return 'record';
              },
            },
            { minDurationMs: dwell, once },
          );
          try {
            intersect();
            vi.advanceTimersByTime(Math.floor((dwell * part) / 10));
            if (cause === 'hidden') {
              page.hidden = true;
              page.dispatchEvent(new Event('visibilitychange'));
              vi.advanceTimersByTime(dwell);
              page.hidden = false;
              page.dispatchEvent(new Event('visibilitychange'));
            } else if (cause === 'recycled') {
              card.attrs[attr] = 'next';
              change();
            } else if (cause === 'masked' || cause === 'inert') {
              const key = cause === 'masked' ? 'data-telemetry-mask' : 'inert';
              container.attrs[key] = '';
              change(container, key);
              delete container.attrs[key];
              change(container, key);
            } else stop();
            intersect();
            vi.advanceTimersByTime(dwell - 1);
            expect(seen).toEqual([]);
            vi.advanceTimersByTime(1);
            expect(seen).toEqual(
              cause === 'stopped' ? [] : [cause === 'recycled' ? 'next' : 'before'],
            );
          } finally {
            stop();
            vi.unstubAllGlobals();
          }
        },
        { seed: 314, runs: 20 },
      );
    },
  );

  it.each(['construction', 'registration'])(
    'property: failed mutation observer %s leaves no live exposure callback',
    (stage) => {
      const page = Object.assign(new EventTarget(), {
        documentElement: {},
        querySelectorAll: () => [card],
      });
      const card = makeFakeElement('div', { 'data-telemetry-expose': 'banner' });
      const track = vi.fn(() => 'id');
      let visible!: () => void;
      const unavailable = () => {
        throw new Error('observer unavailable');
      };
      vi.stubGlobal('document', page);
      vi.stubGlobal('window', {});
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(callback: (entries: unknown[]) => void) {
            visible = () =>
              callback([{ target: card, isIntersecting: true, intersectionRatio: 1 }]);
          }
          observe() {}
          disconnect() {}
          unobserve() {}
        },
      );
      vi.stubGlobal(
        'MutationObserver',
        class {
          constructor() {
            if (stage === 'construction') unavailable();
          }
          observe = unavailable;
          disconnect() {}
        },
      );
      try {
        expect(() => installExposurePlugin({ track }, { minDurationMs: 0 })).toThrow(
          'observer unavailable',
        );
        page.dispatchEvent(new Event('visibilitychange'));
        for (const attempts of [1, ...samples(7038, 3, arb.int(2, 12))])
          for (let i = 0; i < attempts; i++) visible();
        expect(track).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('tracks element exposure with dwell threshold, dedupe, and safe prop parsing', () => {
    vi.useFakeTimers();
    const events: Array<{ name: string; properties?: TrackProperties }> = [];
    const client: PluginTarget = {
      track(name: string, properties?: TrackProperties, _ctx?: CaptureContext) {
        events.push({ name, properties });
        return 'id-1';
      },
    };

    const root = makeFakeElement('html');
    const item = makeFakeElement('li', { 'data-telemetry-region': 'featured' }, '', root);
    Object.assign(item, { parentElement: root });
    const banner = makeFakeElement(
      'div',
      {
        'data-telemetry-expose': 'hero_banner',
        'data-telemetry-props': JSON.stringify({ slot: 'top', rank: 1, ignored: { nested: true } }),
      },
      '',
      item,
    );
    const ignoredParent = makeFakeElement('div', { 'data-telemetry-ignore': '' }, '', root);
    const ignoredBanner = makeFakeElement(
      'div',
      { 'data-telemetry-expose': 'secret_card' },
      '',
      ignoredParent,
    );

    let ioCallback:
      | ((
          entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
        ) => void)
      | undefined;
    const observed = new Set<Element>();
    class FakeIO {
      constructor(
        cb: (
          entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
        ) => void,
      ) {
        ioCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
    }

    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
    Object.defineProperty(globalThis, 'document', {
      value: {
        documentElement: root,
        querySelectorAll: (s: string) => root.querySelectorAll(s),
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      value: FakeIO,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: undefined,
      configurable: true,
    });

    const cleanup = installExposurePlugin(client, { threshold: 0.5, minDurationMs: 300 });
    expect(observed.has(banner as unknown as Element)).toBe(true);

    ioCallback?.([
      { target: banner as unknown as Element, isIntersecting: true, intersectionRatio: 0.8 },
    ]);
    vi.advanceTimersByTime(150);
    expect(events.length).toBe(0);

    ioCallback?.([
      { target: banner as unknown as Element, isIntersecting: false, intersectionRatio: 0 },
    ]);
    vi.advanceTimersByTime(500);
    expect(events.length).toBe(0);

    ioCallback?.([
      { target: banner as unknown as Element, isIntersecting: true, intersectionRatio: 0.75 },
      { target: ignoredBanner as unknown as Element, isIntersecting: true, intersectionRatio: 1 },
    ]);
    vi.advanceTimersByTime(300);
    expect(events).toEqual([
      {
        name: 'element_expose',
        properties: {
          slot: 'top',
          rank: 1,
          element_id: 'hero_banner',
          region: 'featured',
          position: 1,
          tag: 'div',
          visible_ratio: 0.75,
          duration_ms: 300,
        },
      },
    ]);

    ioCallback?.([
      { target: banner as unknown as Element, isIntersecting: true, intersectionRatio: 0.9 },
    ]);
    vi.advanceTimersByTime(500);
    expect(events.length).toBe(1);

    cleanup();
    expect(observed.size).toBe(0);
  });

  it('tracks clicks with explicitOnly, strips href query params, respects captureText and sensitive guards', () => {
    const events: Array<{ name: string; properties?: TrackProperties }> = [];
    const client: PluginTarget = {
      track(name: string, properties?: TrackProperties) {
        events.push({ name, properties });
        return 'id-2';
      },
    };

    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    class FakeElementClass {}
    const root = Object.assign(new FakeElementClass(), makeFakeElement('div'));
    const link = Object.assign(
      new FakeElementClass(),
      makeFakeElement(
        'a',
        {
          'data-telemetry-click': 'pricing_cta',
          href: 'https://shop.example.com/pricing?token=secret#top',
          'data-telemetry-props': '{"plan":"pro"}',
        },
        '  Upgrade   Now  ',
        root,
      ),
    );
    const plainBtn = Object.assign(
      new FakeElementClass(),
      makeFakeElement('button', { id: 'plain_btn' }, 'Plain', root),
    );
    const sensitiveInput = Object.assign(
      new FakeElementClass(),
      makeFakeElement('input', { type: 'password', 'data-telemetry-click': 'pw' }, '', root),
    );

    Object.defineProperty(globalThis, 'Element', {
      value: FakeElementClass,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: { location: { href: 'https://shop.example.com/' } },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = listeners.get(type) ?? [];
          arr.push(fn);
          listeners.set(type, arr);
        },
        removeEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = listeners.get(type) ?? [];
          listeners.set(
            type,
            arr.filter((item) => item !== fn),
          );
        },
      },
      configurable: true,
    });

    const cleanup = installAutoClickPlugin(client, { explicitOnly: true, captureText: false });
    const dispatchClick = (target: unknown) => {
      for (const fn of listeners.get('click') ?? []) fn({ type: 'click', button: 0, target });
    };

    dispatchClick(link);
    dispatchClick(plainBtn);
    dispatchClick(sensitiveInput);

    expect(events).toEqual([
      {
        name: 'element_click',
        properties: {
          plan: 'pro',
          tag: 'a',
          element_id: 'pricing_cta',
          href_host: 'shop.example.com',
          href_path: '/pricing',
        },
      },
    ]);
    cleanup();

    const cleanup2 = installAutoClickPlugin(client, { explicitOnly: false, captureText: true });
    dispatchClick(plainBtn);
    expect(events[1]).toEqual({
      name: 'element_click',
      properties: {
        tag: 'button',
        element_id: 'plain_btn',
        text: 'Plain',
      },
    });
    for (const id of samples(3201, 4, arb.int(1, 1000))) {
      const exposed = 'subscribe-' + id;
      plainBtn.attrs['data-telemetry-expose'] = exposed;
      dispatchClick(plainBtn);
      expect(events.at(-1)?.properties?.element_id).toBe(exposed);
      plainBtn.attrs['data-telemetry-click'] = 'explicit';
      dispatchClick(plainBtn);
      expect(events.at(-1)?.properties?.element_id).toBe('explicit');
      delete plainBtn.attrs['data-telemetry-click'];
    }
    cleanup2();
  });

  it('collects TTFB, LCP, CLS, and INP Web Vitals with Core Web Vitals ratings and combines via installBrowserPlugins', () => {
    const events: Array<{ name: string; properties?: TrackProperties }> = [];
    const client: PluginTarget = {
      track(name: string, properties?: TrackProperties) {
        events.push({ name, properties });
        return 'id-3';
      },
    };

    const poHandlers = new Map<string, (list: { getEntries: () => unknown[] }) => void>();
    class FakePO {
      private cb: (list: { getEntries: () => unknown[] }) => void;
      constructor(cb: (list: { getEntries: () => unknown[] }) => void) {
        this.cb = cb;
      }
      observe(opts: { type: string }) {
        poHandlers.set(opts.type, this.cb);
      }
      disconnect() {
        void 0;
      }
    }

    const winListeners = new Map<string, Array<() => void>>();
    const docListeners = new Map<string, Array<() => void>>();
    const fakeDoc = {
      visibilityState: 'visible',
      documentElement: null,
      querySelectorAll: () => [],
      addEventListener(type: string, fn: () => void) {
        const arr = docListeners.get(type) ?? [];
        arr.push(fn);
        docListeners.set(type, arr);
      },
      removeEventListener(type: string, fn: () => void) {
        const arr = docListeners.get(type) ?? [];
        docListeners.set(
          type,
          arr.filter((item) => item !== fn),
        );
      },
    };

    Object.defineProperty(globalThis, 'window', {
      value: {
        location: { href: 'https://app.example.com/' },
        addEventListener(type: string, fn: () => void) {
          const arr = winListeners.get(type) ?? [];
          arr.push(fn);
          winListeners.set(type, arr);
        },
        removeEventListener(type: string, fn: () => void) {
          const arr = winListeners.get(type) ?? [];
          winListeners.set(
            type,
            arr.filter((item) => item !== fn),
          );
        },
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'PerformanceObserver', {
      value: FakePO,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'performance', {
      value: {
        getEntriesByType(type: string) {
          if (type === 'navigation') return [{ requestStart: 100, responseStart: 420 }];
          return [];
        },
      },
      configurable: true,
    });

    const cleanup = installBrowserPlugins(client, {
      webVitals: true,
      autoClick: true,
      exposure: true,
    });
    expect(events).toEqual([
      { name: 'web_vital', properties: { metric: 'TTFB', value: 320, rating: 'good' } },
    ]);

    poHandlers.get('largest-contentful-paint')?.({ getEntries: () => [{ startTime: 2800 }] });
    poHandlers.get('layout-shift')?.({
      getEntries: () => [
        { value: 0.04, hadRecentInput: false },
        { value: 0.5, hadRecentInput: true },
        { value: 0.03, hadRecentInput: false },
      ],
    });
    poHandlers.get('event')?.({
      getEntries: () => [
        { interactionId: 0, duration: 900 },
        { interactionId: 1, duration: 120 },
        { interactionId: 2, duration: 600 },
      ],
    });

    fakeDoc.visibilityState = 'hidden';
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();

    expect(events).toEqual([
      { name: 'web_vital', properties: { metric: 'TTFB', value: 320, rating: 'good' } },
      {
        name: 'web_vital',
        properties: { metric: 'LCP', value: 2800, rating: 'needs_improvement' },
      },
      { name: 'web_vital', properties: { metric: 'CLS', value: 0.07, rating: 'good' } },
      { name: 'web_vital', properties: { metric: 'INP', value: 600, rating: 'poor' } },
    ]);

    cleanup();
    expect((winListeners.get('pagehide') ?? []).length).toBe(0);
    const noopCleanup = installWebVitalsPlugin(null, { metrics: [] });
    noopCleanup();
  });
});
