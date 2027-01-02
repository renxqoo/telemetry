import { gunzipSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { build } from 'esbuild';
import type { Envelope } from '../packages/protocol/src/types.js';

function decodePostJson<T>(request: {
  headers(): Record<string, string>;
  postDataBuffer(): Buffer | null;
}): T {
  const raw = request.postDataBuffer();
  if (!raw) throw new Error('Missing request body');
  const decoded =
    request.headers()['content-encoding']?.toLowerCase() === 'gzip' ? gunzipSync(raw) : raw;
  return JSON.parse(decoded.toString('utf8')) as T;
}

async function setConnection(page: Page, online: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value });
    window.dispatchEvent(new Event(value ? 'online' : 'offline'));
  }, online);
}

let bundleSource: string;
let pluginsBundleSource: string;
test.beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['packages/sdk/src/browser.ts'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'TelemetrySDK',
    platform: 'browser',
  });
  bundleSource = bundle.outputFiles[0]!.text;
  const pluginsBundle = await build({
    entryPoints: ['packages/sdk/src/browser/plugins.ts'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'TelemetryPlugins',
    platform: 'browser',
  });
  pluginsBundleSource = pluginsBundle.outputFiles[0]!.text;
});

test('browser telemetry persists device_id and session_id across reload, captures structured context, identify/reset, and SPA page_view', async ({
  page,
}) => {
  const origin = 'https://dx-app.example:8443';
  const received: Envelope['events'] = [];
  let profileCalls = 0;
  let gzipRequests = 0;

  await page.route('**/*', async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'content-type, content-encoding',
      'access-control-allow-methods': 'POST',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (request.method() === 'POST' && request.url().includes('/v1/profiles/browser')) {
      profileCalls += 1;
      return route.fulfill({ status: 404, headers: cors });
    }
    if (request.method() === 'POST' && request.url().includes('/v1/ingest/browser')) {
      if (request.headers()['content-encoding']?.toLowerCase() === 'gzip') gzipRequests += 1;
      const body = decodePostJson<Envelope>(request);
      received.push(...body.events);
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({
          request_id: 'ee31edb7-81b7-4c6d-afba-225a54f1c4b5',
          project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
          environment: body.environment,
          service: body.service,
          source: 'browser',
          acknowledged: body.events.map((event) => ({
            id: event.id,
            status: 'stored',
            received_at: '2026-12-09T01:00:00.000Z',
            retain_until: '2027-01-09T01:00:00.000Z',
          })),
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>DX Test</title>',
    });
  });

  await page.goto(`${origin}/landing?utm_source=google&utm_campaign=launch&token=secret_query`);
  await setConnection(page, true);
  await page.addScriptTag({ content: bundleSource });

  const firstRun = await page.evaluate(async () => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    sdk.telemetry.init({
      dsn: 'https://pub_dx@dx-app.example:8443/production/web',
      browserDetails: () => true,
      autoPageView: true,
      autoPageLeave: true,
    });
    const beforeIdentify = sdk.telemetry.getIdentity();
    sdk.telemetry.registerProperties({ tenant: 'acme' });
    sdk.telemetry.identify('user-real-1');
    sdk.telemetry.trackTimerStart('cta_click');
    await new Promise((r) => setTimeout(r, 15));
    sdk.telemetry.trackTimerEnd('cta_click', { plan: 'pro', optional: undefined });
    history.pushState({}, '', '/checkout?token=secret');
    sdk.telemetry.captureError(new Error('checkout warning'), { handled: true, operation: 'pay' });
    await sdk.telemetry.flush({ timeoutMs: 3000 });
    return beforeIdentify;
  });

  await page.reload();
  await setConnection(page, true);
  await page.addScriptTag({ content: bundleSource });

  const secondRun = await page.evaluate(async () => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    sdk.telemetry.init({
      dsn: 'https://pub_dx@dx-app.example:8443/production/web',
      autoPageView: false,
    });
    const afterReload = sdk.telemetry.getIdentity();
    sdk.telemetry.reset();
    const afterReset = sdk.telemetry.getIdentity();
    await sdk.telemetry.close({ timeoutMs: 2000 });
    return { afterReload, afterReset };
  });

  expect(firstRun.deviceId).toBeTruthy();
  expect(secondRun.afterReload.deviceId).toBe(firstRun.deviceId);
  expect(secondRun.afterReload.sessionId).toBe(firstRun.sessionId);
  expect(secondRun.afterReset.deviceId).toBe(firstRun.deviceId);
  expect(secondRun.afterReset.sessionId).not.toBe(firstRun.sessionId);
  expect(secondRun.afterReset.userId).toBeUndefined();

  const pageViews = received.filter((e) => e.name === 'page_view');
  expect(pageViews.map((e) => e.context?.route)).toEqual(['/landing', '/checkout']);
  expect(pageViews[1]?.properties).toEqual({ from_route: '/landing', tenant: 'acme' });

  const boundary = received.find(
    (e) => e.name === 'page_leave' && e.properties.leave_reason === 'identity_change',
  );
  expect(boundary).toBeDefined();
  expect(boundary?.context?.user_id).toBeUndefined();
  const pageLeave = received.find(
    (e) => e.name === 'page_leave' && e.properties.leave_reason === 'route_change',
  );
  expect(pageLeave).toBeDefined();
  expect(pageLeave?.properties.next_route).toBe('/checkout');
  expect(Number(pageLeave?.properties.duration_ms)).toBeGreaterThan(0);

  const click = received.find((e) => e.name === 'cta_click');
  expect(click?.properties.plan).toBe('pro');
  expect(click?.properties.tenant).toBe('acme');
  expect(Number(click?.properties.event_duration_ms)).toBeGreaterThanOrEqual(5);
  expect(click?.context?.user_id).toBe('user-real-1');
  expect(click?.context?.device_id).toBe(firstRun.deviceId);
  expect(click?.context?.platform).toBe('web');
  expect(click?.context?.device_type).toBeTruthy();
  expect(click?.context?.browser).toMatch(/Chrome \d+/);
  expect(pageViews[0]?.context?.viewport).toMatch(/^\d+x\d+$/);
  expect(click?.context).not.toHaveProperty('viewport');
  expect(click?.context).not.toHaveProperty('user_agent');
  expect(click?.context?.utm_source).toBe('google');
  expect(click?.context?.utm_campaign).toBe('launch');
  expect(JSON.stringify(received)).not.toContain('secret_query');

  expect(profileCalls).toBe(0);

  const err = received.find((e) => e.kind === 'error');
  expect(err?.error?.handled).toBe(true);
  expect(gzipRequests).toBeGreaterThanOrEqual(1);
});

