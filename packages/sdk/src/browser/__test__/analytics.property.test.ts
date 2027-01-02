import { afterEach, expect, it, vi } from 'vitest';
import { samples, arb } from '../../../../../tests/support/property.js';
import { decodeWireBody } from '../../../../../tests/support/wire.js';
import { createBrowserTelemetry, type CaptureEvent } from '../../browser.js';
import { installWebVitalsPlugin } from '../plugins.js';
import { createPageAnalytics, type JourneyOptions } from '../analytics.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function storage() {
  const entries = new Map<string, string>();
  return {
    snapshot: () => Array.from(entries.values()).join(' '),
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  };
}

function track(
  browserDetails?: () => boolean,
  dsn = 'https://pub_journey@collector.example/test/web',
  exposures?: JourneyOptions['exposures'],
  reloading?: () => boolean,
) {
  const location = new URL(
    'https://app.example/welcome?utm_source=newsletter&utm_medium=secret123456789',
  );
  const localStorage = storage();
  const sessionStorage = storage();
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location, sessionStorage, localStorage }),
  );
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('location', location);
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      referrer: '',
      cookie: 'device=' + 'a'.repeat(64),
    }),
  );
  const events = new Map<
    string,
    { name: string; context: Record<string, string>; properties: Record<string, string> }
  >();
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    for (const event of JSON.parse(decodeWireBody(init)).events) {
      if (events.has(event.id)) expect(events.get(event.id)).toEqual(event);
      events.set(event.id, event);
    }
    return new Response(null, { status: 400 });
  });
  let allowed = true;
  const analytics = createPageAnalytics({
    dsn,
    browserDetails,
    reloading,
    allowed: () => allowed,
    deviceCookie: 'device',
    events: {
      checkout: {},
      stage: { method: { type: 'string' }, step: { type: 'number' } },
    },
    errorCodes: [],
    monitor: () => ({ start: vi.fn(), clear: vi.fn(), suspend: vi.fn() }),
    journey: {
      scope: 'shop',
      exposures,
      pagePath: (page) => page.page_path,
      destination: (url) => url.pathname,
    },
    resolvePage: (locale, path) =>
      path === '/unmapped' ? null : { page_type: 'welcome', page_path: path, locale },
    dimensions: [],
    content: (page) => ({ pageTitle: page.page_type }),
    replayAllowed: () => false,
  });
  async function queued() {
    await vi.waitFor(() => expect(localStorage.snapshot()).toContain('page_viewed'));
  }
  return {
    analytics,
    events,
    queued,
    snapshot: localStorage.snapshot,
    grant: () => {
      allowed = true;
    },
    revoke: () => {
      allowed = false;
    },
  };
}

it('property: repeated page renders and same-page logins preserve one view and the first source, then logout isolates the next visitor', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  for (const repeats of samples(5180, 8, arb.int(1, 9))) {
    const { analytics, events } = track();
    try {
      for (let i = 0; i < repeats; i++) analytics.visit('en', '/welcome');
      await vi.dynamicImportSettled();
      location.search = '?utm_source=another';
      for (let i = 0; i < repeats; i++) analytics.visit('en', '/welcome', 'buyer');
      analytics.record('checkout', {});
      document.cookie = 'device=' + 'b'.repeat(64);
      for (let i = 0; i < repeats; i++) analytics.visit('en', '/welcome');
      analytics.visit('en', '/next');
      await vi.dynamicImportSettled();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(5));
      const result = Array.from(events.values());
      expect(result.map((e) => e.name)).toEqual([
        'page_viewed',
        'page_segment',
        'checkout',
        'page_segment',
        'page_viewed',
      ]);
      const [guest, login, order, logout, next] = result;
      expect(login.properties).toMatchObject({
        segment_reason: 'login',
        source_page_view_id: guest.context.page_view_id,
      });
      expect(order.context).toMatchObject({
        user_id: 'buyer',
        device_id: 'a'.repeat(64),
        session_id: guest.context.session_id,
        utm_source: 'newsletter',
      });
      expect(logout.properties).toEqual({ segment_reason: 'logout' });
      expect(next.context).toMatchObject({ device_id: 'b'.repeat(64), utm_source: 'another' });
      expect(next.context.user_id).toBeUndefined();
      expect(next.context.session_id).not.toBe(guest.context.session_id);
      expect(JSON.stringify(result)).not.toContain('secret123456789');
    } finally {
      analytics.stop();
    }
  }
});

