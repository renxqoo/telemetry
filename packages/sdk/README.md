# @oneaster/telemetry

浏览器、服务端与框架分别从 `@oneaster/telemetry/browser`、`/browser/plugins`、`/browser/replay`、`/server`、`/react`、`/next/client`、`/next/server` 导入。通用入口不加载 React、Next、Node 或数据库运行时。

绝对 endpoints 只允许 HTTPS 或 loopback HTTP（127.0.0.1、localhost、[::1]）；浏览器还支持同源相对路径。相对端点在创建时按实际页面的 location.origin 固定为绝对地址，不受 document.baseURI 或后续 base 标签变化影响，并沿用页面协议；没有可用页面 origin 时须配置绝对端点。端点不得携带凭证、查询、片段、反斜杠或控制字符。

```ts
import { createBrowserClient } from '@oneaster/telemetry/browser';

const telemetry = createBrowserClient({
  endpoints: ['/_telemetry/v1/ingest/browser'],
  projectKey: 'pub_example',
  environment: 'production',
  service: 'web',
  release: '2026.11.01',
  buildId: 'web-example',
  events: {
    model_viewed: { model_id: { type: 'string', maxBytes: 128 } },
  },
  logs: {
    'provider.retry': { attempt: { type: 'number', minimum: 1, required: true } },
  },
  logLevel: 'INFO',
  logSampleRate: 1,
  errorProperties: {
    operation: { type: 'string', enum: ['generate'] },
  },
});

telemetry.track('model_viewed', { model_id: 'model-example' });
telemetry.warn('provider.retry', { attempt: 2 }, { requestId: 'req-17' });
telemetry.captureError(new Error('Private message'), { operation: 'generate' });
await telemetry.flush({ timeoutMs: 5000 });
await telemetry.close({ timeoutMs: 2000 });
```

严格模式下，`events` 和 `logs` 分别注册普通事件与结构化日志。省略某一项时，该类记录不会入队。属性规则包含 `type`、`nullable`、`required`、`enum`、数字 `minimum`/`maximum` 和字符串 `maxBytes`。`__proto__` 为保留属性键。配置应与 Collector 项目策略一致，服务端仍独立校验。

浏览器、Next.js 和服务端客户端均提供 `trace`、`debug`、`info`、`warn`、`error`、`fatal`，签名统一为 `(name, properties?, context?)`。名称应是稳定的机器可读标识，例如 `provider.retry`。方法返回入队 ID 或 `null`。日志记录的 `kind` 为 `log`，`level` 为对应的大写级别。记录 ERROR 或 FATAL 日志不会创建异常记录，采集异常请调用 `captureError`。

`logLevel` 是最低采集级别，按 TRACE、DEBUG、INFO、WARN、ERROR、FATAL 递增，默认 INFO。`logSampleRate` 单独控制日志采样，范围为 0 到 1，默认 1，设为 0 关闭日志。日志与普通事件共用公共属性、`eventFilter` 和请求上下文。`standard` 模式接受动态字段，并应用同一套脱敏规则。只发送受控的业务字段，避免记录提示词、模型输出、请求正文和密钥。

严格模式默认的 `captureError` 不读取、复制或解析调用方的原始 message、stack 或 cause，错误的 frames 数组为空。错误类型取安全 name，仅 `errorCodes` 内的错误 code 可上传；`safeMessages` 将已注册 code 映射到静态安全文案。`operation` 仅映射到 `errorProperties` 中注册的 operation，其他上下文支持 requestId、traceId、spanId、userId、sessionId、route。

关闭 `captureStackFrames` 时 SDK 不从文本生成栈帧。Collector 的结构化 ErrorFrame 协议和 CLI 本地符号化能力独立保留。原始栈不属于 SDK 采集字段，省略它不设置 `truncated`；上下文发生裁剪时仍设置该标记。

