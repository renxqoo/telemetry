# Application HTTP services

`createCollector({ store, config, now? })` and `createQueryApi({ store, config, cursorKeys, now? })` synchronously return a Hono v5 `HttpApplication` backed by Bun's native `Bun.serve` runtime (`app`, `fetch`, `request`, `listen`, `close`, `forceClose`). Hono and the application facade share the same request dispatcher. An application instance owns at most one listener. Create a new instance after closing it. The caller owns the store and closes it after the HTTP server drains. `store` implements `TelemetryStore`. `config` is the return value of `createConfigManager(input, { now? })`. `cursorKeys` is a nonempty array of `{ id, secret }`; the first key signs, all keys verify. IDs use 1–128 ASCII letters, digits, underscores or hyphens, and each secret requires at least 32 UTF-8 bytes. Store keys outside the configuration file.

The manager fully validates and freezes configuration, atomically replaces it with `update(input)`, refuses revision or creation-time rollback, and rejects new requests at expiry. An invalid update leaves the old valid configuration active. `status()` reports `active_revision`, configuration `digest`, `expires_at`, and `valid`. HTTP `/live`, `/ready`, and `/metrics` contain no credentials or event data. `/ready` checks the driver as well as the current configuration. The per-instance concurrency gate retains its slot until a timed-out or disconnected store operation exits. A disconnected request without pending store work immediately releases its slot and cancels its deadline timer. HTTP success and error envelopes use a server-generated UUID v4 request_id compatible with SDK validation. The body receive timeout applies only until parsing finishes; storage and COMMIT continue under the shared request deadline. Deadlines abort store work; write confirmation at a deadline is reported as unknown. No response body or request query is logged.

Browser keys can opt in to [session replay](../../docs/REPLAY.md) with `allow_replay: true`. Accepting visual frames also requires `allow_visual_replay: true` on the same key. The collector accepts dedicated replay chunks at `POST /v1/ingest/replay`. The query API checks `read:replays` on both GET routes and `delete:replays` for deletion, scoped to a single environment and service.

Configuration is strictly validated; unknown fields are rejected. All fields below are required unless marked optional. The exported `Configuration` TypeScript type is authoritative:

Project IDs use the shared UUID validator and may use UUID versions such as v4 or v7; SDK expected identity and ACK validation use the same rule. Event and request IDs remain lowercase UUID v4. All three retention day counts must be integers from 1 through 3660. Invalid initial configuration is rejected, and invalid updates retain the previous active configuration.

```ts
const configuration = {
  schema_version: '2',
  revision: 1,
  created_at: '2026-11-01T00:00:00.000Z',
  not_before: '2026-11-01T00:00:00.000Z',
  expires_at: '2026-11-02T00:00:00.000Z',
  profile: 'development',
  endpoints: ['http://127.0.0.1:4320'],
  trusted_proxies: [],
  limits: {
    max_concurrent: 10,
    request_timeout_ms: 3000,
    body_timeout_ms: 750,
    shutdown_timeout_ms: 15000,
    latency_buckets_ms: [10, 50, 100, 250, 500, 1000, 2000, 3000],
  },
  retention: { event_days: 30, receipt_days: 7, audit_days: 90 },
  projects: [
    {
      id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
      environments: ['production'],
      services: ['web'],
      events: { model_viewed: { model_id: { type: 'string', nullable: false } } },
      error_policy: {
        properties: { operation: { type: 'string', nullable: false, values: ['generate'] } },
        codes: ['generation_failed'],
        safe_messages: [],
      },
      browser_keys: [
        {
          key: 'pub_example',
          environment: 'production',
          service: 'web',
          origins: ['https://example.com'],
        },
      ],
      service_accounts: [
        {
          key_id: 'reader',
          secret_sha256: '<64 lowercase SHA-256 hex characters>',
          environments: ['production'],
          services: ['web'],
          permissions: ['read:events', 'read:errors'],
        },
      ],
      quota: { events_per_second: 500, burst: 1000 },
      query_quota: { requests_per_second: 100, burst: 200 },
    },
  ],
};
const config = createConfigManager(configuration);
const collector = createCollector({ store, config });
const query = createQueryApi({
  store: queryStore,
  config,
  cursorKeys: [{ id: 'current', secret: injectedCursorSecret }],
});
```

