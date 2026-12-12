# 日志、历史基线与关联告警

## 创建和权限

沿用 `POST /v1/alerts/rules`，修改使用 `PATCH /v1/alerts/rules/{id}?environment=production`。管理需要 `manage:alerts` 或 `admin:control`，并限定项目、环境和服务。日志规则另需 `read:logs`，个人行为异常规则另需 `read:events`。查询规则和投递记录也检查对应信号权限。跨服务规则要求拥有该项目全部服务的范围。创建后先用测试投递验证目标，再查看正常轮询产生的记录。测试投递绕过冷却和关联。

以下日志规则在 5 分钟内出现至少 10 条符合条件的日志时触发。名称 `event_name`、精确等级 `log_level`、结构化属性 `log_match` 可组合使用，至少指定其中之一。属性匹配使用一个至八个标量键值的等值合取，区分数值和字符串，缺失键与 null 不相等。不得使用敏感键或敏感明文。通知不含匹配的原日志、属性值和用户身份。

```json
{
  "name": "上游重试",
  "environment": "production",
  "service": "api",
  "kind": "log_threshold",
  "event_name": "provider.retry",
  "log_level": "WARN",
  "log_match": { "retryable": true, "attempt": 3 },
  "threshold_value": 10,
  "window_seconds": 300,
  "cooldown_seconds": 180,
  "correlation": { "group": "upstream", "seconds": 120 },
  "channels": [{ "type": "webhook", "url": "https://alerts.example.com/upstream" }]
}
```

CLI 的 `alerts create` 支持 `--event_name`、`--log_level`、`--log_match`、`--baseline` 和 `--correlation`。后三项以 JSON 参数传入。使用 alerts update 的 --environment、--id 和 --patch 参数提交 JSON 对象以局部更新规则。示例中的地址应替换为业务方批准的接收地址。

```sh
telemetry alerts create --environment production --service api --kind log_threshold --name retries --event_name provider.retry --log_level WARN --log_match '{"retryable":true,"attempt":3}' --threshold 10 --window 300 --cooldown 180 --correlation '{"group":"upstream","seconds":120}' --channel-type webhook --channel-url https://alerts.example.com/upstream
```

## 历史阈值与行为异常

`event_threshold`、`error_threshold`、`log_threshold` 可用 `baseline` 替代固定 `threshold_value`，二者互斥。切换时在同一 PATCH 将不再使用的字段设为 null。对比的是当前接收时间窗口和紧邻的等宽历史窗口。只统计仍在保留期内、匹配规则范围的数据，按左闭右开区间计算。数据不足时不发告警，保留期应覆盖完整历史。默认仅服务端，来源可显式配置为 browser 或 all。

```json
{
  "name": "单账号请求异常",
  "kind": "behavior_anomaly",
  "environment": "production",
  "service": "api",
  "event_name": "request.completed",
  "window_seconds": 300,
  "threshold_value": 2,
  "baseline": {
    "windows": 12,
    "min_samples": 6,
    "direction": "above",
    "factor": 3,
    "min_delta": 10
  },
  "channels": [{ "type": "webhook", "url": "https://alerts.example.com/anomaly" }]
}
```

历史窗口数 windows 取 2 至 24，至少 min_samples 个非空窗口才建立基线，最少 2 个。非空窗口的算术平均值记作 B。factor 必须大于 1。above 在当前次数同时达到 B 乘以 factor 和 B 加 min_delta 时触发。below 在当前次数同时不超过 B 除以 factor 和 B 减 min_delta 时触发。min_delta 是至少 1 的整数。当前窗口允许为零。已过期或空白历史窗口不作为零样本，因此不能据此判断采集故障。窗口最长一天。历史比较按需读取原始数据，启用前评估查询成本。

`behavior_anomaly` 必须指定事件名、基线和异常人数阈值，只分析带有显式 user_id 的普通服务端事件。按当前统一账号映射逐人计算，单个用户缺少样本时不计为异常。达到异常人数阈值才通知。上述示例要求至少两人各自超过历史均值三倍或与三倍持平，且增量至少 10 次。通知和投递审计只含汇总数据。它检测频次变化，无法判定用户意图。

## 关联与投递

Worker 按渠道判断是否投递成功。通用 Webhook 和 Slack 收到 HTTP 2xx 即记为 `sent`。[钉钉](https://help.aliyun.com/zh/iot-studio/user-guide/dingtalk-chatbot) 的 Markdown 请求使用 `msgtype` 字段，响应还需包含数值 `errcode: 0`。[飞书](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot?lang=zh-CN) 的交互卡片响应还需包含数值 `code: 0`。两个机器人渠道都在单次请求的 5 秒内读取至多 64 KiB 的 UTF-8 JSON。错误码非零、缺少确认字段、正文不完整或超限时记为 `failed`，不启动冷却或关联抑制。投递记录保留 HTTP 状态，不保存渠道响应正文。

轮询类阈值规则可设置 `correlation`，指定业务组及 1 至 86400 秒的回看时间。Worker 在现有主租约内按创建时间、规则 ID 依次评估。仅同项目、环境、服务范围、来源、组和目标渠道的其他规则近期投递成功后，才抑制本规则在该渠道上的重复通知。多渠道分别判断。独立冷却优先。被抑制的渠道保留 suppressed 记录、原因和可用的关联投递 ID。failed 与 suppressed 不建立新的抑制窗口，按原有机制重试。移除配置时以 null 清空。外部接收方成功与本地记录提交之间发生中断仍可能重发。显式分组只适用于同一故障可能产生的多个信号。

投递记录保存本次投递时的规则服务范围。修改或删除规则不改变既有投递的可见性。单服务记录继续由具有该服务范围和信号权限的账号读取，跨服务记录和缺少服务快照的历史记录仅向具备项目全部服务范围和对应信号权限的账号开放。迁移不根据当前规则推测历史归属。

某条规则的评估失败不会中止其他规则的评估。Worker 在继续前检查停机和租约状态。单轮结果的 `thresholdFailed` 和 `/metrics` 的 `telemetry_worker_threshold_failed_total` 仅统计评估失败，成功评估、渠道投递失败和租约中止单独处理。

## 部署与回退

停用旧 Worker，排空进行中的投递和写入，备份后执行 `bun run db:migrate`。迁移扩展规则类型、配置字段、投递服务快照、关联投递索引与聚合函数。旧规则继续使用原阈值、渠道与冷却，新增功能须显式开启。仅在所有实例切换到匹配版本并就绪后创建新规则。监控评估延迟、发送失败、抑制比例、数据库超时和发件箱积压。先用测试渠道对照正常、无样本、异常以及故障恢复场景。迁移事务失败时数据库自动回滚。已切换后先停用并移除新类型规则，恢复其他规则的固定阈值，清空关联设置，受影响的投递查询保持停用，直到程序支持按投递服务快照隔离。保留历史投递和数据库扩展，已有写入时优先向前修复。