服务端创建函数为 `createServerClient`，使用 `writeToken`，不接受 `projectKey`，不安装进程错误监听，不提供 identify/reset。每次调用显式传入用户或请求上下文。浏览器 `identify` 只接受不透明标识，共享终端退出或换号时先由服务端解绑，再调用 `logout()` 清空账号并轮换会话和设备。`reset()` 用于保留设备的软重置，服务端关联仍然有效，`reset({ resetDevice: true })` 也轮换设备；已排队事件保留原用户与会话快照。单例在首个自动页面事件前应用初始化前缓存的身份。手动和自动采集共用滚动会话，包括全局异常和框架适配器。

日志与普通事件使用同一上报地址。每个请求只发送日志，或发送普通事件和异常。单批最多 20 条、32 KiB，每条最多 8 KiB。普通事件和日志分别达到批次阈值（`batchSize` 或 `batchBytes`）时立即调度，余量按默认 1 秒间隔合并。异常立即调度。每实例同一时刻最多一个常规请求，优先发送到期的异常和普通事件。`limits` 只允许在协议上界内调整队列、批次和重试预算。

默认内存队列最多 200 条、256 KiB，日志与普通事件合计最多占 150 个位置。队列空间不足时，普通事件可淘汰未在途的日志，异常先淘汰未在途的日志，再淘汰未在途的普通事件。普通事件用满预留之外的位置且没有可淘汰的日志时，新的 `track` 返回 `null`，并增加 `getDiagnostics().dropped.error_reserve`。即使 `track` 已返回 ID，事件仍可能被淘汰。逐笔对账时保留业务侧 ID 与发送结果，并与服务端收据或查询结果核对。`getDiagnostics().dropped` 累计记录级别过低（`log_level`）、日志名称非法或未注册（`unregistered_log`）、采样丢弃（`sampled`）、异常预留与容量不足（`error_reserve`、`queue_capacity`）、被淘汰（`evicted_log`、`evicted_event`）等原因的数量。

普通事件和异常的采样率由 `sampleRate.event` 和 `sampleRate.error` 分别设置。范围为 0 到 1，默认 1。设为 0 关闭对应类别的采集并计入 `sampled`。每事件最多尝试 5 次，自首次发送起最多 60 秒，429 在实例范围遵守 Retry-After 与退避且保持当前端点；常规请求和离页补发在收到 429 响应头时登记冷却。冷却同时约束已排队事件、新事件、flush 和离页补发，仍受每事件重试总预算约束。401 会锁定日志与事件并清空共用队列。403 只锁定并清空被拒绝的类别，日志与普通事件及异常分开处理。即使响应体为非 JSON 也遵守这些规则。400/404/415 立即丢弃，413 触发分批/丢弃；其他未知结果轮换配置内端点，保留原 ID 与快照。

429 响应体为空、不是 JSON、不满足错误结构或在请求截止前未结束时，仍按已收到的响应头 Retry-After 等待并保留当前端点；未经完整校验的错误索引不用于丢弃事件。合法错误结构中的 retry_after_ms 与响应头取更长等待时间。超长冷却采用有界的分段定时器等待，不提前发送。

可选 `eventFilter` 在规范化、白名单检查和采样后、入队前同步执行。参数 `CaptureEvent` 从 browser/server/next 入口导出，包含深度冻结的安全事件，不包含原始 Error 或凭证。函数独立调用，不绑定 SDK 私有配置。返回 true 接受，false 丢弃并计 `filtered`；抛错或返回非布尔值（包括 Promise）拒绝事件并计 `filter_failure`，不向调用方抛错。Promise 不被等待，其拒绝会被处理。过滤器中的递归采集被拒绝；在过滤器内关闭客户端后不会继续入队。重试、离页补发和已入队 Error 的重复采集不再执行过滤。

```ts
const telemetry = createBrowserClient({
  ...browserOptions,
  sampleRate: { event: 0, error: 1 },
  eventFilter: (event) => event.error?.type !== 'KnownNoiseError',
});
```

`browserOptions` 表示前例的项目、构建和白名单配置。过滤器仅决定接受或拒绝；在调用采集方法前准备允许发送的属性。浏览器同意状态由业务管理，可在获得同意后创建客户端，用 close 结束采集。