function browser() {
  const userAgent = 'Mozilla/5.0 (Linux; Android 14.1) Chrome/134.0.0.0 Mobile Safari/537.36';
  vi.stubGlobal('navigator', {
    userAgent,
    maxTouchPoints: 5,
    language: 'en-US',
    hardwareConcurrency: 8,
    deviceMemory: 4,
    connection: { effectiveType: '4g', type: 'wifi' },
  });
  Object.assign(window, {
    screen: { width: 430, height: 932 },
    devicePixelRatio: 3,
    innerWidth: 430,
    innerHeight: 780,
  });
  return userAgent;
}

it('property: different cookies and viewport sizes can share an estimate, but identities never follow the fingerprint', async () => {
  const hashes = new Set<string>();
  for (const width of samples(920, 4, arb.int(250, 900))) {
    const { analytics, events, queued } = track(() => true);
    const userAgent = browser();
    const device = width.toString(16).padStart(64, '0');
    document.cookie = 'device=' + device;
    Object.assign(window, { innerWidth: width });
    vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      analytics.visit('zh', '/welcome');
      analytics.record('checkout', {});
      analytics.visit('zh', '/account', 'buyer');
      await queued();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(3));
      const [guest, click, login] = Array.from(events.values());
      expect(guest.context).toMatchObject({
        device_id: device,
        browser: 'Chrome 134',
        browser_version: '134.0.0.0',
        os_version: '14.1',
        screen: '430x932',
        pixel_ratio: 3,
        viewport: width + 'x780',
        browser_language: 'en-US',
        locale: 'zh',
        time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        network_type: 'wifi',
        effective_connection: '4g',
        cpu_cores: 8,
        device_memory_gb: 4,
        user_agent: userAgent,
        browser_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(guest.context.user_id).toBeUndefined();
      hashes.add(guest.context.browser_fingerprint!);
      expect(click.context.user_agent).toBeUndefined();
      expect(click.context.browser_fingerprint).toBeUndefined();
      expect(login.context.user_id).toBe('buyer');
      expect(login.context.browser_fingerprint).toBeUndefined();
    } finally {
      analytics.stop();
    }
  }
  expect(hashes.size).toBe(1);
});

it.each(['pagehide', 'visibilitychange'])(
  'a hanging version hint cannot discard a completed fingerprint or block %s',
  async (signal) => {
    const { analytics, events } = track(() => true);
    browser();
    Object.assign(navigator, {
      userAgentData: { getHighEntropyValues: () => new Promise(() => {}) },
    });
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const digest = vi
      .spyOn(crypto.subtle, 'digest')
      .mockResolvedValue(new Uint8Array(32).fill(17).buffer);
    try {
      analytics.visit('zh', '/welcome');
      await vi.dynamicImportSettled();
      expect(digest).toHaveBeenCalled();
      if (signal === 'visibilitychange') Object.assign(document, { visibilityState: 'hidden' });
      (signal === 'pagehide' ? window : document).dispatchEvent(new Event(signal));
      await vi.waitFor(() => expect(events.size).toBe(1));
      expect([...events.values()][0]?.context).toMatchObject({
        browser_fingerprint: '11'.repeat(32),
        browser_version: '134.0.0.0',
      });
    } finally {
      analytics.stop();
    }
  },
);

it.each(['pagehide', 'deadline'])(
  'a stuck digest cannot hide an available full version or reorder a login on %s',
  async (trigger) => {
    const { analytics, events, queued } = track(() => true);
    browser();
    Object.assign(navigator, {
      userAgentData: {
        getHighEntropyValues: async () => ({
          fullVersionList: [{ brand: 'Google Chrome', version: '134.0.9987.13' }],
        }),
      },
    });
    vi.spyOn(crypto.subtle, 'digest').mockReturnValue(new Promise(() => {}));
    vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      analytics.visit('zh', '/welcome');
      analytics.visit('zh', '/welcome', 'buyer');
      await vi.dynamicImportSettled();
      if (trigger === 'deadline') await queued();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(2));
      const [guest, login] = [...events.values()];
      expect(guest.context.browser_version).toBe('134.0.9987.13');
      expect(guest.context.browser_fingerprint).toBeUndefined();
      expect(guest.context.user_id).toBeUndefined();
      expect(login.context.user_id).toBe('buyer');
    } finally {
      analytics.stop();
    }
  },
);

