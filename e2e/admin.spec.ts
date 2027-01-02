import { arb, samples } from '../tests/support/property.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';

const destinations: Record<string, string[]> = {
  数据分析: [
    '数据概览',
    '经营目标',
    '项目报表',
    '自定义看板',
    '报告中心',
    '页面分析',
    '事件分析',
    '漏斗分析',
    '留存分析',
    '路径分析',
    '更多分析',
    '用户旅程',
    '用户画像',
    '用户分群',
    '多维分析',
    '组合指标',
    '指标中心',
    '事件明细',
    'SQL 查询',
  ],
  应用监控: [
    '监控总览',
    '服务监控',
    '错误中心',
    '链路性能',
    'AI 观测',
    '服务依赖',
    '日志检索',
    '异常样本',
    '告警规则',
    '投递分析',
    '会话回放',
    '版本与 SourceMap',
  ],
  数据管理: [
    '接入中心',
    '应用与服务',
    '环境管理',
    '接入凭证',
    '实时调试',
    '接入诊断',
    '数据盘点',
    '事件治理',
    '质量巡检',
    '账号与组织',
    '项目策略',
  ],
  系统管理: ['项目管理', '成员授权', '操作审计', '平台状态', '平台设置'],
};
async function navigate(page: Page, label: string) {
  const space = Object.keys(destinations).find((s) => destinations[s].includes(label))!;
  await page.getByRole('button', { name: space, exact: true }).click();
  await page.locator('nav').getByRole('button', { name: label, exact: true }).click();
}
const test = base.extend<{ adminPage: Page; operations: boolean | 'pages' }>({
  operations: [false, { option: true }],
  adminPage: async ({ page, operations }, use, info) => {
    const dir = await mkdtemp(join(process.env.TELEMETRY_E2E_STATE_DIR!, 'admin-'));
    const server = spawn(
      'bun',
      [
        '--no-env-file',
        'tests/support/admin-server.ts',
        dir,
        info.project.name,
        ...(operations ? ['0', operations === 'pages' ? 'pages' : 'operations'] : []),
      ],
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
      await page.getByRole('button', { name: '显示密码', exact: true }).click();
      await expect(page.getByLabel('密码', { exact: true })).toHaveAttribute('type', 'text');
      await page.getByRole('button', { name: '隐藏密码', exact: true }).click();
      await expect(page.getByLabel('密码', { exact: true })).toHaveAttribute('type', 'password');
      await page.getByText('登录管理台', { exact: true }).click();
      await use(page);
      expect(errors).toEqual([]);
    } finally {
      server.kill('SIGTERM');
      await closed;
    }
  },
});
test('桌面侧栏开关和移动菜单不会同时显示，切换窗口后仍可导航', async ({ adminPage: page }) => {
  const toggle = page.getByRole('button', { name: '折叠侧栏' });
  const menu = page.getByRole('button', { name: '菜单', exact: true });
  await page.setViewportSize({ width: 901, height: 768 });
  await expect(toggle).toBeVisible();
  await expect(menu).toBeHidden();
  await expect(page.getByRole('navigation')).toBeVisible();
  await page.setViewportSize({ width: 900, height: 768 });
  await expect(toggle).toBeHidden();
  await menu.click();
  await expect(page.getByRole('navigation')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(menu).toBeHidden();
  await expect(toggle).toBeEnabled();
  await navigate(page, '事件分析');
  await expect(page.getByRole('heading', { name: '事件分析', exact: true })).toBeVisible();
});

test('operators can inspect populated dashboards, open project policy settings and save a board', async ({
  adminPage: page,
}) => {
  const nav = (text: string) => navigate(page, text);
  await expect(page.getByRole('heading', { name: '数据概览' })).toBeVisible();
  await expect(page.getByText('当前范围没有浏览器事件')).toBeVisible();
  const cards = page.locator('.bi-kpi');
  await expect(cards.nth(0)).toContainText('480');
  await expect(cards.nth(1)).toContainText('7');
  await expect(cards.nth(2)).toContainText('68.57');
  await expect(cards.nth(1)).toContainText('访客数');
  await expect(page.locator('article')).not.toContainText(
    /去重标识|每标识|在所选时段内去重|请勿直接相加|拖选时间段放大/,
  );
  await expect(page.getByRole('button', { name: '接入验证', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '接入验证', exact: true }).click();
  await expect(page.getByLabel('事件名', { exact: true })).toHaveValue('smoke_event');
  await page.getByRole('button', { name: '分组对比' }).click();
  await expect(page.getByRole('button', { name: '1 · api' })).toBeVisible();
  await expect(page.getByRole('button', { name: '2 · web' })).toBeVisible();
  const exported = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出分组' }).click();
  const csv = await readFile(await (await exported).path(), 'utf8');
  expect(csv).toContain('"api","api","320"');
  expect(csv).toContain('"web","web","160"');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await page.getByRole('button', { name: '添加条件' }).click();
  await page.getByLabel('筛选值 1').selectOption('web');
  await page.getByRole('button', { name: '应用条件' }).click();
  await expect(cards.nth(0)).toContainText('160');
  await expect(cards.nth(1)).toContainText('7');
  await cards.nth(1).click();
  await expect(page.getByRole('heading', { name: '访客数趋势' })).toBeVisible();
  await page.getByLabel('服务', { exact: true }).selectOption('web');
  await nav('漏斗分析');
  await page.getByLabel('步骤 1 服务').selectOption('api');
  await page.getByLabel('步骤 1 服务').selectOption('');
  await page.getByLabel('步骤 1 事件', { exact: true }).selectOption('smoke_event');
  await page.getByLabel('步骤 2 事件', { exact: true }).selectOption('smoke_event');
  const funnel = page.waitForRequest(
    (r) => r.url().endsWith('/v1/analytics/funnel') && r.method() === 'POST',
  );
  await page.getByRole('button', { name: '执行查询' }).click();
  expect((await funnel).postDataJSON().steps).toMatchObject([
    { service: 'web' },
    { service: 'web' },
  ]);
  await expect(page.getByText(/整体转化率/)).toBeVisible();
  await page.getByLabel('服务', { exact: true }).selectOption('');
  await nav('数据概览');
  await page.getByLabel('时间范围', { exact: true }).selectOption('近 30 天');
  await expect(page.getByRole('button', { name: '按天', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(cards.first()).toContainText('480');
  await nav('监控总览');
  await expect(page.getByText(/本页仅展示所选区间最后 7 天/)).toBeVisible();
  await page.getByLabel('时间范围', { exact: true }).selectOption('近 1 小时');
  await expect(page.locator('.kpi').first()).toContainText('480');
  await expect(page.locator('.trend svg.recharts-surface').first()).toBeVisible();
  await page.getByRole('button', { name: '折叠侧栏' }).click();
  await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible();
  await page.getByRole('button', { name: '展开侧栏' }).click();
  await page.clock.install();
  await page.getByLabel('自动刷新', { exact: true }).selectOption('15 秒');
  await page.getByRole('button', { name: '放大图表' }).first().click();
  await expect(page.getByRole('dialog').locator('.recharts-surface').first()).toBeVisible();
  await page.clock.fastForward(16000);
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: '个人安全' }).click();
  const current = page.getByLabel('当前密码', { exact: true });
  await current.fill('not-submitted');
  await page.getByRole('button', { name: '切换主题' }).click();
  await expect(current).toHaveValue('not-submitted');
  await nav('监控总览');
  await page.getByLabel('自动刷新', { exact: true }).selectOption('30 秒');
  await page.getByRole('button', { name: '复制脱敏链接' }).click();
  await expect(page.getByLabel('自动刷新', { exact: true })).toHaveValue('30 秒');
  await page.getByLabel('自动刷新', { exact: true }).selectOption('暂停刷新');
  await nav('项目策略');
  await expect(page.getByRole('button', { name: '基础设置' })).toBeVisible();
  await nav('错误中心');
  await page.getByRole('button', { name: 'CheckoutError' }).first().click();
  await expect(page.getByText('标记解决')).toBeVisible();
  await nav('服务依赖');
  await page.getByLabel('服务', { exact: true }).selectOption('web');
  await page.getByRole('button', { name: /web 调用 api .*样例链路/ }).click();
  await expect(page.locator('.water')).toHaveCount(2);
  await expect(page.locator('.water').filter({ hasText: 'GET /checkout' })).toBeVisible();
  await expect(page.locator('.water').filter({ hasText: 'POST /payments' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: '服务依赖图' })).toBeVisible();
  await expect(page.getByLabel('服务', { exact: true })).toHaveValue('web');
  await page.getByLabel('服务', { exact: true }).selectOption('');
  await nav('自定义看板');
  await page.getByText('新建看板').click();
  await page.getByLabel('名称', { exact: true }).fill('Core metrics');
  await page.goBack();
  await expect(page).toHaveURL(/#boards$/);
  await expect(page.getByRole('button', { name: '继续编辑' })).toBeVisible();
  await page.getByRole('button', { name: '继续编辑' }).click();
  await expect(page.getByLabel('名称', { exact: true })).toHaveValue('Core metrics');
  await page.getByText('预览变更').click();
  const copied = page.getByRole('button', { name: '复制' }).first();
  await copied.click();
  await expect(page.getByRole('button', { name: '确认提交' })).toBeEnabled();
  await page.getByRole('button', { name: '确认提交', exact: true }).click();
  await page.getByRole('button', { name: 'Core metrics', exact: true }).click();
  await expect(page.locator('.trend')).toBeVisible();
  await nav('事件分析');
  await page.getByRole('button', { name: '刷新结果' }).click();
  await expect(page.getByRole('heading', { name: '查询结果' })).toBeVisible();
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await action('配置指标').click();
  await page
    .locator('.metric-shelf')
    .getByText('访客数', { exact: true })
    .dragTo(page.locator('.drop-metric'));
  await expect(page.getByLabel('分析指标')).toHaveValue('unique_users');
  await action('常用模板').click();
  await page.getByRole('button', { name: /用户行为/ }).click();
  await action('行为轨迹').first().click();
  await expect(page.locator('.journey li').first()).toBeVisible();
  await expect(page.getByText('该用户尚无画像')).toBeVisible({ timeout: 2000 });
  await nav('事件分析');
  await action('组合指标').click();
  await action('人均次数模板').click();
  await page.getByLabel('第 1 项 事件 1', { exact: true }).selectOption('smoke_event');
  await page.getByLabel('第 2 项 事件 1', { exact: true }).selectOption('smoke_event');
  await action('执行查询').click();
  await expect(page.locator('.formula-result > strong')).toContainText('68.57');
  await action('保存到看板').click();
  await page.getByLabel('报告名称', { exact: true }).fill('用户人均');
  await page.getByLabel('看板名称', { exact: true }).fill('分析简报');
  await page.getByLabel('可见范围').selectOption('project');
  await page.getByRole('checkbox').check();
  await action('保存并打开看板').click();
  await expect(page.locator('.formula-result > strong')).toContainText('68.57');
  await action('收藏').click();
  await expect(action('已收藏')).toBeVisible();
  await action('分享看板').click();
  const shared = await page.getByLabel('看板链接').inputValue();
  await action('关闭侧窗').click();
  await nav('自定义看板');
  await action('我的收藏').click();
  await expect(action('分析简报')).toBeVisible();
  await expect(action('Core metrics')).toHaveCount(0);
  await page.goto(shared);
  await page.reload();
  await expect(page.locator('.formula-result > strong')).toContainText('68.57');
  await action('继续分析').click();
  await expect(page.getByLabel('第 2 项 指标')).toHaveValue('unique_users');
  await action('执行查询').click();
  await expect(page.locator('.formula-result > strong')).toContainText('68.57');
  await page.getByLabel('运算方式').selectOption('add');
  await expect(page.locator('.formula-result')).toHaveCount(0);
  await action('保存到看板').click();
  await page.getByLabel('报告名称', { exact: true }).fill('两个指标合计');
  await page.getByLabel('保存位置', { exact: true }).selectOption('replace', { timeout: 4000 });
  await page.getByRole('checkbox').check();
  await action('保存并打开看板').click();
  await expect(page.locator('.formula-result > strong')).toHaveText('487');
  await expect(page.getByRole('heading', { name: '两个指标合计' })).toBeVisible();
  await action('继续分析').click();
  await nav('质量巡检');
  await action('执行查询').click();
  await expect(page.locator('.quality-score')).toContainText('100 / 100');
  await expect(page.getByText('样本中没有浏览器事件，暂无地域解析结果')).toBeVisible();
  await nav('日志检索');
  await page.getByRole('button', { name: '下页' }).click();
  await expect(page.locator('.pager')).toContainText('第 2 页');
  await nav('项目报表');
  await expect(page.getByText('当前项目和环境未配置报表')).toBeVisible();
});

test('移动端可逐页查看所有报表和监控页面，并退出到响应式登录页', async ({ adminPage: page }) => {
  const nav = (text: string) => navigate(page, text);
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await nav('监控总览');
  await page.getByLabel('时间范围', { exact: true }).selectOption('近 1 小时');
  for (const [space, names] of Object.entries(destinations)) {
    await action(space).click();
    expect(await page.locator('nav button').allTextContents()).toEqual(names);
  }
  await page.setViewportSize({ width: 390, height: 840 });
  const menu = page.getByLabel('菜单', { exact: true });
  await menu.click();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  for (const label of [...Object.values(destinations).flat(), '个人安全']) {
    await menu.click();
    if (label === '个人安全') await page.getByRole('button', { name: label, exact: true }).click();
    else await nav(label);
    await expect(page.locator('h1')).toHaveText(label);
    await expect(page.locator('nav')).toBeHidden();
    await expect(page.locator('article .animate-spin')).toHaveCount(0);
    await expect(page.locator('article [role=alert]')).toHaveCount(0);
    const overflow = await page
      .locator('article')
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, label).toBeLessThanOrEqual(1);
    if (label === '错误中心') {
      const error = page.getByRole('row').filter({ hasText: 'CheckoutError' }).first();
      await expect(error).toContainText('timeout');
      const bounds = await error.evaluate((el) =>
        Array.from(el.children, (cell) => cell.getBoundingClientRect().right),
      );
      expect(Math.max(...bounds)).toBeLessThanOrEqual(390);
    }
  }
  await expect(page.getByLabel('菜单', { exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByText('登录管理台')).toBeVisible();
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1366, height: 768 });
  const illustration = page.locator('.signin-art');
  await expect(illustration).toBeVisible();
  const artwork = await illustration.evaluate(async (el) => {
    const image = new Image();
    image.src = getComputedStyle(el).backgroundImage.match(/url\("([^"]+)"\)/)?.[1] ?? '';
    await image.decode();
    return image.currentSrc;
  });
  expect(new URL(artwork).origin).toBe(new URL(page.url()).origin);
  expect((await page.request.get(artwork)).headers()['content-type']).toMatch(/^image\//);
});

test('builds a private event board, exports full-window counts and enters presentation mode', async ({
  adminPage: page,
}) => {
  const action = (name: string) => page.getByRole('button', { name, exact: true });
  await action('自定义看板').click();
  await action('使用模板').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /交易分析/ }).click();
  await expect(dialog.getByText(/没有包含数值属性的事件/)).toBeVisible();
  await expect(action('使用模板并调整')).toBeDisabled();
  await dialog.getByRole('button', { name: /事件运营/ }).click();
  await page.getByLabel('模板事件', { exact: true }).selectOption('smoke_event');
  await action('使用模板并调整').click();
  await expect(page.getByLabel('名称', { exact: true })).toHaveValue('事件运营 · 接入验证');
  await action('预览变更').click();
  await action('确认提交').click();
  await expect(page.getByRole('heading', { name: '事件运营 · 接入验证' })).toBeVisible();
  await expect(page.getByText(/私有 · 版本 1/)).toBeVisible();
  const totals = page.locator('.board-total strong');
  await expect(totals).toHaveText(['480', '7', '68.57', '480']);
  const users = page
    .locator('.board-grid .panel')
    .filter({ has: page.getByRole('heading', { name: '用户覆盖' }) });
  await expect(users).toContainText('接入验证 · 发生时间');
  await expect(users).toContainText('按平台分组');
  const file = page.waitForEvent('download');
  await action('导出看板').click();
  const csv = await readFile(await (await file).path(), 'utf8');
  expect(csv).toContain('"用户覆盖","访客数","","7"');
  expect(csv).toContain('"smoke_event","发生时间","平台"');
  expect(csv.trim().split('\r\n')).toHaveLength(5);
  await action('演示模式').click();
  await expect(page.locator('nav')).toBeHidden();
  await expect(action('编辑布局')).toBeHidden();
  await expect(action('退出演示')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(action('编辑布局')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.locator('article').evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: '继续分析' }).nth(1).click();
  await expect(page.getByLabel('分析指标')).toHaveValue('unique_users');
  await expect(page.getByLabel('事件名', { exact: true })).toHaveValue('smoke_event');
});

test('keeps onboarding editable when a proxy weakens project ETags, separates read access, and inspects the live event feed', async ({
  adminPage: page,
}) => {
  const opaque = samples(7029, 8, arb.hex(16));
  let revision = 0;
  await page.route('**/v1/admin/projects/*', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const headers = response.headers();
    if (headers.etag)
      headers.etag =
        revision++ === 0 ? 'W/' + headers.etag : 'W/"' + opaque[revision % opaque.length] + '"';
    await route.fulfill({ response, headers });
  });
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const nav = (name: string) => navigate(page, name);
  await nav('接入中心');
  await expect(page.getByRole('heading', { name: '接入概况' })).toBeVisible();
  await page.getByRole('button', { name: /服务端接入.*开始接入/ }).click();
  const dialog = page.getByRole('dialog');
  await click('Go');
  await expect(dialog.getByRole('checkbox', { name: '上报事件和异常' })).toBeChecked();
  await page.getByLabel('凭证名称', { exact: true }).fill('报表上传');
  await click('预览变更');
  await click('确认提交');
  await expect(dialog.getByText(/telemetry.New\(/)).toBeVisible();
  await expect(dialog.locator('pre')).toContainText('smoke_event');
  await expect(dialog.getByText(/暂未查到近 24 小时/)).toBeVisible();
  await click('关闭');
  await nav('接入凭证');
  await page.getByRole('button', { name: /^服务端凭证/ }).click();
  const row = page.getByRole('row').filter({ hasText: '报表上传' });
  await row.getByRole('button', { name: '管理' }).click();
  await click('停用');
  await click('预览变更');
  await click('确认提交');
  await expect(row).toContainText('已停用');
  await page.getByRole('button', { name: /^API 查询凭证/ }).click();
  await expect(page.getByText('reader', { exact: true })).toBeVisible();
  await expect(page.getByText('报表上传', { exact: true })).toHaveCount(0);
  await nav('实时调试');
  const sample = page.locator('.debug-stream button').filter({ hasText: 'smoke_event' }).first();
  await expect(sample).toBeVisible();
  await click('暂停监听');
  await sample.click();
  await expect(dialog.getByRole('heading', { name: '事件属性' })).toBeVisible();
  await page.keyboard.press('Escape');
  await click('清空视图');
  await expect(sample).toHaveCount(0);
  await nav('环境管理');
  await click('新建环境');
  await dialog.getByLabel('环境名称').fill('预发布');
  await dialog.getByLabel('环境标识').fill('staging');
  await click('预览变更');
  await click('确认提交');
  await expect(page.getByRole('row').filter({ hasText: 'staging' })).toContainText('待授权');
  await nav('接入中心');
  await page.getByRole('button', { name: /浏览器接入.*开始接入/ }).click();
  await expect(
    dialog.getByLabel('环境', { exact: true }).locator('option', { hasText: '预发布' }),
  ).toHaveCount(1);
  await click('+ 新建应用');
  await dialog.getByLabel('应用名称').fill('商城');
  await dialog.getByLabel('服务标识').fill('storefront');
  await dialog.getByLabel('允许来源 1').fill('https://shop.example.com');
  await click('预览变更');
  await click('确认提交');
  await expect(dialog.getByText(/当前成员尚未获得/)).toBeVisible();
  await click('关闭');
  await nav('应用与服务');
  await expect(page.getByRole('row').filter({ hasText: 'storefront' })).toContainText('商城');
});

test('BI saves a scoped funnel, drills saved steps, builds a cohort and reuses a pivot', async ({
  adminPage: page,
}) => {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const nav = (label: string) => navigate(page, label);
  const set = (name: string, value: string) =>
    page.getByLabel(name, { exact: true }).selectOption(value);
  const board = async (name: string) => {
    await click('保存到看板');
    await page.getByLabel('报告名称', { exact: true }).fill(name);
    await page.getByLabel('看板名称', { exact: true }).fill(name + '简报');
    await click('保存并打开看板');
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 3500 });
  };
  await nav('路径分析');
  await set('会话间隔单位', '1');
  await expect(page.getByLabel('会话间隔', { exact: true })).toHaveValue('1800');
  await page.getByLabel('会话间隔', { exact: true }).fill('30');
  await expect(page.getByRole('button', { name: '执行查询' })).toBeDisabled();
  await set('节点类型', 'route');
  await page.getByLabel('锚点路径').fill('/checkout');
  await set('节点类型', 'event');
  await set('节点类型', 'route');
  await expect(page.getByLabel('锚点路径')).toHaveValue('');
  await set('节点类型', 'event');
  await set('锚点事件', 'smoke_event');
  await page.getByLabel('会话间隔', { exact: true }).fill('1800');
  await click('执行查询');
  await expect(page.locator('.flow-map')).toBeVisible();
  await click('热门路径');
  await expect(page.getByText('行为顺序', { exact: true })).toBeVisible();
  await click('路径流向');
  const pathDrill = page.waitForRequest(
    (r) => r.url().endsWith('/v1/analytics/path') && r.method() === 'POST',
  );
  await page
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name: '1 → 2', exact: true }) })
    .filter({ hasText: /接入验证\s*接入验证/ })
    .getByRole('button', { name: '查看名单', exact: true })
    .click();
  expect((await pathDrill).postDataJSON().drilldown).toMatchObject({
    step: 2,
    previous_node: 'smoke_event',
    node: 'smoke_event',
  });
  await expect(page.getByText(/匹配成员/)).toBeVisible();
  await nav('漏斗分析');
  await set('步骤 1 事件', 'smoke_event');
  await set('步骤 2 事件', 'smoke_event');
  await expect(page.getByLabel('转化窗口', { exact: true })).toHaveValue('1');
  await click('执行查询');
  await expect(page.getByText(/整体转化率/)).toBeVisible();
  await click('编辑条件');
  await expect(page.getByLabel('步骤 1 事件', { exact: true })).toHaveValue('smoke_event');
  await board('访问转化');
  await expect(page.getByText(/整体转化率/)).toBeVisible();
  await page.getByTitle('查看到达名单').first().click();
  await expect(page.getByText(/匹配成员/)).toBeVisible();
  await click('保存为分群');
  await page.getByLabel('分群标识', { exact: true }).fill('visitors');
  await click('确认保存');
  await expect(page.locator('h1')).toHaveText('报告中心');
  await nav('留存分析');
  await set('时间范围', '近 1 小时');
  await set('起始事件', '');
  await expect(page.getByRole('button', { name: '执行查询' })).toBeDisabled();
  await set('起始事件', 'smoke_event');
  await set('回访事件', 'smoke_event');
  await click('执行查询');
  await expect(page.locator('.cohort tbody')).toContainText('观察中');
  await expect(page.locator('.cohort tbody tr').first().locator('td').last()).toHaveText('—');
  await board('回访观察');
  await expect(page.locator('.cohort tbody')).toContainText('观察中');
  await nav('用户分群');
  await click('新建行为分群');
  await page.getByLabel('分群标识', { exact: true }).fill('repeat_visits');
  await set('事件 1', 'smoke_event');
  await page.getByLabel('次数', { exact: true }).fill('2');
  await click('预览变更');
  await expect(page.getByText(/至少 2 次/)).toBeVisible();
  await click('确认提交');
  await expect(page.getByText('7 人', { exact: true })).toBeVisible();
  await click('分析该人群');
  await expect(page.locator('.bi-kpi').first()).toContainText('480');
  await nav('多维分析');
  await set('列维度', 'source');
  await expect(page.locator('.cohort tbody')).toContainText('320');
  await board('交叉复盘');
  await click('设为业务首页');
  await nav('数据概览');
  await expect(page.getByRole('heading', { name: '交叉复盘', exact: true })).toBeVisible();
  await page.getByLabel('联动值').fill('1.0.0');
  await click('应用筛选');
  await expect(page.locator('.cohort tbody')).toContainText('160');
  await expect(page.locator('.cohort tbody')).not.toContainText('320');
  await click('清除联动');
  await page.locator('.cohort').getByRole('button', { name: '320', exact: true }).click();
  await expect(page.locator('.bi-kpi').first()).toContainText('320');
  await nav('指标中心');
  await page.getByLabel('搜索指标').fill('访问转化');
  await click('搜索');
  await expect(page.getByText('交叉复盘', { exact: true })).toHaveCount(0);
  await click('复用');
  await expect(page.locator('h1')).toHaveText('漏斗分析');
  await expect(page.getByLabel('步骤 2 事件', { exact: true })).toHaveValue('smoke_event');
});