`projectId` 可配置预期 ACK 项目 UUID，采用与服务配置一致的 UUID 校验，支持 v4、v7 等版本；省略时首次完整有效 ACK 固定项目身份。ACK 还必须匹配环境、服务、来源、全部事件 ID、状态与毫秒 UTC 时间。`flush` 的 acknowledgedIds 只包含等待期间完整验证的确认，pendingIds 是未确认事件，droppedCount 是等待期间的丢弃数，timedOut 表示等待截止。页面隐藏时离页补发仅发出一个有界批次（统一使用 `fetch(..., { keepalive: true, credentials: 'omit' })`，避免同源与跨源请求携带 Cookie）；其接受结果不会产生 ACK。`getDiagnostics()` 提供按原因丢弃计数、队列事件数/字节和状态。

`close` 先拒绝新采集并解除监听，然后在预算内排空，截止后取消请求、释放队列和定时器。返回的 pendingIds 记录关闭时仍未确认且已释放的事件。重复 close 返回同一关闭结果。

React 提供 `TelemetryProvider`、`useTelemetry` 与 `TelemetryErrorBoundary`（`client` 参数可选，缺省自动从 Provider 或全局单例获取）。边界捕获渲染失败并显示 fallback，`resetKey` 改变后尝试重建子树；Provider 兼容 React StrictMode，不会在开发期模拟卸载时提前关闭活跃客户端。

Next.js 推荐在 `instrumentation-client.ts` 中直接调用 `initNextTelemetry({ dsn })`（幂等全局单例，默认开启 `autoPageView` 与自动结构化环境上下文），在任意组件、API 封装或 store 中直接 `import { telemetry } from '@oneaster/telemetry/next/client'` 调用 `telemetry.track` / `telemetry.captureError` / `telemetry.identify` / `telemetry.reset`；也可在 `layout.tsx` 使用内置 `<TelemetryProvider dsn={...} fallback={...}>` 与 `useTelemetry()`。低层严格白名单入口 `initializeNextClient` 继续保留。服务端 `instrumentation.ts` 使用 `createOnRequestError(client, { timeoutMs })`；它仅采集 `routePath` 模板，不读取原始请求 URL/headers，默认最多等待 2 秒。`captureError(err, { handled: true | false })` 支持直接标记处理态；AbortError、Next redirect 与 401/403/404 控制流在 `captureHandledResult` 与 `createOnRequestError` 中被明确排除。

自动全局监听在同一页面仅注册一组；同采集端、公钥、环境与服务范围由最近创建、未关闭且启用自动错误捕获的实例接收异常。离页补发交给最近创建且未关闭的实例，`captureGlobalErrors:false` 保留手工事件的页面生命周期补发；关闭后恢复此前实例。React 边界和全局监听观察同一个 Error 时，在默认 1 秒窗口内复用事件 ID；独立 Error 对象不会按文案合并。调度、重试预算、去重窗口及 flush/close 截止使用单调时钟，不受墙钟调整影响。

服务端链路追踪从独立 `@oneaster/telemetry/tracing/server` 入口导入，使用手工 span、异步上下文和显式 W3C 传播；详见 [tracing 接入](TRACING.md)。

## 可选交互采集

独立入口 [`@oneaster/telemetry/browser/visual`](VISUAL.md) 提供远程规则、开发者本地圈选、重复与无响应点击检测及归一化热力数据。需按需安装。

## 用户行为回放

回放默认关闭。仅在浏览器中取得明确授权后，从独立入口启动。每个客户端同时只能有一段回放，普通事件的 `flush` 不负责回放。

```ts
import { startSessionReplay } from '@oneaster/telemetry/browser/replay';

const recording = startSessionReplay(client, { consent: true });
const replayId = recording.replayId;
await recording.flush();
const result = await recording.stop();
```

