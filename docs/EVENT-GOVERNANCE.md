# 事件治理、历史回算与可视化采集

管理入口使用 `POST /v1/admin/projects` 和 `PATCH /v1/admin/projects/:id`。项目详情可读取完整配置。项目 CLI 的 `create`、`update` 同时支持 `--event_governance`、`--visual_rules`、原有事件目录选项及对应的 `_file`。项目管理权限、审计与修订号沿用事件目录。所有字段可选，无数据库表和客户端协议迁移。一个字段整体替换。先升级读取配置的所有实例再启用规则。启用前确认业务代码没有使用系统保留名 `visual_signal`。

## 变换及版本

```json
{
  "event_metadata": {
    "legacy_order": { "display_name": "旧下单", "deprecated": true, "compatible_versions": [1] },
    "order": { "display_name": "下单", "version": 2, "compatible_versions": [2] }
  },
  "event_mappings": [
    {
      "source": "browser",
      "from": "legacy_order",
      "to": "order",
      "versions": [1],
      "target_version": 2,
      "transforms": [{ "from": "cents", "to": "price", "type": "number", "scale": 0.01 }],
      "compute": [{ "to": "total", "left": "price", "op": "multiply", "right": "quantity" }]
    }
  ],
  "event_governance": {
    "common_properties": { "product": "shop" },
    "virtual_events": [{ "name": "paid", "from": ["order"], "match": { "paid": true } }],
    "deduplicate": [{ "name": "order", "key": "action_id" }],
    "quality": {
      "missing_rate": 0.1,
      "type_errors": 1,
      "unknown_events": 1,
      "unknown_properties": 1,
      "drift_rate": 0.5,
      "deprecated_events": 1,
      "invalid_rules": 1
    }
  }
}
```

先在 `events` 注册元数据引用的名称、映射目标和虚拟事件。属性规则仍由 `events` 唯一定义。只有声明 `compatible_versions` 时，才要求数字属性 `event_version` 属于指定版本。元数据的 `version` 仅描述业务版本，`deprecated` 允许兼容并标记质量风险，`retired` 拒收。映射可限定输入版本，输出可设置目标版本。原名和目标名相同时，必须显式给定输入版本列表和列表之外的目标版本，避免重复换算。版本升级先同时兼容新旧版本，观察旧版本接收量与拒收样本，旧数据和重试窗口消退后再移除旧版本。

仅处理普通事件。公共属性仅填补缺失值。严格模式下公共属性也必须在对应的来源和目标中注册。来源校验后，按脱敏属性匹配目录首条规则。依次移动和转换属性，支持字符串、十进制数、布尔值和数值比例。计算支持 add、subtract、multiply、divide，操作数为属性名或数字常量。缺失的移动来源跳过，覆盖其他值、计算缺参、除零、越界、敏感键或输入、目标不符合定义时拒绝。输出再执行脱敏及协议校验。每个原始 ID 只写一次，修改规则不会改变历史收据。

## 规则下发与回滚

```json
{
  "visual_rules": {
    "active_version": 1,
    "candidate_version": 2,
    "rollout_percent": 10,
    "versions": [
      { "version": 1, "rules": [] },
      {
        "version": 2,
        "rules": [
          { "id": "buy", "kind": "click", "selector": "#buy", "to": "buy_click" },
          { "id": "pay", "kind": "form_result", "selector": "#pay", "to": "payment_result" },
          {
            "id": "read",
            "kind": "scroll_depth",
            "selector": "main",
            "threshold": 75,
            "to": "article_read"
          },
          {
            "id": "seen",
            "kind": "visibility",
            "selector": ".banner",
            "min_duration_ms": 500,
            "to": "banner_seen"
          }
        ]
      }
    ]
  }
}
```

接入方可以在获得授权后使用[浏览器交互插件](../packages/sdk/VISUAL.md)拉取规则并安装监听，也可以自行执行。手动圈选只在本地生成选择器，仍需审核并发布规则。服务端不读取网页。以允许的 Origin 向 Collector 的 `POST /v1/browser/rules` 发送 JSON `{"project_key":"pub_example","device_id":"opaque","version":1}`。版本可省略。按项目和设备稳定分桶，返回 `version`、`changed`，变更时包含公开规则，排除内部目标及其他项目配置。只支持简单标签、ID 和类选择器。规则 ID、选择器属于公开数据，请使用不含敏感内容的稳定标识。灰度比例是 0 到 100 的整数，1 到 99 时，上报事件必须带与下发时一致的 `context.device_id`，Collector 会核对分桶。

