# 行为分析的时间口径与对比

[页面分析](OPERATING-ANALYTICS.md)按浏览进入发生时间归窗。离页可跨窗补足，接收截止由 `as_of` 固定。`watermark` 为减去迟到宽限后的时刻，未配置时为空。收入按成交和退款各自确认时间归期，队列价值按注册时刻起的固定天数归窗。数据盘点默认按接收时间。对比两者前应先对齐时钟、服务、浏览事件和主体口径。

`POST /v1/analytics/query` 和 `telemetry analytics query` 使用同一套选项。例子按新加坡自然日查看下单人数，并返回上期数据。

```sh
telemetry analytics query --environment production --kind event \
  --event_name order_paid --metric unique_users --granularity day \
  --time_field occurred_at --time_zone Asia/Singapore --compare previous_period \
  --from 2026-01-31T16:00:00.000Z --to 2026-02-07T16:00:00.000Z
```

HTTP 请求体使用同名字段。

```json
{
  "environment": "production",
  "kind": "event",
  "event_name": "order_paid",
  "metric": "unique_users",
  "granularity": "day",
  "time_field": "occurred_at",
  "time_zone": "Asia/Singapore",
  "compare": "previous_period",
  "from": "2026-01-31T16:00:00.000Z",
  "to": "2026-02-07T16:00:00.000Z"
}
```

## 查询规则

- `time_field` 默认取数据库接收时间 `received_at`。选择 `occurred_at` 时按客户端上报的发生时间筛选和分桶，补发事件可改变过去的结果。两种口径都按服务端保留期限排除过期记录，沿用项目、环境、服务和信号的授权与身份关联规则。
- `from` 和 `to` 是带毫秒的 UTC 时间，包含起点、排除终点。时区影响分桶边界及日历对比的移位。查询业务自然日时，应将两个本地零点分别换算成 UTC。纽约 2025 年 3 月 9 日的边界是 `05:00Z` 与次日 `04:00Z`，共 23 小时。
- `time_zone` 用于 `granularity=minute`、`hour` 或 `day` 分桶、标签和分群的活跃天数判定、上周或上月或去年同期的日历移位，默认 `UTC`。筛选标签或分群、按日历移位时，整窗汇总和分组排行也能指定同一时区。可传 `UTC` 或带地区的命名时区，如 `America/New_York`。不接受固定偏移量和地区缩写。`rows[].bucket` 始终给出桶起点对应的 UTC 时刻。回拨时两个同名小时分别显示，跳过的小时和无匹配事件的桶不补零。
- `compare=previous_period` 在同一数据库快照和保留截止时刻计算前一个等时长区间。当前区间为 `[from, to)`，上期为 `[from - (to - from), from)`。这按实际经过的毫秒数计算，跨夏令时切换时，上期边界可能偏离业务零点。
- 日历周、月、年及自定义窗口的比较和组合事件见[行为分析](BEHAVIOR-MODELS.md)。
- 响应保留当前的 `range` 和 `rows`。指定时间口径或时区时回显对应字段。启用对比时增加 `previous_period.range` 和 `previous_period.rows`。两期使用相同的指标、过滤、分组、排序和行数限制，独立聚合。按实际分组键解读结果，两期靠前的分组可能不同。

## 资源预算与回滚

当前和自定义比较窗口最长 30 天，每期默认最多 50 行、上限 200 行。日历移位后的窗口最多 34 天，两期合计最多 400 行，共用一次重查询并发配额和同一请求与 SQL 超时预算。时间范围非法、时区不可识别、没有分桶、标签、分群或日历移位却传入时区等情况返回 `400 invalid_request`。事件按接收时间分区，按发生时间查询可能访问更多分区。查询超时时可缩短区间并指定服务和事件名，不自动裁掉迟到事件。

上线后分口径观察查询耗时、超时和过载率，并核对 UTC 基线、迟到事件、夏令时与两期边界。接口采用可选字段，不需要迁移已有数据。先升级查询服务，再启用调用方选项。回滚时先停止发送新增可选字段，确认接收时间与 UTC 基线一致后再回滚查询服务。