- 撤回授权时立即调用 `recording.revoke()`，中止在途请求、丢弃待发数据并解除监听。已送达的数据不会被撤回。`reset()`、身份或会话改变、停用或关闭客户端也会撤销录制。正常结束请先等待 `recording.stop()` 再关闭客户端。再次开始会生成新的回放 ID。
- 默认仅记录可见区域内的元素类别与几何框、指针移动和点击坐标、滚动位置、页面显隐、导航和结束标记。不会采集文字、输入值、键盘、链接、DOM 标识、图片内容或业务请求。表单、可编辑区域、内嵌文档和含 `data-telemetry-ignore`、`data-telemetry-mask` 或 `data-telemetry-sensitive` 的子树会被跳过。请用这些标记排除其他敏感区域。会话和可选设备 ID 沿用客户端，已登录时需使用不透明用户 ID（如 `user_123`），邮箱、疑似电话或敏感凭据等不安全的 ID 会导致启动失败。
- [脱敏界面回放](../../docs/REPLAY.md)需要浏览器标识同时开启 `allow_replay` 和 `allow_visual_replay`。取得相应同意后使用 `startSessionReplay(client, { consent: true, visual: true })`。SDK 自动绘制可见区域，只有标记为 `data-telemetry-replay="public"` 的子树才会显示文字与同源图片。请检查动态内容，并用 `data-telemetry-mask` 排除账号、订单等私有数据。表单等排除规则优先。
- 使用客户端的项目、环境、服务、端点和传输选项。支持根地址或带可选路径前缀的 `/v1/ingest/browser`，向同前缀的 `/v1/ingest/replay` 发送不带凭据的 JSON。没有明确同意、客户端不可用、干跑模式或端点不兼容时启动会抛错。
- `moveIntervalMs` 默认 50 毫秒，最小 16 毫秒。`layoutIntervalMs` 默认 250 毫秒，最小 100 毫秒。窗口大小、DOM 或滚动变化会触发合并采样。每次最多遍历 800 个元素，保留 160 个框。`flushIntervalMs` 默认 5 秒，最小 250 毫秒。三个间隔均接收不超过 60000 的整数毫秒数。页面隐藏时尽力发送，离页时尝试结束，浏览器关闭可能导致分片丢失。
- 仅在内存中缓存，最多 8 个分片，每片不超过 32 KiB 和 64 帧。达到 30 分钟、512 片或队列上限时自动结束。按序重试同一分片，只有匹配回放 ID 和序号的 `stored` 或 `already_present` 响应才算成功。
- `getDiagnostics()`、`await flush()` 与 `await stop()` 返回状态 `state`、已确认分片数 `acknowledgedChunks`、待发分片数 `pendingChunks`、丢弃帧数 `droppedFrames` 和可选原因 `reason`。上线前先小范围观察失败和丢弃情况。如需停用，撤销正在录制的实例并停止调用启动入口。

## 统一安全开箱模式（推荐）

除低层严格白名单入口外，SDK 提供统一安全开箱入口，支持单字符串 `dsn`（`https://<credential>@host/<environment>/<service>`）或根地址 `endpoint`，默认开启 `mode: 'standard'`、自动 PII 脱敏、忽略 `undefined` 可选属性、脱敏前端堆栈采集（`captureStackFrames: true`）、三层身份标识（`localStorage` 持久化 `device_id`、`sessionStorage` 30 分钟滚动 `session_id`、`identify(userId)` 设置事件的业务用户标识，可通过 `persistence: 'memory'` 关闭本地存储）、结构化低熵端环境与 UTM 白名单自动采集（`platform`、`device_type`、`os`、`browser`、`route`、`referrer_host`、`locale`、`viewport`、`utm_*`，可通过 `autoContext: false` 关闭；同时支持 `country`/`region`/`city` 粗粒度地域上下文透传，浏览器上报时由 Collector 边缘自动补齐且不保存 IP）、静态/动态公共属性（`registerProperties`）、单调事件计时器（`trackTimerStart`/`Pause`/`Resume`/`End` -> `event_duration_ms`）、服务端用户画像原子操作（`profileSet`/`profileSetOnce`/`profileIncrement`/`profileUnset`）、浏览器离线队列持久化（`offlineQueue: true`）、页面停留时长（`autoPageLeave` -> `page_leave`）、调试与干跑模式（`debug: true | 'dry_run'`）与运行时同意开关（`setEnabled(boolean)` / `isEnabled()`）。