由接入方把结果作为 `/v1/ingest/browser` 的 `visual_signal` 事件提交。属性只含 `rule_id`、`rule_version`，表单结果另传布尔 `success`，滚动另传百分数 `depth`，可见时长另传 `duration_ms`。曝光规则 `kind:"exposure"` 配置 `threshold`（0 到 1 之间，不含 0）与正整数 `min_duration_ms`，上报 `visible_ratio` 及 `duration_ms`。只有达到对应阈值才接受。选择器失效时改传 `status:"selector_missing"`。禁止上传表单内容、文本、DOM 或额外属性。目标在 `events` 注册，目标校验适用。缺失信号供质量巡检识别。

配置先发布新版本、保留旧版本，检查规则命中、失效、拒收及回算结果。提升灰度比例或切换 `active_version` 即可发布。回滚时恢复原 `active_version` 并移除候选和比例。若需接受旧版本在途信号或重试，显式添加 `retained_versions`，例如回滚到 1 时使用 `{"active_version":1,"retained_versions":[2],"versions":[…]}`。只保留版本定义不会启用它。版本内容不可变，新增版本须大于历史最高版本。待重试窗口结束且无旧报告后移除显式保留，最高版本须保留至有更高版本。停用规则可切到空规则版本。退回旧程序前先恢复不含新增配置的快照。

## 历史回算和巡检

Query 的 `POST /v1/analytics/governance` 需要 `read:events`，请求含 `environment`、可选 `service` 和 UTC 接收时间区间 `from`、`to`（左闭右开）。可选 `include_events:true` 查看回算明细。兼具项目管理权限时可传 `candidate` 预演事件目录和治理字段，不发布配置。

在授权窗口使用保留的脱敏记录回算，不改写历史事实、收据或原始分析指标。按当前或候选规则重放，不能恢复已丢弃的属性或推断未采集的数据。跨来源去重按同一项目、环境、事件名和动作键优先保留服务端事实，缺键不合并。再匹配虚拟事件，不级联。结果包含影响分析、质量指标、规则健康和 `alerts`。阈值达到时由查询返回告警。使用[定时巡检](ANALYTICS-JOBS.md)和[任务通知](ANALYSIS-ALERTS.md)可投递告警数量。

```sh
telemetry analytics governance --environment production --service web --from "$FROM" --to "$TO" --include_events true
telemetry analytics governance --environment production --from "$FROM" --to "$TO" --candidate '{"event_mappings":[]}'
```

- 统计使用写入时已保存的事件名和属性。当前修订已投影的记录避免再次映射。较早修订或候选配置以落库形态为输入执行一次映射，无法恢复映射前的原名。虚拟事件按 `from` 中任一来源名与可选的 `match` 派生，可带 `compute`，共享输入事件 ID，按名称区分。虚拟名称禁止直接上报。相同动作键仅在跨来源时合并，同一来源的多次记录不合并。对跨服务动作应省略 `service`，并使用有权读取相关服务的账号。
- `impact` 统计原名、投影名、受影响行数和其中属性发生变化的行数。投影失败的行包含拒收原因。最终 `counts`、`total` 包括去重后保留的事件和虚拟事件，`virtual_rejected` 统计派生失败。每次最多返回 500 条明细，`events_truncated` 表示明细截断，不影响计数。
- `quality` 在去重前逐事件统计注册状态、类型分布、缺失率和漂移，空值算存在。仅列出符合目录命名规范的非敏感属性。上期取紧邻的等长窗口。事件量变化按相对变化率计算，属性变化取各类型占比和存在率的最大绝对变化。两期都需有该事件才能计算属性漂移。比例阈值取 0 到 1 之间的数，不含 0。次数阈值取正整数。
- `unknown_events`、`unknown_properties`、`type_errors` 按出现次数统计，包含当前拒收诊断中能识别的普通事件样本。`rejected_events` 按拒收样本计数。诊断沿用每批最多 3 项的采样，窗口内只检查最近 200 条，达到上限时 `rejection_samples_limited` 为真。未启用治理时的历史诊断可能没有属性类型。`invalid_rules` 按已收到选择器失效信号的规则计数，`silent_rules` 按既无命中也无失效信号的已发布规则计数。零命中不一定代表失效。
- 每个窗口最长 7 天，通过已有审计查询分页读取，每期最多 5000 条普通事件、10000 个实测事件属性组合。超限返回 413，缩短时间窗或指定服务后重查。分页期间新提交的记录可能影响结果。巡检使用已结束的时间窗，并注意跨窗口的动作无法互相去重。