it('stopping during version lookup preserves page identity and order', async () => {
  const { analytics, events } = track(() => true);
  browser();
  Object.assign(navigator, {
    userAgentData: { getHighEntropyValues: () => new Promise(() => {}) },
  });
  vi.spyOn(performance, 'now').mockReturnValue(0);
  analytics.visit('en', '/welcome');
  analytics.record('checkout', {});
  await vi.dynamicImportSettled();
  analytics.stop();
  await vi.waitFor(() => expect(events.size).toBe(2));
  const [view, order] = [...events.values()];
  expect(view.context.tab_id).toEqual(expect.any(String));
  expect(order.context).toMatchObject({ tab_id: view.context.tab_id, tab_seq: 2 });
});

it('property: the same environment cannot be correlated by fingerprint across origins, projects or environments', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const hashes = new Set<string>();
  for (const [origin, key, environment] of [
    ['app.example', 'pub_one', 'test'],
    ['app2.example', 'pub_one', 'test'],
    ['app.example', 'pub_two', 'test'],
    ['app.example', 'pub_one', 'prod'],
  ]) {
    const { analytics, events, queued } = track(
      () => true,
      'https://' + key + '@collector.example/' + environment + '/web',
    );
    browser();
    location.host = origin;
    try {
      analytics.visit('zh', '/welcome');
      await queued();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() =>
        expect([...events.values()].map((e) => e.name)).toEqual(['page_viewed']),
      );
      const [view] = events.values();
      expect(view.context.browser_fingerprint).toMatch(/^[a-f0-9]{64}$/);
      hashes.add(view.context.browser_fingerprint!);
    } finally {
      analytics.stop();
    }
  }
  expect(hashes.size).toBe(4);
});

it.each(['denied', 'withdrawn', 'automation', 'restricted', 'sensitive'])(
  'browser evidence is optional on %s pages',
  async (mode) => {
    let enabled = mode !== 'denied';
    const { analytics, events } = track(() => enabled);
    browser();
    vi.spyOn(performance, 'now').mockReturnValue(0);
    if (mode === 'withdrawn')
      Object.assign(navigator, {
        userAgentData: { getHighEntropyValues: () => new Promise(() => {}) },
      });
    if (mode === 'automation') Object.assign(navigator, { webdriver: true });
    if (mode === 'restricted') {
      Object.defineProperty(window, 'screen', {
        get() {
          throw new Error('restricted');
        },
      });
      Object.assign(navigator, { deviceMemory: -1, hardwareConcurrency: 0 });
    }
    if (mode === 'sensitive') Object.assign(navigator, { userAgent: 'Browser test@example.com' });
    try {
      analytics.visit('zh', '/welcome');
      await vi.dynamicImportSettled();
      if (mode === 'withdrawn') enabled = false;
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(1));
      const { context } = Array.from(events.values())[0]!;
      expect(context.device_id).toBe('a'.repeat(64));
      expect(context.browser_fingerprint).toBeUndefined();
      if (mode === 'automation') expect(context.device_type).toBe('bot');
      if (mode === 'restricted')
        for (const field of ['screen', 'cpu_cores', 'device_memory_gb'])
          expect(context[field]).toBeUndefined();
      if (mode === 'denied' || mode === 'withdrawn' || mode === 'sensitive')
        expect(context.user_agent).toBeUndefined();
    } finally {
      analytics.stop();
    }
  },
);

