# 统一行为分析

## 范围与切换

浏览器录制首片携带可选的起始时间，查询 API、CLI、PostgreSQL 和异步分析任务共同提供账号时间线、错误定位、留存与路径名单、项目级页面事件口径。旧客户端缺少起始时间的录制仍可播放，无法按错误时间定位。客户端身份声明不建立设备绑定。原用户时间线保持默认响应。

升级前备份，停止采集、查询与任务处理，执行 `bun run db:migrate`，确认就绪再启用匹配版本的服务、SDK 和 CLI。监控录制拒绝、无法定位、查询耗时、超预算、名单人数和删除审计。无双写期。回退先停用新功能和待处理任务，停止流量。无新写入可恢复旧备份，已有新写入或删除时保留现有记录并向前修复，避免恢复已遗忘的数据。

## 逐页旅程

[页面分析与用户旅程](OPERATING-ANALYTICS.md)按发生顺序组织一次次浏览。访问详情需 `read:events` 与 `read:journeys`。按会话聚合的事件数跳出和基于完整会话的运营跳出分别命名。后者排除自动曝光等非主动事件。

## 账号时间线

`GET /v1/users/:id/timeline` 在传入 `signals` 时按账号返回 `items`、`range` 和 `next_cursor`。查询需要 `read:events`，请求的错误、日志、Trace 与录制还分别需要 `read:errors`、`read:logs`、`read:traces`、`read:replays`。无权限的组合整次拒绝。省略 `signals` 保持原有事件、错误和画像响应。

```sh
telemetry users timeline --environment production --id buyer --signals event,error,log,trace,replay --order desc --limit 50
telemetry replays list --environment production --service web --account_id buyer
telemetry replays locate --environment production --service web --error_id "$ERROR_ID"
telemetry replays play --environment production --service web --error_id "$ERROR_ID" --out "$HOME/fault.html"
```

按收到信号的时间排序，默认最近 30 天，最长 90 天，范围左闭右开。可传 `from`、`to`、`service`、`order=asc|desc` 和 `limit`（1 到 500）。使用非空 `next_cursor` 作为 `cursor` 继续读取，保留相同用户、信号、排序和筛选条件。游标保存初始时间范围，有效期 15 分钟。各页独立读取，账户归属或可见记录可能变化。返回信号类型、时间、服务、标识和摘要，省略属性、日志正文、错误栈、Span 属性和录制帧。链路每个 Span 对应一行，仅展示同一可见范围内能通过 Trace ID 归属唯一已知账号的链路。证据使用有权查看的事件、错误和日志。

## 录制身份和错误定位

`GET /v1/replays` 的 `account_id` 需要事件和录制读取权限。它与精确匹配原始声明的 `user_id` 互斥。优先使用录制声明的用户，匿名录制按第一片接收时的设备绑定代次关联，再解析当前账户别名。首次绑定可以接回此前的匿名录制，换号不会把上一代录制挪给新用户。合并、拆分按查询时的账户关系生效，原记录保持不变。

`GET /v1/replays/locate?environment=production&service=web&error_id=...` 需要错误和录制读取权限。只定位同一项目、环境和服务下的浏览器错误，同一会话、相容的设备及一致的账号归属才参与匹配。使用首片 `started_at` 和错误 `occurred_at` 两个客户端时间的差值。设备时钟变化可能带来偏差。匹配唯一且位于已上传帧时间范围内时返回 `status=matched`、`basis=client_clock`、`offset_ms`、会话、起始时间和录制 ID。未找到错误返回 404。缺少会话、缺少起始时间、无录制、超出已录时段或多段匹配时返回 `status=unavailable`，原因分别是 `missing_session`、`missing_start`、`no_recording`、`outside_recording` 和 `ambiguous`。CLI 在无法定位时停止导出。离线文件只增加偏移量及返回错误位置的按钮。

## 留存和路径下钻

`POST /v1/analytics/retention` 传入留存查询字段和必填 `drilldown`。日期使用分桶时区的自然周期起始日。`period` 从零到 `periods`，`status` 可用 `cohort`（全部建组成员）、`retained`（默认，当期返回）或 `dropped`（当期未返回）。返回成员与统计共用同一次计算。普通统计继续使用 GET。

`POST /v1/analytics/path` 可选 `drilldown`，按返回序列的第 `step` 个节点匹配 `node`。从 1 开始，反向路径也按返回顺序。查询使用完整匹配路径，同一个人多次命中只计一次。两类查询均只列已识别账号，匿名主体仍可能贡献汇总。复用原有服务过滤、分群和时间口径。未指定分群时，路径节点包括普通事件，另有 `read:errors` 权限时还包括错误。指定分群时只以普通事件组成路径。名单审计记录路径查询和分群筛选所使用的信号种类。

```sh
telemetry analytics retention --environment production --cohort_event opened --return_event paid --from 2026-02-01T00:00:00.000Z --to 2026-02-02T00:00:00.000Z --drilldown '{"cohort_day":"2026-02-01","period":1,"status":"retained","limit":50}'
telemetry analytics path --environment production --anchor_event opened --drilldown '{"step":2,"node":"paid"}' --async true --save_as converted
```

同步响应增加 `members`，默认 50 人，每页最多 200 人。用 `members.next_after_user_id` 作为 `drilldown.after_user_id`，固定相同窗口和筛选。通过查询参数 `async=true&save_as=...` 发布[名单快照](ANALYTICS-JOBS.md)，上限 5 万人，不能从中间页发布。固定日期的留存名单不可指定滚动调度间隔。

## 页面事件语义

项目创建与更新支持 `page_events`，例如 `{"view":["opened"],"leave":["departed"]}`。两组各含 1 到 16 个不重复的物理事件名，不能重叠，严格模式要求事件已注册。给 `projects update` 传入 `--page_events null` 恢复默认。会话分析仅用普通事件统计浏览次数和离开时长，同名错误仍计入会话错误率。按除离开事件、`page_checkpoint` 与 `page_segment` 外的普通事件数不超过一次判定事件数口径的跳出，时长取首尾跨度和离开事件非负 `duration_ms` 总和的较大值。使用查询时项目配置，不改写历史记录或变更 SDK 事件名。
