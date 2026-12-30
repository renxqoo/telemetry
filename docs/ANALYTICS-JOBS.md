# 异步分析与定时分群

## 页面及经营报告

[页面与目标聚合](OPERATING-ANALYTICS.md)保存已发布定义版本、页面事件规则和筛选范围。执行时复核权限，按当时可用事实计算整份结果，不存储访问名单。定时任务按执行时刻平移窗口，订阅不会自动采用后来发布的版本。可在任务详情预演迁移并原位更新引用。页面报告低于覆盖率阈值时，质量通知携带任务编号、期号和异常项数。异常后首次测得覆盖率达到阈值时发送一次恢复通知，异常数为 0，附 `recovered: true`。没有样本时保留异常状态。

## 历史报告和看板切换

在任务详情选择「预演迁移」。仅限当前权限下本人拥有、已有结果、已完成或等待调度的任务。迁移不会额外创建周期任务。各操作均为 `POST /v1/analytics/migration`，需 `read:events`，传原 `environment`、`id`、当前结果期号 `version` 和以下操作。

| action     | 额外字段                            | 行为                                                                                                                      |
| ---------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `preview`  | 可选目标 `definition_version`       | 用已保存结果的发生区间复算，默认对照最新已发布定义。检查总量、分组、质量、目标、渠道和分币种队列结果。返回差异或 `digest` |
| `apply`    | 同一目标及预演的 `digest`           | 再次核验权限、修订、结果及期号，在单个事务中冻结原结果与条件，切换任务并递增期号。保留调度、已读状态和未恢复的质量异常    |
| `rollback` | `source_version` 为可回退的历史期号 | 在原任务恢复冻结的引用与结果，生成新期号，保留切换后的快照                                                                |
| `seal`     | 同上                                | 确认收口，清除可回退的任务数据，保留只读条件与结果                                                                        |

用 `GET /v1/analytics/jobs/:id?environment=test&version=1` 读取第 1 期归档的 `criteria` 和 `result`。只有切换或回退时冻结的期号可查。回退或封存后不能再次回退同一快照。任务过期后一并失效。状态或预演已经变化时返回 409，重新读取任务后再预演。无权读取的任务不暴露历史。

普通事件报告只接受与目标浏览事件集合完全一致的计数，最多按一个已知路径或页面键分组。时间口径由界面明确显示，切换后按发生时间。含比较、额外过滤、人群、时间分桶、截断、采样或无法对账的查询保留原定义。不根据路径模板猜测内容或停留。

看板所有者在单个面板展开「迁移报告口径」，使用 `POST /v1/analytics/panel-preview`，传看板 `id`、`version`、从零开始的 `index`、`environment`、`from`、`to`。确认时再次对账，使用看板版本条件更新该面板，保留布局和其他面板。看板保存的是定义，历史快照适用于任务结果。

## 提交与执行

在 `POST /v1/analytics/` 下的 `audience`、`query`、`funnel`、`model`、`governance`、`pages`、`indicators` 接口加查询参数 `async=true`。请求正文沿用同步格式。响应 HTTP 202 包含 `id` 和 `state`，调用方应保存任务 ID。重复提交会创建不同任务。可选 `save_as` 为显示名称，最多 64 个字符，以小写字母开头。可选 `interval_seconds` 为 60 秒到 30 天的调度间隔。省略时执行一次。

```sh
telemetry analytics audience --environment production --segment engaged --async true --save_as active --interval_seconds 3600
telemetry analytics job --environment production --id "$JOB_ID"
telemetry analytics job --environment production --id "$JOB_ID" --version 2 --changes true
telemetry analytics query --environment production --snapshot_id "$JOB_ID" --snapshot_version 2 --metric unique_users
telemetry analytics job --environment production --id "$JOB_ID" --action cancel
```

查询进程自动轮询。单次任务固定提交时解析的时间范围，周期任务首轮即运行，保持原窗口长度，以每次实际执行时刻为终点。完成后再等待间隔，不补跑停机期间的窗口。周期任务不支持自定义对比区间。任务保留提交时的筛选和分群定义。需要改变筛选或分群时另行创建对应查询。巡检使用执行时项目目录，候选规则预演只能同步执行。结果使用查询时仍保留的数据。

账号须具备 `read:events` 和原查询所需权限。任务按项目、环境、服务账号配置和项目服务列表隔离。执行前检查当前授权。账号轮换、授权或服务列表变化会使旧作用域的任务不可读。每个作用域最多 32 个活跃任务。任务寿命从创建起按审计保留天数和 30 天中的较短值计算，刷新不续期。请让调度间隔小于保留期。过期任务不可读，由 `bun run db:maintain` 回收。

## 查询与成员版本

`GET /v1/analytics/jobs/:id?environment=production` 返回状态、版本和最近结果。`query`、`governance` 及不带 `drilldown` 的模型、漏斗只保留最新结果。结果上限 1 MiB。分群或带下钻的模型及漏斗生成版本化成员名单，提交时不能带翻页游标。单个版本最多 50000 个成员，超限失败且不发布部分结果。

动态规则按窗口重新计算，存储只增量写入入群和出群变化。首版成员全部计为入群。`result` 含 `total`、`joined`、`departed` 和时间范围，`trend` 含截至所选版本最近 100 期。`version` 省略时读取最新版本。`changes=true` 只读该版变化。每页默认 50 人，`limit` 最多 200，后续请求固定版本并把 `next_after_user_id` 传给 `after_user_id`。

任务详情保留发布时的成员标识。分析筛选使用 `snapshot_id` 和可选的 `snapshot_version`，按当前账号绑定重新解析并去重，不改写历史成员。不可见、过期或缺失的快照筛选不匹配任何用户。任务详情请求找不到对应任务或版本时返回 404。

## 控制与通知

`POST /v1/analytics/jobs/:id/refresh?environment=production` 立即重跑已完成或等待调度的任务。`retry` 重新排队失败任务。`cancel` 取消排队、运行或等待调度的任务，保留已有结果。状态不适用时返回 404。多实例通过数据库认领，租约 90 秒。临时错误最多尝试 3 次。取消或过期的执行票据无法发布结果。

成功发布时可在同一事务中写入[分群变化和数据质量通知](ANALYSIS-ALERTS.md)。投递需运行 Worker。切换、观察与回滚见[交付说明](ANALYTICS-DELIVERY.md)，个人数据处理见[账号遗忘](ACCOUNTS.md)。
