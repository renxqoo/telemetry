# OneAster Telemetry

独立部署的数据埋点、错误追踪、分布式链路追踪、告警与产品分析平台。通过统一 SDK 接入业务代码，集中保存于 PostgreSQL，支持无界面运行，也可通过受审计的 API、CLI 和可选管理台检索与运维。

## 核心能力

- **[用户操作与入口转化](docs/JOURNEY.md)** 标准浏览器入口在自动发现公开页面时采集控件、滚动和体验信号。按页面分析入口、出口、位置与服务端目标，在用户旅程中核对操作和跳转证据。

- **[页面分析与用户旅程](docs/OPERATING-ANALYTICS.md)** 从模板进入具体内容，查看真实浏览、可见时长、完整样本覆盖率与已授权访问。经营目标按主体和动作键核对服务端结果，分币种查看成交与退款。

- **[监控管理台](docs/design/ADMIN.md)** 通过 Query API 同源提供 `/admin/`，支持信号趋势、错误与链路下钻、共享看板、告警处置、产品分析、回放、项目配置、具名成员与操作审计。使用 `TELEMETRY_CONSOLE_ORIGIN` 或单机配置 `server.console_origin` 启用。

- **[结构化日志](docs/LOGS.md)** 支持六级日志、独立读写权限、查询审计、采样、配额与保留期。使用请求 ID 和链路标识关联日志、事件和异常。服务端 [withStreamSpan](packages/sdk/TRACING.md) 记录首个非空响应块与流结束原因。

