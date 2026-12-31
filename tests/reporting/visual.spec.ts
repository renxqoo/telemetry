import { arb, samples } from '../support/property.js';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import type { BrowserClient } from '../../packages/sdk/src/browser.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';

type Visual = typeof import('../../packages/sdk/src/browser/visual.js');
declare global {
  interface Window {
    visualClient: BrowserClient;
    visualModule: Visual;
    visualRules: ReturnType<Visual['installVisualRules']>;
    stopClicks: () => void;
    stopHeat: () => void;
    selected?: string;
  }
}

test('the built exposure plugin recognizes successive identities on one recycled browser node', async ({
  page,
}) => {
  await page.route('http://telemetry.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<button data-telemetry-expose="first">Next</button><output></output>',
    }),
  );
  await page.route('http://telemetry.test/plugins.js', (route) =>
    route.fulfill({
      path: 'dist/telemetry-sdk/browser/plugins.js',
      contentType: 'text/javascript',
    }),
  );
  await page.goto('http://telemetry.test/');
  const names = ['second', 'third', ...samples(7041, 5, arb.hex(12))];
  await page.evaluate(async (ids) => {
    const url = '/plugins.js';
    const plugins: typeof import('../../packages/sdk/src/browser/plugins.js') = await import(url);
    const output = document.querySelector('output')!;
    const button = document.querySelector('button')!;

    button.onclick = () => {
      button.dataset.telemetryExpose = ids.shift();
    };
    const stop = plugins.installExposurePlugin(
      {
        track(name, props) {
          output.value += name + '=' + String(props?.element_id) + ' ';
          return 'id';
        },
      },
      { minDurationMs: 20 },
    );
    window.addEventListener('pagehide', stop, { once: true });
  }, names);
  const next = page.getByRole('button', { name: 'Next' });
  const output = page.locator('output');
  await expect(output).toHaveText('element_expose=first');
  let expected = 'element_expose=first';
  for (const name of names) {
    await next.click();
    expected += ' element_expose=' + name;
    await expect(output).toHaveText(expected);
  }
});

