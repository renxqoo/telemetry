import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReplayEnvelope } from '../../packages/protocol/src/replay.js';
import type { TelemetryEvent } from '../../packages/protocol/src/types.js';
import { decodeWireBody } from '../support/wire.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function artifact(entry: string) {
  return import(pathToFileURL(resolve('dist/telemetry-sdk', entry + '.js')).href);
}

it.each([
  { latency: 1000, transferSize: 300, skew: 52000, calibrated: true },
  { latency: 1001, transferSize: 300, skew: -52000, calibrated: false },
  { latency: 50, transferSize: 0, skew: 52000, calibrated: false },
])(
  'property: bundled entries agree on the first clock sample at $latency ms even when later navigation data changes',
  async ({ latency, transferSize, skew, calibrated }) => {
    const browser: typeof import('../../packages/sdk/src/browser.js') = await artifact('browser');
    const replay: typeof import('../../packages/sdk/src/browser/replay.js') =
      await artifact('browser/replay');
    const analytics: typeof import('../../packages/sdk/src/browser/analytics.js') =
      await artifact('browser/analytics');
    const location = new URL('https://shop.example/');
    const server = Date.UTC(2027, 0, 1);
    const clientTime = server + skew;
    const expected = calibrated ? server : clientTime;
    let elapsed = 0;
    const entry = {
      name: location.href,
      transferSize,
      requestStart: 1100 - latency,
      responseStart: 1100,
      serverTiming: [{ name: 'oneaster-clock', description: String(server) }],
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clientTime);
    vi.stubGlobal('location', location);
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), { location, innerWidth: 640, innerHeight: 480 }),
    );
    vi.stubGlobal(
      'document',
      Object.assign(new EventTarget(), {
        visibilityState: 'visible',
        documentElement: { matches: () => false },
        referrer: '',
        cookie: '',
      }),
    );
    vi.stubGlobal('performance', {
      timeOrigin: clientTime - 1100,
      now: () => 1100 + elapsed,
      getEntriesByType: (type: string) => (type === 'navigation' ? [entry] : []),
    });
    const chunks: ReplayEnvelope['chunk'][] = [];
    const events: TelemetryEvent[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(decodeWireBody(init));
      if (body.chunk) {
        chunks.push(body.chunk);
        const { replay_id, seq } = body.chunk;
        return Response.json({ replay_id, seq, status: 'stored' });
      }
      events.push(...body.events);
      return new Response(null, { status: 400 });
    });
    const dsn = 'https://pub_shop@collector.example/test/web';
    const client = browser.createBrowserTelemetry({
      dsn,
      persistence: 'memory',
      autoContext: false,
    });
    const pages = analytics.createPageAnalytics({
      dsn,
      allowed: () => true,
      deviceCookie: 'device',
      events: {},
      errorCodes: [],
      dimensions: [],
      monitor: () => ({ start: vi.fn(), clear: vi.fn(), suspend: vi.fn() }),
      journey: {
        scope: 'shop',
        pagePath: (page) => page.page_path,
        destination: (url) => url.pathname,
      },
      resolvePage: (locale, path) => ({ page_type: 'home', page_path: path, locale }),
      content: () => ({}),
      replayAllowed: () => false,
    });
    try {
      client.track('open');
      entry.transferSize = transferSize ? 0 : 300;
      const recording = replay.startSessionReplay(client, { consent: true });
      elapsed = 100;
      vi.setSystemTime(clientTime + elapsed);
      pages.visit('en', '/');
      client.captureError(new Error('probe'));
      elapsed = 2000;
      vi.setSystemTime(clientTime + elapsed);
      await recording.stop();
      window.dispatchEvent(new Event('pagehide'));
    } finally {
      pages.stop();
      await client.close();
    }
    expect(chunks.at(-1)?.frames.at(-1)).toEqual({ type: 'end', t: 2000 });
    expect({
      open: events.find((e) => e.name === 'open')?.occurred_at,
      replay: chunks[0]?.started_at,
      page: events.find((e) => e.name === 'page_viewed')?.occurred_at,
      error: events.find((e) => e.kind === 'error')?.occurred_at,
    }).toEqual({
      open: new Date(expected).toISOString(),
      replay: new Date(expected).toISOString(),
      page: new Date(expected + 100).toISOString(),
      error: new Date(expected + 100).toISOString(),
    });
  },
);