停用采集会清空未发送的事件、计时器和错误去重记录，并取消在途的离页补发和正在准备或发送的画像请求。画像输入读取失败或校验期间停用采集时返回 false。画像增量和移除操作对整组输入校验，最多 32 项，移除键校验后去重。任意一项非法时返回 false，整组均不发送。重新开启后，页面停留时间从重新开启时计算。采集过程中执行的回调如果停用或关闭客户端，该次采集返回 null。离页补发和常规请求共用每个事件的尝试次数上限。启用链路的统一入口要求 flush 和 close 的 timeoutMs 为 1–30000 的整数，超出范围时两路均不启动该操作。

浏览器离线队列绑定项目、环境、服务、release、build ID 和采集模式。持久化快照最多保留 100 条，序列化后最长 131072 个 UTF-16 代码单元。优先保留最近的普通事件和异常，剩余空间存放最近的日志。同一作用域的客户端按事件 ID 合并快照，保留交错写入的待发记录。恢复时使用入队时的身份与上下文。多个标签页可重复投递同一记录，由收据去重。localStorage 不提供跨标签页读改写事务，同时写入、存储容量不足或不可用时无法保证恢复。干跑队列仅留在内存，离页补送沿用干跑地址。画像写入只有收到 Collector 可重试且明确未提交的错误时才自动换端点。响应丢失或提交结果未知时，调用方可先查画像确认结果。

- **浏览器**：`createBrowserTelemetry({ dsn })` 或全局单例 `telemetry.init({ dsn })`（`@oneaster/telemetry/browser`）
- **可选轻量浏览器插件**（独立零 Zod/零 React 入口 `@oneaster/telemetry/browser/plugins`，按需引入、不增加核心包体积）：
  - `installExposurePlugin`：基于 `IntersectionObserver` + `MutationObserver` 自动采集 `[data-telemetry-expose]` 元素曝光（支持 `threshold`、`minDurationMs`、`once` 与 `data-telemetry-props`）-> `element_expose`。曝光需要前台连续达到可见比例与时长阈值。页面隐藏、元素移除或曝光 ID 变更会取消计时，重新可见后重新计时。默认同一节点连续使用同一曝光 ID 时只上报一次。
  - `installAutoClickPlugin`：单事件委托采集点击（默认仅采集显式 `[data-telemetry-click]`，可选 `explicitOnly: false` 覆盖 `a`/`button`/`[role="button"]`，自动跳过密码框与 `[data-telemetry-ignore]`，链接剥离 query/hash，默认不采文本）-> `element_click`。
  - `installWebVitalsPlugin`：基于 `PerformanceObserver` 采集 `LCP`、`CLS`、`INP`、`TTFB` 及 Core Web Vitals 评级 -> `web_vital`。
  - `installBrowserPlugins(client?, { exposure, autoClick, webVitals })`：组合安装并返回统一清理函数（省略 `client` 时自动绑定全局 `telemetry` 单例）。
- **Next.js 前端**：`initNextTelemetry({ dsn })`（默认 `autoPageView: true`，适合 `instrumentation-client.ts`）+ 全局单例 `telemetry` + 内置 `<TelemetryProvider>` / `useTelemetry()` / `<TelemetryErrorBoundary>`（`@oneaster/telemetry/next/client`）
- **Node/Bun 服务端一体化（事件、日志、异常与链路自动关联）**：`createTelemetry({ dsn })`（`@oneaster/telemetry/server`），在 `withSpan` 内部调用日志方法、`track` 与 `captureError` 会自动通过 `AsyncLocalStorage` 注入当前 `traceId`/`spanId`；同时导出 `deterministicEventId(businessKey)`，并在 `CaptureContext` 支持可选 `eventId`（UUID v4）与 `occurredAt`（UTC ISO-8601 或 `Date`）用于 Outbox 重试幂等与业务真实时间回填。Next.js `instrumentation.ts`（需兼容 Edge Runtime）继续使用 `@oneaster/telemetry/next/server` 的 `createServerClient` 与 `createOnRequestError`。

