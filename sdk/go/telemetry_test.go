package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestUnifiedTelemetryDSNStandardModeAndRedaction(t *testing.T) {
	var mu sync.Mutex
	var gotEvents []CaptureEvent
	var gotTraces int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.URL.Path == "/v1/traces" {
			gotTraces++
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
			return
		}
		var env wireEnvelope
		if err := json.NewDecoder(r.Body).Decode(&env); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		gotEvents = append(gotEvents, env.Events...)
		now := formatInstant(time.Now())
		retain := formatInstant(time.Now().Add(24 * time.Hour))
		acks := make([]map[string]any, len(env.Events))
		for i, e := range env.Events {
			acks[i] = map[string]any{
				"id":           e.ID,
				"status":       "stored",
				"received_at":  now,
				"retain_until": retain,
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"request_id":   newUUIDv4(),
			"project_id":   "0fcff045-b764-4f86-a82d-5b999b4b8a4f",
			"environment":  env.Environment,
			"source":       "server",
			"service":      env.Service,
			"acknowledged": acks,
		})
	}))
	defer srv.Close()

	token := "writer.0123456789abcdef0123456789abcdef"
	dsn := "http://" + token + "@" + srv.Listener.Addr().String() + "/production/billing-api"

	parsed, err := ParseDSN(dsn)
	if err != nil {
		t.Fatalf("ParseDSN failed: %v", err)
	}
	if parsed.Environment != "production" || parsed.Service != "billing-api" || parsed.Token != token {
		t.Fatalf("unexpected parsed DSN: %+v", parsed)
	}

	tel, err := New(Options{
		DSN:        dsn,
		RedactKeys: []string{"custom_secret"},
	})
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/pay", func(w http.ResponseWriter, r *http.Request) {
		_ = tel.WithSpan(r.Context(), StartSpanOptions{Name: "pay.charge", Kind: SpanKindInternal}, func(ctx context.Context, span *Span) error {
			tel.Track(ctx, "payment.attempted", map[string]any{
				"tier":          "pro",
				"password":      "raw-pass",
				"custom_secret": "raw-custom",
				"contact":       "alice@example.com",
			}, nil)
			tel.CaptureError(ctx, &SafeError{
				Type: "GatewayError",
				Code: "gateway_timeout",
				Err:  errors.New("timeout calling https://u:p@pay.example.com/charge?key=1 for bob@example.com"),
			}, nil)
			return nil
		})
		w.WriteHeader(http.StatusOK)
	})
	handler := tel.Middleware(MiddlewareOptions{
		PanicErrorCode: "panic_recovered",
		RouteResolver:  func(r *http.Request) string { return "/pay" },
	})(mux)

	req := httptest.NewRequest(http.MethodPost, "/pay", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res := tel.Close(ctx)
	if len(res.Events.AcknowledgedIDs) != 2 {
		t.Fatalf("expected 2 acked events, got %+v", res.Events)
	}
	if res.Traces == nil || res.Traces.ConfirmedSpans < 2 {
		t.Fatalf("expected >=2 confirmed spans, got %+v", res.Traces)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotTraces == 0 || len(gotEvents) != 2 {
		t.Fatalf("expected traces and 2 events, got traces=%d events=%d", gotTraces, len(gotEvents))
	}
	var tracked, errEv *CaptureEvent
	for i := range gotEvents {
		if gotEvents[i].Kind == "event" {
			tracked = &gotEvents[i]
		} else {
			errEv = &gotEvents[i]
		}
	}
	if tracked == nil || errEv == nil {
		t.Fatalf("missing tracked or error event")
	}
	if tracked.Properties["password"] != "[REDACTED]" || tracked.Properties["custom_secret"] != "[REDACTED]" || tracked.Properties["contact"] != "[REDACTED_EMAIL]" {
		t.Fatalf("unexpected redacted properties: %+v", tracked.Properties)
	}
	if tracked.Context == nil || tracked.Context.TraceID == "" || tracked.Context.SpanID == "" {
		t.Fatalf("expected auto correlated trace/span context, got %+v", tracked.Context)
	}
	if errEv.Error == nil || errEv.Error.Code != "gateway_timeout" {
		t.Fatalf("unexpected error payload: %+v", errEv.Error)
	}
	expectedMsg := "timeout calling https://pay.example.com/charge for [REDACTED_EMAIL]"
	if errEv.Error.SafeMessage != expectedMsg {
		t.Fatalf("expected redacted safe message %q, got %q", expectedMsg, errEv.Error.SafeMessage)
	}
}

func TestStructuredClientContextFields(t *testing.T) {
	ctx, truncated, err := buildEventContext(context.Background(), &CaptureContext{
		DeviceID:     "dev-go-1",
		Platform:     "Web",
		DeviceType:   "desktop",
		OS:           "macOS 15",
		Browser:      "Chrome 134",
		ReferrerHost: "Example.COM",
		Locale:       "zh-CN",
		Viewport:     "1440x900",
	})
	if err != nil || ctx == nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !truncated || ctx.Platform != "web" || ctx.ReferrerHost != "example.com" || ctx.DeviceID != "dev-go-1" || ctx.OS != "macOS 15" || ctx.Browser != "Chrome 134" {
		t.Fatalf("unexpected built context: %+v truncated=%v", ctx, truncated)
	}
	if _, _, badErr := buildEventContext(context.Background(), &CaptureContext{DeviceType: "fridge"}); badErr == nil {
		t.Fatalf("expected invalid device type to fail")
	}
}