- **统一极简 SDK（TS/JS + React + Next + Go）**：单 DSN 或根地址一键初始化（`createTelemetry`、`createBrowserTelemetry`、`initNextTelemetry`、Go `telemetry.New`）；埋点、错误与链路一体化入口，TS 服务端 `AsyncLocalStorage` 与 Go `context.Context` 自动透传关联 `trace_id`/`span_id`。
- **安全开箱模式与严格合规模式**：项目级 `policy_mode: "standard" | "strict"`。`standard` 默认支持动态事件/属性/错误码/Span，内置全链路精确 PII 脱敏引擎（敏感键名、Bearer/JWT、API Key、邮箱、Luhn 银行卡、URL 凭证与查询参数；保留 `api_key_id`/`token_id`/`*_prefix` 等安全元信息键及 `input_tokens`/`output_tokens` 等数值 token 计数，同时继续扫描其值中的泄露密钥）及脱敏前端堆栈采集；`project.events` 属性策略支持 `required: true` 必填校验，高敏项目可切换 `strict` 强制双端白名单。Collector 在事件校验前即扣除配额，并为浏览器端点内置有界 LRU 单 IP 限流（`browser_ip_quota`，默认 60 events/s、burst 120，结合 `trusted_proxies` 抗 `X-Forwarded-For` 伪造）。用户画像通过认证的 `/v1/profiles/server` 修改，设备关联由可信服务端写入。
- **服务端强幂等与业务时间戳**：TS（`deterministicEventId`）与 Go（`DeterministicEventID`）SDK 均支持在 `CaptureContext` 中显式传入确定性 UUID v4 `eventId` 与业务发生时间 `occurredAt`，供 Outbox 重试或异步抄送直接命中 Collector 幂等收据。
- **错误 Issue 聚合与 SourceMap 闭环**：基于 16 分片防热锁计数与受影响用户去重实时聚合 Issue，支持 `open`/`resolved`/`ignored` 状态流转与已解决回归自动检测；支持服务端 SourceMap 上传（`POST /v1/sourcemaps`）在线按需还原（`?symbolicate=true`）与 CLI 本地离线还原。
- **实时多通道告警引擎**：事务型 Outbox + 多副本 HA Worker（`apps/worker`）。Worker 使用 `SKIP LOCKED` 领取待处理记录，并在数据库租约期内评估阈值规则。进程退出后的未完成记录可重新领取，Webhook 可能重复投递。支持新错误、回归、错误数阈值、Trace P95 延迟以及业务事件峰值和骤降告警，内置冷却去重和 Webhook（HMAC 签名）、飞书、钉钉及 Slack 通道。
- **[用户行为回放](docs/REPLAY.md)** 经用户同意后记录页面轮廓和操作轨迹。站点可单独启用脱敏界面，在管理台查看公开内容、按钮点击和切页。按会话或用户查找，用 CLI 导出可离线播放的 HTML。默认关闭，读取和删除分别授权并审计。
- **[事件目录与采集规则](docs/EVENT-CATALOG.md)** 支持为事件登记业务名称、负责人、触发条件和版本。可按来源及已上报属性将点击、曝光等动作归入业务事件，用 `dry_run` 预览匹配结果。
- **[事件治理和可视化采集规则](docs/EVENT-GOVERNANCE.md)** 提供规则版本、灰度发布、属性变换、虚拟事件、历史回算与数据质量巡检。[浏览器交互插件](packages/sdk/VISUAL.md)可按需拉取并执行规则、辅助圈选、检测重复和无响应点击。
- **[统一行为分析](docs/ACTIVITY.md)** 串联事件、错误、日志、Trace 与回放，从错误跳转到录制，按留存周期和路径节点查询账号名单。
- **[日志和行为告警](docs/ADAPTIVE-ALERTS.md)** 支持结构化日志过滤、历史阈值、单账号频次异常和同组通知降噪。
- **[资源控制与分层](docs/RESOURCE-CONTROLS.md)** 提供页面点击网格、项目配额、混合压测和 PostgreSQL 分区迁移。验收见[完整性清单](docs/COMPLETION-CHECKLIST.md)、[三项目对账](docs/RECONCILIATION.md)和[恢复演练](docs/LOCAL-RECOVERY.md)。
- **[账号与画像](docs/ACCOUNTS.md)** 支持关联多套标识、合并和撤销、组织成员、画像批量更新、自动规则、历史版本与遗忘任务。
- **[标签与分群](docs/AUDIENCES.md)** 按画像、静态名单、事件顺序、数值、错误及 Trace 组合人群。[行为模型](docs/BEHAVIOR-MODELS.md)支持留存、生命周期、归因、组合指标和漏斗下钻，时间口径见[分析时间与对比](docs/ANALYTICS-TIME.md)。
- **[异步分析和定时分群](docs/ANALYTICS-JOBS.md)** 提供可复用的成员快照、人数趋势、入群退群变化和[任务通知](docs/ANALYSIS-ALERTS.md)。升级前阅读[迁移步骤](docs/ANALYTICS-DELIVERY.md)。
- **PostgreSQL 产品分析与用户画像引擎**：16 分片小时级事件与链路（12 桶对数延迟直方图）预聚合 + 真实小时/日 UV 表 + [按代次记录的设备绑定](docs/IDENTITY.md)（首次登录串联匿名访问，换号和解绑保留原归属）+ `user_profiles` 原子画像（`set`/`set_once`/`increment`/`unset`）+ 隐私安全粗粒度地域维度（Collector 基于可信代理 CDN/Nginx 头或本地 MaxMind `.mmdb` 自动补齐 `country`/`region`/`city`，不存储原始 IP），支持受控只读 SQL 分析与 CSV 导出（`POST /v1/analytics/sql`）、通用属性聚合分析（`POST /v1/analytics/query`）、滑动重锚与同属性关联漏斗、N 天留存、用户路径分析（`POST /v1/analytics/path`）、Session 会话聚合（`GET /v1/analytics/sessions`）、频次与属性分布（`POST /v1/analytics/distribution`）、事件间隔耗时（`POST /v1/analytics/interval`）、单用户行为时间线（`/v1/users/:id/timeline`）、`?dry_run=true` 实时校验、脏数据隔离诊断（`/v1/diagnostics/rejections`）与 CLI NDJSON 批量历史数据导入（`import`）及 CSV 导出。
- **动态配置控制面**：PostgreSQL 持久化控制面（`TELEMETRY_CONFIG_SOURCE=database`）+ Admin API/CLI 动态管理项目、浏览器密钥与服务端 Token（创建自动返回 DSN，库内仅存 SHA-256），配置变更自动热生效，支持永不过期或显式有效期窗口。
- **强持久性与高可用底座**：PostgreSQL 同步事务确认、幂等收据表、强制 RLS 隔离、审计屏障、Group Commit 批量合并、分区维护与分片压缩；提供一键 `docker-compose.yml`、原生 Linux `systemd` 与三区 Patroni HA 渲染模板。

> 真实三可用区物理容灾、硬件 Watchdog Fencing、异地备份还原与 30 天 99.99% 线上 SLO 仍需在目标三区基础设施上使用 `bun run test:ha` 与 `bun run test:probe` 完成验收。

## 一键启动（Docker Compose）

```sh
cp .env.example .env
docker compose up -d --build
docker compose logs bootstrap
```

`bootstrap` 容器会自动完成数据库迁移并初始化首个 `standard` 模式项目，一次性打印可直接复制的 `browser_dsn`、`server_dsn`、`write_token` 与 `operator_token`。

数据库镜像、数据卷挂载路径和卷名后缀由 `.env` 的 `POSTGRES_IMAGE`、`POSTGRES_DATA_MOUNT`、`POSTGRES_DATA_VOLUME` 指定。已有 `.env` 时，将这三个配置项补入原文件。沿用原项目名和已用数据卷的后缀可继续使用原卷。跨主版本迁移时使用新卷，先在隔离实例验证备份恢复，再切换。