test('快速定位事件名称不应误查请求 ID', async ({ adminPage: page }) => {
  for (const name of [...samples(7017, 2, (rng) => 'smoke_' + arb.hex(7)(rng)), 'smoke_event']) {
    await page.getByRole('button', { name: '快速定位' }).click();
    await page.getByRole('dialog').getByRole('combobox').fill(name);
    await page.getByRole('option', { name: '按事件名称查明细 · ' + name }).click({ timeout: 2500 });
    await expect(page.getByRole('heading', { name: '事件明细' })).toBeVisible();
    await expect(page.getByPlaceholder('名称', { exact: true })).toHaveValue(name);
  }
  await expect(
    page.getByRole('table').getByText('smoke_event', { exact: true }).first(),
  ).toBeVisible();
});

test('漏斗离开后返回不丢步骤、结果和草稿，改变范围不展示旧结果', async ({ adminPage: page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const first = page.getByLabel('步骤 1 事件', { exact: true });
  await navigate(page, '漏斗分析');
  await first.selectOption('smoke_event');
  for (const view of [
    '路径分析',
    ...samples(9964, 3, arb.constantFrom('路径分析', '事件分析', '留存分析')),
  ]) {
    await navigate(page, view);
    await navigate(page, '漏斗分析');
    await expect(first).toHaveValue('smoke_event', { timeout: 2000 });
  }
  await page.getByLabel('步骤 2 事件', { exact: true }).selectOption('smoke_event');
  await button('执行查询').click();
  await expect(page.getByText(/整体转化率/)).toBeVisible();
  await navigate(page, '路径分析');
  await page.goBack();
  await expect(page.getByText(/整体转化率/)).toBeVisible();
  await page.getByLabel('时间范围', { exact: true }).selectOption('近 24 小时');
  await expect(page.getByText(/整体转化率/)).toHaveCount(0);
  await expect(page.getByText(/条件已更改/)).toBeVisible();
  await button('重置分析').click();
  await expect(first).toHaveValue('');
});
test('新项目业务概览可配置，留存默认看完整七天，报告中心能找回分析', async ({
  adminPage: page,
}) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('业务概览').click({ timeout: 2500 });
  await expect(button('选择业务看板')).toBeVisible();
  await button('采集概览').click();
  await expect(page.locator('.bi-kpi').first()).toContainText('480');
  for (const via of [
    '采集概览',
    ...samples(7018, 2, arb.constantFrom('路径分析', '事件分析', '漏斗分析')),
  ]) {
    if (via !== '采集概览') await navigate(page, via);
    await navigate(page, '留存分析');
    await expect(page.getByLabel('时间范围', { exact: true })).toHaveValue('最近 7 个完整日');
    await expect(page.getByText(/建组日期 /)).toBeVisible();
  }
  await navigate(page, '报告中心');
  const jobs = page.waitForRequest(
    (r) =>
      r.url().includes('/analytics/jobs?') &&
      new URL(r.url()).searchParams.get('subscriptions') === 'true',
  );
  await button('我的订阅').click();
  await jobs;
  await button('我的分析').click();
  await expect(page.getByLabel('搜索指标')).toBeVisible();
});

