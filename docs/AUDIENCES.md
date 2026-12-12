# 用户行为画像、标签与分群

## 范围

查询端按需计算行为画像和分群。项目配置定义标签和分群，采集事务只处理明确配置的[画像更新](ACCOUNTS.md)。支持保存[定时任务与名单快照](ANALYTICS-JOBS.md)。`GET /v1/users/:id/profile` 可读取当前账号画像。

## 项目配置

在项目创建、更新或配置文件中设置可选的 `audiences` 对象。更新会整体替换该对象，传空数组可删除定义。静态标签可以用受信服务写入的布尔画像字段表达。动态标签可统计指定来源和服务的普通事件。以下是配置示例，名称均由业务方定义。

```json
{
  "audiences": {
    "tags": [
      { "name": "trial", "kind": "profile", "property": "plan", "value": "trial" },
      {
        "name": "signed_up",
        "kind": "event",
        "event_name": "registered",
        "source": "server",
        "min": 1
      },
      {
        "name": "called",
        "kind": "event",
        "event_name": "request_done",
        "properties": { "success": true },
        "source": "server",
        "min": 1
      },
      {
        "name": "returning",
        "kind": "event",
        "event_name": "request_done",
        "metric": "active_days",
        "min": 2
      }
    ],
    "segments": [
      { "name": "waiting", "all": ["trial", "signed_up"], "none": ["called"] },
      { "name": "engaged", "any": ["returning", "called"] }
    ]
  }
}
```

最多 32 个标签和 32 个分群。各自名称唯一，使用小写英文字母开头的事件标识格式。标签可用 `expires_at` 限定有效时间，查询窗口的结束时间达到该值时标签失效。事件、错误、顺序和链路标签可用 `service` 限定服务，`window_seconds` 从窗口末端向前取子区间，最多 30 天。

- `profile` 按当前标量画像值匹配。`op` 默认 `eq`，还支持 `neq`、字符串 `contains` 和 `prefix`、数字 `gt/gte/lt/lte` 及闭区间 `between`，区间值用两个升序数字组成的数组。
- `event` 必填 `event_name`，`error` 可以省略该字段。可限定 `source`、最多 8 个精确匹配的 `properties` 和最多 8 个同时满足的 `where` 条件。条件格式与画像一致。`metric` 默认 `count`，支持 `active_days`、`first_age_seconds`、`last_age_seconds` 和搭配数字属性名 `measure` 的 `sum/avg/min/max`。年龄为首次或最近一次匹配距窗口结束的整秒数。没有匹配时，次数、活跃日和求和按零计算，其余指标不命中。
- `sequence` 的 `steps` 包含 2 到 12 个事件名。按发生时间依次命中，允许中间出现其他事件。
- `trace` 按 Span 计数，可指定 `span_name`、`status_code`、`min_duration_ms`。同一 Trace 必须能够通过可见窗口内携带相同 Trace ID 的事件唯一关联一个账号。若同时配置错误标签，也会使用错误记录归属。无法归属或关联多个账号的链路不计入。
- `list` 需指定 `environment` 和 1 到 1000 个不同的 `user_ids`。请使用不透明标识。标识会保存在项目配置和依赖该配置的任务中。
- 事件、错误和链路标签至少提供一个闭区间边界 `min` 或 `max`。次数、天数和年龄的边界须为非负整数。

分群的 `all` 要求全部命中，`any` 要求至少一项，`none` 要求全部未命中。提供的各组须同时满足。直接填标签名，以 `@` 开头引用其他分群。未知引用和循环依赖无法发布。

```json
{
  "tags": [
    { "name": "pilot", "kind": "list", "environment": "test", "user_ids": ["u_17"] },
    { "name": "converted", "kind": "sequence", "steps": ["signup", "activated"] },
    { "name": "slow", "kind": "trace", "min_duration_ms": 1500, "min": 1 },
    { "name": "failed", "kind": "error", "window_seconds": 3600, "min": 1 }
  ],
  "segments": [
    { "name": "affected", "any": ["slow", "failed"] },
    { "name": "follow_up", "all": ["pilot", "@affected"], "none": ["converted"] }
  ]
}
```

## 查询

`POST /v1/analytics/audience` 接受 `environment`、`from`、`to`、`tag`、`segment`、`user_id`、`after_user_id`、`limit`。需要所选环境的 `read:events` 和项目全部服务的读取范围，避免因仅可见部分服务而把用户误判为未转化。配置含错误或链路标签时，还分别需要 `read:errors`、`read:traces`。默认最近 7 天，最长 30 天。默认 50 人，最多 200 人。按用户 ID 的 C 排序规则分页。下页使用返回的 `range` 和 `next_after_user_id` 保持窗口一致，每页取独立数据库快照。画像、绑定和迟到事件在两页之间可能变化，不能将各页视作冻结名单。

```sh
telemetry analytics audience --environment production --segment waiting --limit 50
telemetry analytics audience --environment production --user_id user_123
```

人群合并窗口结束前创建的画像、窗口内可识别的用户、有效静态名单及指定快照。合并账号时，只要任一本地成员的画像在窗口结束前已创建，该账号就具备画像入群资格。画像条件与分析查询都使用当前值，优先读取账号自身画像，其次读取最近更新的成员画像。成员、静态名单、快照和单人筛选统一按当前账号解析并去重。只统计项目、环境及服务范围内尚未过期的记录，活动次数和活跃天数仅统计普通事件。显式用户优先，设备按服务端可信绑定串联，未关联的匿名设备不计作账户。按左闭右开窗口统计。`time_field` 默认 `received_at`，可改为 `occurred_at`。活跃日按 `time_zone` 指定的时区去重，默认为 UTC，接受 UTC 和可识别的地区时区。同步查询遇到非法时区返回 HTTP 400 和 `invalid_request`。异步任务在执行时校验，非法时区使任务以 `invalid_request` 失败，不发布名单。返回用户 ID、窗口内事件总数、活跃天数、首次和最近活动时间、标签及分群名称。未活跃用户次数为零且时间为空。成员查询不回放历史画像，单人历史使用[画像版本查询](ACCOUNTS.md)。分页前的匹配总人数为 `total`，单一用户查询未命中返回空数组。查询在返回前写入事件读取审计，摘要包含请求与配置修订号，不记录原始筛选值。

## 按人群分析

`POST /v1/analytics/query` 和 `telemetry analytics query` 也接受 `tag` 和 `segment`。同时指定时取交集。使用人群条件时仅查询普通事件，权限与成员查询相同。分群在指标过滤前按本期时间窗口、时间字段和时区计算，服务范围取全项目。上期对比沿用本期的同一批用户。通用查询默认最近 24 小时，跨接口核对时请显式传入相同起止时间、时间字段和时区。

```sh
telemetry analytics query --environment production --segment engaged --metric unique_users --compare previous_period
```

筛选支持 `snapshot_id` 与可选的 `snapshot_version`，可以叠加标签与分群。具体可用接口见[行为模型](BEHAVIOR-MODELS.md)和[任务说明](ANALYTICS-JOBS.md)。上线与回滚按[迁移步骤](ANALYTICS-DELIVERY.md)执行。
