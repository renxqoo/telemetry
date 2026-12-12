# 行为分析与成员下钻

## 范围和切换

公共查询 API、协议类型、存储契约、PostgreSQL 只读分析及 CLI 同步提供以下选项。计算复用已授权事件、设备代次与标签规则，查询审计仍写入现有表。异步执行与成员复用见[任务说明](ANALYTICS-JOBS.md)，整体升级按[交付说明](ANALYTICS-DELIVERY.md)执行。无需更新 SDK 或前端。调用方可在所有查询实例更新后使用新增参数。回滚先停用相关请求，待在途查询结束后恢复应用。核查成员数、响应耗时、查询超时和拒绝率。历史分析只能使用未过期记录。

## 分群和成员

趋势、Top、拆解、漏斗、留存、路径、会话、分布、间隔及模型接口均支持可选的 `tag`、`segment`、`snapshot_id` 和 `snapshot_version`，模型命令放在 --spec JSON 中，其余 CLI 使用同名参数。使用分群时复用[成员查询](AUDIENCES.md)的项目全服务读取权限和交集规则，结果只计普通事件。先按整个项目计算成员，再按指标的服务范围筛选。使用本期分析窗口，历史回溯和后续留存不改变这个名单。默认按接收时间及 UTC 判断成员，指定时间口径或时区的模型和留存使用相应设置。人群筛选窗口最多 30 天。SQL 查询和链路不支持这些条件。

`POST /v1/analytics/funnel` 可带 `drilldown`，例如 `{"step":1,"status":"dropped","limit":50}`。步骤从 1 开始，`converted` 表示已达到该步，`dropped` 表示到达该步却未到达下一步，最后一步不支持流失。使用分组时可指定 `group`。CLI 使用 `--drilldown` 传 JSON。名单与统计使用同一快照和步骤判定。仅返回有明确账号的成员，匿名设备和会话可能贡献总数。响应增加 `members`，含总人数 `total`、`items[].user_id` 和 `next_after_user_id`。将下页游标用作 `drilldown.after_user_id` 并固定时间范围。每页默认 50 人，最多 200 人。

## 对比和留存

`POST /v1/analytics/query` 可选 `event_names` 组合 1 至 32 个事件名，和 `event_name` 互斥。组合后再去重和聚合。`compare` 支持 `previous_period`、`previous_week`、`previous_month`、`previous_year` 和 `custom`。日历对比按分桶时区将两端分别前移一个对应周期，日期超出月份时取月末。自定义对比须给出 `compare_from` 和 `compare_to`，返回字段沿用 `previous_period`。当前窗口和自定义窗口最长 30 天，日历移位后最长 34 天。若月末取整后区间为空，请使用自定义范围。两期共享同一本期用户集合。

`GET /v1/analytics/retention` 新增 `cohort_mode=first|every`、`granularity=day|week|month`、`time_field` 和 `time_zone`。默认仍按事件接收的每个 UTC 日建组。按完整自然周期扩展起止边界，周一开始一周。`cohort_day` 为周期起始的当地日期。首次建组取该服务范围内所有仍可见历史中最早的建组事件。第 0 期表示同周期出现返回事件，第 N 期表示往后第 N 个自然周期。最多 30 期。日留存最多选 60 天，周、月留存最多选 366 天，使用分群时最多选择 30 天。

## 模型

`POST /v1/analytics/model` 使用普通事件和 `read:events` 权限。CLI 通过 `telemetry analytics model --environment production --spec '{"model":"sequence","steps":["opened","paid"]}'` 传入请求参数。可选 `from`、`to`、`service`、`filters`、`tag`、`segment`、`time_field` 与 `time_zone`。默认最近 7 天，最长 30 天。每次最多处理 20 万条匹配记录，含用于回溯的记录。超过预算拒绝请求，不返回截断统计。

- `{"model":"lifecycle","event_name":"opened","drilldown":{"state":"returning"}}` 按已识别用户计算。取本期和前一个等时长窗口。本期首次出现为 new，两期都有为 active，本期有且仅在更早历史出现过为 returning，上期有且本期无为 dormant，只有上期之前出现过为 churned。省略事件名时使用全部普通事件。
- `{"model":"sequence","steps":["visit","cart","paid"],"mode":"ordered","window_seconds":86400,"drilldown":{}}` 每人按发生时间排序，窗口内依次出现 2 至 8 个指定事件即命中。默认 ordered 允许穿插其他事件，strict 要求在筛选后的事件流中连续出现。重复步骤须由不同记录满足。名单包含匹配的已识别用户。
- `{"model":"attribution","touch_event":"visit","conversion_event":"paid","channel":"ctx.utm_source","method":"linear","value_property":"amount"}` 每笔转化按发生时间检查此前的接触点。时间口径决定哪些转化在本期，按接收时间查询时纳入窗口结束前已收到的接触点。默认向前回溯 7 天，可设置 `lookback_seconds`，最多 30 天。first 和 last 分别选第一次和最后一次接触，linear 在所有接触点平分转化次数及金额。没有接触点或缺失渠道归为 unknown。金额缺失按零计算。接触点和转化的配对最多 20 万组，最多 200 个渠道，超限拒绝查询。只关联同一行为主体，时间相同时按接收时间、服务、来源和事件 ID 排序。
- `{"model":"metric","operation":"divide","terms":[{"events":["paid","renewed"],"metric":"sum","property":"amount"},{"events":["visit"],"metric":"unique_users"}]}` 每一项对组合事件应用可选 `filters` 后计算 count、unique_users、sum、avg、min 或 max。最多 8 项，按顺序执行 add、subtract、multiply 或 divide，分母为零或输入均值缺失时结果为 null。返回各项值和最终值。

## 留存和路径名单

见[统一行为分析](ACTIVITY.md)中的单元与节点下钻、保存名单、时间线和项目页面事件配置。
