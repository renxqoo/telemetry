# 本地上报对账

仅比较本地输入，不连接数据库、Collector 或业务系统。先在三个业务系统分别记录预期发送的逻辑信号及确认结果。核对同一项目、环境、服务、来源、信号类型、过滤条件和时间范围。等在途数据排空，在保留期结束前用具有完整读取权限的账号导出全部分页。需要复查迟到记录时重新完整导出。实时分页不提供跨请求的固定快照。

```sh
bun scripts/reconcile.ts --expected sent.ndjson --ack confirmed.ndjson --actual events.ndjson --actual logs.ndjson --actual spans.ndjson --actual replays.ndjson
```

三个选项都必须提供，可重复指定不同文件。一个文件可包含多个项目，多个文件会合并比较。每行恰好一个 JSON 对象。使用 UTF-8，每个文件配套同路径追加 `.manifest.json` 的 JSON 清单。清单示例为 `{"schema_version":"1","format":"ndjson","complete":true,"count":1}`。现有 CLI 的事件、错误和日志 NDJSON 导出及清单可直接作为实际数据。其他来源需先规范化。取得所有分页、末页游标为空并核实范围后才可写入完整清单。快照中断、分页未结束、输入量不明或文件截断时不要标记完整。清单是提供者的声明，工具无法独立识别三组数据共同遗漏的范围。

每条记录提供 `project_id`（UUID，按项目配置原样区分大小写）、`environment`、`service`、`source`（`browser` 或 `server`）、`kind` 和下表的完整身份。实际查询数据中用于展示的其他字段不参与比较。

| kind              | 身份字段                                            | 确认文件额外的 status   |
| ----------------- | --------------------------------------------------- | ----------------------- |
| event、error、log | id，事件 UUID v4                                    | stored、already_present |
| span              | trace_id 和 span_id，非零 32 位及 16 位小写十六进制 | accepted                |
| replay            | replay_id，录制 UUID，及从零开始的整数 seq          | stored、already_present |

清单可选的 `kind` 支持 `events`、`errors`、`logs`、`spans`、`replays` 或 `mixed`。事件导出已包含错误时，请勿重复加入错误导出。可选的 `pagination` 仅支持 CLI 的 `live-pagination`。

Span 固定使用 server，支持查询导出的数字 kind 和省略的 source。只有能明确归属该 Span 的成功结果才能记作 accepted。OTLP 批次有未知或部分拒绝时不得将整批记作成功。回放分片固定使用 browser，按项目和服务给每一片补齐范围。预期文件每个逻辑信号一行，在发出前记录。重试沿用同一身份，确认文件按逻辑信号记录最终收据，失败或无法确认的信号不写入确认文件。不得从实际落库数据反推发送或确认记录。

```json
{
  "project_id": "15acf3d1-ff97-45e2-b80c-b64405abd301",
  "environment": "production",
  "service": "web",
  "source": "browser",
  "kind": "event",
  "id": "56a08531-a30d-40e6-bd82-57989c207b66",
  "status": "stored"
}
```

## 结果和边界

- 退出 0 表示完整输入逐项一致。退出 1 表示存在差异。结果 JSON 包含 `project_count`、`totals` 与 `scopes`。项目与范围用 SHA-256 摘要表示，范围摘要输入为按顺序排列的项目 UUID、环境、服务、来源与类型的紧凑 JSON 数组。不会打印行内容、标识、载荷、凭据或文件路径。
- `expected`、`acknowledged`、`stored` 为原始行数，`duplicate_expected`、`duplicate_ack`、`duplicate_stored` 为各自重复行数。其余差异按唯一身份计数。`missing` 表示预期未落库，`unconfirmed` 表示预期无确认，`unexpected` 表示未预期的落库，`unexpected_ack` 表示未预期的确认，`ack_without_storage` 表示已确认未落库，`stored_without_ack` 表示已落库未确认。差异可重叠，不应相加。
- 退出 2 表示输入无法判断，包括清单不完整、行数不匹配、确认状态不合规、空预期、无效身份和容量超限。只返回错误类别、数据流和位置。请修复输入后重跑。不要把输入失败当作零差异。
- 最多 256 个普通数据文件，总计 1 GiB，单条记录最多 1 MiB，清单最多 64 KiB。逐行读取，最多跟踪 50 万个不同身份、4096 个不同范围。大批量请按互不重叠的完整范围拆分，三组输入使用相同边界。若要按 ID 拆分，应按完整身份使用同一确定性分桶，避免重复记录被分到不同批次。
- 无需迁移或启动服务。先用已知差异验证计数和退出码，再核对真实的三组本地导出。停用时停止运行脚本，按数据保留计划清除本地副本。
