# 用户行为画像、标签与分群

## 范围

查询端按需计算行为画像和分群，不在采集事务中逐一评估标签。项目配置是标签和分群定义的唯一来源。没有新 SDK、报表、后台任务或独立人群副本。保留 `GET /v1/users/:id/profile` 查询业务方写入的原始属性。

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

最多 32 个标签、32 个分群。各自的名称唯一，使用小写英文字母开头的事件标识格式。画像属性按标量类型和值精确比较。事件规则可限定 `source`、项目内的 `service` 和最多 8 个精确匹配的 `properties`。计量指标默认 `count`，也可设为 `active_days`。至少提供一个非负整数边界 `min` 或 `max`，上下界均包含。零次事件也可以命中。分群的 `all` 要求全部命中，`any` 要求至少一项，`none` 要求全部未命中。提供的各组同时满足才会入群。分群必须引用已定义的标签，不能递归引用其他群。配置中不放用户标识名单或敏感属性值。

## 查询

`POST /v1/analytics/audience` 接受 `environment`、`from`、`to`、`tag`、`segment`、`user_id`、`after_user_id`、`limit`。需要所选环境的 `read:events` 和项目全部服务的读取范围，避免因仅可见部分服务而把用户误判为未转化。默认最近 7 天，最长 30 天。默认 50 人，最多 200 人。按用户 ID 的 C 排序规则分页。下页使用返回的 `range` 和 `next_after_user_id` 保持窗口一致，每页取独立数据库快照。画像、绑定和迟到事件在两页之间可能变化，不能将各页视作冻结名单。

```sh
telemetry analytics audience --environment production --segment waiting --limit 50
telemetry analytics audience --environment production --user_id user_123
```

人群由窗口结束前创建的当前用户画像与窗口内出现过的已识别用户合并。只按项目、环境及服务范围内尚未过期的普通事件计算。显式用户优先，设备按服务端可信绑定串联，未关联的匿名设备不计作账户。按左闭右开窗口统计。`time_field` 默认 `received_at`，可改为 `occurred_at`。活跃日按 `time_zone` 指定的时区去重，默认为 UTC。返回用户 ID、窗口内事件总数、活跃天数、首次和最近活动时间、标签及分群名称。未活跃用户次数为零且时间为空。当前画像值不提供历史回放。分页前的匹配总人数为 `total`，单一用户查询未命中返回空数组。查询在返回前写入事件读取审计，摘要包含请求与配置修订号，不记录原始筛选值。

## 按人群分析

`POST /v1/analytics/query` 和 `telemetry analytics query` 也接受 `tag` 和 `segment`。同时指定时取交集。使用人群条件时仅查询普通事件，权限与成员查询相同。分群在指标过滤前按本期时间窗口、时间字段和时区计算，服务范围取全项目。上期对比沿用本期的同一批用户。通用查询默认最近 24 小时，跨接口核对时请显式传入相同起止时间、时间字段和时区。

```sh
telemetry analytics query --environment production --segment engaged --metric unique_users --compare previous_period
```

## 切换和回滚

无旧字段或数据迁移。所有实例先升级再写入非空定义。观察控制面修订号、查询拒绝、超时、审计和抽样成员数量。切换后只使用统一的项目定义。回滚时先从配置移除 `audiences` 字段，确认各实例加载后再降级。旧版本使用严格配置校验，不接受新字段。
