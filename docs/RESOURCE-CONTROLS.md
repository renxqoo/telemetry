# 点击网格、资源配额与存储分层

## 页面点击网格

取得用户同意后，按[浏览器交互插件](../packages/sdk/VISUAL.md)启用 `installClickHeatmap`，传入业务定义的稳定页面 ID。严格模式还要登记 `interaction_click` 事件及属性。使用有 `read:events` 权限的账号，在允许的环境和服务内查询。

```sh
telemetry analytics heatmap --environment production --service web --page_id checkout --columns 20 --rows 12
```

等价请求为 `GET /v1/analytics/heatmap?environment=production&service=web&page_id=checkout&columns=20&rows=12`。可用 `from` 和 `to` 指定接收时间范围，默认最近一天，最长 31 天。行列各为 1 至 100 的整数，默认各 20。服务端只计入同页、来源为浏览器、两个坐标均为 0 到 1 之间数值的普通点击事件。坐标按视口计算，滚动位置和不同布局可能落入同一格。左上角为零，恰在右边或下边的点击归入末列或末行。响应包含 `service`、`page_id`、`columns`、`rows`、`range`、点击总数 `total` 和非空 `cells`。每格只含 `x`、`y`、`clicks`。计数受同意、采样和实际到达率影响。

## 项目预算

在项目配置的 `resource_quotas` 下选择需要限制的资源，配置的是每个实例上这个项目的速率和突发容量。多副本不共享余额。变更时按最大副本数核算允许的总量。控制面 `projects create` 与 `projects update` 也接收 JSON 对象。更新会替换整个对象，传 `{}` 可清空这些独立限制。

```sh
telemetry projects update --id "$PROJECT_ID" --resource_quotas '{"analytics":{"per_second":10,"burst":20},"replay_reads":{"per_second":20,"burst":40},"replay_chunks":{"per_second":100,"burst":200},"replay_bytes":{"per_second":1048576,"burst":2097152}}'
```

- `per_second` 是每秒补充量，须大于零。`burst` 为正整数。`replay_bytes` 最小突发容量为 32768 字节。所有数字均需依据实际负载配置。
- `analytics` 按 `/v1/analytics/` 请求数计，`replay_reads` 按回放列表、定位和明细请求数计，分页分别占用额度。项目总查询配额继续生效。异步任务提交只按 API 请求计数，不限制后台运行时间。
- `replay_chunks` 每次接收一片消耗一个单位。省略时独立使用项目事件配额的速率和容量。`replay_bytes` 统计校验通过的整个请求对象按 `JSON.stringify` 序列化后的 UTF-8 字节数，忽略额外空白和等价转义。进入后续限制前已消耗的额度不退还。浏览器单 IP 限制和分片大小限制仍生效。
- 限流返回 HTTP 429。按 `Retry-After` 退避，上传重试沿用原录制 ID 和序号。队列满或等待超时会返回 503。响应不确定时应使用原身份对账。

## 混合负载

使用临时 PostgreSQL 测试。不要设置指向业务库的 `TELEMETRY_LOAD_DATABASE_URL`。以下命令假定输出目录已存在。

```sh
bun run test:load --duration-ms 60000 --rate 500 --log-rate 500 --trace-rate 500 --query-rate 10 --trace-query-rate 10 --replay-rate 100 --queue-capacity 20 --queue-wait-ms 750 --out artifacts/mixed-replay.json
```

`--replay-rate` 为每秒新增的测试录制数，范围 0 到 500，默认 0。每段发送两片五帧，再按录制 ID 读回摘要和帧。检查计划、发送、确认、实际落库、唯一分片、完整录制、读回、失败和时延。`peak_concurrent_recordings` 是同时进行的上传和校验任务峰值。查询响应也要通过结构和服务范围检查。压测使用专用项目及配额，无法代替实际链路、真实内容分布或跨节点容量验收。

## PostgreSQL 表空间

默认关闭。适用于事件、错误、日志共用的日分区和 Span 日分区。回放、收据和汇总表不参与迁移。分区保留在原父表下，逻辑上只有一份数据。到期清理、查询、账号遗忘继续通过原表执行。

先用经过验证的备份做恢复演练。由数据库管理员准备持久化表空间，确保主备路径、备份和恢复策略覆盖所有表空间。使用已有的数据库默认表空间作为热端，并给维护时使用的 `telemetry_owner` 授予目标表空间的 `CREATE` 权限。两个名称必须不同，以小写字母开头，只含小写字母、数字或下划线，最长 63 字符。缺少权限、空间不存在或分区位于所选两端之外会报错。不会创建表空间或移动配置之外的分区。

使用部署环境的 `TELEMETRY_MAINTENANCE_DATABASE_URL`。下例只预览分层，正常的过期清理和分区预建仍会执行。

```sh
TELEMETRY_PARTITION_TIERS_JSON='{"hotDays":7,"hotTablespace":"pg_default","coldTablespace":"telemetry_cold","maxPartitions":1,"mode":"preview"}' bun run db:maintain
```

- `hotDays` 取 1 到 3660。以数据库 UTC 当日零点减去指定天数为界，早于边界的分区移往冷端，其余放在热端。`maxPartitions` 每轮取 1 到 100。`tiers.candidates` 表示本轮移动前的待处理数量，`tiers.moved` 列出已成功移动的分区。没有 `tiers` 结果时不能推断迁移已完成。
- 切到 `balance` 前估算额外磁盘、复制延迟和 WAL 量。低峰期从每轮一个分区开始。每个分区独立事务，先尝试取得排他锁，冲突时立即失败。同一源表空间内的附属索引随分区一起迁移。复制期间访问该分区的请求可能等待。命令整轮预算 15 秒，超时时核对已提交的分区再安排下一轮。较大的分区应先在等量测试库评估，用存储接口 `maintain` 显式设置 `deadlineAtMs` 并安排维护窗口。
- 回退使用相同表空间并切到 `restore`，分批把冷分区及同源索引迁回热端。复查 `tiers.candidates` 归零，核对查询、保留期、遗忘结果和复制进度后再移除配置。直接取消环境变量只会停止后续搬迁。