## 动态页面与可见时长

标准模式的 `createBrowserTelemetry({ dsn })`、`telemetry.init({ dsn })` 和 `initNextTelemetry({ dsn })` 自动追踪浏览与离页。在允许采集公开路径和标题的站点，初始化即可开始发现页面。

```ts
import { createBrowserTelemetry } from '@oneaster/telemetry/browser';

const client = createBrowserTelemetry({ dsn: 'https://pub_example@collector.example.com/production/web' });
```

例如 `/courses/light?source=email#intro` 在页面分析中显示域名和 `/courses/light`，标题取自 `document.title`。从私有路径进入公开路径时，尚未更新的标题保持隐藏，从浏览器往返缓存恢复后也遵守该规则。SDK 丢弃查询串和锚点，多级路径默认取末段作为内容标识。自动过滤只能识别常见敏感路径和信息，不读取页面正文。含私人标题或私人地址的站点请使用 `resolvePage` 或 `manualPages` 限定公开描述。`autoPageView: false` 关闭自动浏览和身份续段，配置 `resolvePage` 时也生效。`autoContext: false` 禁用自动环境与默认页面发现。

多个项目请分别调用 `createBrowserTelemetry`。默认实例仅允许在同一采集端、公钥、环境和服务下重复初始化。不同接收端的离页发送和错误订阅相互独立。本地设备、会话、推广来源和离线队列按接收端、公钥和环境隔离。更换该范围会生成新匿名身份。

### 自行描述路由

在需要限定内容标识的应用中，可显式提供解析函数。

```ts
import { createBrowserTelemetry } from '@oneaster/telemetry/browser';

const client = createBrowserTelemetry({
  dsn: 'https://pub_example@collector.example.com/production/web',
  autoPageView: true,
  autoPageLeave: true,
  checkpointOnHide: true,
  resolvePage(pathname) {
    if (pathname === '/studio') return { pageKey: 'studio', route: '/studio' };
    const match = /^\/models\/(a|b)$/.exec(pathname);
    if (!match) return;
    return { pageKey: 'model', route: '/models/[modelId]', contentId: match[1] };
  },
});
client.track('open_picker');
```

解析函数只接收 pathname。未返回合法描述时跳过该次页面采集。配置前先核实应用可上报的业务标识及[页面目录](../../docs/OPERATING-ANALYTICS.md)。浏览器禁止修改 History 方法时仍采集首次进入和离页，无法自动观察相应的路由调用。重复渲染同一描述不新建浏览，同模板切换内容会新建浏览。手动路由使用 `manualPages: true`，关闭自动浏览且不设置 resolvePage，路由提交后调用 `client.viewPage({ pageKey, route, contentId })`。返回值是该事件的 ID 或 null。

开启 `autoPageLeave` 后使用前台可见时间累计 `duration_ms`。`checkpointOnHide` 在转入隐藏时上报 `page_checkpoint`。检查点是累计值，传输不保证成功。换号或会话轮换结算旧段，开启追踪时新段使用 `page_segment`。离页原因有 route_change、pagehide、identity_change、session_rotate。关闭采集时释放追踪状态。页面退出不等于账号登出。

严格模式需在 SDK 和项目两端登记启用的事件与属性。`page_view` 的 from_route 为字符串，`page_leave` 的 duration_ms 为数字，leave_reason 和 next_route 为字符串。需要身份分段时登记 leave_reason 和 page_segment。启用检查点时登记 page_checkpoint 的数值属性 duration_ms。属性定义须匹配实际发出的公共属性。客户端初始化一次，销毁时调用 `client.close()`。

## 自动用户旅程

允许采集公开页面及控件的站点，使用标准入口初始化即可。缺省的自动页面发现启用 `autoJourney`，设置 `autoJourney: false` 保留页面统计并关闭自动交互。严格模式、手动页面、自定义路由与关闭自动页面发现时使用显式插件或业务埋点。停用或关闭客户端释放自动监听与计时器。行为回放需要独立授权。

