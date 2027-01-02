import { afterEach, expect, it, vi } from 'vitest';
import { samples, arb, forAllAsync } from '../../../../tests/support/property.js';
import { createBrowserTelemetry, telemetry, type CaptureEvent } from '../browser.js';
import { captureHandledResult, initNextTelemetry } from '../next/client.js';

const dsn = 'https://pub_identity@collector.example/production/web';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('property: the first automatic page view respects the last identity decision before initialization', async () => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { pathname: '/start' } }));
  for (const last of ['identify', 'reset', 'clear'] as const) {
    for (const previous of [
      ['previous'],
      ...samples(7032, 4, arb.array(arb.string('abcdef0123', 1, 10), 1, 7)),
    ]) {
      const captured: CaptureEvent[] = [];
      for (const user of previous) telemetry.identify(user);
      if (last === 'reset') telemetry.reset();
      else telemetry.identify(last === 'clear' ? null : 'current');
      const client = initNextTelemetry({
        dsn,
        persistence: 'memory',
        eventFilter(event) {
          captured.push(event);
          return false;
        },
      });
      try {
        expect(initNextTelemetry({ dsn })).toBe(client);
        client.track('next');
        expect(captured.map((e) => e.name)).toEqual(['page_viewed', 'next']);
        const id = last === 'identify' ? 'current' : undefined;
        expect(captured.map((e) => e.context?.user_id)).toEqual([id, id]);
      } finally {
        await telemetry.close();
      }
    }
  }
});

it.each(['error', 'unhandledrejection', 'handled_result'] as const)(
  'property: %s refreshes idle sessions and extends active sessions even without automatic context',
  async (mechanism) => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const now = vi.spyOn(performance, 'now');
    await forAllAsync(
      arb.int(2, 60000),
      async (timeout) => {
        for (const delta of [timeout + 1, timeout, timeout - 1]) {
          now.mockReturnValue(0);
          const sessions: (string | undefined)[] = [];
          const client = createBrowserTelemetry({
            dsn,
            sessionTimeoutMs: timeout,
            autoContext: false,
            persistence: 'memory',
            eventFilter(event) {
              sessions.push(event.context?.session_id);
              return false;
            },
          });
          try {
            client.track('start');
            now.mockReturnValue(delta);
            const error = new Error('failed');
            if (mechanism === 'handled_result') captureHandledResult(client, error);
            else
              target.dispatchEvent(Object.assign(new Event(mechanism), { error, reason: error }));
            now.mockReturnValue(delta + timeout);
            client.track('end');
            expect(sessions).toHaveLength(3);
            expect(sessions[1]).toBeTruthy();
            expect(sessions[0] === sessions[1]).toBe(delta <= timeout);
            expect(sessions[2]).toBe(sessions[1]);
          } finally {
            await client.close();
          }
        }
      },
      { seed: 1201, runs: 8 },
    );
  },
);

it.each([
  'HeadlessChrome/120',
  'Bingbot',
  'Mozilla/5.0 (compatible; GPTBot/1.0)',
  'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)',
  'ClaudeBot/1.0',
  'PerplexityBot/1.0',
  'Baiduspider/2.0',
  'Googlebot-Image/1.0',
  'YandexBot/3.0',
  'Bytespider',
  'DuckDuckBot/1.0',
  ...samples(8197, 3, arb.string('abcdef', 4, 12)).map((prefix) => prefix + ' crawler'),
])(
  'property: interaction telemetry retains automation evidence without copying page context (%s)',
  async (userAgent) => {
    const doc = new EventTarget();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { userAgent });
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), {
        location: { pathname: '/private' },
        innerWidth: 200,
        innerHeight: 300,
      }),
    );
    vi.stubGlobal('Element', EventTarget);
    Object.assign(doc, {
      ownerDocument: doc,
      isConnected: true,
      tagName: 'DIV',
      closest: () => null,
    });
    const { installClickHeatmap } = await import('../browser/visual.js');
    for (const enabled of [true, false]) {
      const captured: CaptureEvent[] = [];
      const client = createBrowserTelemetry({
        dsn,
        persistence: 'memory',
        autoContext: enabled,
        autoPageView: false,
        autoPageLeave: false,
        eventFilter(e) {
          captured.push(e);
          return false;
        },
      });
      try {
        const stop = installClickHeatmap(client, { pageId: 'shop' });
        doc.dispatchEvent(Object.assign(new Event('click'), { clientX: 80, clientY: 24 }));
        stop();
        expect(captured.map((e) => e.name)).toEqual(['interaction_click']);
        expect(captured[0]?.context?.device_type).toBe(enabled ? 'bot' : undefined);
        expect(captured[0]?.context?.route).toBeUndefined();
      } finally {
        await client.close();
      }
    }
  },
);

