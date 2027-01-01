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
        expect(captured.map((e) => e.name)).toEqual(['page_view', 'next']);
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
    const now = vi.spyOn(Date, 'now');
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
