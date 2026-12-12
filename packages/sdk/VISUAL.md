# 可选浏览器交互采集

本入口独立打包，默认不运行。只在获得采集授权且浏览器 SDK 已初始化后按需安装。一个客户端每种插件只能安装一次。停用或关闭客户端、重置身份或切换账号会停止插件并取消未完成的检测。重新启用后需要再次安装。调用插件自己的停止方法只阻止后续采集，已入队事件仍遵守普通 SDK 的传输规则。撤回授权同时调用 `client.setEnabled(false)` 清空待发事件。不要把个人资料或页面原文用于项目规则、选择器、页面标识或用户标识。

```ts
import {
  installVisualRules,
  installClickDiagnostics,
  installClickHeatmap,
  startVisualPicker,
} from '@oneaster/telemetry/browser/visual';

const rules = installVisualRules(client, { refreshIntervalMs: 60000, missingAfterMs: 3000 });
const state = await rules.ready;
const stopDiagnostics = installClickDiagnostics(client, {
  repeat: { count: 3, windowMs: 1000, radiusPx: 24 },
  unresponsive: { timeoutMs: 1500 },
});
const stopHeatmap = installClickHeatmap(client, { pageId: 'checkout' });
```

## 远程采集规则

使用已配置的根端点或带路径前缀的 `/v1/ingest/browser`，向同前缀的 `POST /v1/browser/rules` 发送项目密钥、设备 ID 与已生效的版本。请求省略凭据与页面来源路径。需要设备 ID，严格客户端须显式设置 `persistence: 'memory'` 或 `'localStorage'`。干跑客户端无法安装远程规则。Collector 按设备选择灰度或正式版本，服务端保留目标事件映射。SDK 只接受简单标签、类或 ID 选择器，不执行远程代码。

- 首次加载后自动轮询，轮询间隔 1000 至 86400000 毫秒。也可调用 `await rules.refresh()`。同一时刻只发一个请求。版本未变时保留监听与计时，发布新版本或回滚时替换监听，空规则停用采集。网络错误、请求超时、拒绝或规则无效会清空当前监听，下一轮完整重取。切换期间建议在项目中保留上一个版本，直到待发事件送达。
- `rules.getDiagnostics()` 返回 `state`、可选 `version`、`ruleCount`、失败原因 `reason` 和累计入队、拒绝数 `queued`、`dropped`。状态包括 `loading`、`active`、`inactive`、`failed` 和 `stopped`。入队情况与服务端确认分别查看，后者使用客户端 `flush()`。调用 `rules.stop()` 取消请求和后续轮询。
- 点击采用事件委托。曝光和可见时长使用 IntersectionObserver，页面隐藏或可见比例不足会重置连续时间，达到阈值后每个目标每个版本上报一次。滚动深度按选中区域已到达的底边百分比计算，支持独立滚动容器和页面滚动，每个目标达到阈值后上报一次。动态元素会重新匹配。每条观察规则最多跟踪 64 个目标，共最多 512 个。未找到选择器时等待 `missingAfterMs`（0 至 3600000 毫秒）再上报一次缺失，恢复后可再次检测。
- 表单提交的业务结果需要调用 `rules.reportFormResult(formElement, success)`，其中 `success` 必须是布尔值，返回成功入队的匹配条数。只匹配表单本身，永远不读取字段值、请求或响应。不要用提交动作推断业务成功。
- 所有规则仅发送 `visual_signal` 及 `rule_id`、`rule_version`，按规则附加 `success`、`depth`、`duration_ms`、`visible_ratio` 或 `status: 'selector_missing'`。项目的 `events` 需要注册规则目标及对应属性。发布、保留和回滚配置见事件治理文档。

## 本地圈选

开发者可主动执行以下代码。悬停显示候选，单击选定并退出，Escape 或 `stop()` 取消。选择时阻止该次页面点击。只生成当前文档唯一且符合接口的简单选择器，优先稳定 ID、类名和标签。自动生成的编号和明显不稳定的标识会被过滤，跨版本稳定性仍须人工验证。工具不请求网络、不保存、不发布规则。业务应用应只在开发环境提供入口。

```ts
const picker = startVisualPicker({ onSelect: (selector) => console.log(selector) });
```

## 异常点击和热力数据

`installClickDiagnostics` 显式调用后默认启用两项检测，可以把任一选项设为 `false`。短时间内连续点击同一目标且在指定半径内时发送 `rage_click`，属性为 `click_count`、`window_ms`。默认 1 秒内 3 次、半径 24 CSS 像素。最后一次点击后默认 1.5 秒内未观察到 DOM 变化、导航、滚动或页面离开时，发送 `dead_click` 和 `delay_ms`。这是启发式信号，页面其他变化可能掩盖无响应点击，静默成功也可能被判为无响应。该检测不拦截网络。

`installClickHeatmap` 独立启用，发送 `interaction_click` 和 `page_id`、`x_ratio`、`y_ratio`。页面 ID 须由调用者提供，以英文字母开头，只含英文字母、数字、下划线、点、短横线，最长 64 字符。坐标按当前视口宽高归一到 0 至 1。切换页面时调用 `stopHeatmap()` 再传入对应页面 ID。调用 `stopDiagnostics()` 停止异常检测。

本入口跳过输入控件、可编辑区域、表单内部、内嵌文档及带 `data-telemetry-ignore`、`data-telemetry-mask` 或 `data-telemetry-sensitive` 的子树。表单自身仅允许显式报告结果。不会附加注册的公共属性、自动页面路径、链接、文本、元素标识或输入值。事件沿用客户端身份、采样、过滤、脱敏和传输队列。严格 SDK 在 `events` 中只注册已启用的事件，例如以下完整集合。

```ts
const events = {
  visual_signal: {
    rule_id: { type: 'string' },
    rule_version: { type: 'number' },
    status: { type: 'string' },
    depth: { type: 'number' },
    duration_ms: { type: 'number' },
    visible_ratio: { type: 'number' },
    success: { type: 'boolean' },
  },
  rage_click: { click_count: { type: 'number' }, window_ms: { type: 'number' } },
  dead_click: { delay_ms: { type: 'number' } },
  interaction_click: {
    page_id: { type: 'string' },
    x_ratio: { type: 'number' },
    y_ratio: { type: 'number' },
  },
} as const;
```

普通点击诊断和热力事件还需按项目策略在服务端注册同名事件与属性。无需数据迁移。先配置服务端和最小灰度，再按需安装。观察规则版本、拒绝数与真实入库后再扩量。回滚时停止插件并将发布版本切回已验证版本或空规则版本。