普通链接、按钮、具有 link 或 button 角色的控件及显式标记元素可自动记录点击和曝光。自动曝光要求前台可见至少 50% 并持续 300 毫秒，同一页最多同时观察 256 个元素。显式安装同类插件期间以插件选择范围为准。自动发现优先取公开控件标记和安全格式的元素 ID，再用 DOM 位置生成代号，布局变化会影响自动代号。列表项自动取位置，业务可声明稳定标识、公开名称、区域及位置。

```html
<section data-telemetry-region="search">
  <a href="/models/flux" data-telemetry-click="model_card" data-telemetry-name="搜索结果卡片" data-telemetry-props='{"position":3}'>Flux</a>
</section>
```

请勿把私人标识放入控件属性。自动采集跳过表单、输入、可编辑区和标记 data-telemetry-ignore、data-telemetry-sensitive、data-telemetry-mask 的区域。无需在普通控件上重复调用 track。链接仅关联同源公开路径，跨文档交接依赖存储及来源信息，不改写链接。仅变更查询参数或锚点不产生新浏览。普通业务按钮触发异步跳转又没有可核对的链接时，点击单独展示。

自动记录 element_expose、element_click、滚动最深位置 scroll_depth、同源请求 api_timing、长任务 ui_stall、资源异常 resource_failure、页面响应异常 page_load_failure 和可匹配的 navigation_failed。每个浏览片段最多 20 条性能及加载信号，超额在离页时通过 journey_limit 计数。接口计时不记录请求地址、正文或响应正文。滚动仅统计窗口。浏览器支持、采样、事件策略、配额和页面退出方式都会影响覆盖。服务端结果通过已定义的目标与业务键核对，客户端不会猜测支付或生成成功。

## 串联匿名访问和登录购买

标准自动页面模式记录公开页面、可识别控件、导航和接口性能。应用提供登录状态和交易结果。刷新或新标签页打开时，从业务会话取得当前账号作为 `initialUserId`。SDK 不向持久化存储写入登录账号来恢复登录。登录前把 `client.getIdentity().deviceId` 与业务会话安全关联，在服务端验证设备归属和登录凭据。

```ts
import { createBrowserTelemetry } from '@oneaster/telemetry/browser';

const client = createBrowserTelemetry({ ...browserOptions, initialUserId: session?.userId });

function onLogin(userId: string) {
  client.identify(userId);
}

async function submit(orderId: string) {
  client.track('submit', { order_id: orderId });
  return client.journeyFetch('/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId }),
  });
}
```

服务端在登录成功后执行 `await server.bindDevice(user.id, verifiedDeviceId)`。退出时执行 `await server.unlinkDevice(user.id, verifiedDeviceId)` 并通知浏览器调用 `client.logout()`。两个方法均返回布尔值，表示画像请求是否得到成功响应。处理失败时保持业务登录和支付逻辑独立，不要重发过期身份变更。详情见[身份归属](../../docs/IDENTITY.md)。

```ts
import { readJourneyContext } from '@oneaster/telemetry/server';

function recordPaid(request: Request, order: PaidOrder) {
  server.track(
    'paid',
    { order_id: order.id, minor: order.amountMinor, currency: order.currency },
    { ...readJourneyContext(request.headers), userId: order.buyerId },
  );
}
```

由可信订单服务确认交易。后台登记提交事件、订单键和权威服务。异步支付时将关联上下文随订单保存，回调仍需验签并按业务键去重。普通 fetch 保留原行为。需要关联的同源请求可统一在请求层调用 `journeyFetch`，该方法使用同源模式并拒绝重定向。传递的三个请求头为 `x-telemetry-request`、`x-telemetry-session` 和 `x-telemetry-page`。未开启自动旅程、没有可采集的页面或请求开始事件未能入队时，不注入这些头。服务端仅在三个标识均为 UUID 时提取关联字段，不采信来访用户或设备头。