it('property: automatic and configured views share the same anonymous estimate without sharing an identity', async () => {
  for (const width of samples(2633, 3, arb.int(320, 860))) {
    const { analytics, queued, events } = track(() => true);
    browser();
    Object.assign(window, { innerWidth: width, history: { pushState() {}, replaceState() {} } });
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const captured: CaptureEvent[] = [];
    let enabled = true;
    const other = createBrowserTelemetry({
      endpoint: 'https://collector.example',
      projectKey: 'pub_journey',
      service: 'web',
      environment: 'test',
      browserDetails: () => enabled,
      persistence: 'memory',
      autoJourney: false,
      eventFilter(event) {
        captured.push(event);
        return false;
      },
    });
    try {
      analytics.visit('en', '/welcome');
      await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0));
      expect(captured[0]).toMatchObject({
        name: 'page_view',
        context: {
          browser_version: '134.0.0.0',
          screen: '430x932',
          browser_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      await queued();
      other.identify('member');
      other.track('checkout');
      enabled = false;
      location.pathname = '/next';
      window.dispatchEvent(new Event('popstate'));
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(1));
      const guest = [...events.values()][0]!.context;
      expect(captured[0]?.context?.browser_fingerprint).toEqual(guest.browser_fingerprint);
      expect(captured[0]?.context?.device_id).not.toEqual(guest.device_id);
      expect(captured.slice(1).every((e) => !e.context?.user_agent)).toBe(true);
      expect(captured.filter((e) => e.name === 'page_view')).toHaveLength(2);
      expect(captured.find((e) => e.name === 'page_segment')?.properties).toMatchObject({
        segment_reason: 'login',
        source_page_view_id: captured[0]?.context?.page_view_id,
      });
    } finally {
      await other.close();
      analytics.stop();
    }
  }
});

it.each([-1, 0, 1])(
  'property: same-page login at 30 minutes plus %i ms only links a source from the same session',
  async (offset) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { analytics, events } = track();
    try {
      analytics.visit('en', '/welcome');
      await vi.dynamicImportSettled();
      location.search = '?utm_source=second';
      clock.mockReturnValue(Date.now() + 1800000 + offset);
      analytics.visit('en', '/welcome', 'buyer', 'login');
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBe(3));
      const [guest, segment, login] = [...events.values()];
      expect([guest.name, segment.name, login.name]).toEqual([
        'page_viewed',
        'page_segment',
        'account_login',
      ]);
      expect(segment.context.session_id === guest.context.session_id).toBe(offset <= 0);
      expect(segment.properties).toEqual(
        offset <= 0
          ? { segment_reason: 'login', source_page_view_id: guest.context.page_view_id }
          : { segment_reason: 'switch' },
      );
      expect(login.context).toMatchObject({
        user_id: 'buyer',
        session_id: segment.context.session_id,
        page_view_id: segment.context.page_view_id,
        utm_source: offset <= 0 ? 'newsletter' : 'second',
      });
    } finally {
      analytics.stop();
    }
  },
);

it.each(['visibility', 'restoring', 'freeze', 'bfcache'])(
  'property: after an idle %s pause, the old visible time is settled before a fresh segment and action',
  async (mode) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const time = vi.spyOn(performance, 'now').mockReturnValue(0);
    const { analytics, events } = track();
    function visibility(visibilityState: string) {
      Object.assign(document, { visibilityState });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    try {
      analytics.visit('en', '/welcome', 'buyer');
      await vi.dynamicImportSettled();
      time.mockReturnValue(110);
      clock.mockReturnValue(Date.now() + 110);
      if (mode === 'restoring') analytics.pause('restoring');
      else if (mode === 'freeze') document.dispatchEvent(new Event('freeze'));
      else if (mode === 'bfcache')
        window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      else visibility('hidden');
      location.search = '?utm_source=second';
      time.mockReturnValue(1800111);
      clock.mockReturnValue(Date.now() + 1800001);
      if (mode === 'restoring') analytics.visit('en', '/welcome', 'buyer');
      else if (mode === 'freeze') document.dispatchEvent(new Event('resume'));
      else if (mode === 'bfcache')
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      else visibility('visible');
      time.mockReturnValue(1800211);
      clock.mockReturnValue(Date.now() + 100);
      analytics.record('checkout', {});
      time.mockReturnValue(1800241);
      clock.mockReturnValue(Date.now() + 30);
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() =>
        expect([...events.values()].some((event) => event.name === 'checkout')).toBe(true),
      );
      const rows = [...events.values()];
      expect(rows.map((event) => event.name)).toEqual([
        'page_viewed',
        'page_checkpoint',
        'page_leave',
        'page_segment',
        'checkout',
        'page_leave',
      ]);
      const [original, checkpoint, closed, segment, , last] = rows;
      expect(checkpoint.properties.duration_ms).toBe(110);
      expect(closed.properties).toMatchObject({
        duration_ms: 110,
        leave_reason: 'session_rotate',
      });
      expect(closed.context.page_view_id).toBe(original.context.page_view_id);
      expect(segment.properties).toEqual({ segment_reason: 'session_rotate' });
      expect(last.properties.duration_ms).toBe(130);
      expect(segment.context.session_id).not.toBe(original.context.session_id);
      expect(segment.context.page_view_id).not.toBe(original.context.page_view_id);
      for (const [index, event] of rows.entries()) {
        const initial = index < 3;
        const context = initial ? original.context : segment.context;
        expect(event.context).toMatchObject({
          user_id: 'buyer',
          session_id: context.session_id,
          page_view_id: context.page_view_id,
          utm_source: initial ? 'newsletter' : 'second',
          tab_seq: index + 1,
        });
      }
    } finally {
      analytics.stop();
    }
  },
);