test('Chromium executes bucketed releases, excludes sensitive clicks, acknowledges ordinary interactions and stops after rollback', async ({
  page,
}) => {
  await using cleanup = new AsyncDisposableStack();
  const database = await startPostgres();
  cleanup.defer(database.stop);
  await migrate(database.url);
  const sql = new Client({ connectionString: database.url });
  await sql.connect();
  cleanup.defer(() => sql.end());
  const store = createPostgresStore({
    connectionString: database.url,
    role: 'collector',
    profile: 'development',
    instanceId: 'visual-report',
    nodeId: 'local',
  });
  cleanup.defer(() =>
    store.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
  );
  const markup = `<!DOCTYPE html><body style="margin:0">
    <main style="height:1800px">
      <button id="buy" style="position:fixed;left:100px;top:100px;width:200px;height:100px">private shopping text</button>
      <div class="promo" style="width:100px;height:30px">private advert</div>
      <form id="payment"><input id="card" value="sensitive-card" type="password"></form>
      <div data-telemetry-ignore><button id="private">private</button></div>
    </main>
  </body>`;

  const sdkModule = await readFile('dist/telemetry-sdk/browser.js');
  const visualModule = await readFile('dist/telemetry-sdk/browser/visual.js');
  const site = createServer((request, response) => {
    if (request.url === '/sdk.js' || request.url === '/visual.js') {
      response
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end(request.url === '/sdk.js' ? sdkModule : visualModule);
    } else response.writeHead(200, { 'content-type': 'text/html' }).end(markup);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  cleanup.defer(async () => {
    const closed = once(site, 'close');
    site.close();
    site.closeAllConnections();
    await closed;
  });
  const address = site.address();
  if (!address || typeof address === 'string') throw new Error('Missing test site');
  const origin = 'http://127.0.0.1:' + address.port;
  const fixture = createTestConfiguration(origin);
  const { configuration } = fixture;
  const project = configuration.projects[0]!;
  project.policy_mode = 'strict';
  const text = { type: 'string', nullable: false } as const;
  const numeric = { type: 'number', nullable: false } as const;
  const fields = { rule_id: text, rule_version: numeric };
  project.events = {
    purchase: fields,
    submitted: { ...fields, success: { type: 'boolean', nullable: false } },
    exposure: { ...fields, duration_ms: numeric, visible_ratio: numeric },
    seen: { ...fields, duration_ms: numeric },
    read: { ...fields, depth: numeric },
    rage_click: { click_count: numeric, window_ms: numeric },
    dead_click: { delay_ms: numeric },
    interaction_click: { page_id: text, x_ratio: numeric, y_ratio: numeric },
  };
  project.visual_rules = {
    active_version: 1,
    candidate_version: 2,
    rollout_percent: 50,
    versions: [
      { version: 1, rules: [] },
      {
        version: 2,
        rules: [
          { kind: 'click', selector: '#buy', id: 'buy', to: 'purchase' },
          { kind: 'click', selector: '#late', id: 'late', to: 'purchase' },
          { kind: 'click', selector: '#private', id: 'private', to: 'purchase' },
          { kind: 'form_result', selector: '#payment', id: 'payment', to: 'submitted' },
          {
            kind: 'visibility',
            selector: '.promo',
            id: 'visible',
            to: 'seen',
            min_duration_ms: 60,
          },
          {
            kind: 'exposure',
            selector: '.promo',
            id: 'exposed',
            to: 'exposure',
            threshold: 0.75,
            min_duration_ms: 60,
          },
          { kind: 'scroll_depth', selector: 'main', id: 'depth', to: 'read', threshold: 75 },
        ],
      },
    ],
  };
  const config = createConfigManager(configuration);
  const app = createCollector({ store, config });
  cleanup.defer(() => app.close());
  const collector = await app.listen({ host: '127.0.0.1', port: 0 });
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto(origin + '/private?account=undeclared');
  const selected = await page.evaluate(async () => {
    const url = '/visual.js';
    const mod: Visual = await import(url);
    window.visualModule = mod;
    mod.startVisualPicker({
      onSelect: (selector) => {
        window.selected = selector;
      },
    });
    document.getElementById('private')!.click();
    document.getElementById('card')!.click();
    return window.selected;
  });
  expect(selected).toBeUndefined();
  await page.locator('#buy').click();
  expect(await page.evaluate(() => window.selected)).toBe('#buy');
  await page.evaluate(() =>
    window.visualModule
      .startVisualPicker({
        onSelect: () => {
          throw new Error('cancelled selection');
        },
      })
      .stop(),
  );
  const statuses: (number | string)[] = [];
  page.on('requestfailed', (req) => statuses.push(req.failure()?.errorText ?? 'failed'));
  page.on('response', (response) => {
    if (response.url().endsWith('/v1/browser/rules')) statuses.push(response.status());
  });
  const first = await page.evaluate(async (endpoint) => {
    const sdkUrl = '/sdk.js';
    const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(sdkUrl);
    const text = { type: 'string' } as const;
    const numeric = { type: 'number' } as const;
    const client = sdk.createBrowserClient({
      endpoint,
      projectKey: 'pub_smoke',
      environment: 'test',
      service: 'web',
      autoContext: true,
      persistence: 'memory',
      limits: { flushIntervalMs: 60000 },
      events: {
        visual_signal: {
          rule_id: text,
          rule_version: numeric,
          depth: numeric,
          visible_ratio: numeric,
          duration_ms: numeric,
          status: text,
          success: { type: 'boolean' },
        },
        rage_click: { click_count: numeric, window_ms: numeric },
        dead_click: { delay_ms: numeric },
        interaction_click: { page_id: text, x_ratio: numeric, y_ratio: numeric },
      },
    });
    client.registerProperties({ private_note: 'do not upload' });
    window.visualClient = client;
    const rules = window.visualModule.installVisualRules(client, { missingAfterMs: 200 });
    window.visualRules = rules;
    return { device: client.getIdentity().deviceId, initial: await rules.ready };
  }, collector);
  const bucket =
    createHash('sha256')
      .update(fixture.projectId + '\0' + first.device)
      .digest()
      .readUInt32BE(0) % 100;
  expect(first.initial.version, JSON.stringify({ state: first.initial, statuses })).toBe(
    bucket < 50 ? 2 : 1,
  );
  project.visual_rules.rollout_percent = 100;
  configuration.revision++;
  config.update(configuration);
  expect(await page.evaluate(() => window.visualRules.refresh())).toMatchObject({
    state: 'active',
    version: 2,
    ruleCount: 7,
  });
  await expect.poll(() => page.evaluate(() => window.visualRules.getDiagnostics().queued)).toBe(3);
  const result = await page.evaluate(() => {
    const visual = window.visualModule;
    window.stopClicks = visual.installClickDiagnostics(window.visualClient, {
      repeat: { count: 3, windowMs: 3000 },
      unresponsive: { timeoutMs: 300 },
    });
    window.stopHeat = visual.installClickHeatmap(window.visualClient, { pageId: 'checkout' });
    for (const target of ['private', 'card']) document.getElementById(target)!.click();
    return window.visualRules.reportFormResult(document.querySelector('form')!, false);
  });
  expect(result).toBe(1);
  for (let i = 0; i < 3; i++) await page.mouse.click(200, 150);
  await expect
    .poll(() => page.evaluate(() => window.visualClient.getDiagnostics().queuedEvents))
    .toBe(12);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'late';
    document.body.append(button);
    button.addEventListener('click', () => {
      button.textContent = 'changed';
    });
    button.click();
  });
  await page.waitForTimeout(420);
  await page.evaluate(() => {
    window.stopClicks();
    window.stopHeat();
    window.scrollTo(0, 1200);
  });
  await expect.poll(() => page.evaluate(() => window.visualRules.getDiagnostics().queued)).toBe(9);
  const confirmed = await page.evaluate(() => window.visualClient.flush({ timeoutMs: 5000 }));
  expect(confirmed.pendingIds).toHaveLength(0);
  expect(confirmed.acknowledgedIds).toHaveLength(15);
  const rows = (
    await sql.query('SELECT event_id,name,properties,context FROM telemetry.telemetry_events')
  ).rows;
  expect(rows).toHaveLength(confirmed.acknowledgedIds.length);
  expect(new Set(rows.map((row) => row.event_id))).toEqual(new Set(confirmed.acknowledgedIds));
  expect(rows.every((row) => row.context.device_id === first.device && !row.context.route)).toBe(
    true,
  );
  expect(JSON.stringify(rows)).not.toMatch(/sensitive-card|undeclared|private|do not upload/);
  const props = (name: string) =>
    rows.filter((row) => row.name === name).map((row) => row.properties);
  expect(props('interaction_click')).toHaveLength(4);
  expect(
    props('interaction_click').filter(
      (value) => value.x_ratio === 0.25 && value.y_ratio === 0.25 && value.page_id === 'checkout',
    ),
  ).toHaveLength(3);
  expect(props('rage_click')).toEqual([{ click_count: 3, window_ms: 3000 }]);
  expect(props('dead_click')).toEqual([{ delay_ms: 300 }]);
  expect(props('submitted')).toEqual([{ rule_id: 'payment', rule_version: 2, success: false }]);
  expect(props('purchase')).toHaveLength(4);
  expect(props('visual_signal')).toEqual([
    { rule_id: 'late', rule_version: 2, status: 'selector_missing' },
  ]);
  expect(props('read')[0].depth).toBeGreaterThanOrEqual(75);
  expect(props('seen')[0].duration_ms).toBeGreaterThanOrEqual(60);
  expect(props('exposure')[0].visible_ratio).toBeGreaterThanOrEqual(0.75);
  project.visual_rules.rollout_percent = 0;
  configuration.revision++;
  config.update(configuration);
  expect(await page.evaluate(() => window.visualRules.refresh())).toMatchObject({
    state: 'inactive',
    version: 1,
    ruleCount: 0,
  });
  await page.mouse.click(200, 150);
  expect(await page.evaluate(() => window.visualClient.getDiagnostics().queuedEvents)).toBe(0);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.getElementById('private')!.classList.add('secondary');
  });
  project.visual_rules.active_version = 3;
  project.visual_rules.versions.push({
    version: 3,
    rules: [
      { kind: 'visibility', selector: '.promo', id: 'long', to: 'seen', min_duration_ms: 30000 },
      { kind: 'visibility', selector: '.promo', id: 'control', to: 'seen', min_duration_ms: 50 },
      {
        kind: 'exposure',
        selector: '.secondary',
        id: 'dynamic',
        to: 'exposure',
        threshold: 0.75,
        min_duration_ms: 50,
      },
    ],
  });
  configuration.revision++;
  config.update(configuration);
  expect(await page.evaluate(() => window.visualRules.refresh())).toMatchObject({
    state: 'active',
    version: 3,
  });
  await expect
    .poll(() => page.evaluate(() => window.visualClient.getDiagnostics().queuedEvents))
    .toBe(1);
  await page.locator('.promo').evaluate((node) => node.classList.add('secondary'));
  await expect
    .poll(() => page.evaluate(() => window.visualClient.getDiagnostics().queuedEvents), {
      message:
        'a newly matched exposure on an already visible target must fire without further scrolling',
    })
    .toBe(2);
  const dynamic = await page.evaluate(() => window.visualClient.flush({ timeoutMs: 5000 }));
  expect(dynamic.acknowledgedIds).toHaveLength(2);
  const newSignals = (
    await sql.query(
      "SELECT name,properties FROM telemetry.telemetry_events WHERE properties->>'rule_version'='3' ORDER BY name",
    )
  ).rows;
  expect(newSignals).toMatchObject([
    { name: 'exposure', properties: { rule_id: 'dynamic', visible_ratio: 1 } },
    { name: 'seen', properties: { rule_id: 'control' } },
  ]);
  expect(newSignals[0]!.properties.duration_ms).toBeGreaterThanOrEqual(50);
  const final = await page.evaluate(async () => {
    const result = await window.visualClient.close();
    return { result, diagnostics: window.visualRules.getDiagnostics() };
  });
  expect(final.result.acknowledgedIds).toHaveLength(0);
  expect(final.diagnostics.state).toBe('stopped');
  expect(
    (await sql.query('SELECT count(*)::integer AS count FROM telemetry.telemetry_events')).rows[0]
      .count,
  ).toBe(17);
});
