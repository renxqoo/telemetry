import { expect } from '@playwright/test';
import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { ReplayPage, ReplayList } from '../../packages/protocol/src/replay.js';
import { test } from './runtime.js';

test.use({ replayEnabled: true });

test('Chromium replays private-by-default layout and interactions offline from the packaged SDK and CLI', async ({
  stack,
  page,
}, testInfo) => {
  const uploads: string[] = [];
  page.on('request', (request) => {
    if (request.url() === stack.collector + '/v1/ingest/replay' && request.method() === 'POST')
      uploads.push(request.postData()!);
  });
  await page.goto(stack.origin);
  await page.setContent(`<!doctype html>
    <style>body{min-height:200vh} button{width:140px;height:50px}</style>
    <nav><a href="/private-route">private-link</a></nav>
    <h1>private-title</h1><button id="private-action">private-button</button>
    <form><input aria-label="note"></form>
    <div data-telemetry-ignore><button id="ignored">private-area</button></div>`);
  const handle = await page.evaluateHandle(async (endpoint) => {
    const browserUrl = '/browser.js',
      replayUrl = '/replay.js';
    const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(browserUrl);
    const replay: typeof import('../../packages/sdk/src/browser/replay.js') = await import(
      replayUrl
    );
    const client = sdk.createBrowserClient({
      endpoint,
      projectKey: 'pub_smoke',
      environment: 'test',
      service: 'web',
      release: 'shop-1',
      buildId: 'web-1',
    });
    client.identify('buyer_1');
    const recording = replay.startSessionReplay(client, {
      consent: true,
      layoutIntervalMs: 100,
      moveIntervalMs: 16,
    });
    return { recording, client };
  }, stack.collector);
  const { id, session, receipt } = await handle.evaluate(async ({ recording, client }) => ({
    id: recording.replayId,
    session: client.getIdentity().sessionId,
    receipt: await recording.flush(),
  }));
  expect(receipt).toMatchObject({ state: 'recording', acknowledgedChunks: 1 });
  await page.mouse.move(300, 50);
  await page.locator('#private-action').click();
  await page.getByLabel('note').fill('private-note');
  await page.locator('#ignored').click();
  await page.evaluate(async () => {
    history.pushState({}, '', '/private-route?tab=private-filter');
    const scrolled = new Promise<void>((resolve) =>
      window.addEventListener('scroll', () => resolve(), { once: true }),
    );
    window.scrollTo(0, 240);
    await scrolled;
  });
  const result = await handle.evaluate(async ({ recording, client }) => {
    const ack = await recording.stop();
    await client.close();
    return ack;
  });
  await handle.dispose();
  expect(result).toMatchObject({ state: 'stopped', pendingChunks: 0, droppedFrames: 0 });
  expect(uploads.length).toBeGreaterThanOrEqual(2);
  expect(uploads.join('')).not.toContain('private-');
  const query = '?environment=test&service=web';
  const list = await stack.api<ReplayList>('/v1/replays' + query + '&session_id=' + session);
  expect(list.items.map((item) => item.replay_id)).toEqual([id]);
  const path = '/v1/replays/' + id + query;
  const replay = await stack.api<ReplayPage>(path);
  expect(replay.summary).toMatchObject({
    ended: true,
    user_id: 'buyer_1',
    session_id: session,
    chunk_count: result.acknowledgedChunks,
  });
  const frames = replay.chunks.flatMap((chunk) => chunk.frames);
  const layout = frames[0]!;
  if (layout.type !== 'layout') throw new Error('Missing layout');
  expect(layout.boxes.map((box) => box.kind)).toEqual(['nav', 'link', 'heading', 'button']);
  expect(frames.filter((f) => f.type === 'click')).toHaveLength(1);
  expect(frames.map((f) => f.type)).toEqual(expect.arrayContaining(['move', 'navigate', 'scroll']));
  expect(frames.at(-1)?.type).toBe('end');
  const out = testInfo.outputPath('replay.html');
  await stack.cli('replays', 'play', '--service', 'web', '--id', id, '--out', out);
  expect((await stat(out)).mode & 0o777).toBe(0o600);
  const html = await readFile(out, 'utf8');
  for (const value of [session, id, 'buyer_1', 'private-']) expect(html).not.toContain(value);
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(out).href);
  await expect(page.locator('#canvas')).toBeVisible();
  await expect(page.locator('#clicks')).toHaveText('1');
  await page.locator('#events [data-type="click"]').click();
  await expect(page.locator('#events [data-type="click"]')).toHaveAttribute('aria-current', 'true');
  await page.screenshot({ path: testInfo.outputPath('player.png') });
  await page.locator('#events [data-type="navigate"]').click();
  await expect(page.locator('#page')).toHaveText('第 2 页');
  await expect(page.locator('#status')).toHaveText('页面可见');
  await page.locator('#speed').selectOption('4');
  await page.locator('#seek').press('Home');
  await page.locator('#play-toggle').click();
  await expect(page.locator('#action')).toHaveText('重播');
  await expect(page.locator('#page')).toHaveText('第 2 页');
  await expect(page.locator('#status')).toHaveText('页面可见');
  await expect(page.locator('#scroll')).toHaveText('滚动 0, 240');
  await stack.cli('replays', 'delete', '--service', 'web', '--id', id);
  await stack.api(path, { status: 404 });
});