it('property: restoring the same view does not repeat exposures or merge different buttons with the same label', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.stubGlobal('HTMLButtonElement', class {});
  const button = () => ({
    tagName: 'BUTTON',
    getAttribute: () => null,
    closest: () => null,
    matches: () => true,
  });
  const buttons = [button(), button()];
  const { analytics, events } = track(undefined, undefined, [
    {
      selector: 'button',
      attributes: [],
      describe: () => ({ name: 'element_expose' }),
    },
  ]);
  Object.assign(document, { querySelectorAll: () => buttons });
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private notify: (items: unknown[]) => void) {}
      observe(target: Element) {
        this.notify([{ target, isIntersecting: true, intersectionRatio: 1 }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  try {
    analytics.visit('en', '/welcome');
    await vi.dynamicImportSettled();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    analytics.observe();
    vi.advanceTimersByTime(300);
    for (let i = 0; i < 2; i++) {
      analytics.pause('restoring');
      if (i === 1) buttons.push(button());
      analytics.visit('en', '/welcome');
      vi.advanceTimersByTime(300);
    }
    analytics.visit('en', '/next');
    vi.advanceTimersByTime(300);
    vi.useRealTimers();
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() =>
      expect([...events.values()].filter((event) => event.name === 'page_viewed')).toHaveLength(2),
    );
    const rows = [...events.values()];
    const views = rows.filter((event) => event.name === 'page_viewed');
    for (const view of views)
      expect(
        rows.filter(
          (event) =>
            event.name === 'element_expose' &&
            event.context.page_view_id === view.context.page_view_id,
        ),
      ).toHaveLength(3);
  } finally {
    vi.useRealTimers();
    analytics.stop();
  }
});

it('property: page signals have one id, one leave reason, and one vital per document', async () => {
  const time = vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
    Object.assign(new PerformanceMark('load'), {
      type: 'navigate',
      responseStart: 145,
      requestStart: 20,
    }),
  ]);
  for (const ms of samples(346, 4, arb.int(2, 1200))) {
    const { analytics, events, queued } = track();
    try {
      time.mockReturnValue(0);
      analytics.visit('en', '/welcome');
      analytics.observe();
      await queued();
      time.mockReturnValue(ms);
      analytics.visit('en', '/next');
      await vi.dynamicImportSettled();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBeGreaterThanOrEqual(4));
      const rows = Array.from(events.values());
      expect(rows.map((e) => e.name)).toEqual([
        'page_viewed',
        'web_vital',
        'page_leave',
        'page_viewed',
      ]);
      expect(rows[1].properties).toMatchObject({ metric: 'TTFB', value: 125 });
      expect(rows[2].properties).toMatchObject({ leave_reason: 'route_change', duration_ms: ms });
      expect(rows[2].properties).not.toHaveProperty('reason');
      for (const row of rows) {
        expect(row.properties).not.toHaveProperty('page_view_id');
        expect(row.context.page_view_id).toEqual(expect.any(String));
      }
      expect(new Set(rows.slice(0, 3).map((e) => e.context.page_view_id)).size).toBe(1);
      expect(rows[3].context.page_view_id).not.toBe(rows[0].context.page_view_id);
    } finally {
      analytics.stop();
    }
  }
});