如需使用本地 GeoIP 解析浏览器地域，将有使用许可的 City MMDB 文件放在仓库外，把宿主机绝对路径写入 `.env` 的 `TELEMETRY_GEOIP_DB_PATH`，使用 `docker compose -f docker-compose.yml -f docker-compose.geoip.yml up -d --build` 启动。该配置只读挂载到采集器。代理地址校验、可信地域头和验证步骤见[浏览器地域解析](docs/DEPLOY-SINGLE-HOST.md#浏览器地域解析)。

## 业务接入速览

- **Next.js 前端**（[SDK 文档](packages/sdk/README.md)）：
  ```ts
  import { initNextTelemetry, telemetry } from '@oneaster/telemetry/next/client';
  initNextTelemetry({ dsn: process.env.NEXT_PUBLIC_TELEMETRY_DSN! });
  telemetry.identify(user.id);
  telemetry.track('checkout_clicked', { plan: 'pro' });
  ```
- **Node/Bun 服务端**（[SDK 文档](packages/sdk/README.md)）：
  ```ts
  import { createTelemetry } from '@oneaster/telemetry/server';
  const telemetry = createTelemetry({ dsn: process.env.TELEMETRY_SERVER_DSN! });
  await telemetry.withSpan({ name: 'orders.create', kind: 2 }, async () => {
    telemetry.track('order.created', { tier: 'pro' });
  });
  ```
- **Go 服务端**（[Go SDK 文档](sdk/go/README.md)）：
  ```go
  tel, _ := telemetry.New(telemetry.Options{DSN: os.Getenv("TELEMETRY_SERVER_DSN")})
  defer tel.Close(ctx)
  ```

## 开发、测试与运维命令

使用 Bun 1.4.5、部署配置选定的 PostgreSQL 和 Go 1.24+：

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run build
bun run test
bun run test:go
bun run test:reporting
```

`bun run lab` 启动[本地埋点验收页](tests/lab/README.md)，可在两个标签页核对元素曝光、前后端事件、日志、Trace 和错误回放。使用本机 PostgreSQL 临时实例，退出自动清理。

`bun run test:reporting` 独立构建并启动本机服务。它用 Chromium、TypeScript、Go 和 CLI 发送测试数据，逐条核对 PostgreSQL 明细、收据、API 分页与 CLI 导出。需要 Playwright Chromium、可运行 `go test -race` 的工具链，以及 PATH 或 `TELEMETRY_PG_BIN` 中的 PostgreSQL 服务端程序。详见[上报对账](docs/DELIVERY.md#上报对账)。

独立运行服务：`bun run ops:bootstrap`、`bun run collector`、`bun run query`、`bun run worker`、`bun run db:migrate`、`bun run db:maintain`。CLI 入口：`bun dist/packages/cli/src/main.js`（详见 [CLI 文档](packages/cli/README.md)）。生产 K8s 与原生 `systemd` 工件渲染：`bun run ops/render.ts INVENTORY_JSON OUT_DIR [--target k8s|systemd]`。

单机部署可直接下载 [GitHub Releases 最新原生包及校验文件](https://github.com/renxqoo/telemetry/releases/latest)，也可以在仓库根目录运行 `bun run build:native`，生成自带 Linux amd64 Bun 的 `artifacts/native/telemetry-linux-amd64.tar.gz`。目标机安装 PostgreSQL 工具，解压后配置 `telemetry.yaml` 并执行 `sudo ./telemetry install`，由 systemd 管理三个应用。使用 Docker 时可运行 `bun run build:standalone` 生成离线镜像包。环境要求、备份和回退见[单机部署手册](docs/DEPLOY-SINGLE-HOST.md)。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [SDK 接入](packages/sdk/README.md) | 统一 DSN、Browser/Server/React/Next 入口、脱敏堆栈与同意控制 |
| [链路追踪 SDK](packages/sdk/TRACING.md) | 服务端 span、W3C 传播、采样与生命周期 |
| [Go SDK 接入](sdk/go/README.md) | 零依赖 Go 一体化 `telemetry.New`、中间件与脱敏 |
| [CLI 文档](packages/cli/README.md) | events/errors/traces/issues/alerts/analytics/sourcemaps/projects/keys 命令 |
| [HTTP 服务与控制面](packages/application/README.md) | 采集、查询、Issue、分析、告警、SourceMap、Admin API 与 Worker |
| [PostgreSQL 驱动](packages/storage-postgres/README.md) | 持久化、RLS、分片汇总、连接预算与 HA 前提 |
| [运行与验收](docs/implementation/RUNNING.md) | 工程门禁、压测、HA 故障装置与生产运行 |
| [同类产品对照](docs/PRODUCT-COMPARISON.md) | 与 Sentry、PostHog、GlitchTip 的能力对照 |