test('records the changing public interface instead of blank rectangles, masks private fields and plays offline', async ({
  page,
  stack,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 960 });
  await page.goto(stack.origin);
  await page.setContent(`<style>*{margin:0;border:0}body{background:white}button,div,input{display:block;width:300px;height:80px;font:32px sans-serif;background:rgb(14,90,65);color:white}input{background:red}</style>
 <main data-telemetry-replay="public"><button>Order</button><input value="private-token"><div data-telemetry-mask style="background:red">private-name</div></main>
 <div>private-outside</div>`);
  const id = await page.evaluate(async (endpoint) => {
    const browserUrl = '/browser.js',
      replayUrl = '/replay.js';
    const sdk: typeof import('../../packages/sdk/src/browser.js') = await import(browserUrl);
    const replay: typeof import('../../packages/sdk/src/browser/replay.js') = await import(
      replayUrl
    );
    const client = sdk.createBrowserClient({
      endpoint,
      projectKey: 'pub_smoke',
      environment: 'test',
      service: 'web',
    });
    const rec = replay.startSessionReplay(client, { consent: true, visual: true });
    document.querySelector('button')!.textContent = 'Payment received';
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const receipt = await rec.stop();
    await client.close();
    if (receipt.state !== 'stopped') throw Error(JSON.stringify(receipt));
    return rec.replayId;
  }, stack.collector);
  const data = await stack.api<ReplayPage>('/v1/replays/' + id + '?environment=test&service=web');
  const layouts = data.chunks.flatMap((c) => c.frames).filter((f) => f.type === 'layout');
  expect(layouts[0]?.webp).toBeTruthy();
  expect(layouts).toHaveLength(2);
  expect(layouts[1]?.webp).not.toBe(layouts[0]?.webp);
  expect(JSON.stringify(data)).not.toMatch(/private-|Payment received/);
  const pixels = await page.evaluate(async (encoded) => {
    const img = new Image();
    img.src = 'data:image/webp;base64,' + encoded;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 960;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 1920, 960);
    const sample = (y: number) => Array.from(ctx.getImageData(1, y, 298, 68).data);
    return {
      area: img.naturalWidth * img.naturalHeight,
      light: sample(6).filter((c, i) => i % 4 === 0 && c > 195).length,
      red: sample(86)
        .concat(sample(166))
        .some((v, i, a) => i % 4 === 0 && v - a[i + 1]! > 90),
      outside: sample(246).some((v, i) => i % 4 === 0 && v > 215),
    };
  }, layouts[1]!.webp);
  expect(pixels.area).toBeLessThanOrEqual(1024 * 768);
  expect(pixels.light).toBeGreaterThan(250);
  expect(pixels.red).toBe(false);
  expect(pixels.outside).toBe(false);
  const out = testInfo.outputPath('visual.html');
  await stack.cli('replays', 'play', '--service', 'web', '--id', id, '--out', out);
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(out).href);
  await expect
    .poll(() =>
      page
        .locator('canvas')
        .evaluate(
          (c) => (c as HTMLCanvasElement).getContext('2d')!.getImageData(20, 20, 1, 1).data[0],
        ),
    )
    .toBeLessThan(65);
});