test('browser plugins retain click, exposure and web_vital events while offline and deliver their original IDs on reconnect', async ({
  page,
}) => {
  const origin = 'https://plugins-app.example:8443';
  const received: Envelope['events'] = [];

  await page.route('**/*', async (route) => {
    const request = route.request();
    const cors = {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'content-type, content-encoding',
      'access-control-allow-methods': 'POST',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (request.method() === 'POST' && request.url().includes('/v1/ingest/browser')) {
      const body = decodePostJson<Envelope>(request);
      received.push(...body.events);
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({
          request_id: 'ee31edb7-81b7-4c6d-afba-225a54f1c4b5',
          project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
          environment: body.environment,
          service: body.service,
          source: 'browser',
          acknowledged: body.events.map((event) => ({
            id: event.id,
            status: 'stored',
            received_at: '2026-12-09T01:00:00.000Z',
            retain_until: '2027-01-09T01:00:00.000Z',
          })),
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html>
        <div id="hero" style="width:200px;height:120px;background:#eee" data-telemetry-expose="hero_card" data-telemetry-props='{"slot":"above_fold"}'>Hero</div>
        <a id="cta" href="https://plugins-app.example:8443/pricing?token=secret_q" data-telemetry-click="cta_pricing" data-telemetry-props='{"tier":"pro"}'>Pricing</a>
        <button id="ignored" data-telemetry-ignore data-telemetry-click="ignored_btn">Secret</button>`,
    });
  });

  await page.goto(`${origin}/`);
  await setConnection(page, false);
  await page.addScriptTag({ content: bundleSource });
  await page.addScriptTag({ content: pluginsBundleSource });

  await page.evaluate(() => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    const plugins = (
      globalThis as unknown as {
        TelemetryPlugins: typeof import('../packages/sdk/src/browser/plugins.js');
      }
    ).TelemetryPlugins;
    sdk.telemetry.init({
      dsn: 'https://pub_dx@plugins-app.example:8443/production/web',
      autoPageView: false,
    });
    const cleanup = plugins.installBrowserPlugins(undefined, {
      exposure: { minDurationMs: 50, threshold: 0.5 },
      autoClick: { explicitOnly: true },
      webVitals: true,
    });
    (globalThis as unknown as { __cleanupPlugins?: () => void }).__cleanupPlugins = cleanup;
    document.getElementById('cta')?.addEventListener('click', (e) => e.preventDefault());
  });

  await page.click('#cta');
  await page.click('#ignored');
  await page.waitForTimeout(150);

  const pending = await page.evaluate(() => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    return sdk.telemetry.flush({ timeoutMs: 100 });
  });
  expect(pending.acknowledgedIds).toEqual([]);
  expect(pending.pendingIds.length).toBeGreaterThan(0);
  expect(received).toHaveLength(0);
  await setConnection(page, true);
  await expect
    .poll(() => received.map((e) => e.id))
    .toEqual(expect.arrayContaining(pending.pendingIds));

  await page.evaluate(async () => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    (globalThis as unknown as { __cleanupPlugins?: () => void }).__cleanupPlugins?.();
    await sdk.telemetry.close({ timeoutMs: 2000 });
  });

  const clickEv = received.find((e) => e.name === 'element_click');
  for (const id of pending.pendingIds) expect(received.filter((e) => e.id === id)).toHaveLength(1);
  expect(clickEv?.properties).toMatchObject({
    element_id: 'cta_pricing',
    tier: 'pro',
    tag: 'a',
    href_path: '/pricing',
  });
  expect(JSON.stringify(received)).not.toContain('secret_q');
  expect(received.some((e) => e.properties.element_id === 'ignored_btn')).toBe(false);

  const exposeEv = received.find((e) => e.name === 'element_expose');
  expect(exposeEv?.properties).toMatchObject({
    element_id: 'hero_card',
    slot: 'above_fold',
    tag: 'div',
  });

  const vitalEv = received.find((e) => e.name === 'web_vital');
  expect(vitalEv?.properties.metric).toBe('TTFB');
});

test('standard capture follows a control into the next view without exposing private controls or duplicating plugins', async ({
  page,
}) => {
  await page.route('https://shop.example/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<a data-telemetry-name="首页推荐" href="/models/flux?token=private" data-telemetry-props=\'{"position":3}\'>private text</a><button data-telemetry-mask>hidden</button><form><button type="button">private</button></form>',
    }),
  );
  await page.goto('https://shop.example/');
  await page.addScriptTag({ content: bundleSource });
  await page.addScriptTag({ content: pluginsBundleSource });
  const events = await page.evaluate(async () => {
    const sdk = (
      globalThis as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
    ).TelemetrySDK;
    const plugins = (
      globalThis as unknown as {
        TelemetryPlugins: typeof import('../packages/sdk/src/browser/plugins.js');
      }
    ).TelemetryPlugins;
    const events: import('../packages/sdk/src/types.js').CaptureEvent[] = [];
    const client = sdk.createBrowserTelemetry({
      dsn: 'https://pub_dx@shop.example/production/web',
      persistence: 'memory',
      eventFilter(e) {
        events.push(e);
        return true;
      },
      transport: async () => new Response('', { status: 400 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    for (const b of document.querySelectorAll('button')) b.click();
    const link = document.querySelector('a')!;
    link.onclick = (e) => {
      e.preventDefault();
      history.pushState({}, '', '/models/flux');
    };
    link.click();
    const stop = plugins.installAutoClickPlugin(client, { explicitOnly: false });
    link.onclick = (e) => e.preventDefault();
    link.click();
    stop();
    client.setEnabled(false);
    link.click();
    await client.close();
    return events;
  });
  const clicks = events.filter((e) => e.name === 'element_click');
  expect(clicks).toHaveLength(2);
  const first = clicks[0]!;
  expect(first.properties).toMatchObject({
    element_name: '首页推荐',
    position: 3,
    href_path: '/models/flux',
  });
  expect(events.find((e) => e.name === 'element_expose')?.properties.element_id).toBe(
    first.properties.element_id,
  );
  expect(events.filter((e) => e.name === 'page_view')[1]?.properties).toMatchObject({
    navigation_id: first.properties.navigation_id,
    trigger_event_id: first.id,
    source_page_view_id: first.context?.page_view_id,
    navigation_type: 'click',
  });
  expect(JSON.stringify(events)).not.toContain('private');
});
test('same-origin documents retain the tab across reload and label a separate tab without changing links', async ({
  page,
}) => {
  const context = page.context();
  await context.route('https://journey.example/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<a id="go" href="/detail">Inside</a><a id="out" target="_blank" href="/other">Popup</a>',
    }),
  );
  async function boot(tab: typeof page) {
    await tab.addScriptTag({ content: bundleSource });
    return tab.evaluate(() => {
      const sdk = (
        window as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
      ).TelemetrySDK;
      const records: import('../packages/sdk/src/types.js').CaptureEvent[] = [];
      sdk.telemetry.init({
        dsn: 'https://pub_test@journey.example/production/web',
        offlineQueue: false,
        transport: async () => new Response('', { status: 400 }),
        eventFilter(e) {
          records.push(e);
          return true;
        },
      });
      return records[0]!;
    });
  }
  await page.goto('https://journey.example/');
  const first = await boot(page);
  const popup = page.waitForEvent('popup');
  await page.locator('#out').click();
  const other = await popup;
  await other.waitForLoadState();
  const second = await boot(other);
  expect(other.url()).toBe('https://journey.example/other');
  expect(second.properties).toMatchObject({
    navigation_type: 'new_tab',
    source_page_view_id: first.context?.page_view_id,
    trigger_element_id: 'out',
  });
  expect(second.context?.tab_id).not.toBe(first.context?.tab_id);
  await other.close();
  await page.locator('#go').click();
  await page.waitForURL('https://journey.example/detail');
  const third = await boot(page);
  expect(third.context?.tab_id).toBe(first.context?.tab_id);
  expect(third.properties).toMatchObject({
    navigation_type: 'document',
    trigger_element_id: 'go',
    source_page_view_id: first.context?.page_view_id,
  });
  await page.reload();
  const fourth = await boot(page);
  expect(fourth.context?.tab_id).toBe(first.context?.tab_id);
  expect(fourth.properties).toMatchObject({
    navigation_type: 'reload',
    source_page_view_id: third.context?.page_view_id,
  });
  expect(fourth.properties.trigger_event_id).toBeUndefined();
});
test('control metadata cannot leak private paths, drop a full payload, or bind unrelated navigation errors', async ({
  page,
}) => {
  await page.route('https://safe.example/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<button>Go</button><a href="/users/alice" data-telemetry-click="profile">user</a><a href="/go" data-telemetry-click="go">go</a>',
    }),
  );
  await page.goto('https://safe.example/');
  await page.addScriptTag({ content: bundleSource });
  await page.addScriptTag({ content: pluginsBundleSource });
  const events = await page.evaluate(async () => {
    const sdk = (
      window as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
    ).TelemetrySDK;
    const plugins = (
      window as unknown as {
        TelemetryPlugins: typeof import('../packages/sdk/src/browser/plugins.js');
      }
    ).TelemetryPlugins;
    const records: import('../packages/sdk/src/types.js').CaptureEvent[] = [];
    const client = sdk.createBrowserTelemetry({
      dsn: 'https://pub_test@safe.example/production/web',
      persistence: 'memory',
      transport: async () => new Response('', { status: 400 }),
      eventFilter(e) {
        records.push(e);
        return true;
      },
    });
    document.querySelector('button')!.click();
    (window as Window & { navigation: EventTarget }).navigation.dispatchEvent(
      new Event('navigateerror'),
    );
    const stop = plugins.installAutoClickPlugin(client);
    const anchors = document.querySelectorAll('a');
    anchors[1]!.dataset.telemetryProps = JSON.stringify(
      Object.fromEntries(Array.from({ length: 24 }, (_, i) => ['key' + i, i])),
    );
    for (const a of anchors) {
      a.onclick = (e) => e.preventDefault();
      a.click();
    }
    await fetch('/api/search/alice/history');
    await new Promise((resolve) => setTimeout(resolve, 250));
    stop();
    client.setEnabled(false);
    await client.close();
    return records;
  });
  expect.soft(events.map((e) => e.name)).not.toContain('navigation_failed');
  expect.soft(events.filter((e) => e.name === 'element_click')).toHaveLength(3);
  expect.soft(events.map((e) => e.name)).toContain('api_timing');
  expect(JSON.stringify(events)).not.toContain('alice');
});
test('exposures continue past the observation budget and opt out stops every automatic control', async ({
  page,
}) => {
  await page.route('https://many.example/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body:
        '<style>button{position:absolute;top:0;left:0}</style>' +
        Array.from({ length: 257 }, (_, i) => '<button id="ctl' + i + '">go</button>').join(''),
    }),
  );
  await page.goto('https://many.example/');
  await page.addScriptTag({ content: bundleSource });
  const counts = await page.evaluate(async () => {
    const sdk = (
      window as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
    ).TelemetrySDK;
    const ids: string[] = [];
    for (const autoJourney of [false, true]) {
      const client = sdk.createBrowserTelemetry({
        autoJourney,
        dsn: 'https://pub_test@many.example/production/web',
        persistence: 'memory',
        eventFilter(e) {
          if (e.name.startsWith('element_')) ids.push(String(e.properties.element_id));
          return false;
        },
      });
      if (!autoJourney) document.querySelector('button')!.click();
      await new Promise((resolve) => setTimeout(resolve, autoJourney ? 1250 : 420));
      await client.close();
    }
    return ids;
  });
  expect(counts).toHaveLength(257);
  expect(new Set(counts).size).toBe(257);
});

test('login keeps the landing page, propagates only same-origin request correlation and logs out other tabs', async ({
  page,
  context,
}) => {
  const origin = 'https://journey.example';
  await context.route(origin + '/**', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<button id="buy">Purchase</button>' }),
  );
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto(origin + '/book');
    await tab.addScriptTag({ content: bundleSource });
    await tab.evaluate((known) => {
      const { telemetry } = (
        window as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
      ).TelemetrySDK;
      const records: import('../packages/sdk/src/types.js').CaptureEvent[] = [];
      Object.assign(window, { records });
      telemetry.init({
        dsn: 'https://pub_test@journey.example/production/web',
        initialUserId: known ? 'first' : undefined,
        eventFilter(e) {
          records.push(e);
          return true;
        },
        transport: async () => new Response(null, { status: 400 }),
      });
      if (!known) telemetry.identify('first');
      document.querySelector('button')!.onclick = () => {
        void telemetry.journeyFetch('/checkout', { method: 'POST' });
      };
    }, tab === other);
  }
  const inspect = () => {
    const w = window as unknown as {
      records: import('../packages/sdk/src/types.js').CaptureEvent[];
      TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
    };
    return { identity: w.TelemetrySDK.telemetry.getIdentity(), records: w.records };
  };
  const before = await other.evaluate(inspect);
  expect(before.records[0]?.context?.user_id).toBe('first');
  const pending = page.waitForRequest(origin + '/checkout');
  await page.locator('#buy').click();
  const headers = await (await pending).allHeaders();
  const { records } = await page.evaluate(inspect);
  const segment = records.find((e) => e.name === 'page_segment')!;
  expect(segment.properties).toMatchObject({
    segment_reason: 'login',
    source_page_view_id: records[0]?.context?.page_view_id,
  });
  const start = records.find((e) => e.name === 'request_started')!;
  expect(start.properties.trigger_event_id).toBe(
    records.find((e) => e.name === 'element_click')!.id,
  );
  expect(headers).toMatchObject({
    'x-telemetry-page': segment.context?.page_view_id,
    'x-telemetry-session': segment.context?.session_id,
    'x-telemetry-request': start.context?.request_id,
  });
  expect(Object.keys(headers).filter((k) => k.startsWith('x-telemetry-'))).toHaveLength(3);
  const denied = await page.evaluate(async () => {
    const { telemetry } = (
      window as unknown as { TelemetrySDK: typeof import('../packages/sdk/src/browser.js') }
    ).TelemetrySDK;
    telemetry.logout();
    return telemetry.journeyFetch('https://external.example/').then(
      () => false,
      (e: Error) => e.message.includes('same origin'),
    );
  });
  expect(denied).toBe(true);
  await expect.poll(async () => (await other.evaluate(inspect)).identity.userId).toBeUndefined();
  const after = await other.evaluate(inspect);
  expect(after.identity.deviceId).not.toBe(before.identity.deviceId);
  expect(after.identity.deviceId).toBe((await page.evaluate(inspect)).identity.deviceId);
  expect(after.identity.sessionId).not.toBe(before.identity.sessionId);
  expect(after.records.findLast((e) => e.name === 'page_segment')?.properties).toEqual({
    segment_reason: 'logout',
  });
});
