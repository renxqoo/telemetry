# 结构化日志与请求关联

每条日志有一个稳定名称、一项等级和有限的结构化属性。将错误详情交给 `captureError`，将产品行为交给 `track`。ERROR 与 FATAL 日志只进入日志检索，不会创建 Issue、改变 UV 或触发错误次数告警。平台只承担观测，业务执行和结算由接入方负责。

## 1. 授权与政策

- 服务端写入身份需要 `write:logs`。同时上报产品事件、异常和链路时，在同一写入身份上配置 `write:server` 与 `write:traces`。查询身份单独授予 `read:logs`，需要查其他信号时分别授予对应读取权限。现有项目按服务、环境分配权限。
- 浏览器使用绑定环境、服务和 Origin 的公开写入标识。仅配置 `allow_logs: true` 的浏览器标识能发送日志。初始化项目的浏览器标识已开启日志。浏览器上报的用户和请求标识只能辅助排查。
- `standard` 模式接收动态日志名与属性。高敏业务使用 `strict`，在项目 `logs` 中列出允许的日志名称和属性定义，与 `events` 分开维护。服务端对通过策略的日志应用敏感值过滤和 `redact_keys`。避免传入用户输入、模型回复、凭据、完整 URL、请求体和上游原始错误。不要依赖模式匹配识别任意文本。
- 项目 `log_quota` 包含 `events_per_second` 与 `burst`。未配置时取项目 `quota` 的数值。日志与事件分别使用独立令牌桶，按来源区分，浏览器同时受共享的 IP 限制。项目配置通过项目创建或更新 API 管理。
- 全局 `retention.log_days` 为 1 至 3660 的整数，未配置时使用 `event_days`。初始化配置取 7 天。管理员可通过 `PATCH /v1/admin/settings` 提交 `{"retention":{"log_days":5}}` 单独调整日志保留天数，其他数据的保留期保持不变。首次写入确定到期时间，重放不延期。收据另按 `receipt_days` 保留。

严格项目的日志配置示例

```json
{
  "logs": {
    "provider.retry": {
      "attempt": { "type": "number", "nullable": false, "required": true, "min": 1 }
    }
  },
  "log_quota": { "events_per_second": 100, "burst": 200 }
}
```

## 2. 采集与流式响应

```ts
import { createTelemetry } from '@oneaster/telemetry/server';

const telemetry = createTelemetry({
  dsn: process.env.TELEMETRY_SERVER_DSN!,
  mode: 'strict',
  logs: { 'provider.retry': { attempt: { type: 'number', required: true, minimum: 1 } } },
  logLevel: 'INFO',
  logSampleRate: 1,
});

export function retryRequest(requestId: string, attempt: number, send: () => Promise<Response>) {
  return telemetry.withStreamSpan({ name: 'provider.request' }, () => {
    telemetry.warn('provider.retry', { attempt }, { requestId });
    return send();
  });
}
```

每个服务实例复用客户端，优雅停机时调用 `close`。应用自行控制重试。日志入队 ID 只能用于后续核对，丢弃和淘汰查看 `getDiagnostics()`。严格项目还需在链路策略允许对应的 span、scope、版本及必要属性。首个非空块可能是协议头、心跳或其他数据。精确的首 token 计时应由解析内容的业务方记录。响应必须消费结束或显式取消。详见 [流式响应](../packages/sdk/TRACING.md)、[TS SDK](../packages/sdk/README.md) 与 [Go SDK](../sdk/go/README.md)。

## 3. 接收、检索和导出

通过 `POST /v1/ingest/server` 或 `POST /v1/ingest/browser` 发送 v1 信封。每批只包含日志或只包含事件和异常。每条日志必须指定 `kind: "log"` 和顶层 `level`，其值只允许 TRACE、DEBUG、INFO、WARN、ERROR、FATAL。禁止携带 `error`。复用[事件身份、上下文、大小限制与 ACK 规则](SDK-AND-API.md)。同一 ID 改变等级属于冲突。

```sh
bun packages/cli/src/main.ts logs list --environment production --service api --level WARN
bun packages/cli/src/main.ts logs list --environment production --request_id req-123
bun packages/cli/src/main.ts logs get --environment production --service api --source server --id "$LOG_ID"
bun packages/cli/src/main.ts export --kind logs --environment production --from "$FROM" --to "$TO" --format csv --out /tmp/logs.csv
```

`GET /v1/logs` 复用事件列表的精确筛选，另支持精确 `level`。游标绑定筛选、服务和权限。日志、事件、异常可按同一个 `trace_id` 查询，传入 `span_id` 时必须同时提供合法 `trace_id`。`GET /v1/logs/{source}/{id}` 需要环境和服务。读操作写入审计。日志不通过事件或错误接口返回。CLI 支持 NDJSON 混合导入并自动分批，日志 CSV 另含等级、请求和链路标识。

## 4. 上线与回退

按[存储迁移说明](../packages/storage-postgres/README.md#database-cutover)执行停服切换，在目标规模副本排练并完成可恢复备份。数据库函数与应用须成套切换。核对就绪状态、重放、权限、日志审计和分区维护后再启用 SDK 日志。旧应用回退前先停发日志、还原兼容的项目配置和数据库函数，保留存量数据。生产高可用验收另见[运行手册](OPERATIONS.md)。
