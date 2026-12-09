# OneAster Telemetry Go SDK

零第三方依赖的纯 Go 标准库服务端 SDK（模块路径 `github.com/renxqoo/telemetry/sdk/go`，Go 1.24+），覆盖业务埋点、隐私安全错误采集、OTLP/HTTP 服务端链路追踪（JSON + gzip）、W3C 上下文传播与 `net/http` 中间件。

## 能力概览

- **一体化入口（`Telemetry`）**：
  - `New(Options{ DSN: ... })`：单 DSN 或根地址同时初始化 `Client` 与 `Tracer`，默认启用 `PolicyStandard` 安全开箱模式（支持动态事件/属性/错误码与自动 PII 脱敏）、提供统一的 `Track` / `RegisterProperties` / `TrackTimerStart` / `TrackTimerEnd` / `ProfileSet` / `ProfileSetOnce` / `ProfileIncrement` / `ProfileUnset` / `CaptureError` / `WithSpan` / `Middleware` / `Flush` / `Close`。
  - `ParseDSN`、`DeterministicEventID`、`RedactText`、`RedactProperties`、`IsSensitiveKey` 可独立调用；`CaptureContext` 支持可选 `EventID`（UUID v4）与 `OccurredAt`（`time.Time`，自动转 UTC）实现业务事件强幂等与真实业务时间回填。
- **埋点与错误客户端（`Client`）**：
  - `NewClient`、`Track`、`CaptureError`、`CaptureErrorWithProperties`、`CaptureErrorWithMechanism`、`Flush`、`Close`、`Diagnostics`。
  - 本地白名单校验事件名、属性类型/必填（`PropertyRule.Required`）/范围/枚举/字节数。错误上报提取结构化 `type`、已注册的 `code`/`safe_message` 与最多 30 帧 Go 堆栈，建议构建使用 `-trimpath`。采集跳过空错误值，元数据访问失败时保留可用的安全信息。
  - 有界异步队列与错误预留配额（满时原子保护错误上报）、低频普通事件同批合并、≥512 字节批次与 Profile 请求自动 `gzip` 压缩（可通过 `DisableGzip` 关闭）、指针错误短窗口去重、过滤器重入保护（`filter_failure`）、幂等 UUIDv4 重试、多端点切换、`Retry-After` 退避、代理非 JSON 401/403/404/413/415 正确处置、409/410/422/413 单项剔除与分批拆分、严格 ACK 校验与并发安全生命周期（`Close` 返回独立切片副本并清理内存令牌）。
- **服务端链路追踪（`Tracer`）**：
  - `NewTracer`、`StartSpan`、`WithSpan`、`CurrentContext`、`ContextWithSpan`、`ExtractTraceContext`、`InjectTraceContext`、`Flush`、`Close`、`Diagnostics`。
  - 通过标准 `context.Context` 传播 `SpanContext`，支持 W3C `traceparent`/`tracestate`（含白名单策略过滤）与确定性 IEEE-754 `SampleRate` 采样。
  - 直连 Collector `POST /v1/traces`（`Authorization: Bearer ...`、`X-OneAster-Environment`、`application/json` + `gzip`），遵循 `partialSuccess`、401/403 鉴权失败锁定、500/502/503/504 轮换重试、含 resource/scope 开销的单 span 字节预算与多端点重试。
  - `WithSpan` 原样返回业务错误并将 span 标记为失败。关闭后存量 span 停止记录，调用 `End` 释放其记录预算；`Close` 超时结算后 `PendingSpans` 归零。
  - 数组和字节属性在交给 Tracer 或 Span 时经过校验并生成快照。调用返回后可修改原始切片。
- **`net/http` 中间件（`HTTPMiddleware`）**：
  - 自动解析入站 W3C `traceparent`/`tracestate` 与 `X-Request-Id`，通过 `RouteResolver` 注入安全路由模板，创建服务端 span，并自动将 `request_id`/`route`/`trace_id`/`span_id` 关联到下游 `Track` 和 `CaptureError`。
  - 默认采集结构化 `PanicError`（覆盖 `RouteResolver` 与下游 handler panic）。panic 发生在响应提交或 `Hijack` 之前时返回 500，已提交或已劫持的响应流以 `http.ErrAbortHandler` 中止。设置 `Repanic` 会在采集后继续抛出原值。中间件按底层实现透传 `http.Hijacker`、`http.Flusher` 与 `http.ResponseController`。

## 快速接入

```go
package main

import (
	"context"
	"net/http"
	"os"
	"time"

	telemetry "github.com/renxqoo/telemetry/sdk/go"
)

func main() {
	token := os.Getenv("TELEMETRY_WRITE_TOKEN")
	endpoint := os.Getenv("TELEMETRY_ENDPOINT")

	client, err := telemetry.NewClient(telemetry.ClientOptions{
		Endpoints:   []string{endpoint},
		WriteToken:  token,
		Environment: "production",
		Service:     "core-api",
		Release:     "v1.0.0",
		BuildID:     "git-sha",
		Events: map[string]telemetry.PropertyDefinitions{
			"order.created": {
				"tier": {Type: telemetry.PropertyString, Enum: []any{"free", "pro"}, MaxBytes: 16},
			},
		},
		ErrorCodes:   []string{"db_timeout", "panic_recovered"},
		SafeMessages: map[string]string{"db_timeout": "database timed out"},
	})
	if err != nil {
		panic(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		client.Close(ctx)
	}()

	tracer, err := telemetry.NewTracer(telemetry.TracerOptions{
		Endpoints:   []string{endpoint},
		Environment: "production",
		Service:     "core-api",
		WriteToken:  token,
		SampleRate:  1.0,
	})
	if err != nil {
		panic(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		tracer.Close(ctx)
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/orders", func(w http.ResponseWriter, r *http.Request) {
		_ = tracer.WithSpan(r.Context(), telemetry.StartSpanOptions{
			Name: "orders.create",
			Kind: telemetry.SpanKindInternal,
		}, func(ctx context.Context, span *telemetry.Span) error {
			client.Track(ctx, "order.created", map[string]any{"tier": "pro"}, nil)
			return nil
		})
		w.WriteHeader(http.StatusCreated)
	})

	handler := telemetry.HTTPMiddleware(telemetry.MiddlewareOptions{
		Client:         client,
		Tracer:         tracer,
		PanicErrorCode: "panic_recovered",
		RouteResolver: func(r *http.Request) string {
			_, pattern := mux.Handler(r)
			return pattern
		},
	})(mux)

	_ = http.ListenAndServe(":8080", handler)
}
```

## 验证

```sh
cd sdk/go
go test -race -cover ./...
go vet ./...
```

跨语言闭环测试（真实 Collector + PostgreSQL + Query API）包含在仓库根目录 `bun run test` 的 `tests/system/go-sdk.test.ts` 中。
