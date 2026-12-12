# 事件目录与采集规则

一个项目用 `events` 维护属性定义，`event_metadata` 给已注册的事件补充业务说明，`event_mappings` 把同一业务动作的不同上报名称归到一个目标。规则在 Collector 执行，沿用浏览器插件或业务代码已经上报的字段。配置不会给网页安装监听器。属性变换、历史回算、质量告警和客户端采集规则下发见[事件治理](EVENT-GOVERNANCE.md)。

## 项目配置

下面的配置把浏览器结账按钮的点击与服务端记录的同类业务动作归到 `checkout_click`。两个来源仍各自计数，不会跨来源去重。曝光使用单独的目标。

```json
{
  "policy_mode": "standard",
  "events": {
    "checkout_click": {
      "element_id": { "type": "string", "required": true, "nullable": false }
    },
    "checkout_expose": {
      "element_id": { "type": "string", "required": true, "nullable": false },
      "visible_ratio": { "type": "number", "min": 0, "max": 1, "nullable": false }
    }
  },
  "event_metadata": {
    "checkout_click": {
      "display_name": "点击结账",
      "owner": "支付组",
      "trigger": "用户点击结账按钮",
      "version": 1
    },
    "checkout_expose": { "display_name": "结账按钮曝光" }
  },
  "event_mappings": [
    {
      "source": "browser",
      "from": "element_click",
      "match": { "element_id": "checkout" },
      "to": "checkout_click"
    },
    {
      "source": "browser",
      "from": "element_expose",
      "match": { "element_id": "checkout" },
      "to": "checkout_expose"
    },
    { "source": "server", "from": "legacy_checkout", "to": "checkout_click" }
  ]
}
```

元数据和规则均可省略。元数据以事件名为键，`display_name` 必填，`owner`、`trigger`、正整数 `version` 可选。版本仅供业务识别，事件上记录的 `policy_version` 仍是写入时的配置修订号。元数据不写入事件属性。

- 只处理 `kind=event`。来源按已认证的采集入口确定，必须为 `browser` 或 `server`。日志和异常不参与匹配。
- 每个项目最多 128 条规则，仅在指定输入版本且目标版本不在输入范围内时，允许原名与目标名相同。依次匹配来源、原名和 `match` 中的全部属性（1 至 32 个）。省略 `match` 时只检查来源和原名。条件值为字符串、数字、布尔值或 null，比较区分类型、大小写和缺失值。只使用脱敏后的属性，禁止使用敏感键、项目指定的脱敏键或需要脱敏的值作条件。
- 首条命中后停止，不级联，不额外生成事件。未命中时沿用原事件。命中后按规则设置名称和属性，属性按项目脱敏，保留原始 ID、时间、来源和上下文。映射不能改变项目、环境、服务或权限。
- 来源事件先按项目现有策略校验。目标必须在 `events` 注册，并按同一模式校验传给目标的属性。脱敏或截断改变属性值时，变更后的属性也必须符合目标定义。标准模式允许动态属性，严格模式要求来源、目标和全部属性均已注册。必填、类型、枚举和数值区间不符合时拒收整批。变更事件定义时须同时更新引用它的元数据和规则。

## 发布、检查与回滚

全局管理员可调用 `POST /v1/admin/projects` 创建项目并传入上述字段。查看使用 `GET /v1/admin/projects/:id`，更新使用 `PATCH /v1/admin/projects/:id`，沿用已有项目权限。提交的每个字段整体替换，省略的字段不变。三份配置可在一次请求中原子更新，失效引用会使请求失败。使用数据库配置源时，等待 Collector 载入新修订后再检查结果。

CLI 在 `projects create` 和 `projects update` 中接受 `--events`、`--event_metadata`、`--event_mappings` 的 JSON 值，或各自的 `_file` 选项。同一字段只能指定一种。每个文件为对应字段的值，项目请求体合计受管理接口的 32 KiB 限制。

```sh
telemetry projects get --id "$PROJECT_ID"
telemetry projects update --id "$PROJECT_ID" --events_file events.json --event_metadata_file metadata.json --event_mappings_file mappings.json
```

在对应的 `/v1/ingest/browser?dry_run=true` 或 `/v1/ingest/server?dry_run=true` 提交样例，按 ID 对照 `projected_events[].name` 与原名，核对脱敏结果和 `errors`。干跑执行当前规则和配额检查，不持久化。上线后按来源与目标名查询事件，检查拒收、原始名称的剩余量和目标计数。

配置采用可选字段，无历史数据迁移。先升级读取配置的全部实例，再添加配置。原事件的幂等摘要不含映射结果。重试必须仍通过当前鉴权和事件校验。在收据有效期内，同一原始事件重复提交返回 `already_present`，首次落库名称与修订号不变。在同一项目、环境、服务和来源下，相同 ID 更换原始内容且通过当前校验时返回 HTTP 409。

撤销规则时提交 `{"event_mappings":[]}`，清空元数据使用 `{"event_metadata":{}}`。回滚配置可在新的修订中重新提交先前的字段值，历史记录不重命名。若回退到不支持这些字段的程序版本，须先恢复不含这两个字段的配置快照。
