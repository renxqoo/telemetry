import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';

test('operators can inspect populated dashboards, open project policy settings and save a board', async ({
  page,
}, info) => {
  const dir = await mkdtemp(join(process.env.TELEMETRY_E2E_STATE_DIR!, 'admin-'));
  const server = spawn(
    'bun',
    ['--no-env-file', 'tests/support/admin-server.ts', dir, info.project.name],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed = once(server, 'exit');
  try {
    await expect
      .poll(
        async () => {
          if (server.exitCode !== null) throw new Error('Admin test server stopped');
          return readFile(join(dir, 'session.json'), 'utf8').then(
            () => true,
            () => false,
          );
        },
        { timeout: 12000 },
      )
      .toBe(true);
    const { origin, login, password } = JSON.parse(
      await readFile(join(dir, 'session.json'), 'utf8'),
    );
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin + '/admin/');
    await page.getByLabel('账号', { exact: true }).fill(login);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByText('登录管理台', { exact: true }).click();
    const nav = (text: string) =>
      page.locator('nav').getByRole('button', { name: text, exact: true }).click();
    await expect(page.locator('.kpi').first()).toContainText('480');
    await expect(page.locator('.trend svg.recharts-surface').first()).toBeVisible();
    await nav('项目策略');
    await expect(page.getByRole('button', { name: '基础设置' })).toBeVisible();
    await nav('错误中心');
    await page.getByRole('button', { name: 'CheckoutError' }).first().click();
    await expect(page.getByText('标记解决')).toBeVisible();
    await nav('服务依赖');
    await page.locator('.edge').first().click();
    await expect(page.locator('.water')).toHaveCount(2);
    await nav('自定义看板');
    await page.getByText('新建看板').click();
    await page.getByLabel('名称', { exact: true }).fill('Core metrics');
    await page.getByText('预览变更').click();
    const copied = page.getByRole('button', { name: '复制' }).first();
    await copied.click();
    await expect(page.getByRole('button', { name: '确认提交' })).toBeEnabled();
    await page.getByText('确认提交').click();
    await page.getByText('Core metrics', { exact: true }).click();
    await expect(page.locator('.trend')).toBeVisible();
    await nav('事件分析');
    await page.getByRole('button', { name: '执行查询' }).click();
    await expect(page.getByRole('heading', { name: '查询结果' })).toBeVisible();
    await nav('日志检索');
    await page.getByRole('button', { name: '下页' }).click();
    await expect(page.locator('.pager')).toContainText('第 2 页');
    await nav('监控总览');
    await page.setViewportSize({ width: 390, height: 840 });
    await expect(page.getByLabel('菜单', { exact: true })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(390);
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await expect(page.getByText('登录管理台')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    server.kill('SIGTERM');
    await closed;
  }
});
