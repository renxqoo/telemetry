package telemetry

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestWithLLMSpanRecordsStandardAttributes(t *testing.T) {
	var mu sync.Mutex
	var rawBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/traces" {
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			rawBody = b
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	tel, err := New(Options{
		Endpoint:    srv.URL,
		WriteToken:  "k.secret",
		Environment: "test",
		Service:     "go-gateway",
		DisableGzip: true,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	ttft := 85.5
	cost := int64(1450)
	eval := int64(9800)
	err = tel.WithLLMSpan(context.Background(), LLMSpanOptions{
		Name:         "llm.chat",
		Provider:     "openai",
		RequestModel: "gpt-4.1",
		APIKeyID:     "key_go_1",
		FallbackFrom: "gpt-4o",
		RouteAttempt: 2,
	}, func(ctx context.Context, span *Span) error {
		RecordLLMUsage(span, LLMUsage{
			ResponseModel:     "gpt-4.1-2026",
			FinishReason:      "stop",
			InputTokens:       500,
			CachedInputTokens: 100,
			OutputTokens:      200,
			ReasoningTokens:   50,
			TTFTMs:            &ttft,
			CostMicroUSD:      &cost,
			EvalScoreBP:       &eval,
		})
		return nil
	})
	if err != nil {
		t.Fatalf("unexpected span error: %v", err)
	}
	_ = tel.Close(context.Background())

	mu.Lock()
	body := rawBody
	mu.Unlock()
	if len(body) == 0 {
		t.Fatalf("expected trace payload")
	}
	var payload struct {
		ResourceSpans []struct {
			ScopeSpans []struct {
				Spans []struct {
					Attributes []struct {
						Key   string         `json:"key"`
						Value map[string]any `json:"value"`
					} `json:"attributes"`
				} `json:"spans"`
			} `json:"scopeSpans"`
		} `json:"resourceSpans"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("decode failed: %v", err)
	}
	attrs := map[string]map[string]any{}
	for _, a := range payload.ResourceSpans[0].ScopeSpans[0].Spans[0].Attributes {
		attrs[a.Key] = a.Value
	}
	if attrs["llm.provider"]["stringValue"] != "openai" {
		t.Fatalf("provider mismatch: %v", attrs["llm.provider"])
	}
	if attrs["llm.total_tokens"]["intValue"] != "750" {
		t.Fatalf("total_tokens mismatch: %v", attrs["llm.total_tokens"])
	}
	if attrs["llm.cost_micro_usd"]["intValue"] != "1450" {
		t.Fatalf("cost mismatch: %v", attrs["llm.cost_micro_usd"])
	}
	if attrs["llm.fallback_from"]["stringValue"] != "gpt-4o" {
		t.Fatalf("fallback_from mismatch: %v", attrs["llm.fallback_from"])
	}
}