it('property: once-per-visit events ignore key order, survive identity changes and reset on navigation', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const { analytics, events, queued } = track();
  try {
    analytics.visit('en', '/welcome');
    await queued();
    for (const count of samples(81, 5, arb.int(1, 8))) {
      for (let i = 0; i < count; i++) analytics.recordOnce('stage', { method: 'email', step: 1 });
      analytics.visit('en', '/welcome', 'buyer');
      analytics.recordOnce('stage', { step: 1, method: 'email' });
    }
    analytics.recordOnce('stage', { method: 'email', step: 2 });
    analytics.visit('en', '/again', 'buyer');
    analytics.recordOnce('stage', { method: 'email', step: 1 });
    await vi.dynamicImportSettled();
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(events.size).toBe(6));
    const stages = Array.from(events.values()).filter((e) => e.name === 'stage');
    expect(stages.map((e) => e.properties.step)).toEqual([1, 2, 1]);
    expect(stages.map((e) => e.context.route)).toEqual(['/welcome', '/welcome', '/again']);
  } finally {
    analytics.stop();
  }
});

it.each([true, false])(
  'property: an explicit login on an untracked page is never lost or attached to the previous visit with reload=%s',
  async (reload) => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    for (const buyer of samples(744, 3, arb.string('abcdef', 2, 10))) {
      let reloading = false;
      const { analytics, events } = track(undefined, undefined, undefined, () => reloading);
      try {
        analytics.visit('en', '/welcome');
        await vi.dynamicImportSettled();
        reloading = reload;
        analytics.visit('en', '/unmapped', buyer, 'login');
        analytics.record('checkout', {});
        await vi.dynamicImportSettled();
        window.dispatchEvent(new Event('pagehide'));
        await vi.waitFor(() => expect(events.size).toBeGreaterThan(0));
        const rows = [...events.values()];
        expect(rows.map((e) => e.name)).toEqual(['page_viewed', 'account_login']);
        expect(rows[1].context).toMatchObject({ user_id: buyer, device_id: 'a'.repeat(64) });
        expect(rows[1].context).not.toHaveProperty('page_view_id');
      } finally {
        analytics.stop();
      }
    }
  },
);

it.each(
  ['standard', 'application'].flatMap((mode) =>
    [false, true].map((pending) => ({ mode, pending })),
  ),
)(
  'property: a direct pagehide records the final LCP on the departing $mode view before the leave, observer pending=$pending',
  async ({ mode, pending }) => {
    const time = vi.spyOn(performance, 'now');
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([new PerformanceMark('load')]);
    for (const ms of [0, ...samples(335, 3, arb.int(201, 999))]) {
      time.mockReturnValue(0);
      vi.stubGlobal(
        'PerformanceObserver',
        class {
          private entries: { startTime: number }[] = [];
          constructor(private cb: (list: { getEntries: () => unknown[] }) => void) {}
          observe({ type }: { type: string }) {
            if (type !== 'largest-contentful-paint') return;
            this.entries.push({ startTime: ms });
            if (!pending) this.cb({ getEntries: () => this.takeRecords() });
          }
          takeRecords() {
            return this.entries.splice(0);
          }
          disconnect() {}
        },
      );
      const { analytics, events } = track();
      const captured: CaptureEvent[] = [];
      Object.assign(window, { history: { pushState() {}, replaceState() {} } });
      const client =
        mode === 'standard'
          ? createBrowserTelemetry({
              dsn: 'https://pub_test@collector.example/test/web',
              persistence: 'memory',
              eventFilter(event) {
                captured.push(event);
                return false;
              },
            })
          : undefined;
      const dispose = client ? installWebVitalsPlugin(client, { metrics: ['LCP'] }) : undefined;
      try {
        if (!client) {
          analytics.visit('en', '/welcome');
          analytics.observe();
          await vi.dynamicImportSettled();
        }
        time.mockReturnValue(ms);
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pagehide'));
        if (!client) await vi.waitFor(() => expect(events.size).toBeGreaterThan(0));
        const rows = client ? captured : [...events.values()];
        const leave = !!client || ms > 0;
        expect(rows.map((e) => e.name)).toEqual([
          client ? 'page_view' : 'page_viewed',
          'web_vital',
          ...(leave ? ['page_leave'] : []),
        ]);
        expect(rows[1].properties).toMatchObject({ metric: 'LCP', value: ms });
        if (leave)
          expect(rows[2].properties).toMatchObject({ duration_ms: ms, leave_reason: 'pagehide' });
        expect(rows.map((e) => e.context?.page_view_id)).toEqual(
          Array(rows.length).fill(rows[0].context?.page_view_id),
        );
      } finally {
        dispose?.();
        analytics.stop();
        await client?.close();
      }
    }
  },
);

