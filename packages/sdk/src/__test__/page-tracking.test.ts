import { arb, forAllAsync, sampleCases, samples } from '../../../../tests/support/property.js';
import { it, expect, vi, afterEach } from 'vitest';
import { initNextTelemetry } from '../next/client.js';
import { createBrowserTelemetry, type CaptureEvent } from '../browser.js';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function browser() {
  const location = { pathname: '/models/private-raw' };
  const win = Object.assign(new EventTarget(), {
    location,
    history: { pushState() {}, replaceState() {} },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const events: CaptureEvent[] = [];
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const options = {
    dsn: 'https://pub_identity@collector.example/production/web',
    persistence: 'memory' as const,
    autoPageLeave: true,
    eventFilter(this: void, e: CaptureEvent) {
      events.push(e);
      return false;
    },
  };
  return { win, doc, events, now, options };
}
function visibleControl() {
  vi.useFakeTimers();
  const { win, doc, events, options } = browser();
  Object.assign(win.location, { origin: 'https://example.org', pathname: '/home' });
  let masked = false;
  class Button {
    tagName = 'BUTTON';
    ownerDocument = doc;
    isConnected = true;
    marker = 'first';
    closest(selector: string) {
      return masked && selector.includes('[data-telemetry-mask]') ? parent : null;
    }
    matches() {
      return true;
    }
    getAttribute(key: string) {
      return key === 'data-telemetry-expose' ? this.marker : null;
    }
  }
  const button = new Button();
  const parent = new Button();
  vi.stubGlobal('Element', Button);
  Object.assign(doc, { documentElement: {}, querySelectorAll: () => [button] });
  let notify!: (record: object) => void;
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(change: (records: unknown[]) => void) {
        notify = (record) => change([record]);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private emit: (entries: unknown[]) => void) {}
      observe(target: Element) {
        this.emit([{ target, isIntersecting: true, intersectionRatio: 1 }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  return {
    client: createBrowserTelemetry(options),
    exposures: () =>
      events.filter((e) => e.name === 'element_expose').map((e) => e.properties.element_id),
    recycle(this: void, id: string, notifyChange = true) {
      button.marker = id;
      if (notifyChange)
        notify({ type: 'attributes', target: button, attributeName: 'data-telemetry-expose' });
    },
    interrupt(this: void, reason: string, active: boolean) {
      if (reason === 'masked') {
        masked = active;
        notify({ type: 'attributes', target: parent, attributeName: 'data-telemetry-mask' });
      } else {
        button.isConnected = !active;
        notify({ type: 'childList', target: parent });
      }
    },
  };
}
it.each([
  ...sampleCases(844, 6, arb.int(1, 299), 275, 299, 10).map((elapsed) => ({
    elapsed,
    change: 'replace',
  })),
  { elapsed: 250, change: 'restore' },
  { elapsed: 250, change: 'unobserved' },
  { elapsed: 250, change: 'masked' },
  { elapsed: 250, change: 'detached' },
])(
  'automatic exposure cannot reuse prior dwell when a button changes at $elapsed ms ($change)',
  async ({ elapsed, change }) => {
    const { client, recycle, exposures, interrupt } = visibleControl();
    const target = change === 'replace' || change === 'unobserved' ? 'second' : 'first';
    try {
      vi.advanceTimersByTime(elapsed);
      if (change === 'masked' || change === 'detached') {
        interrupt(change, true);
        vi.advanceTimersByTime(20);
        interrupt(change, false);
      } else {
        if (change === 'restore') {
          recycle('intermediate');
          vi.advanceTimersByTime(20);
        }
        recycle(target, change !== 'unobserved');
      }
      vi.advanceTimersByTime(299);
      expect(exposures()).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(exposures()).toEqual([target]);
      recycle('third');
      if (change === 'restore') vi.advanceTimersByTime(150);
    } finally {
      await client.close();
    }
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(exposures()).toEqual([target]);
  },
);
it('standard initialization discovers distinct public content and leaves without a page registry', async () => {
  const { win, doc, events, now, options } = browser();
  Object.assign(win.location, {
    origin: 'https://learn.example',
    pathname: '/courses/algebra',
    search: '?token=secret',
    hash: '#hidden',
  });
  Object.assign(doc, { title: 'Algebra | Academy' });
  const client = createBrowserTelemetry({
    dsn: options.dsn,
    persistence: 'memory',
    eventFilter: options.eventFilter,
  });
  try {
    now.mockReturnValue(12000);
    win.history.replaceState();
    Object.assign(win.location, { pathname: '/courses/geometry' });
    Object.assign(doc, { title: 'Geometry | Academy' });
    win.history.pushState();
    client.track('enroll');
    now.mockReturnValue(32000);
    win.dispatchEvent(new Event('pagehide'));
    expect(events.map((e) => e.name)).toEqual([
      'page_viewed',
      'page_leave',
      'page_viewed',
      'enroll',
      'page_leave',
    ]);
    expect(events[0]?.context).toMatchObject({
      page_url: 'https://learn.example/courses/algebra',
      page_title: 'Algebra | Academy',
      content_id: 'algebra',
      route: '/courses/[content]',
    });
    expect(events[1]?.properties.duration_ms).toBe(12000);
    expect(events[3]?.context).toMatchObject({
      page_url: 'https://learn.example/courses/geometry',
      page_title: 'Geometry | Academy',
      content_id: 'geometry',
    });
    expect(events[4]?.properties.duration_ms).toBe(20000);
    expect(JSON.stringify(events)).not.toMatch(/secret|hidden/);
  } finally {
    await client.close();
  }
});
it('two projects on one origin must not share the device, session or acquisition source', async () => {
  const { win, events, options } = browser();
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
  };
  Object.assign(win, { localStorage: storage, sessionStorage: storage });
  Object.assign(win.location, { origin: 'https://learn.example', search: '?utm_source=advert' });
  async function load(dsn: string) {
    const client = createBrowserTelemetry({ dsn, eventFilter: options.eventFilter });
    try {
      return client.getIdentity();
    } finally {
      await client.close();
    }
  }
  const first = await load(options.dsn);
  Object.assign(win.location, { search: '' });
  const other = await load(options.dsn.replace('pub_identity', 'pub_second'));
  expect(other.deviceId).not.toBe(first.deviceId);
  expect(other.sessionId).not.toBe(first.sessionId);
  expect(events.at(-1)?.context?.utm_source).toBeUndefined();
  expect(await load(options.dsn)).toEqual(first);
  expect(events.at(-1)?.context?.utm_source).toBe('advert');
});
it('a delayed public title must not carry over the previous private heading', async () => {
  const { win, doc, events, options } = browser();
  Object.assign(win.location, { origin: 'https://example.org', pathname: '/orders/secret' });
  Object.assign(doc, { title: 'Private invoice for Sam' });
  const client = createBrowserTelemetry({ ...options });
  try {
    win.location.pathname = '/home';
    win.history.pushState();
    client.track('hello');
    expect(events.at(-1)?.context?.page_url).toBe('https://example.org/home');
    expect(JSON.stringify(events)).not.toContain('Private invoice');
  } finally {
    await client.close();
  }
});
it('the default client cannot silently redirect a different project into the original collector', async () => {
  const { options } = browser();
  const client = initNextTelemetry(options);
  try {
    expect(() =>
      initNextTelemetry({ ...options, dsn: options.dsn.replace('pub_identity', 'pub_second') }),
    ).toThrow();
  } finally {
    await client.close();
  }
});
it('Next explicit descriptors must not lose automatic leave durations', async () => {
  const { win, events, now, options } = browser();
  const client = initNextTelemetry({
    dsn: options.dsn,
    eventFilter: options.eventFilter,
    resolvePage: () => ({ pageKey: 'public', route: '/public' }),
  });
  try {
    now.mockReturnValue(2560);
    win.dispatchEvent(new Event('pagehide'));
    expect(events).toMatchObject([
      { name: 'page_viewed' },
      { name: 'page_leave', properties: { duration_ms: 2560 } },
    ]);
  } finally {
    await client.close();
  }
});
it('private paths and personal titles never become page labels or outgoing routes', async () => {
  const { win, doc, events, options } = browser();
  Object.assign(win.location, { origin: 'https://example.org', pathname: '/orders/abc-7333' });
  Object.assign(doc, { title: 'Invoice for john@example.org' });
  const client = createBrowserTelemetry({ ...options });
  try {
    client.track('confirm');
    win.location.pathname = '/users/john%40example.org';
    win.history.pushState();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toMatch(/abc-7333|john|Invoice/);
  } finally {
    await client.close();
  }
});
it('repeated renders and hidden time cannot inflate a single page view or leak the raw pathname', async () => {
  const { win, doc, events, now, options } = browser();
  let contentId = 'a';
  const client = createBrowserTelemetry({
    ...options,
    autoPageView: true,
    resolvePage: () => ({ pageKey: 'model', route: '/models/[id]', contentId }),
  });
  try {
    now.mockReturnValue(10000);
    win.history.replaceState();
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    now.mockReturnValue(40000);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    client.track('clicked');
    now.mockReturnValue(50000);
    contentId = 'b';
    win.history.pushState();
    expect(events.map((e) => e.name)).toEqual([
      'page_viewed',
      'clicked',
      'page_leave',
      'page_viewed',
    ]);
    expect(events[2]?.properties.duration_ms).toBe(20000);
    expect(events[2]?.context).toMatchObject({ page_key: 'model', content_id: 'a', tab_seq: 3 });
    expect(new Set(events.slice(0, 3).map((e) => e.context?.page_view_id)).size).toBe(1);
    expect(events[3]?.context?.page_view_id).not.toBe(events[0]?.context?.page_view_id);
    expect(JSON.stringify(events)).not.toContain('private-raw');
  } finally {
    await client.close();
  }
});
it('manual views preserve the outgoing identity, resume on BFCache, and stop with consent', async () => {
  const { win, doc, events, now, options } = browser();
  const client = createBrowserTelemetry({ ...options, manualPages: true, checkpointOnHide: true });
  const p = { pageKey: 'model', contentId: 'a', route: '/models/[id]' };
  try {
    client.viewPage(p);
    client.viewPage(p);
    now.mockReturnValue(3000);
    client.identify('next-user');
    expect(events.map((e) => e.name)).toEqual(['page_viewed', 'page_leave', 'page_segment']);
    expect(events[1]?.context?.user_id).toBeUndefined();
    expect(events[1]?.properties.duration_ms).toBe(3000);
    expect(events[2]?.context?.user_id).toBe('next-user');
    expect(events[2]?.context?.page_view_id).not.toBe(events[1]?.context?.page_view_id);
    now.mockReturnValue(5000);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    expect(events.slice(3)).toMatchObject([
      { name: 'page_checkpoint', properties: { duration_ms: 2000 } },
    ]);
    now.mockReturnValue(15000);
    doc.visibilityState = 'visible';
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    client.track('checkout');
    now.mockReturnValue(15200);
    win.dispatchEvent(new Event('pagehide'));
    expect(events.slice(4)).toMatchObject([
      { name: 'checkout' },
      { name: 'page_leave', properties: { duration_ms: 2200 } },
    ]);
    for (const event of events.slice(3))
      expect(event.context).toMatchObject({
        page_view_id: events[2]?.context?.page_view_id,
        user_id: 'next-user',
      });
    client.setEnabled(false);
    client.viewPage(p);
    win.dispatchEvent(new Event('pagehide'));
    expect(events).toHaveLength(6);
  } finally {
    await client.close();
  }
});
it('strict page_leave keeps recorded samples when the schema omits optional metadata', async () => {
  const { events, win, options, now } = browser();
  const client = createBrowserTelemetry({
    ...options,
    mode: 'strict',
    autoPageView: true,
    events: { page_viewed: {}, page_leave: { duration_ms: { type: 'number' } } },
  });
  try {
    now.mockReturnValue(5000);
    win.dispatchEvent(new Event('pagehide'));
    expect(events.map((e) => e.name)).toEqual(['page_viewed', 'page_leave']);
    expect(events[1]?.properties).toEqual({ duration_ms: 5000 });
  } finally {
    await client.close();
  }
});

it.each([true, false])(
  'explicitly disabling page views must suppress resolver views and segments with leave=%s',
  async (autoPageLeave) => {
    async function check(actions: string[]) {
      const { win, events, options } = browser();
      const client = createBrowserTelemetry({
        ...options,
        autoPageView: false,
        autoPageLeave,
        resolvePage: (route) => ({ pageKey: 'detail', route }),
      });
      try {
        let route = win.location.pathname;
        for (const [i, action] of actions.entries()) {
          if (action === 'identity') client.identify('next-' + i);
          else {
            route = '/second-' + i;
            win.location.pathname = route;
            if (action === 'pushState') win.history.pushState();
            else win.history.replaceState();
          }
        }
        client.track('custom');
        win.dispatchEvent(new Event('pagehide'));
        expect(events.map((e) => e.name)).toEqual(
          autoPageLeave ? [...actions.map(() => 'page_leave'), 'custom', 'page_leave'] : ['custom'],
        );
        expect(events.find((e) => e.name === 'custom')?.context).toMatchObject({
          page_key: 'detail',
          route,
        });
      } finally {
        await client.close();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }
    await check(['identity', 'pushState']);
    await forAllAsync(
      (rng) =>
        rng.shuffle([
          'identity',
          'pushState',
          'replaceState',
          ...arb.array(arb.constantFrom('pushState', 'replaceState', 'identity'), 0, 6)(rng),
        ]),
      check,
      { runs: 12 },
    );
  },
);

it.each(
  ['pushState', 'replaceState'].flatMap((key) =>
    [0, ...samples(771, 3, arb.int(1, 10))].map((changes) => ({ key, changes })),
  ),
)(
  'a read-only history.$key cannot break initialization or leave listeners after $changes changes',
  async ({ key, changes }) => {
    const { win, events, options } = browser();
    const original = { ...win.history };
    Object.defineProperty(win.history, key, { writable: false });
    const client = createBrowserTelemetry(options);
    try {
      client.track('custom');
      win.dispatchEvent(new Event('pagehide'));
      expect(events.map((e) => e.name)).toEqual(['page_viewed', 'custom', 'page_leave']);
    } finally {
      await client.close();
    }
    expect(win.history).toEqual(original);
    for (let i = 0; i < changes; i++) {
      win.location.pathname = '/route' + i;
      win.history.pushState();
      win.history.replaceState();
      win.dispatchEvent(new Event('popstate'));
      win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    }
    win.dispatchEvent(new Event('pagehide'));
    expect(events).toHaveLength(3);
  },
);

it('a stale private title cannot return after restoring a public page from BFCache', async () => {
  await forAllAsync(
    arb.record({
      area: arb.constantFrom('orders', 'users', 'accounts', 'private'),
      suffix: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 14),
      restores: arb.int(1, 4),
      replace: arb.boolean(),
    }),
    async ({ area, suffix, restores, replace }) => {
      const { win, doc, events, options } = browser();
      const privateTitle = 'Invoice for ' + suffix;
      Object.assign(win.location, {
        origin: 'https://example.org',
        pathname: '/' + area + '/' + suffix,
      });
      Object.assign(doc, { title: privateTitle });
      const client = createBrowserTelemetry(options);
      try {
        win.location.pathname = '/home';
        if (replace) win.history.replaceState();
        else win.history.pushState();
        for (let n = 0; n < restores; n++) {
          win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
          win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
          client.track('business');
        }
        expect(events.filter((e) => e.name === 'business').map((e) => e.context?.page_url)).toEqual(
          Array(restores).fill('https://example.org/home'),
        );
        expect(JSON.stringify(events)).not.toContain(privateTitle);
        Object.assign(doc, { title: 'Public home' });
        win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
        win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        expect(events.at(-1)?.context?.page_title).toBe('Public home');
      } finally {
        await client.close();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
    { runs: 16 },
  );
});
it.each(['pushState', 'replaceState'] as const)(
  'locking history.%s after installation must not strand a subscriber on disable',
  async (locked) => {
    await forAllAsync(
      arb.record({ n: arb.int(1, 5), paths: arb.array(arb.string('abcdef', 1, 8), 1, 5) }),
      async ({ n, paths }, rng) => {
        const { win, events, options } = browser();
        const clients = Array.from({ length: n }, () => createBrowserTelemetry(options));
        try {
          Object.defineProperty(win.history, locked, { writable: false });
          for (const c of rng.shuffle(clients)) c.setEnabled(false);
          events.length = 0;
          win.dispatchEvent(new Event('popstate'));
          expect(events).toHaveLength(0);
          Object.defineProperty(win.history, locked, { writable: true });
          const fresh = createBrowserTelemetry(options);
          try {
            for (const [i, path] of paths.entries()) {
              win.location.pathname = '/' + path + i;
              win.history[locked]();
            }
            expect(events.filter((e) => e.name === 'page_viewed')).toHaveLength(paths.length + 1);
          } finally {
            await fresh.close();
          }
        } finally {
          Object.defineProperty(win.history, locked, { writable: true });
          for (const c of clients) await c.close();
          vi.restoreAllMocks();
          vi.unstubAllGlobals();
        }
      },
      { runs: 6 },
    );
  },
);

it.each(['first', undefined])(
  'pending browser details preserve the original campaign %s across immediate navigation',
  async (source) => {
    const { win, events, options } = browser();
    const location = new URL('https://shop.example/home');
    if (source) location.search = '?utm_source=' + source;
    Object.assign(win, { location });
    vi.stubGlobal('navigator', { userAgent: 'Linux Chrome/135.0.0.0', language: 'en-US' });
    const client = createBrowserTelemetry({ ...options, browserDetails: () => true });
    try {
      location.href = 'https://shop.example/products?utm_source=second';
      win.dispatchEvent(new Event('popstate'));
      await client.flush();
      const views = events.filter((e) => e.name === 'page_viewed');
      expect(views.map((e) => e.context?.utm_source)).toEqual([source, source]);
      client.reset();
      client.track('action');
      expect(events.at(-1)?.context?.utm_source).toBe('second');
      expect(views.map((e) => e.context?.page_url)).toEqual([
        'https://shop.example/home',
        'https://shop.example/products',
      ]);
    } finally {
      await client.close();
    }
  },
);

it.each([
  undefined,
  () => false,
  () => {
    throw Error('unavailable');
  },
])(
  'property: a manually supplied browser snapshot cannot override the details choice (%#)',
  async (browserDetails) => {
    const { events, options } = browser();
    const client = createBrowserTelemetry({ ...options, browserDetails, autoPageView: false });
    try {
      for (const name of ['checkout', 'page_viewed'])
        client.track(
          name,
          {},
          { browserInfo: { user_agent: 'Agent/1.2', browser_fingerprint: 'a'.repeat(64) } },
        );
      expect(events.map((e) => e.name)).toEqual(['checkout', 'page_viewed']);
      for (const event of events) {
        expect(event.context).not.toHaveProperty('user_agent');
        expect(event.context).not.toHaveProperty('browser_fingerprint');
      }
    } finally {
      await client.close();
    }
  },
);

it('property: private campaign tags are excluded even after a valid first touch and session rotation', async () => {
  for (const length of samples(4780, 6, arb.int(7, 14))) {
    const { win, events, options } = browser();
    const location = new URL(
      'https://shop.example/?utm_source=partner&utm_term=ref' + '9'.repeat(length),
    );
    Object.assign(win, { location });
    const client = createBrowserTelemetry(options);
    try {
      location.search = '?utm_source=another';
      client.track('action');
      expect(events.at(-1)?.context?.utm_source).toBe('partner');
      location.search = '';
      client.reset();
      client.track('next');
      expect(events.at(-1)?.context?.utm_source).toBeUndefined();
      expect(events.every((e) => !e.context?.utm_term)).toBe(true);
    } finally {
      await client.close();
    }
  }
});

it.each(['reset', 'timeout', 'switch'])(
  'property: %s cannot replace the departing visit’s first campaign with the new session’s source',
  async (reason) => {
    for (const first of ['first', undefined]) {
      const { win, events, now, options } = browser();
      const location = new URL('https://shop.example/home');
      if (first) location.search = '?utm_source=' + first;
      Object.assign(win, { location });
      const client = createBrowserTelemetry({
        ...options,
        sessionTimeoutMs: 1000,
        initialUserId: reason === 'switch' ? 'previous' : undefined,
      });
      try {
        location.search = '?utm_source=second&utm_term=brand';
        client.track('before');
        if (reason === 'timeout') now.mockReturnValue(1001);
        else if (reason === 'switch') client.identify('next');
        else client.reset();
        client.track('after');
        expect(events.map((e) => e.name)).toEqual([
          'page_viewed',
          'before',
          'page_leave',
          'page_segment',
          'after',
        ]);
        for (const event of events.slice(0, 3)) {
          expect(event.context?.utm_source).toBe(first);
          expect(event.context?.utm_term).toBeUndefined();
          expect(event.context?.session_id).toBe(events[0]?.context?.session_id);
        }
        for (const event of events.slice(3)) {
          expect(event.context).toMatchObject({ utm_source: 'second', utm_term: 'brand' });
          expect(event.context?.session_id).not.toBe(events[0]?.context?.session_id);
        }
      } finally {
        await client.close();
      }
    }
  },
);

it.each([true, false])(
  'synchronous detail checks cannot make dwell exceed the page interval (authorized %s)',
  async (authorized) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { now, options, events, win } = browser();
    const origin = Date.now();
    const client = createBrowserTelemetry({
      ...options,
      browserDetails: () => {
        if (Date.now() === origin) {
          vi.setSystemTime(origin + 20);
          now.mockReturnValue(20);
        }
        return authorized;
      },
    });
    try {
      vi.setSystemTime(origin + 50);
      now.mockReturnValue(50);
      win.dispatchEvent(new Event('pagehide'));
      expect(events[0]?.name).toBe('page_viewed');
      const leave = events.find((e) => e.name === 'page_leave')!;
      expect(leave.properties.duration_ms).toBe(50);
      expect(
        Date.parse(leave.occurred_at) - Date.parse(events[0]!.occurred_at),
      ).toBeGreaterThanOrEqual(49);
    } finally {
      await client.close();
    }
  },
);

it.each([999, 1000, 1001, 3200])(
  'property: after %i ms idle, resumed reading belongs to the active session even before the first action',
  async (idle) => {
    const { win, doc, events, now, options } = browser();
    const client = createBrowserTelemetry({
      ...options,
      manualPages: true,
      sessionTimeoutMs: 1000,
    });
    try {
      client.viewPage({ pageKey: 'shop', route: '/shop' });
      now.mockReturnValue(75);
      client.track('reading');
      doc.visibilityState = 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
      now.mockReturnValue(75 + idle);
      doc.visibilityState = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
      now.mockReturnValue(325 + idle);
      win.dispatchEvent(new Event('pagehide'));
      expect(
        events.filter((e) => e.name === 'page_leave').map((e) => e.properties.duration_ms),
      ).toEqual(idle > 1000 ? [75, 250] : [325]);
      expect(new Set(events.map((e) => e.context?.session_id)).size).toBe(idle > 1000 ? 2 : 1);
    } finally {
      await client.close();
    }
  },
);

it.each(['intact', 'cleared', 'memory', 'early-action'])(
  'property: automatic pages resume from BFCache without adding PV for %s storage',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { win, doc, events, now, options } = browser();
    const keys = new Map<string, string>();
    const sessionStorage = {
      getItem: (key: string) => {
        vi.setSystemTime(Date.now() + 5);
        return keys.get(key) ?? null;
      },
      setItem: (key: string, value: string) => keys.set(key, value),
      removeItem: (key: string) => keys.delete(key),
    };
    Object.assign(win, { location: new URL('https://app.example/home'), sessionStorage });
    Object.assign(doc, { documentElement: {}, querySelectorAll: () => [] });
    const client = createBrowserTelemetry({
      ...options,
      checkpointOnHide: true,
      persistence: mode === 'memory' ? 'memory' : 'localStorage',
    });
    try {
      let elapsed = 0,
        duration = 0;
      for (const ms of samples(401, 4, arb.int(5, 500))) {
        now.mockReturnValue((elapsed += ms));
        duration += ms;
        win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
        expect(events.at(-1)).toMatchObject({
          name: 'page_checkpoint',
          properties: { duration_ms: duration },
        });
        const early = mode === 'early-action';
        const lost = mode === 'cleared' || early;
        if (lost) {
          keys.clear();
          duration = 0;
        }
        if (early) client.track('before_resume');
        now.mockReturnValue((elapsed += 1000));
        win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        client.track('checkout');
        const anchor = lost ? events.at(early ? -3 : -2) : events[0];
        expect(anchor?.name).toBe(lost ? 'page_segment' : 'page_viewed');
        if (lost) {
          const previous = events.at(early ? -4 : -3);
          expect(anchor?.properties).toEqual({ segment_reason: 'resume' });
          expect(anchor?.context?.tab_id).not.toBe(previous?.context?.tab_id);
          expect(anchor?.context?.page_view_id).not.toBe(previous?.context?.page_view_id);
          if (early) {
            const pending = events.at(-2);
            expect(pending).toMatchObject({
              name: 'before_resume',
              context: {
                page_view_id: anchor?.context?.page_view_id,
                tab_id: anchor?.context?.tab_id,
                tab_seq: 2,
              },
            });
            expect(Date.parse(pending!.occurred_at)).toBeGreaterThanOrEqual(
              Date.parse(anchor!.occurred_at),
            );
          }
        }
        expect(events.at(-1)?.context).toMatchObject({
          tab_id: anchor?.context?.tab_id,
          page_view_id: anchor?.context?.page_view_id,
          tab_seq: early ? 3 : lost ? 2 : events.length,
        });
      }
      now.mockReturnValue(elapsed + 50);
      win.dispatchEvent(new Event('pagehide'));
      expect(events.at(-1)).toMatchObject({
        name: 'page_leave',
        properties: { duration_ms: duration + 50 },
      });
      expect(events.filter((e) => e.name === 'page_viewed')).toHaveLength(1);
    } finally {
      await client.close();
    }
  },
);

it.each([false, true])(
  'property: the first journeyFetch before pageshow carries the request event view after losing the handoff=%s',
  async (lost) => {
    const { win, doc, events, options } = browser();
    const entries = new Map<string, string>();
    let seen: Headers | undefined;
    Object.assign(win, {
      location: new URL('https://app.example/home'),
      sessionStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => entries.set(key, value),
        removeItem: (key: string) => entries.delete(key),
      },
      fetch: async (_url: URL, { headers }: RequestInit) => {
        seen = new Headers(headers);
        return new Response(null, { status: 204 });
      },
    });
    Object.assign(doc, { documentElement: {}, querySelectorAll: () => [] });
    const client = createBrowserTelemetry({
      ...options,
      persistence: 'localStorage',
      transport: async () => new Response(null, { status: 400 }),
      eventFilter(event) {
        events.push(event);
        return event.name === 'request_started';
      },
    });
    try {
      win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      if (lost) entries.clear();
      await client.journeyFetch('/catalog');
      const request = events.find((event) => event.name === 'request_started');
      expect(request?.context?.page_view_id).toBeTruthy();
      expect(seen?.get('x-telemetry-page')).toBe(request?.context?.page_view_id);
      expect(seen?.get('x-telemetry-session')).toBe(request?.context?.session_id);
      expect(seen?.get('x-telemetry-request')).toBe(request?.context?.request_id);
      expect(request?.context?.page_view_id === events[0]?.context?.page_view_id).toBe(!lost);
    } finally {
      await client.close({ timeoutMs: 0 });
    }
  },
);
