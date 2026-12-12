package telemetry

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestLiveCollectorClosedLoop(t *testing.T) {
	collectorURL := os.Getenv("TELEMETRY_GO_INTEGRATION_COLLECTOR")
	if collectorURL == "" {
		t.Skip("set TELEMETRY_GO_INTEGRATION_COLLECTOR to run live collector test")
	}
	writeToken := os.Getenv("TELEMETRY_GO_INTEGRATION_TOKEN")
	projectID := os.Getenv("TELEMETRY_GO_INTEGRATION_PROJECT_ID")
	traceparent := os.Getenv("TELEMETRY_GO_INTEGRATION_TRACEPARENT")
	tracestate := os.Getenv("TELEMETRY_GO_INTEGRATION_TRACESTATE")
	requestID := os.Getenv("TELEMETRY_GO_INTEGRATION_REQUEST_ID")

	client, err := NewClient(ClientOptions{
		Endpoints:   []string{collectorURL},
		WriteToken:  writeToken,
		ProjectID:   projectID,
		Environment: "test",
		Service:     "api",
		Release:     "go-sdk-v1",
		BuildID:     "go-build-1",
		Events: map[string]PropertyDefinitions{
			"smoke_event": {
				"action": {Type: PropertyString, MaxBytes: 64},
			},
		},
		Logs: map[string]PropertyDefinitions{
			"checkout.stage": {
				"step": {Type: PropertyString, MaxBytes: 32},
			},
		},
		ErrorProperties: PropertyDefinitions{
			"step": {Type: PropertyString, MaxBytes: 32},
		},
		ErrorCodes: []string{"expected_failure"},
		SafeMessages: map[string]string{
			"expected_failure": "Controlled test error",
		},
		Limits: Limits{
			FlushInterval:  25 * time.Millisecond,
			RequestTimeout: 5 * time.Second,
		},
	})
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{collectorURL},
		Environment: "test",
		Service:     "api",
		WriteToken:  writeToken,
		SampleRate:  1,
		TraceStateRules: TraceStateRules{
			"vendor": {SafeValues: []string{"ok"}, MaxValueBytes: 16},
		},
		Limits: TracerLimits{
			FlushInterval:  25 * time.Millisecond,
			RequestTimeout: 5 * time.Second,
		},
	})
	if err != nil {
		t.Fatalf("NewTracer failed: %v", err)
	}

	mw := HTTPMiddleware(MiddlewareOptions{
		Client:         client,
		Tracer:         tracer,
		PanicErrorCode: "expected_failure",
		RouteResolver: func(r *http.Request) string {
			return r.URL.Path
		},
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/go/checkout", func(w http.ResponseWriter, r *http.Request) {
		_ = tracer.WithSpan(r.Context(), StartSpanOptions{
			Name: "go.db.query",
			Kind: SpanKindClient,
			Attributes: []Attribute{
				StringAttr("go.stage", "commit"),
				StringAttr("unallowed.secret", "PRIVATE_SPAN_ATTR"),
			},
		}, func(ctx context.Context, span *Span) error {
			if id := client.Track(ctx, "smoke_event", map[string]any{"action": "go_checkout"}, nil); id == "" {
				t.Errorf("expected non-empty event id")
			}
			if id := client.Log(ctx, LogLevelWarn, "checkout.stage", map[string]any{"step": "retry"}, nil); id == "" {
				t.Errorf("expected non-empty log id")
			}
			if id := client.CaptureErrorWithProperties(ctx, &SafeError{
				Type: "CheckoutError",
				Code: "expected_failure",
				Err:  errors.New("PRIVATE_GO_SECRET_MESSAGE"),
			}, map[string]any{"step": "charge"}, nil); id == "" {
				t.Errorf("expected non-empty error id")
			}
			return nil
		})
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/go/panic", func(w http.ResponseWriter, r *http.Request) {
		panic("PRIVATE_GO_PANIC_SECRET")
	})

	app := httptest.NewServer(mw(mux))
	defer app.Close()

	req1, _ := http.NewRequest(http.MethodPost, app.URL+"/go/checkout", nil)
	req1.Header.Set("traceparent", traceparent)
	req1.Header.Set("tracestate", tracestate)
	req1.Header.Set("X-Request-Id", requestID)
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil || resp1.StatusCode != http.StatusOK {
		t.Fatalf("checkout request failed: err=%v resp=%v", err, resp1)
	}
	_ = resp1.Body.Close()

	req2, _ := http.NewRequest(http.MethodGet, app.URL+"/go/panic", nil)
	req2.Header.Set("traceparent", traceparent)
	req2.Header.Set("X-Request-Id", requestID)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil || resp2.StatusCode != http.StatusInternalServerError {
		t.Fatalf("panic request failed: err=%v resp=%v", err, resp2)
	}
	_ = resp2.Body.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	evRes := client.Close(ctx)
	evDiag := client.Diagnostics()
	if evRes.TimedOut || len(evRes.PendingIDs) != 0 || evRes.DroppedCount != 0 || len(evDiag.Dropped) != 0 {
		t.Fatalf("expected all Go events/errors acknowledged without drops, got %+v (diag=%+v)", evRes, evDiag)
	}
	trRes := tracer.Close(ctx)
	trDiag := tracer.Diagnostics()
	if trRes.TimedOut || trRes.RejectedSpans != 0 || trRes.UnconfirmedSpans != 0 || trRes.DroppedSpans != 0 || trRes.PendingSpans != 0 || trDiag.Counts["confirmed"] != 3 {
		t.Fatalf("expected 3 confirmed Go spans without rejections or drops, got %+v (diag=%+v)", trRes, trDiag)
	}
}
