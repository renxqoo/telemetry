import { gunzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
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
  const profileCalls: Record<string, unknown>[] = [];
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
      profileCalls.push(decodePostJson<Record<string, unknown>>(request));
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({ request_id: 'ee31edb7-81b7-4c6d-afba-225a54f1c4b5' }),
      });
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
  await page.addScriptTag({ content: bundleSource });

  const firstRun = await page.evaluate(async () => {
    const sdk = (
      globalThis as unknown as {
        TelemetrySDK: typeof import('../packages/sdk/src/browser.js');
      }
    ).TelemetrySDK;
    sdk.telemetry.init({
      dsn: 'https://pub_dx@dx-app.example:8443/production/web',
      autoPageView: true,
      autoPageLeave: true,
    });
    const beforeIdentify = sdk.telemetry.getIdentity();
    sdk.telemetry.registerProperties({ tenant: 'acme' });
    sdk.telemetry.identify('user-real-1', { tier: 'pro' });
    sdk.telemetry.trackTimerStart('cta_click');
    await new Promise((r) => setTimeout(r, 15));
    sdk.telemetry.trackTimerEnd('cta_click', { plan: 'pro', optional: undefined });
    history.pushState({}, '', '/checkout?token=secret');
    sdk.telemetry.captureError(new Error('checkout warning'), { handled: true, operation: 'pay' });
    await sdk.telemetry.flush({ timeoutMs: 3000 });
    return beforeIdentify;
  });

  await page.reload();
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

  const pageLeave = received.find((e) => e.name === 'page_leave');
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
  expect(click?.context?.viewport).toMatch(/^\d+x\d+$/);
  expect(click?.context?.utm_source).toBe('google');
  expect(click?.context?.utm_campaign).toBe('launch');
  expect(JSON.stringify(received)).not.toContain('secret_query');

  expect(profileCalls.length).toBeGreaterThanOrEqual(1);
  expect(profileCalls[0]?.user_id).toBe('user-real-1');
  expect(profileCalls[0]?.device_id).toBe(firstRun.deviceId);

  const err = received.find((e) => e.kind === 'error');
  expect(err?.error?.handled).toBe(true);
  expect(gzipRequests).toBeGreaterThanOrEqual(1);
});

test('browser optional plugins capture data-telemetry-click, data-telemetry-expose, and web_vital in Chromium', async ({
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
