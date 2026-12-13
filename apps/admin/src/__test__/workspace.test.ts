import { inject, it, expect } from 'vitest';
import { page } from 'vitest/browser';
declare module 'vitest' {
  export interface ProvidedContext {
    operator: { login: string; password: string };
  }
}
it('moves from monitored signals to investigation and checks the authorized management surfaces', async () => {
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  await import('../main.js');
  const auth = inject('operator');
  const byText = (label: string) => page.getByText(label, { exact: true });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const open = async (name: string, expected: string) => {
    await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
    await expect.element(byText(expected).first()).toBeVisible();
  };
  await page.getByPlaceholder('请输入登录名').fill(auth.login);
  await page.getByPlaceholder('请输入密码').fill(auth.password);
  await button('登录管理台').click();
  await expect.element(byText('服务概况')).toBeVisible();
  await button('对比前期').first().click();
  await button('表格').first().click();
  await expect.element(byText('开始').first()).toBeVisible();
  await button('图表').first().click();
  await button('仅看错误').click();
  await expect.element(button('查看全部')).toBeVisible();
  await open('服务监控', '操作排行');
  await open('错误中心', '窗口影响');
  await button('CheckoutError').first().click();
  await button('标记解决').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect
    .element(page.getByRole('cell', { name: 'resolved', exact: true }).first())
    .toBeVisible();
  await button('返回列表').click();
  await button('状态队列').click();
  await expect.element(byText('回归次数')).toBeVisible();
  await open('链路性能', '耗时分布');
  await open('服务依赖', '服务依赖图');
  await page
    .getByRole('button', { name: /次调用/ })
    .first()
    .click();
  await expect.element(byText('Span 明细')).not.toBeInTheDocument();
  await expect.element(page.getByText(/完整性未知/)).toBeVisible();
  await open('日志检索', '日志级别');
  await open('事件检索', '窗口事件排行');
  await open('异常样本', '错误趋势');
  await open('自定义看板', '新建看板');
  await button('新建看板').click();
  await page.getByLabelText('名称', { exact: true }).fill('Operations');
  await button('添加面板').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await button('Operations').click();
  await expect.element(button('编辑布局')).toBeVisible();
  await open('告警规则', '新建规则');
  await button('新建规则').click();
  await page.getByLabelText('名称', { exact: true }).fill('Checkout alert');
  await page
    .getByRole('textbox', { name: '通道' })
    .fill('[{"type":"webhook","url":"https://hooks.example.com/notify"}]');
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(button('Checkout alert'), { timeout: 4000 }).toBeVisible();
  await button('Checkout alert').click();
  await expect.element(byText('规则与通道预览')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await button('删除').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(byText('当前范围暂无数据')).toBeVisible();
  await open('投递分析', '通道投递明细');
  await open('事件分析', '执行查询');
  await button('执行查询').click();
  await expect.element(byText('查询结果')).toBeVisible();
  for (const tab of [
    '趋势',
    '排行',
    '维度分解',
    '分布',
    '转化漏斗',
    '留存',
    '路径',
    '会话',
    '质量巡检',
  ]) {
    await button(tab).click();
    await button('执行查询').click();
    await expect.element(byText('查询结果')).toBeVisible();
  }
  await open('任务中心', '个人任务');
  await open('会话回放', '请在顶部指定回放服务');
  await page.getByLabelText('服务', { exact: true }).selectOptions('web');
  await expect.element(byText('回放 ID')).toBeVisible();
  await page.getByRole('row').nth(1).click();
  await expect.element(button('播放')).toBeVisible();
  await page.getByLabelText('倍速').selectOptions('4');
  await button('播放').click();
  await expect.element(button('暂停')).toBeVisible();
  await button('暂停').click();
  await button('删除回放').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(byText('当前范围暂无数据')).toBeVisible();
  await open('用户与账号', '账号、别名与组织');
  await open('接入诊断', '拒绝原因与样本');
  await open('版本与 SourceMap', '上传');
  await open('项目管理', '新建项目');
  await open('项目策略', '基础设置');
  await open('接入凭证', '浏览器 Key');
  await open('事件治理', '编辑事件与负责人');
  await open('成员授权', '添加成员');
  await button('添加成员').click();
  await page.getByLabelText('登录名', { exact: true }).fill('guest');
  await page.getByLabelText('显示名', { exact: true }).fill('访客');
  await page.getByRole('dialog').getByText('Telemetry Lab').click();
  await button('查看者').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(byText('操作已提交')).toBeVisible();
  await button('关闭').click();
  await expect.element(byText('guest')).toBeVisible();
  await open('操作审计', '操作审计');
  await open('平台状态', '实例指标');
  await open('平台设置', '修改平台配置');
  await button('切换主题').click();
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  await button('退出').click();
  await expect.element(button('登录管理台')).toBeVisible();
}, 45000);
