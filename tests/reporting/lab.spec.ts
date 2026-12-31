import { test, expect } from '@playwright/test';
import { startLab } from '../lab/start.js';

test('lab keeps browser sessions separate and links exposures, generated artwork and a failed span to its error replay', async ({
  page,
  context,
}) => {
  await using cleanup = new AsyncDisposableStack();
  const origin = await startLab(cleanup);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const row = (name: string) =>
    page
      .locator('#feed details')
      .filter({ has: page.locator('summary').filter({ hasText: name }) });
  const read = async (name: string) =>
    JSON.parse((await row(name).locator('pre').textContent()) ?? 'null');
  await page.goto(origin + '/studio?window=A');
  const artwork = /"rule_id"\s*:\s*"artwork"/;
  await expect(row('element_expose')).toHaveCount(9);
  const rule = row('element_expose').filter({ hasText: artwork });
  await expect(rule).toHaveCount(1);
  const exposure = JSON.parse((await rule.locator('pre').textContent())!);
  expect(exposure.properties).toMatchObject({ rule_id: 'artwork', rule_version: 1 });
  expect(exposure.properties.duration_ms).toBeGreaterThanOrEqual(300);
  expect(exposure.properties.visible_ratio).toBeGreaterThanOrEqual(0.5);
  await button('同意并开始录制').click();
  await expect(button('停止录制')).toBeEnabled();
  await button('落日').click();
  await button('生成作品').click();
  await expect(row('generation_succeeded')).toHaveCount(1);
  const done = await read('generation_succeeded');
  expect(done).toMatchObject({
    session: exposure.session,
    user: 'lab_alpha',
    properties: { model: 'ember' },
  });
  expect((await read('generation_submitted')).request_id).toEqual(done.request_id);
  expect((await read('lab.artwork.draw')).trace).toEqual(done.trace);
  await button('触发测试错误').click();
  await expect(row('runtime.error')).toHaveCount(1);
  await button('停止录制').click();
  await expect(page.getByText('播放本次录制', { exact: false })).toBeVisible();
  const error = await read('runtime.error');
  const failure = await read('generation_failed');
  expect(error.trace).toMatch(/^[a-f0-9]{32}$/);
  expect(failure.trace).toEqual(error.trace);
  const result = await (await page.request.get(origin + '/records')).json();
  expect(result.signals).toEqual(
    expect.arrayContaining([
      ...['lab.gateway.render', 'lab.artwork.draw'].map((name) =>
        expect.objectContaining({
          name,
          trace: done.trace,
          properties: expect.objectContaining({ status_code: 0 }),
        }),
      ),
      expect.objectContaining({
        name: 'lab.gateway.render',
        trace: error.trace,
        properties: expect.objectContaining({ status_code: 2 }),
      }),
      expect.objectContaining({
        name: 'api_request_completed',
        trace: error.trace,
        level: 'WARN',
        request_id: failure.request_id,
      }),
    ]),
  );
  await row('runtime.error').locator('summary').click();
  const popup = page.waitForEvent('popup');
  await page.getByText('定位到错误发生时刻', { exact: false }).click();
  const player = await popup;
  await expect(player.getByRole('button', { name: /跳至错误发生位置/ })).toBeVisible();
  await expect(player.getByText('离线查看 · 脱敏界面与操作')).toBeVisible();
  await player.close();
  const other = await context.newPage();
  await other.goto(origin + '/studio?window=B');
  await expect(other.locator('#feed')).toContainText('lab_beta');
  await expect(other.locator('#feed')).not.toContainText('lab_alpha');
  const second = JSON.parse(
    (await other
      .locator('#feed details')
      .filter({ hasText: 'element_expose' })
      .filter({ hasText: artwork })
      .locator('pre')
      .textContent()) ?? 'null',
  );
  expect(exposure.device).toBeTruthy();
  expect(second.session).not.toEqual(exposure.session);
  expect(second.device).toEqual(exposure.device);
  await other.getByLabel('数据范围').selectOption('all');
  await expect(other.locator('#feed')).toContainText('lab_alpha');
});

test('a rejected recording leaves the lab ready to retry without showing a previous replay as the new one', async ({
  page,
}) => {
  await using cleanup = new AsyncDisposableStack();
  const origin = await startLab(cleanup);
  await page.goto(origin + '/studio?window=A');
  const record = page.getByRole('button', { name: '同意并开始录制' });
  const stop = page.getByRole('button', { name: '停止录制' });
  await record.click();
  await stop.click();
  await expect(page.locator('#play')).toBeVisible();
  for (const status of [400, 413, 422]) {
    const previous = await page.locator('#play').getAttribute('href');
    await page.route('**/v1/ingest/replay', (route) =>
      route.fulfill({ status, headers: { 'access-control-allow-origin': origin } }),
    );
    await record.click();
    await expect(page.locator('#recordstate')).toContainText('录制出现异常');
    await expect(record).toBeEnabled();
    const updated = page.waitForResponse(origin + '/records');
    await page.getByRole('button', { name: '刷新' }).click();
    await updated;
    await expect(page.locator('#play')).toBeHidden();
    await page.unroute('**/v1/ingest/replay');
    await record.click();
    await stop.click();
    await expect(page.locator('#play')).toBeVisible();
    await expect(page.locator('#play')).not.toHaveAttribute('href', previous!);
  }
});