test('窄屏事件排行无需横滑就能看变化率，并能展开其他指标', async ({ adminPage: page }) => {
  const ranking = page.locator('.bi-ranking');
  const first = ranking.getByRole('row').nth(1);
  for (const width of [...samples(7019, 4, arb.int(370, 430)), 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(first.getByRole('cell')).toHaveCount(3, { timeout: 3000 });
    await expect(ranking.getByRole('button', { name: '按变化率排序' })).toBeVisible();
    await expect(ranking.locator('.gridscroll')).toBeVisible();
    expect(
      await ranking.locator('.gridscroll').evaluate((e) => e.scrollWidth - e.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await ranking.getByRole('button', { name: '显示全部列' }).click();
  await expect(ranking.getByRole('button', { name: '按访客数排序' })).toBeVisible();
  await ranking.getByRole('button', { name: '收起次要列' }).click();
  await expect(first.getByRole('cell')).toHaveCount(3);
  await page.route('**/v1/console/session', async (route) => {
    const response = await route.fetch();
    const profile = await response.json();
    profile.projects[0].environments.push('production');
    await route.fulfill({ response, json: profile });
  });
  await page.reload();
  const env = page.getByLabel('环境', { exact: true });
  await env.selectOption('production');
  const space = await env.evaluate((select: HTMLSelectElement) => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    const style = getComputedStyle(select);
    ctx.font = style.font;
    return (
      select.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight) -
      ctx.measureText(select.selectedOptions[0].text).width
    );
  });
  expect(space).toBeGreaterThanOrEqual(16);
  expect(
    await page.locator('header').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
});
test('路径的重复折叠和事件排除同时生效', async ({ adminPage: page }) => {
  await navigate(page, '路径分析');
  await page.getByLabel('锚点事件', { exact: true }).selectOption('smoke_event');
  const collapse = page.getByRole('checkbox', { name: '合并相邻重复节点' });
  for (const checked of samples(7020, 4, arb.boolean())) await collapse.setChecked(checked);
  await collapse.check();
  await page.getByRole('button', { name: '查找排除技术事件' }).click();
  await page.getByPlaceholder('输入名称或标识').fill('technical_ping');
  await page.getByRole('button', { name: '使用标识「technical_ping」' }).click();
  const result = page.waitForResponse(
    (r) => r.url().endsWith('/v1/analytics/path') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '执行查询' }).click();
  const path = await result;
  expect(path.request().postDataJSON()).toMatchObject({
    collapse_repeats: true,
    filters: [{ field: 'name', op: 'neq', value: 'technical_ping' }],
  });
  expect(path.status()).toBe(200);
});

test.describe('产品运营', () => {
  test.use({ operations: true });
  test('API 激活看板可保存重开，且直接请求和经密钥创建的转化分别计算', async ({
    adminPage: page,
  }) => {
    const action = (name: string) => page.getByRole('button', { name, exact: true });
    await navigate(page, '自定义看板');
    await action('使用模板').click();
    await page.getByRole('button', { name: /API 激活/ }).click();
    await action('使用模板并调整').click();
    await page.getByLabel('名称', { exact: true }).fill('新用户激活路径');
    await action('预览变更').click();
    await action('确认提交').click();
    await expect(page.getByText(/整体转化率.*66.67%.*2 \/ 3 人/)).toBeVisible();
    await expect(page.getByText(/整体转化率.*33.33%.*1 \/ 3 人/)).toBeVisible();
    await page.reload();
    await action('新用户激活路径').click();
    await expect(page.getByText(/整体转化率.*66.67%.*2 \/ 3 人/)).toBeVisible();
    await expect(page.getByText(/整体转化率.*33.33%.*1 \/ 3 人/)).toBeVisible();
    await navigate(page, '漏斗分析');
    await page.setViewportSize({ width: 390, height: 844 });
    await action('充值到账').click();
    const payment = page.getByRole('group', { name: '步骤 3', exact: true });
    const titleEnd = await payment
      .getByText('选择支付方式', { exact: true })
      .evaluate((el) => el.getBoundingClientRect().right);
    const moveStart = await payment
      .getByRole('button', { name: '上移步骤 3' })
      .evaluate((el) => el.getBoundingClientRect().left);
    expect(titleEnd).toBeLessThanOrEqual(moveStart);
    const step = page.getByRole('group', { name: '步骤 5', exact: true });
    expect(await step.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(
      await step.getByLabel('步骤 5 服务').evaluate((el) => el.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(390);
    await expect(page.getByLabel('步骤 5 事件', { exact: true })).toHaveValue('recharge_credited');
    await action('执行查询').click();
    await expect(page.getByText(/整体转化率.*50.00%.*1 \/ 2 人/)).toBeVisible();
  });
  test('国家内去重、城市下钻、访问时间和解析成功率使用同一批浏览器事件', async ({
    adminPage: page,
  }) => {
    const country = page.getByRole('button', { name: '分析地域 中国', exact: true });
    await expect(country).toContainText('1 位访客');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '查看解析来源' }).click();
    const sources = page.getByLabel('地域解析来源', { exact: true });
    await expect(sources).toContainText('本地解析 2 条');
    await expect(sources).toContainText('可信代理 1 条');
    await expect(sources).toContainText('缺少客户端地址 1 条');
    await expect(sources).toContainText('75.00%');
    expect(await sources.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page
      .getByRole('group', { name: '地域层级' })
      .getByRole('button', { name: '城市' })
      .click();
    const city = page.getByRole('button', { name: '分析地域 中国 / GD / Shenzhen' });
    await expect(city).toContainText('1 位访客');
    expect(
      await page.locator('.geo-rank').evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1366, height: 900 });
    await city.click();
    await expect(page.locator('.conditions')).toContainText('Shenzhen');
    await expect(page.locator('.bi-kpi').first()).toContainText('2');
    await navigate(page, '用户画像');
    await page.getByLabel('用户 ID', { exact: true }).fill('geo-reader');
    await page.locator('form.filters').getByRole('button', { name: '查询', exact: true }).click();
    const visits = page.getByLabel('所选时段内的浏览器访问地域');
    await expect(visits.locator('b')).toHaveText(['中国 / GD / Shenzhen', '中国 / SH / Shanghai']);
    await navigate(page, '质量巡检');
    await page.getByRole('button', { name: '执行查询', exact: true }).click();
    const geography = page.getByRole('region', { name: '地域解析', exact: true });
    await expect(geography).toContainText('75.00%');
    await expect(geography).toContainText('缺少客户端地址 1 条');
    const releases = page.getByRole('region', { name: '版本采集完整性' });
    const browser = releases.getByRole('row').filter({ hasText: '浏览器' });
    await expect(browser.getByRole('cell').nth(3)).toHaveText('4');
    await releases.getByRole('button', { name: '入库时差', exact: true }).click();
    await expect(releases.getByRole('columnheader').last()).toContainText('最大时差');
    await expect(browser.getByRole('cell').last()).toHaveText('3 分');
  });
});

test('服务监控窄屏能对比延迟，查看失败操作后仍只展示失败记录', async ({ adminPage: page }) => {
  await navigate(page, '服务监控');

  const comparison = page.getByLabel('服务对比', { exact: true });
  for (const width of [...samples(7002, 4, arb.int(370, 430)), 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(comparison.getByRole('button').first()).toContainText('web');
    expect(await comparison.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    );
  }
  await comparison.getByRole('button').first().click();
  await expect(page.getByLabel('服务', { exact: true })).toHaveValue('web');
  await page.getByRole('button', { name: '只看失败', exact: true }).click();
  const operation = page.getByRole('button', { name: 'GET /checkout', exact: true });
  await expect(operation.locator('xpath=ancestor::tr')).toContainText('70');
  await operation.click();
  await expect(page.getByLabel('状态码', { exact: true })).toHaveValue('2');
  await expect(page.getByText('本页 70 条', { exact: true })).toBeVisible();
  const statuses = page.locator('.span-detail tbody td[data-field="status_code"]');
  await expect(statuses).toHaveText(Array.from({ length: 70 }, () => '错误'));
  for (const panel of ['.operation-ranking', '.span-detail']) {
    const table = page.locator(panel + ' .gridscroll');
    expect(await table.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.getByRole('button', { name: /大于 25 ms，至多 50 ms/ }).click();
  await expect(statuses).toHaveText(Array.from({ length: 22 }, () => '错误'));
  const values = await page.locator('.span-detail td[data-field="duration_ms"]').allTextContents();
  expect(values.every((v) => Number(v) > 25 && Number(v) <= 50)).toBe(true);
  expect(values).toContain('50');
  await page.getByRole('button', { name: '清除耗时' }).click();
  await expect(statuses).toHaveCount(70);
});

test('漏斗多条件不挤占相邻步骤，窄屏移除条件后仍可按步骤查询', async ({ adminPage: page }) => {
  await navigate(page, '漏斗分析');
  const step = page.getByRole('group', { name: '步骤 2', exact: true });
  const add = step.getByRole('button', { name: '添加筛选条件' });
  await page.getByLabel('步骤 1 事件', { exact: true }).selectOption('smoke_event');
  await page.getByLabel('步骤 2 事件', { exact: true }).selectOption('smoke_event');
  await add.click();
  await step.getByLabel('字段', { exact: true }).fill('service');
  await step.getByLabel('值', { exact: true }).fill('web');
  await add.click();
  const services = await page
    .getByLabel(/^步骤 [12] 服务$/)
    .evaluateAll((fields) => fields.map((field) => field.getBoundingClientRect().left));
  expect(services).toHaveLength(2);
  expect(Math.abs(services[0] - services[1])).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 390, height: 844 });
  const second = step.getByRole('group', { name: '筛选条件 2' });
  await second.getByLabel('运算符').selectOption('in');
  expect(await step.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await second.getByRole('button', { name: '移除筛选条件' }).click();
  await expect(step.getByLabel('值', { exact: true })).toHaveValue('web');
  const query = page.waitForRequest(
    (r) => r.url().endsWith('/v1/analytics/funnel') && r.method() === 'POST',
  );
  await page.getByRole('button', { name: '执行查询' }).click();
  const { steps } = (await query).postDataJSON();
  expect(steps[0]).not.toHaveProperty('filters');
  expect(steps[1].filters).toEqual([{ field: 'service', op: 'eq', value: 'web' }]);
  await expect(page.getByText(/整体转化率/)).toBeVisible();
});

test('接入中心固定操作列完整显示操作按钮', async ({ adminPage: page }) => {
  await navigate(page, '接入中心');
  const action = page
    .getByRole('cell')
    .filter({ has: page.getByRole('button', { name: '调试', exact: true }) })
    .first();
  await expect(action).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await action.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    for (const name of ['调试', '配置接入']) {
      const button = action.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      expect(
        await button.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return (
            text.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1
          );
        }),
      ).toBe(true);
    }
  }
});

test('账号关系查询不再整行拉伸，空别名就地提示并避免发送 400 请求', async ({ adminPage: page }) => {
  await navigate(page, '账号与组织');
  const type = page.getByLabel('查询类型', { exact: true });
  const namespace = page.getByLabel('命名空间', { exact: true });
  const external = page.getByLabel('外部标识', { exact: true });
  const submit = page.getByRole('button', { name: '查询关系' });
  const queries: unknown[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/v1/accounts/query')) queries.push(request.postDataJSON().query);
  });
  await submit.waitFor();
  for (const width of [1440, 1200, 1024, 920, ...samples(4201, 6, arb.int(921, 1630))]) {
    await page.setViewportSize({ width, height: 844 });
    const positions = await Promise.all(
      [type, namespace, external, submit].map((field) =>
        field.evaluate((el) => el.getBoundingClientRect().top),
      ),
    );
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1);
  }
  await submit.click();
  await expect(namespace).toHaveAccessibleDescription('请填写命名空间');
  await expect(external).toHaveAccessibleDescription('请填写外部标识');
  await expect(namespace).toBeFocused();
  for (const [invalid, tooLong] of [
    ['CRM', '中'.repeat(43)],
    ['1crm', 'a'.repeat(129)],
    ['crm!', '😀'.repeat(33)],
    ...samples(4202, 8, (rng) => {
      const text = arb.string(['a', 'é', '中', '😀'], 6, 28)(rng);
      const pad = 128 - new TextEncoder().encode(text).length;
      return [
        'X' + arb.hex(9)(rng),
        text + 'a'.repeat(pad) + rng.pick(['x', 'é', '中', '😀']),
      ] as const;
    }),
  ] as const) {
    await namespace.fill(invalid);
    await external.fill(tooLong);
    await submit.click();
    await expect(namespace).toHaveAccessibleDescription(/小写字母/);
    await expect(external).toHaveAccessibleDescription(/128 字节/);
    expect(queries).toEqual([]);
  }
  await namespace.fill('crm');
  await external.fill('no-match');
  await external.press('Enter');
  await expect(page.getByRole('alert')).toContainText('未找到匹配的记录');
  expect(queries).toEqual([{ action: 'resolve', namespace: 'crm', external_id: 'no-match' }]);
  await page.setViewportSize({ width: 390, height: 844 });
  await type.selectOption('erasure');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByLabel('任务标识').fill('invalid');
  await submit.click();
  await expect(page.getByLabel('任务标识')).toHaveAccessibleDescription(/UUID/);
  await type.selectOption('behavior');
  await page.getByLabel('账号 ID', { exact: true }).fill('acct');
  await page.getByLabel('开始', { exact: true }).fill('2026-01-01T00:00');
  await page.getByLabel('结束', { exact: true }).fill('2026-04-02T00:00');
  await submit.click();
  await expect(page.getByLabel('结束', { exact: true })).toHaveAccessibleDescription(/90 天/);
  expect(
    await page.locator('article').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(queries).toHaveLength(1);
  await page.getByLabel('结束', { exact: true }).fill('2026-01-02T00:00');
  await submit.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(queries[1]).toMatchObject({ action: 'behavior', account_id: 'acct' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await type.selectOption('history');
  await page.getByLabel('账号 ID', { exact: true }).fill('acct');
  await submit.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(queries[2]).toEqual({ action: 'history', account_id: 'acct' });
});
test.describe('页面运营', () => {
  test.use({ operations: 'pages' });
  test('发布目录后按具体内容查看可见时长、访客和操作', async ({ adminPage: page }) => {
    const windows = new Set<string>();
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/v1/analytics/pages'
      ) {
        const { from, to } = request.postDataJSON();
        windows.add(from + '/' + to);
      }
    });
    await navigate(page, '页面分析');
    await page.getByRole('button', { name: '口径管理' }).click();
    await page.getByRole('button', { name: '新建草稿' }).click();
    await page.getByRole('button', { name: '添加页面', exact: true }).click();
    await page.getByLabel('页面标识', { exact: true }).fill('model');
    await page.getByLabel('页面名称', { exact: true }).fill('模型详情');
    await page.getByLabel('路由模板', { exact: true }).fill('/models/[id]');
    await page.getByLabel('动态内容', { exact: true }).check();
    await page.getByLabel('内容标识', { exact: true }).fill('a');
    await page.getByLabel('内容名称', { exact: true }).fill('模型 A');
    await page.getByRole('button', { name: '添加内容', exact: true }).click();
    await page.getByLabel('事件名', { exact: true }).fill('submitted');
    await page.getByRole('button', { name: '添加行为', exact: true }).click();
    await page.getByLabel('迟到宽限（秒）', { exact: true }).fill('60');
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.locator('summary').filter({ hasText: 'V1' }).click();
    await page.getByRole('button', { name: '按当前范围试算' }).click();
    await expect(page.getByText('当前版本引用', { exact: false })).toContainText('我的报告 0 份');
    await page.getByRole('button', { name: '发布 V1' }).click();
    await expect(page.locator('summary').filter({ hasText: '已发布' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '具体内容', exact: true }).click();
    const row = page.getByRole('row').filter({ hasText: '模型详情 · 模型 A' });
    await expect(row).toContainText('20 秒');
    await expect(row).toContainText('1 / 1 · 100%');
    expect(windows.size, '发布页面口径必须保持原查询时段').toBe(1);
    await row.locator('button').first().click();
    await page.getByRole('button', { name: '访问用户', exact: true }).click();
    await page
      .getByRole('row')
      .filter({ hasText: '模型详情 · 模型 A' })
      .locator('button')
      .first()
      .click();
    await expect(page.locator('.op-timeline')).toContainText('submitted');
    await expect(page.locator('.op-timeline')).toContainText('20 秒 · 完整');
    await expect(page.locator('.op-timeline')).toContainText('实际退出时间未知');
    await navigate(page, '数据盘点');
    await page.getByRole('button', { name: '指标清单', exact: true }).click();
    await expect(
      page
        .getByRole('row')
        .filter({ has: page.getByRole('cell', { name: '浏览次数', exact: true }) }),
    ).toContainText('page_viewed');
    await page.getByRole('button', { name: '差异清单', exact: true }).click();
    await expect(
      page.getByRole('row').filter({ hasText: 'submitted' }).filter({ hasText: '实收未登记' }),
    ).toContainText('核对发送名称');
    await navigate(page, '页面分析');
    await page.getByRole('button', { name: '具体内容', exact: true }).click();
    await page.getByRole('button', { name: '保存到看板', exact: true }).click();
    await page.getByLabel('看板名称', { exact: true }).fill('浏览证据');
    await page.getByRole('button', { name: '保存并打开看板' }).click();
    await expect(page.locator('.board-grid')).toContainText('模型详情 · 模型 A');
    await expect(page.locator('.board-grid')).toContainText('20 秒');
    await page.getByRole('button', { name: '继续分析', exact: true }).click();
    await expect(page.locator('article')).toContainText('模型详情 · 模型 A');
    await page.getByRole('button', { name: '口径管理' }).click();
    await page.getByRole('button', { name: '新建草稿' }).click();
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.locator('summary').filter({ hasText: 'V2' }).click();
    await page.getByRole('button', { name: '发布 V2' }).click();
    await expect(page.locator('summary').filter({ hasText: 'V2' })).toContainText('已发布');
    await page.keyboard.press('Escape');
    await page.goBack();
    await page.getByText('迁移报告口径', { exact: true }).click();
    await page.getByRole('button', { name: '按当前范围对账' }).click();
    await expect(page.locator('.board-grid')).toContainText('V2 复算 1 次');
    await page.getByRole('button', { name: '确认替换' }).click();
    await expect(page.locator('.board-grid')).toContainText('20 秒');
    await expect(page.locator('.board-grid')).toContainText('V2');
  });
});
