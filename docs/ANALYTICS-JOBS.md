# 异步分析与定时分群

## 页面及经营报告

[页面与目标聚合](OPERATING-ANALYTICS.md)保存已发布定义版本、页面事件规则和筛选范围。执行时复核权限，按当时可用事实计算整份结果，不存储访问名单。定时任务按执行时刻平移窗口，订阅不会自动采用后来发布的版本。需要采用新版本时创建对应订阅并取消原任务。页面报告低于覆盖率阈值时，质量通知携带任务编号、期号和异常项数。异常后首次测得覆盖率达到阈值时发送一次恢复通知，异常数为 0，附 `recovered: true`。没有样本时保留异常状态。

## 提交与执行

在 `POST /v1/analytics/` 下的 `audience`、`query`、`funnel`、`model`、`governance`、`pages`、`indicators` 接口加查询参数 `async=true`。请求正文沿用同步格式。响应 HTTP 202 包含 `id` 和 `state`，调用方应保存任务 ID。重复提交会创建不同任务。可选 `save_as` 为显示名称，最多 64 个字符，以小写字母开头。可选 `interval_seconds` 为 60 秒到 30 天的调度间隔。省略时执行一次。

```sh
telemetry analytics audience --environment production --segment engaged --async true --save_as active --interval_seconds 3600
telemetry analytics job --environment production --id "$JOB_ID"
telemetry analytics job --environment production --id "$JOB_ID" --version 2 --changes true
telemetry analytics query --environment production --snapshot_id "$JOB_ID" --snapshot_version 2 --metric unique_users
telemetry analytics job --environment production --id "$JOB_ID" --action cancel
```

查询进程自动轮询。单次任务固定提交时解析的时间范围，周期任务首轮即运行，保持原窗口长度，以每次实际执行时刻为终点。完成后再等待间隔，不补跑停机期间的窗口。周期任务不支持自定义对比区间。任务保留提交时的筛选和分群定义，修改规则后应取消旧任务并重新提交。巡检使用执行时项目目录，候选规则预演只能同步执行。结果使用查询时仍保留的数据。

账号须具备 `read:events` 和原查询所需权限。任务按项目、环境、服务账号配置和项目服务列表隔离。执行前检查当前授权。账号轮换、授权或服务列表变化会使旧作用域的任务不可读。每个作用域最多 32 个活跃任务。任务寿命从创建起按审计保留天数和 30 天中的较短值计算，刷新不续期。请让调度间隔小于保留期。过期任务不可读，由 `bun run db:maintain` 回收。

## 查询与成员版本

`GET /v1/analytics/jobs/:id?environment=production` 返回状态、版本和最近结果。`query`、`governance` 及不带 `drilldown` 的模型、漏斗只保留最新结果。结果上限 1 MiB。分群或带下钻的模型及漏斗生成版本化成员名单，提交时不能带翻页游标。单个版本最多 50000 个成员，超限失败且不发布部分结果。

动态规则按窗口重新计算，存储只增量写入入群和出群变化。首版成员全部计为入群。`result` 含 `total`、`joined`、`departed` 和时间范围，`trend` 含截至所选版本最近 100 期。`version` 省略时读取最新版本。`changes=true` 只读该版变化。每页默认 50 人，`limit` 最多 200，后续请求固定版本并把 `next_after_user_id` 传给 `after_user_id`。

任务详情保留发布时的成员标识。分析筛选使用 `snapshot_id` 和可选的 `snapshot_version`，按当前账号绑定重新解析并去重，不改写历史成员。不可见、过期或缺失的快照筛选不匹配任何用户。任务详情请求找不到对应任务或版本时返回 404。

## 控制与通知

`POST /v1/analytics/jobs/:id/refresh?environment=production` 立即重跑已完成或等待调度的任务。`retry` 重新排队失败任务。`cancel` 取消排队、运行或等待调度的任务，保留已有结果。状态不适用时返回 404。多实例通过数据库认领，租约 90 秒。临时错误最多尝试 3 次。取消或过期的执行票据无法发布结果。

成功发布时可在同一事务中写入[分群变化和数据质量通知](ANALYSIS-ALERTS.md)。投递需运行 Worker。切换、观察与回滚见[交付说明](ANALYTICS-DELIVERY.md)，个人数据处理见[账号遗忘](ACCOUNTS.md)。