it.each([true, false])(
  'property: detached account events keep the original user and automation marker (webdriver %s) without inventing a visit',
  async (webdriver) => {
    vi.stubGlobal('navigator', {
      webdriver,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/137.0.0.0',
    });
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const { analytics, events } = track();
    try {
      analytics.visit('en', '/welcome');
      analytics.visit('en', '/unmapped', 'buyer', 'login');
      analytics.visit('en', '/unmapped', 'buyer');
      analytics.pause('restoring');
      Object.assign(document, { cookie: 'device=' + 'b'.repeat(64) });
      analytics.visit('en', '/welcome', undefined, 'logout');
      analytics.visit('en', '/welcome', undefined, 'logout');
      await vi.dynamicImportSettled();
      window.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(events.size).toBeGreaterThan(0));
      const rows = [...events.values()];
      expect(rows.map((e) => e.name)).toEqual([
        'page_viewed',
        'account_login',
        'account_logout',
        'page_viewed',
      ]);
      for (const event of rows.slice(1, 3)) {
        expect(event.context).toMatchObject({
          user_id: 'buyer',
          device_id: 'a'.repeat(64),
          device_type: webdriver ? 'bot' : 'desktop',
        });
        expect(event.context).not.toHaveProperty('page_view_id');
        expect(event.context).not.toHaveProperty('user_agent');
      }
      expect(rows[3].context.device_id).toBe('b'.repeat(64));
      expect(rows[3].context).not.toHaveProperty('user_id');
    } finally {
      analytics.stop();
    }
  },
);

it.each(['immediate-stop', 'storage-disabled', 'reload'] as const)(
  'property: redirect login is queued on the originating document before %s and never regenerated on restore',
  async (mode) => {
    const { analytics, events } = track();
    vi.stubGlobal('navigator', { webdriver: true });
    if (mode === 'storage-disabled') vi.stubGlobal('sessionStorage', undefined);
    analytics.loginOnRedirect('7');
    if (mode === 'immediate-stop') analytics.stop();
    else window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(events.size).toBeGreaterThan(0));
    expect([...events.values()]).toMatchObject([
      { name: 'account_login', context: { user_id: '7', device_type: 'bot' } },
    ]);
    expect([...events.values()][0].context).not.toHaveProperty('page_view_id');
    analytics.stop();
    analytics.visit('en', '/welcome', '7');
    await vi.dynamicImportSettled();
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() =>
      expect([...events.values()].some((row) => row.name === 'page_viewed')).toBe(true),
    );
    expect([...events.values()].filter((row) => row.name === 'account_login')).toHaveLength(1);
    analytics.stop();
  },
);

it.each([false, true])(
  'property: revoking analytics before stop clears unconfirmed offline views (details %s)',
  async (details) => {
    const { analytics, queued, revoke, snapshot } = track(() => details);
    vi.stubGlobal('navigator', { onLine: false });
    analytics.visit('en', '/welcome');
    await queued();
    revoke();
    analytics.stop();
    expect(snapshot()).not.toContain('page_viewed');
  },
);

it.each(['stop', 'visit'])(
  'property: withdrawal via %s after offline unmount prevents a later account resending the old visit',
  async (action) => {
    const { analytics, queued, revoke, grant, events, snapshot } = track();
    vi.stubGlobal('navigator', { onLine: false });
    analytics.visit('en', '/welcome', 'original');
    await queued();
    analytics.stop();
    expect(snapshot()).toContain('original');
    revoke();
    if (action === 'visit') analytics.visit('en', '/blocked');
    else analytics.stop();
    expect(snapshot()).not.toContain('original');
    vi.stubGlobal('navigator', { onLine: true });
    grant();
    analytics.visit('en', '/next', 'replacement');
    await queued();
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() =>
      expect([...events.values()].some((e) => e.context.user_id === 'replacement')).toBe(true),
    );
    expect([...events.values()].some((e) => e.context.user_id === 'original')).toBe(false);
    analytics.stop();
  },
);