This example requires a current validity window and a real secret digest. Service tokens are `key_id.secret`, where secret is at least 32 UTF-8 bytes and has no whitespace. Store only SHA-256 of the secret portion in `secret_sha256`. Digest comparisons use constant-time equality. A browser key binds one environment/service and exact Origin. Browser requests carrying Cookie or Authorization are rejected before body parsing; allowed origins receive explicit CORS headers including `Access-Control-Expose-Headers: Retry-After`, and application responses carry `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. `ha` requires HTTPS endpoints and HA driver capabilities. `trusted_proxies` entries are validated IPv4/IPv6 addresses, CIDRs, or trust keywords (`loopback`, `linklocal`, `uniquelocal`). Slow-drip request bodies are bounded per request by `body_timeout_ms` (pre-header Slowloris drip is handled at the edge reverse proxy / Bun header size limit), idle keep-alive sockets are closed after `keepAliveTimeoutMs`, and shutdown sends `Connection: close` while closing idle sockets promptly.

Property policies support `type: string | number | boolean`, `nullable`, optional `required: boolean` (missing required keys reject with `missing_required_property` in `?dry_run=true`, HTTP 422, and `/v1/diagnostics/rejections`; in `strict` mode rejection samples record only `property_keys` without raw property values), optional same-type `values`, and optional numeric `min`/`max`. Unregistered properties, names, and error codes yield indexed `invalid_event`. Error safe messages are retained only when explicitly enumerated. Frames accept only file paths, credential-free http/https/file URLs, Node built-in module identifiers and webpack/webpack-internal URLs. HTTP, HTTPS and file URLs become paths, query and fragment text is removed, and frames using other schemes or credentialed URLs are dropped. Payload digest is calculated before this projection. The fingerprint uses a v2 prefix and the authenticated project, environment, service, source, type, code and first three projected frames (omitting `release` for cross-release grouping). Before decoding browser request bodies, the Collector uses a separate per-IP and Origin request bucket. It uses the highest configured browser IP rate and burst among projects that allow that Origin. Event quotas are enforced immediately after authentication and scope authorization (before event projection and rejection recording) per receiving instance: browser routes first check a bounded LRU per-client-IP bucket (`browser_ip_quota`, default 60 events/s, burst 120, resolving client IP from `trusted_proxies` right-to-left without trusting spoofed headers) and then the per-project/source bucket (`browser` and `server` use independent token buckets). The Collector verifies the write credential and service scope for `/v1/profiles/server`. Only server writes can persist a device-to-user link. Query routes enforce optional per-project `query_quota` (default 100 req/s, burst 200); 429 carries `Retry-After`. Body receive timeouts return HTTP 408 and are recorded in `telemetry_requests_total` and duration histograms. Storage integrity violations return non-retryable 503 (`storage_integrity_error`). No global quota is claimed.

Lists use exact registered HTTP filters and received-time bounds, at most 7 days and 500 rows. A missing range defaults to the previous 24 hours. Page cursors bind current permissions, services, kinds, endpoint category, normalized filters, order, driver and contract version, and expire after 15 minutes. Store page cursors are internal JSON `PageKey` values; only the application HMAC-signed token is sent to HTTP clients. The driver performs lookup, expiry/category/service filtering, and audit atomically.

Collector and Query expose `telemetry_storage_pending_cleanup` when the store provides a live cleanup snapshot. PostgreSQL reports the current pending and unresolved backend count for each configured physical node, including zero after recovery. The scrape reads local state without a database request. The incident counter retains historical failures. An incident log records that node’s backlog at the time of the incident. Startup reports excess connections after registering the previous instance’s sessions and before reclaiming them.

Metrics expose bounded route-template/method/status request counters, request-duration histograms using the configured strictly increasing `latency_buckets_ms` (1–32 buckets), controlled rejection codes, active requests, storage pool incident/pending-cleanup metrics (`telemetry_storage_incidents_total`, `telemetry_storage_pending_cleanup`), config reload failure counter (`telemetry_config_reload_failures_total`), active configuration revision/digest, validity and expiry timestamp. Changing histogram boundaries clears in-process duration counters. No user/event/request identifiers or raw query strings become labels.

## Runtime entry points

`apps/collector/src/main.ts` and `apps/query-api/src/main.ts` call `startService(role, createStore)` from the application runtime. Provide `TELEMETRY_CONFIG` as a structured configuration file path and `TELEMETRY_SECRETS_FILE` as an owner-only regular (non-symlink) 0600 JSON file up to 1 MiB. Its schema is `{ database_url, cleanup_database_url?, cursor_keys?, store_options }`, where `store_options` contains required `instanceId`, `nodeId` and optional PostgreSQL pool/statement/lock/commit/response/cleanup budgets. HA includes `requireTls: true` and `physicalNodes: [{ id, connectionString, cleanupConnectionString }]` for the driver's physical-node contract. Query requires cursor keys. `TELEMETRY_INSTANCE_ID` overrides the stable instance identity for StatefulSet replicas. `HOST` defaults to loopback; public container listeners explicitly inject `HOST=0.0.0.0`. `PORT` defaults to 4320 (collector) or 4321 (query).

Instead of a secret file, inject `DATABASE_URL`, optional `TELEMETRY_CLEANUP_DATABASE_URL`, optional `TELEMETRY_CURSOR_KEYS_JSON` and `TELEMETRY_STORE_OPTIONS_JSON`. No secrets are accepted as process arguments. The runtime checks storage readiness before listening, emits structured JSON operational logs (without secrets or payload contents) for startup, storage incidents, reload failures, and shutdown, polls configuration every 15 seconds, rejects runtime `profile` switches, and preserves valid active configuration on update failure. SIGINT/SIGTERM stop admission and drain HTTP and worker operations within the configured shutdown deadline. After forced HTTP closure, storage cleanup gets a separate budget of at most two seconds. `startService` returns `{ app, config, close }` for controlled lifecycle embedding. Production HA and SLO still require the independent topology/fault exercises described by the operational design.

Stored query events include `clock_skew_ms = received_at - occurred_at` in milliseconds. It is an observed client/server time difference including transit delay, and is not a clock-accuracy or latency guarantee.

Service account keys have separate write and read roles: a key combining `write:server` with any `read:*` permission is rejected during configuration validation. Generate independent secrets for the writer and reader accounts.

## 链路采集与查询

配置 schema 为 2。新增权限 write:traces/read:traces，任一 write:* 与任一 read:* 不得混在一个帐号；旧事件权限不会隐式授权 trace。项目 trace_policy 默认为空白名单，trace_quota 默认每秒 2000、burst 4000；limits.traces 为有界采集预算及 trace 子并发配额，limits.trace_queries.page_bytes 为 4–8 MiB，retention.trace_days 默认为 30。默认子并发 10，不能大于全局 max_concurrent。所有配置均原子校验，过期和无效更新按现有规则拒绝。

POST /v1/traces 接受 OTLP JSON/Protobuf 与 identity/gzip，需要 Bearer 秘密和 X-OneAster-Environment。Cookie/Origin 不放行。成功/部分成功使用 OTLP 响应；失败包括提前的鉴权、正文、并发、限流（gRPC code 8 `RESOURCE_EXHAUSTED`）和截止错误都使用同编码 google.rpc.Status，未知媒体类型用 JSON。空批次按最小代价 1 计入 `trace_quota`。200 仅在当前持久化 profile 的提交确认后返回，临时数据库故障不是 partial success。

GET /v1/spans 与 GET /v1/traces/:trace_id 使用 read:traces、固定筛选、签名游标和同步审计。按接收时间分页，默认最近 24 小时、最大 7 天，每页最多 500 项，同时按完整响应字节截连续前缀。详情只展示授权服务片段，completeness 为 unknown，无可见记录统一审计后 404。纳秒和 int64 为字符串。

/metrics 包含固定名字的 telemetry_traces_*_total 接收/接受/拒绝/重复/冲突、投影删除、未支持扩展、压缩/解压字节、解码/写入时长计数，以及 telemetry_active_trace_requests；无 trace ID、操作名、属性或秘密标签。

完整字段、默认限制和安全策略见 [链路协议](../../docs/design/TRACES-SPEC.md)。系统仅接受 schema 2 配置。

## 动态控制面、Issue、告警、分析与 SourceMap

- **动态配置控制面**：设置 `TELEMETRY_CONFIG_SOURCE=database` 后，Collector、Query API 与 Worker 从 `telemetry.control_settings` 自动热加载配置（`expires_at` 为可选字段）。Query API 提供 `/v1/admin/settings`、`/v1/admin/projects`、`/v1/admin/projects/:id/browser-keys`、`/v1/admin/projects/:id/service-accounts`：全局设置与项目增删仅允许全局 `TELEMETRY_ADMIN_TOKEN_SHA256`（必须为 64 位小写十六进制），项目级 `admin:control` 服务账号仅限操作所属项目自身配置与密钥。
- **项目策略模式**：项目支持 `policy_mode: 'standard' | 'strict'` 与 `redact_keys`。`standard` 模式接受动态事件、属性、错误码、脱敏 `safe_message` 与 Span，并执行自动 PII 脱敏（含非 HTTP 数据库/缓存/队列凭证 URI）。
- **错误 Issue 与在线 SourceMap**：`/v1/issues`、`/v1/issues/:fingerprint`（支持 `?symbolicate=true`）、`PATCH /v1/issues/:fingerprint`（支持 `resolved_in_release` 防止旧版滞后错误误回归）；`/v1/sourcemaps` 支持上传、列出与删除 v3 `.map` 工件（删除路径执行与上传相同的规范化校验），`GET /v1/errors/:source/:id?symbolicate=true` 支持按需还原。
- **实时告警与 HA Worker**：`/v1/alerts/rules`（支持 `new_issue`、`issue_regression`、`error_threshold`、`trace_latency` 、`event_threshold`、`event_drop` 以及[后台任务通知](../../docs/ANALYSIS-ALERTS.md) `audience_change`、`data_quality`；响应仅返回渠道类型及 `has_secret`，更新相同渠道时省略密钥保留原签名设置，`""` 清空密钥，非全服务权限账号禁止操作通配规则）、`/v1/alerts/rules/:id/test`（支持测试已禁用规则）、`/v1/alerts/deliveries`（按服务作用域隔离）。独立进程 `apps/worker/src/main.ts`（默认端口 4322，提供 `/live`、`/ready`、`/metrics`，启动校验存储能力与 HA 约束）通过数据库租约认领 Outbox 和评估阈值规则，投递前校验 URL 和 DNS 结果，仅连接已验证的公网地址，按原域名验证 TLS。Webhook（HMAC-SHA256）、飞书、钉钉与 Slack 投递应用冷却策略。事件数、错误数和 Trace P95 告警按接收时刻使用 `[评估时刻 - window_seconds, 评估时刻)`，完整 UTC 小时读取汇总，两侧的部分小时读取原始记录。`event_drop` 比较已经完结的 UTC 小时，存在部分到期的分片时按小时回查明细，直接用计数比较降幅阈值。过期投递在维护删除之前即从查询结果隐藏。
- **产品分析、受控 SQL、地域维度、用户画像与端维度过滤**：Collector 在 `/v1/ingest/browser` 上自动解析粗粒度地域（`country`、`region`、`city`，永不存储原始 IP）：仅当请求来源匹配 `trusted_proxies` 时采信 Cloudflare / Vercel / CloudFront / Nginx 地域头（`CF-IPCountry`、`X-Vercel-IP-*`、`CloudFront-Viewer-*`、`X-Geo-*`），并支持通过环境变量 `TELEMETRY_GEOIP_DB_PATH` 加载本地 MaxMind `.mmdb`（含边界检查、DAG 节点上限与防原型污染解析）补齐相容的地域信息。浏览器普通事件的入库上下文含采集器生成的 `geo_resolution`，不接受客户端指定。质量巡检的 `geography` 统计地域字段覆盖和自动解析成功率，指定 `signals` 且含 `event` 的用户时间线返回范围内首次和最近访问地域，详见[用户地域](../../docs/design/ADMIN.md#用户地域)。Query API 提供 `/v1/analytics/timeseries`（UTC 小时和日 UV、事件趋势与 Trace P50/P95/P99，遵守信号权限和每条记录的 `retain_until`，支持混合保留期，匿名设备与留存共用查询时的用户归属，明确上报的用户优先）、`/v1/analytics/top`、`POST /v1/analytics/query`（通用事件/属性/用户画像与 `ctx.country`/`ctx.region`/`ctx.city` 聚合过滤分组，支持含 `null` 的 `in` 过滤与防溢出科学计数法解析）、`POST /v1/analytics/sql`（单遍词法分析 + 表/函数白名单 + `SET LOCAL ROLE telemetry_sql_reader` 数据库角色降权隔离、只读事务、5s 超时、行数上限与公式转义 CSV 输出）、`POST /v1/analytics/funnel`（支持轻量 ID-Mapping、滑动重锚、步骤过滤、`join_property` 关联与 `group_by`）、`POST /v1/analytics/path`（正向/逆向事件或路由路径分析）、`GET /v1/analytics/sessions`（会话时长、跳出率、错误会话率及按端/地域维度分组）、`POST /v1/analytics/distribution`（频次/数值属性分桶与分位数，守恒含下溢/上溢全量样本）、`POST /v1/analytics/interval`（双事件及同事件链式间隔耗时分位数与直方图）、`/v1/analytics/retention`、`/v1/analytics/breakdown`（含 `country`/`region`/`city`），其中原始明细扫描类重分析接口受独立子并发配额保护（超限时返回 `503 overloaded` 且不阻塞常规事件/Issue/预聚合查询）；Collector 提供 `POST /v1/profiles/server`（原子画像写入与 `device_id` 关联，校验 `assert_safe_session`）以及 `/v1/ingest/{browser,server}?dry_run=true` 联调校验；Query API 提供 `/v1/users/:id/profile`、`/v1/users/:id/timeline`（共享设备不泄漏他人已登录事件）、`/v1/diagnostics/rejections`，且 `/v1/events` 与 `/v1/errors` 支持 `session_id`、`device_id`、`platform`、`device_type`、`os`、`browser`、`country`、`region`、`city` 过滤。

Alert webhook destinations require HTTPS and public addresses. The worker connects only to validated addresses and preserves TLS hostname checks. Local development can explicitly enable private destinations on Query API and Worker with `TELEMETRY_ALLOW_PRIVATE_WEBHOOKS=true`.

### 版本采集完整性

质量巡检的 collection 按服务、来源和发布版本列出本窗口事件数、明确标记为自动化的浏览器事件数以及最大入库延迟。浏览器时长使用访问重建规则，区分完整、检查点下界、身份中断、冲突及未知，页面 URL 覆盖和版本时长均使用本次巡检的 `page_events` 规则，预演时使用候选规则。URL 覆盖按浏览事件条数统计。版本时长按同一服务、会话、标签页和浏览标识重建，每组重复入口记一次冲突。仅有技术续段时不增加浏览量，续段与真实入口共用标识时保留真实入口并计冲突。原始明细、数据盘点和质量巡检保留全部记录。业务分析和项目报表在聚合前应用[流量规则](../../docs/ANALYTICS-TIME.md#业务流量与身份)。巡检按事件统计三类排除量和纳入量，可核对原始总量。没有标记不代表已确认为真人。统计受查询窗口和采样限制，不根据相邻时间补写缺失事件。

管理员可通过 PATCH /v1/admin/projects/:id/browser-keys/:credential 同时设置 allow_replay 和 allow_visual_replay 两个布尔值。开启画面必须同时允许回放。禁用时将两者设为 false，已有回放继续按项目保留期管理。