it('property: WebDriver sessions cannot count as human traffic under ordinary browser signatures', async () => {
  for (const [browser, expected] of [
    ['Chrome/132', 'Chrome 132'],
    ['Version/18 Safari/604', 'Safari 18'],
    ['Firefox/128', 'Firefox 128'],
  ]) {
    for (const webdriver of [false, true]) {
      vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0 ' + browser, webdriver });
      const captured: CaptureEvent[] = [];
      const client = createBrowserTelemetry({
        dsn,
        persistence: 'memory',
        autoPageView: false,
        eventFilter(event) {
          captured.push(event);
          return false;
        },
      });
      try {
        client.track('intent');
        expect(captured).toHaveLength(1);
        expect(captured[0]!.context?.device_type).toBe(webdriver ? 'bot' : 'desktop');
        expect(captured[0]!.context?.browser).toBe(expected);
      } finally {
        await client.close();
      }
    }
  }
});

it.each([
  ['Mozilla/5.0 Chrome/120', true, 'bot'],
  ['Mozilla/5.0 Chrome/131', false, 'bot', 'HeadlessChrome'],
  ['Mozilla/5.0 HeadlessChrome/134.0', false, 'bot'],
  ['Mozilla/5.0 (Linux; Android 14; CUBOT KingKong) Mobile Chrome/133', false, 'mobile'],
  ['Mozilla/5.0 (Linux; Android 14; CUBOT/1.0) Mobile Chrome/133', false, 'mobile'],
  ['Mozilla/5.0 Robot/2.0 Chrome/132', false, 'desktop'],
  ['Mozilla/5.0 Bot-Store/2.0 Chrome/132', false, 'desktop'],
  ['Mozilla/5.0 Robotics/2.0 Chrome/132', false, 'desktop'],
  ['Mozilla/5.0 Yandex/23.1 Chrome/132', false, 'desktop'],
  ['Mozilla/5.0 (Android; Mobile) WhatsApp/2.0', false, 'mobile'],
  ['Mozilla/5.0 LighthouseKeeper/1.0 Chrome/132', false, 'desktop'],
] as const)(
  'property: positive automation evidence survives device overrides without excluding unrelated product names (%s)',
  async (userAgent, webdriver, expected, brand?: string) => {
    vi.stubGlobal('navigator', {
      userAgent,
      webdriver,
      userAgentData: brand ? { brands: [{ brand, version: '131' }] } : undefined,
    });
    const captured: CaptureEvent[] = [];
    const client = createBrowserTelemetry({
      dsn,
      persistence: 'memory',
      autoPageView: false,
      eventFilter(event) {
        captured.push(event);
        return false;
      },
    });
    try {
      client.track('first');
      for (const deviceType of ['desktop', 'mobile', 'tablet', 'unknown'] as const)
        client.track('intent', {}, { deviceType });
      expect(captured.map((e) => e.context?.device_type)).toEqual(
        expected === 'bot'
          ? Array(5).fill('bot')
          : [expected, 'desktop', 'mobile', 'tablet', 'unknown'],
      );
    } finally {
      await client.close();
    }
  },
);

it.each(['Chrome/131', 'HeadlessChrome/133'])(
  'property: denied brand hints cannot prevent a %s event or erase UA automation evidence',
  async (userAgent) => {
    vi.stubGlobal('navigator', {
      userAgent,
      userAgentData: {
        get brands() {
          throw new Error('restricted');
        },
      },
    });
    const captured: CaptureEvent[] = [];
    const client = createBrowserTelemetry({
      dsn,
      persistence: 'memory',
      autoPageView: false,
      eventFilter(event) {
        captured.push(event);
        return false;
      },
    });
    try {
      client.track('ready');
      expect(captured.map((e) => e.context?.device_type)).toEqual([
        userAgent === 'Chrome/131' ? 'desktop' : 'bot',
      ]);
    } finally {
      await client.close();
    }
  },
);

it.each([
  ['Mozilla/5.0 Chrome/122.1 Googlebot/2.1', 'Bot', 'bot'],
  ['Mozilla/5.0 GPTBot/1.0 Chrome/131.5', 'Bot', 'bot'],
  ['Mozilla/5.0 HeadlessChrome/133.1', 'Chrome 133', 'bot'],
  ['Mozilla/5.0 Chrome/132.0 Chrome-Lighthouse', 'Chrome 132', 'bot'],
  ['Mozilla/5.0 (Linux; Android 14; CUBOT) Mobile Chrome/133.0', 'Chrome 133', 'mobile'],
] as const)(
  'property: browser family identifies crawlers even when the UA also advertises Chrome (%s)',
  async (userAgent, browser, device_type) => {
    vi.stubGlobal('navigator', { userAgent });
    const captured: CaptureEvent[] = [];
    const client = createBrowserTelemetry({
      dsn,
      persistence: 'memory',
      autoPageView: false,
      eventFilter(event) {
        captured.push(event);
        return false;
      },
    });
    try {
      client.track('visit');
      expect(captured[0]?.context).toMatchObject({ browser, device_type });
    } finally {
      await client.close();
    }
  },
);
