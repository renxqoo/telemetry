# Telemetry 监控管理台

管理台由 Hono 5.0.0 的 Query API 在同源 `/admin/` 提供。未设置 `TELEMETRY_CONSOLE_ORIGIN` 时保留无界面部署。采集端、SDK 和 CLI 不依赖前端。页面以 [renxqoo/shadcn-admin](https://github.com/renxqoo/shadcn-admin/tree/de00d9a) 为基线，使用 React、Vite、Tailwind、TanStack Query、TanStack Table 和 Recharts。模板许可见 [MIT](../../apps/admin/LICENSE)。

## 启用和首次登录

### 单机包

1. 按[单机部署手册](../DEPLOY-SINGLE-HOST.md)校验交付包并准备数据库。将 `console_origin: https://monitor.example.org` 加入 `telemetry.yaml` 的 `server` 节点，替换为实际管理域名。`browser_origin` 管理 SDK 的上报来源，两者用途不同。单机包自动登记本机 Collector、Query API 和 Worker 探针。
2. 首次安装执行 `sudo ./telemetry install`。已安装的环境先备份，再修改 `/opt/oneaster-telemetry/telemetry.yaml` 并执行新包的 `sudo ./telemetry upgrade`。`restart` 不加载配置文件变更。使用 `sudo ./telemetry doctor` 和 `sudo ./telemetry status` 检查结果。
3. 在受限 HTTPS 入口将 `/admin`、`/admin/` 下的静态资源和 `/v1/` 请求转发至 Query API，单机默认 `127.0.0.1:4321`。保留原始 Origin、Cookie 和条件请求头，关闭 API 响应缓存。Collector 使用独立入口。探针只在内部网络提供。
4. 在受保护的运维终端，进入 `status` 首行输出的活动版本目录。将首位管理员的随机密码放在只有操作者可读的单行文件中，长度 12 至 256 个字符。以下命令二选一，在具备访问权限的终端执行，示例使用 `operator` 作为登录名。

原生安装使用本版本附带的 Bun 和 Query 运行环境。

```sh
TELEMETRY_CONFIG_SOURCE=database ./bin/bun --no-install --env-file=env/query-api.env dist/ops/console.js operator < /run/telemetry-admin-password
```

Docker 单机安装在运行中的 Query 容器中创建账号。

```sh
docker compose --env-file env/release.env -f compose.yml exec -T query-api bun --no-install --no-env-file dist/ops/console.js operator < /run/telemetry-admin-password
```

创建工具只输出登录名和 ID，重复登录名会失败。初始账号拥有平台管理、审计和初始化时所有项目的全量授权。首次登录后在「成员授权」中建立个人账号并按需分权。妥善移除密码输入文件。创建或重置成员只返回一次临时密码，成员首次登录必须修改并重新登录。新增项目需检查相应成员授权。

### 独立服务和多实例

- 在仓库根目录执行 `bun install --frozen-lockfile` 和 `bun run build:runtime`，保留 `dist/apps/admin/bundle.json` 与同版 Query 程序。用迁移角色向 `TELEMETRY_MIGRATION_DATABASE_URL` 提供目标数据库地址，执行 `bun run db:migrate`。各实例使用同一份配置和游标密钥，保持独立实例 ID。
- 已有 Query 服务沿用 `DATABASE_URL`、`TELEMETRY_CLEANUP_DATABASE_URL`、`TELEMETRY_STORE_OPTIONS_JSON`、`TELEMETRY_CURSOR_KEYS_JSON` 或 `TELEMETRY_SECRETS_FILE`。HA 环境保持 `TELEMETRY_PROFILE=ha` 和对应 TLS 设置。首次创建管理员时，在相同 Query 环境下执行 `bun --no-env-file dist/ops/console.js operator < /run/telemetry-admin-password`。
- 选择 `TELEMETRY_CONFIG_SOURCE=database` 时先初始化控制面配置。文件源使用 `TELEMETRY_CONFIG_SOURCE=file` 和 `TELEMETRY_CONFIG`，管理台只能读取项目配置。项目配置写入要求数据库源。
- 仅在 Query 环境配置以下变量。Origin 只含协议、主机和可选端口，末尾不加斜杠。HTTP 仅用于本机回环调试。探针数组可省略，最多 24 个，探测超时 1.8 秒。浏览器不能指定探测地址。

```sh
export TELEMETRY_CONSOLE_ORIGIN=https://monitor.example.org
export TELEMETRY_CONSOLE_PROBES='[{"name":"Query","role":"query","url":"http://127.0.0.1:4321"},{"name":"Collector","role":"collector","url":"http://127.0.0.1:4320"},{"name":"Worker","role":"worker","url":"http://127.0.0.1:4322"}]'
```

## 页面与数据口径

| 导航                                   | 使用方式                                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 数据概览                               | 具备读取事件权限时的默认首页。对照总次数、去重人数、人均次数与事件种类，查看分时趋势、构成和事件排行。从事件直接进入分析或检索。 |
| 监控总览、服务监控                     | 按项目、环境、服务和时间看普通事件、错误、受影响用户、Span 耗时与前一等长窗口。点击服务进入操作排行，图表可切换为表格。          |
| 错误中心、异常样本、版本与 SourceMap   | 将窗口影响与 Issue 累计状态分开查看。按指纹定位样本、版本与堆栈，处理解决、忽略、重开和映射文件。                                |
| 链路性能、服务依赖                     | 按操作查耗时分布、失败 Span、慢样本和链路瀑布。依赖边来自可见父子 Span，缺父计数单列。                                           |
| 日志检索、事件检索、接入诊断           | 按日志等级、请求和链路标识检索，核对事件排行、服务接收时间与采集拒绝。                                                           |
| 自定义看板                             | 私有或项目共享，支持时间窗、服务、指标、图表类型和宽度。保存 1 至 24 个面板定义，打开时按读者权限重新查询，仅所有者可改删。      |
| 告警规则、投递分析                     | 创建与编辑规则、启停、测试，查看通道、状态和投递明细。测试按 outbox_id 跟踪，直到出现结果或等待结束。                            |
| 事件分析、任务中心                     | 自助查询、分布、转化、留存、路径、会话、热图、行为模型、人群、质量巡检、受控 SQL 与个人异步任务。复杂条件支持结构化 JSON。       |
| 会话回放、用户与账号                   | 按会话或账号查看录制和关联行为，授权后删除回放、管理别名与组织关系。                                                             |
| 项目管理、项目策略、接入凭证、事件治理 | 项目、服务、来源、采样和链路策略、浏览器 Key、服务账号、事件目录、规则及分群配置。                                               |
| 成员授权、操作审计、平台状态、平台设置 | 管理员工权限、核对操作、就绪状态、版本与实例即时指标。未接入历史指标存储，平台状态只显示本次探测。                               |

监控时间使用接收时间的左闭右开区间，投递按创建时间。界面标注本地时区。监控窗口最长 7 天，粒度 `1m`、`5m`、`1h` 的范围上限依次为 6 小时、24 小时、7 天。预设窗口可暂停或每 15、30、60 秒刷新。查询有保留期限制，`partial` 提醒窗口超出数据可用范围。

普通事件不含错误和日志。错误记录占比为错误数除以普通事件与错误数之和。影响用户按可识别用户去重，匿名错误单列。Span 表示一次操作，失败状态为 `status_code=2`。P50、P95、P99 由耗时直方图估算，单位为毫秒。投递成功率为已发送数除以已发送与失败之和，排队和抑制不计入分母。无分母时不显示百分比。

## 事件目录与管理表单

「事件治理」按标识、名称、负责人或属性检索，支持查看、复制、新建、编辑、停用和删除单个定义。登记定义不会自动安装采集监听器。事件标识固定，复制时必须填写新的标识。属性可指定文本、数字或布尔类型，分别控制必填和允许空值。兼容版本启用后，上报数据需包含匹配的 event_version。

停用会拒绝后续同名上报。删除会移除定义和元数据，历史数据仍按保留策略处理。标准模式可重新收到同名动态事件。如被映射、可视化采集或治理规则引用，先调整对应规则。

点击事件标识查看属性、触发条件与版本。选择「查看上报记录」或「分析此事件」可带入事件名。查询界面支持输入未登记的事件名。界面在提交时合并当前项目的事件定义和元数据，使用项目 PATCH 接口与打开表单时的版本，冲突时阻止覆盖。文件源只读。

- 「接入凭证」按行填写浏览器来源。服务账号可选「只读事件」「只读监控」「服务端上报」预设，也可以逐项授权。仅选择一个环境、一个服务且授予写入权限时，服务账号创建结果包含可单独复制的 DSN。令牌仅在创建时提供。
- 「告警规则」按通道填写地址和可选签名密钥。编辑时默认保留原通道，勾选替换后须填写全部目标。预览隐藏通道地址的路径及签名内容。
- 「项目策略」和「平台设置」支持表单编辑。服务、环境、域名及分析步骤可以逐项增减。复杂配置保留「高级模式」，详情默认以字段展示，可切换「查看原文」。

## 会话与接口

服务以 PostgreSQL 保存具名成员、会话摘要、审计与看板。员工登录和产品中的业务账号分开。员工会话有效期 8 小时，使用 HttpOnly、SameSite=Strict Cookie，HTTPS 下增加 Secure。登录后由会话响应提供 `csrf`，变更请求带同源 Origin 和 `X-CSRF-Token`，项目请求带 `X-Project-Id`。机器账号继续使用 Bearer，不能和人员身份混用。权限变更、禁用或改密会撤销该成员的会话。平台至少保留一个可正常登录的管理员。

平台管理权负责成员、平台配置和健康检查，读取审计另需 `can_audit`。项目授权按项目、环境、服务和动作求有效范围。`admin:control` 要求完整的项目服务和环境范围。事件、异常、日志、链路和回放各自独立授权。回放删除、Issue 处置、告警、映射文件、SQL 和 CSV 导出单独控制。分析任务在执行时复查权限。

下表路径统一以 `/v1` 开头。监控请求带 `environment`、`from`、`to`，可选 `service`、`step`。支持分页的列表接受 `limit` 和 `cursor`，后续请求保持原筛选，使用响应中的 `next_cursor`，缺失或为空表示到达末页。接口定义见[会话与看板](../../packages/application/src/console-routes.ts)、[监控与分析](../../packages/application/src/monitoring-routes.ts)。

| 编号    | 方法和路径                                 | 参数与结果                                                                                      |
| ------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| C01–C03 | `POST GET DELETE /console/session`         | 登录提交 login 和 password，读取有效项目及权限，退出撤销会话。                                  |
| C04     | `POST /console/password`                   | current 和 password，修改后重新登录。                                                           |
| C05     | `GET /monitoring/facets`                   | field 和可选 prefix，按授权范围聚合候选值。                                                     |
| C06     | `GET /monitoring/overview`                 | signals 从 event、error、span 选择，逗号分隔。可用 compare=previous_period 返回前期总量和序列。 |
| C07     | `GET /monitoring/issues`                   | 按来源、版本、错误码、指纹、状态筛选，返回窗口影响、排行和分布。                                |
| C08     | `GET /monitoring/logs`                     | 六级计数、名称和关联标识筛选，指定 span_id 要同时提供 trace_id。                                |
| C09     | `GET /monitoring/operations`               | name、status_code 和排序选项，返回操作分位数、趋势和分桶。                                      |
| C10     | `GET /console/health`                      | 平台管理员读取登记实例的 live、ready、revision、指标和检查时间。                                |
| C11–C12 | `GET POST /console/members`                | query、state 查成员。创建返回成员和临时密码。                                                   |
| C13     | `PATCH /console/members/:id`               | 提交 version、显示名、状态与完整授权。                                                          |
| C14     | `POST /console/members/:id/reset-password` | 按 version 重置，返回一次临时密码。                                                             |
| C15     | `GET /console/audit`                       | 时间窗最多 90 天，可按来源、操作者、动作、项目和结果筛选。requested 仅表示已发起。              |
| C16     | `GET /analytics/jobs`                      | 在指定环境按 state 和 kind 查看当前身份范围内的任务。                                           |
| C17     | `GET /analytics/catalog`                   | 环境及可选服务，按权限返回事件、日志、错误和分析模型目录。                                      |
| C18     | `GET /monitoring/deliveries`               | 按规则、通道、状态、测试标志和 outbox_id 汇总。                                                 |
| C19–C20 | `GET POST /boards`                         | 获取本人及项目共享看板，或创建看板。                                                            |
| C21–C23 | `GET PATCH DELETE /boards/:id`             | 查看、更新或删除。写入带 If-Match 版本，删除不影响遥测数据。                                    |
| C24     | `GET /monitoring/dependencies`             | 返回跨服务边、失败数、样例链路、缺父数与截断标记。                                              |

现有查询和管理 API 有以下扩展。

- `GET /v1/events` 支持 `kind=event`，在服务端按普通事件分页。
- `GET /v1/alerts/deliveries` 增加时间、服务、通道、状态、测试、outbox_id 和游标筛选。没有更多结果时省略 `next_cursor`。
- 人员会话访问 `/v1/admin/` 下的控制接口时，成功响应带 ETag。写请求必须提交打开表单时的 `If-Match`，配置版本冲突时重新读取并核对差异，避免盲目重试。
- `POST /v1/admin/projects` 和 `PATCH /v1/admin/projects/:id` 支持 `trace_policy`。保留独立 CLI 和服务端调用方式。

## BI 分析

「数据概览」默认查看授权范围内的普通事件。点击指标切换趋势，选择维度查看构成，点击事件进入「事件分析」。数据概览、自助查询、转化漏斗支持近 30 天和自定义时间，日历快捷选择按本地时区计算。进入最长 7 天的页面时，只展示所选区间最后 7 天并标记，返回后保留分析区间。可从侧栏直接进入监控总览。没有普通事件读取权限的账号按已有授权展示入口。

「事件分析」按事件、指标、时间、分组与条件查询。趋势展示整体，分组按整个窗口计算，点击分组可进一步筛选。高级条件和后台任务按需展开。后台任务选择整体趋势、整窗汇总或整窗分组，分组最多返回 200 组。总次数、人数和人均次数以整窗查询为准，人数按账号、设备、会话依次识别去重，无可识别身份时人均显示为空。不同分组可包含同一人，人数不做加总。趋势、汇总和分组是独立请求，实时写入时可能有短暂差异。分组达到 200 行时提示可能截断。「分组对比」按本期排名展示最多五组曲线，按时间跨度和查询行数上限自动调整绘图粒度或组数。时间轴按本地自然桶对齐，次数与人数补零，未定义的均值留空。比较曲线按两期各自的时间桶顺序配对。具备 `export:csv` 的账号可导出当前趋势和已返回的完整分组结果。转化漏斗支持 2 至 8 步，展示每步人数、转化率、流失与分组，可点击查看对应账号。

`GET /v1/analytics/catalog` 仅向具备 `read:events` 的调用方返回 `event_labels`，按事件标识映射中文或业务显示名称。`POST /v1/analytics/query` 的 `granularity` 支持 `minute`、`hour`、`day`。沿用项目、环境、服务和时间范围校验，不变更 SDK、存储结构、配置或任务执行路径。部署时先升级查询服务和消费分析任务的 Worker，再开放管理端。滚动升级期间检查查询耗时、过载率及分钟和整窗总数，完成后直接使用新入口。回退时先切回原管理端，等使用分钟粒度的任务处理完再回退服务。

## 页面操作

- 侧栏可折叠。按 `⌘ K` 或 `Ctrl K` 搜索页面，也可以选择按请求、用户或链路标识定位。手机端点菜单打开导航，选择页面或按 Escape 关闭。
- 筛选栏保留常用条件，其余在「更多筛选」中。收起时仍提交已填写的条件。点击条件标签可单独移除，移除 Trace ID 时同步清除依赖它的 Span ID。重置会一起清空待提交的输入。表头按升序、降序、原始顺序循环切换，表格内的搜索和排序只作用于本页数据，不改变接口排序或游标。
- 趋势图支持放大查看、切换可见指标和表格。前期对比以虚线叠加，表格按对应时间桶并排列值。拖选时间后可恢复原窗口。打开看板时采用保存的时长，之后可调整时间或恢复看板默认时长。打开弹窗时暂缓自动刷新。复制链接保留当前窗口快照，不改变自动刷新状态。
- 编辑抽屉在提交前展示预览，关闭有未保存修改的表单需确认。侧栏模式和主题保留在本机，表单草稿仅保留在当前编辑过程中。

## 验收与回退

1. 先备份并执行增量迁移，滚动更换服务和同版本页面。全部实例就绪且配置版本一致后开放管理域名。兼容窗口只覆盖滚动部署，不双写配置。
2. 核对登录、权限、跨项目隔离、审计记录、图表与明细对账、操作冲突和任务执行。使用独立测试通道核对告警最终回执。观察登录失败、限流、查询延迟、存储异常和版本偏差。目标容量、HA 切换、证书与外部通道需在实际环境验证。
3. 关闭入口时先撤回代理路由并按需禁用成员以撤销会话，再移除 `TELEMETRY_CONSOLE_ORIGIN` 或单机 `server.console_origin` 并更新服务。回退版本按[单机手册](../DEPLOY-SINGLE-HOST.md)的数据库兼容性检查执行，保留审计、删除与遗忘结果。
4. 仓库验证使用 `bun run lint`、`bun run typecheck`、`bun run build`、`bun run test`。`bun run test:admin` 独立统计管理端覆盖率，`bun run test:e2e e2e/admin.spec.ts` 覆盖开发与生产构建的核心浏览器流程。
