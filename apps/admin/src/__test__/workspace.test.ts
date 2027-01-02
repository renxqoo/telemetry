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
    const space = [
      '监控总览',
      '服务监控',
      '错误中心',
      '链路性能',
      '服务依赖',
      '日志检索',
      '异常样本',
      '告警规则',
      '投递分析',
      '会话回放',
      '版本与 SourceMap',
    ].includes(name)
      ? '应用监控'
      : ['项目管理', '成员授权', '操作审计', '平台状态', '平台设置'].includes(name)
        ? '系统管理'
        : [
              '事件明细',
              '自定义看板',
              '事件分析',
              '漏斗分析',
              '路径分析',
              '留存分析',
              '更多分析',
              '报告中心',
            ].includes(name)
          ? '数据分析'
          : '数据管理';
    await button(space).click();
    await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
    await expect.element(byText(expected).first()).toBeVisible();
  };
  await page.getByPlaceholder('请输入登录名').fill(auth.login);
  await page.getByPlaceholder('请输入密码').fill(auth.password);
  await button('登录管理台').click();
  await expect.element(byText('事件排行'), { timeout: 3000 }).toBeVisible();
  await expect.element(page.getByRole('button', { name: '接入验证', exact: true })).toBeVisible();
  await button('接入验证').click();
  await expect.element(page.getByLabelText('事件名', { exact: true })).toHaveValue('smoke_event');
  await expect.element(byText('查询结果'), { timeout: 4500 }).toBeVisible();
  const service = page.getByLabelText('服务', { exact: true });
  await service.selectOptions('web');
  await expect.element(page.getByLabelText('事件名', { exact: true })).toHaveValue('smoke_event');
  await service.selectOptions('');
  await open('监控总览', '服务概况');
  await button('对比前期').first().click();
  await button('放大图表').first().click();
  const enlarged = page.getByRole('dialog');
  await enlarged.getByRole('button', { name: '表格', exact: true }).click();
  await expect.element(enlarged.getByText('前期 普通事件', { exact: true })).toBeVisible();
  await enlarged.getByRole('button', { name: '收起图表' }).click();
  await expect.element(byText('开始').first()).toBeVisible();
  await button('图表').first().click();
  await button('表格').first().click();
  await page.getByRole('row').nth(1).getByRole('button').first().click();
  await button('恢复时间范围').click();
  await expect.element(page.getByLabelText('时间范围', { exact: true })).toHaveValue('近 1 小时');
  await expect.element(button('表格').first()).toBeVisible();
  await button('仅看错误').click();
  await expect.element(button('查看全部')).toBeVisible();
  await open('服务监控', '操作排行');
  await open('错误中心', '窗口影响');
  await button('CheckoutError').first().click();
  await button('标记解决').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect
    .element(page.getByRole('cell', { name: '已解决', exact: true }).first())
    .toBeVisible();
  await button('返回列表').click();
  await button('状态队列').click();
  await expect.element(byText('回归次数')).toBeVisible();
  await page.getByLabelText('状态', { exact: true }).selectOptions('resolved');
  await button('查询').click();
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
  await open('事件明细', '窗口事件排行');
  await open('异常样本', '错误趋势');
  await open('自定义看板', '新建看板');
  await button('新建看板').click();
  await page.getByLabelText('名称', { exact: true }).fill('Operations');
  await button('添加面板').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await button('Operations').click();
  await expect.element(button('编辑布局')).toBeVisible();
  await button('表格').first().click();
  const bucket = page.getByRole('table').first().getByRole('row').nth(1);
  await bucket.getByRole('button').first().click();
  await expect.element(button('恢复时间范围')).toBeVisible();
  await expect.element(button('表格').first(), { timeout: 1200 }).toBeVisible();
  await button('表格').first().click();
  expect(page.getByRole('table').first().getByRole('row').elements()).toHaveLength(2);
  await button('恢复时间范围').click();
  await open('告警规则', '新建规则');
  await button('新建规则').click();
  await page.getByLabelText('名称', { exact: true }).fill('Checkout alert');
  await page.getByLabelText('通道地址 1').fill('https://hooks.example.com/notify');
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(button('Checkout alert'), { timeout: 4000 }).toBeVisible();
  await button('Checkout alert').click();
  await expect.element(byText('规则与通道预览')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: '关闭侧窗' }).click();
  await button('删除').click();
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(byText('当前范围暂无数据')).toBeVisible();
  await open('投递分析', '通道投递明细');
  await open('事件分析', '刷新结果');
  await button('刷新结果').click();
  await expect.element(byText('查询结果'), { timeout: 4500 }).toBeVisible();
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
    if (['趋势', '排行', '维度分解', '分布', '会话'].includes(tab)) {
      await open('更多分析', '执行查询');
      await button(tab).click();
    } else
      await open(
        tab === '转化漏斗' ? '漏斗分析' : tab === '质量巡检' ? tab : tab + '分析',
        '执行查询',
      );
    if (tab === '留存') await page.getByLabelText('起始事件').selectOptions('smoke_event');
    if (tab === '路径') await page.getByLabelText('锚点事件').selectOptions('smoke_event');
    if (tab === '转化漏斗') {
      await service.selectOptions('web');
      await page.getByLabelText('步骤 1 事件').selectOptions('smoke_event');
      await page.getByLabelText('步骤 2 事件').selectOptions('smoke_event');
    }
    await button('执行查询').click();
    await expect.element(byText('查询结果'), { timeout: 4500 }).toBeVisible();
    if (tab === '质量巡检') await expect.element(byText('埋点质量分')).toBeVisible();
    if (tab === '转化漏斗') {
      await expect.element(page.getByText(/整体转化率/)).toBeVisible();
      await expect.element(page.getByTitle('查看到达名单').first()).toBeVisible();
      await service.selectOptions('');
    }
  }
  await open('报告中心', '个人任务');
  await open('会话回放', '选择回放服务');
  await button('web').click();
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
  await open('账号与组织', '账号、别名与组织');
  await open('接入诊断', '拒绝原因与样本');
  await open('版本与 SourceMap', '上传');
  await open('项目管理', '新建项目');
  await open('项目策略', '基础设置');
  await open('接入凭证', '浏览器 Key');
  await button('创建浏览器 Key').click();
  await page.getByLabelText('允许来源 1').fill('https://web.example.com');
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(button('复制接入 DSN')).toBeVisible();
  await button('关闭').click();
  await expect.element(byText('https://web.example.com')).toBeVisible();
  await page.getByRole('button', { name: /^服务端凭证/ }).click();
  await button('创建服务端凭证').click();
  await button('服务端上报').click();
  await byText('自定义账号标识 · 默认自动生成').click();
  await page.getByLabelText('账号标识').fill('server_upload');
  await button('预览变更').click();
  await button('确认提交').click();
  await expect.element(button('复制接入 DSN')).toBeVisible();
  await expect.element(button('复制服务令牌')).toBeVisible();
  await button('关闭').click();
  await expect.element(byText('server_upload')).toBeVisible();
  await open('事件治理', '新建事件');
  const dialog = page.getByRole('dialog');
  const field = (name: string) => dialog.getByLabelText(name, { exact: true });
  const commit = async () => {
    await button('预览变更').click();
    await button('确认提交').click();
    await expect.element(dialog).not.toBeInTheDocument();
  };
  await button('编辑排除名单').click();
  await field('内部账号 ID').fill('tester\ntester\noperator');
  await field('内部设备 ID').fill('automation');
  await field('测试账号 ID').fill('qa\nqa');
  await field('测试设备 ID').fill('mobile\nweb');
  await commit();
  await expect
    .element(page.getByText(/内部账号 2 · 内部设备 1 · 测试账号 1 · 测试设备 2/))
    .toBeVisible();
  await button('编辑排除名单').click();
  await expect.element(field('内部账号 ID')).toHaveValue('tester\noperator');
  await field('内部账号 ID').fill('');
  await field('内部设备 ID').fill('');
  await expect.element(field('测试账号 ID')).toHaveValue('qa');
  await expect.element(field('测试设备 ID')).toHaveValue('mobile\nweb');
  await field('测试账号 ID').fill('');
  await field('测试设备 ID').fill('');
  await commit();
  await expect
    .element(page.getByText(/内部账号 0 · 内部设备 0 · 测试账号 0 · 测试设备 0/))
    .toBeVisible();
  await button('新建事件').click();
  await field('事件标识').fill('smoke_event');
  await field('显示名称').fill('已存在');
  await button('预览变更').click();
  await expect.element(page.getByText(/事件标识已存在/)).toBeVisible();
  await field('事件标识').fill('order_completed');
  await field('显示名称').fill('下单完成');
  await field('负责人').fill('订单组');
  await button('添加属性').click();
  await field('属性名称').fill('amount');
  await field('属性类型').selectOptions('number');
  await field('必填').click();
  await field('最小值').fill('10');
  await field('最大值').fill('5');
  await button('预览变更').click();
  await expect.element(page.getByText(/最小值不能大于最大值/)).toBeVisible();
  await field('最小值').fill('0');
  await commit();
  await expect.element(button('order_completed')).toBeVisible();
  await page.getByPlaceholder('搜索标识、名称、负责人或属性').fill('订单组');
  await expect.element(button('smoke_event')).not.toBeInTheDocument();
  await button('order_completed').click();
  await expect.element(dialog.getByText('amount', { exact: true })).toBeVisible();
  await button('编辑事件').click();
  await expect.element(field('最小值')).toHaveValue(0);
  await field('显示名称').fill('订单已完成');
  await commit();
  await expect.element(byText('订单已完成')).toBeVisible();
  await expect.element(page.getByPlaceholder('搜索标识、名称、负责人或属性')).toHaveValue('订单组');
  await button('删除').click();
  await commit();
  await expect.element(button('order_completed')).not.toBeInTheDocument();
  await page.getByPlaceholder('搜索标识、名称、负责人或属性').fill('');
  await expect.element(button('smoke_event')).toBeVisible();
  await expect.element(button('load_event')).toBeVisible();
  await button('事件映射与画像').click();
  await expect.element(button('配置页面事件'), { timeout: 1500 }).toBeVisible();
  await button('配置页面事件').click();
  await expect.element(field('访问 1')).toHaveValue('page_viewed');
  await field('访问 1').fill('checkout_view');
  await dialog.getByRole('button', { name: '关闭侧窗' }).click();
  await button('继续编辑').click();
  await expect.element(field('访问 1')).toHaveValue('checkout_view');
  await dialog.getByRole('button', { name: '关闭侧窗' }).click();
  await button('放弃更改').click();
  await button('smoke_event').click();
  await button('分析此事件').click();
  await expect.element(page.getByLabelText('事件名', { exact: true })).toHaveValue('smoke_event');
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
