package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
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
		raw, err := readTestRequestBody(r)
		if err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		var env wireEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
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
		Country:      "cn",
		Region:       "GD",
		City:         "Shenzhen",
	})
	if err != nil || ctx == nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !truncated || ctx.Platform != "web" || ctx.ReferrerHost != "example.com" || ctx.DeviceID != "dev-go-1" || ctx.OS != "macOS 15" || ctx.Browser != "Chrome 134" || ctx.Country != "CN" || ctx.Region != "GD" || ctx.City != "Shenzhen" {
		t.Fatalf("unexpected built context: %+v truncated=%v", ctx, truncated)
	}
	if _, _, badErr := buildEventContext(context.Background(), &CaptureContext{DeviceType: "fridge"}); badErr == nil {
		t.Fatalf("expected invalid device type to fail")
	}
	if _, _, badCountry := buildEventContext(context.Background(), &CaptureContext{Country: "CHINA"}); badCountry == nil {
		t.Fatalf("expected invalid country code to fail")
	}
}

func TestSuperPropsTimersUTMAndProfiles(t *testing.T) {
	var mu sync.Mutex
	var gotEvents []CaptureEvent
	var gotProfiles []wireProfileMutation

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest/server":
			raw, err := readTestRequestBody(r)
			if err != nil {
				t.Errorf("read events: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var env wireEnvelope
			if err := json.Unmarshal(raw, &env); err != nil {
				t.Errorf("decode events: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			gotEvents = append(gotEvents, env.Events...)
			mu.Unlock()
			acks := make([]wireAckItem, 0, len(env.Events))
			for _, ev := range env.Events {
				acks = append(acks, wireAckItem{
					ID:          ev.ID,
					Status:      "stored",
					ReceivedAt:  "2026-12-09T01:00:00.000Z",
					RetainUntil: "2027-01-09T01:00:00.000Z",
				})
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(wireIngestResponse{
				RequestID:    "ee31edb7-81b7-4c6d-afba-225a54f1c4b5",
				ProjectID:    "0fcff045-b764-4f86-a82d-5b999b4b8a4f",
				Environment:  env.Environment,
				Source:       "server",
				Service:      env.Service,
				Acknowledged: acks,
			})
		case "/v1/profiles/server":
			raw, err := readTestRequestBody(r)
			if err != nil {
				t.Errorf("read profile: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var mut wireProfileMutation
			if err := json.Unmarshal(raw, &mut); err != nil {
				t.Errorf("decode profile: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			gotProfiles = append(gotProfiles, mut)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"request_id":"ee31edb7-81b7-4c6d-afba-225a54f1c4b5"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	token := "writer.0123456789abcdef0123456789abcdef"
	dsn := strings.Replace(server.URL, "http://", "http://"+token+"@", 1) + "/production/billing"
	tel, err := New(Options{DSN: dsn, DisableTracing: true})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	counter := 0
	tel.RegisterProperties(map[string]any{
		"tenant": "acme",
		"seq": func() any {
			counter++
			return counter
		},
	})
	tel.TrackTimerStart("invoice.render")
	time.Sleep(5 * time.Millisecond)
	tel.TrackTimerPause("invoice.render")
	tel.TrackTimerResume("invoice.render")
	id := tel.TrackTimerEnd(context.Background(), "invoice.render", map[string]any{"pages": 3}, &CaptureContext{
		UserID:      "u-go-1",
		UTMSource:   "partner",
		UTMCampaign: "q4",
	})
	if id == "" {
		t.Fatalf("expected timed event id")
	}
	tel.UnregisterProperty("seq")

	if err := tel.ProfileSet(context.Background(), "u-go-1", map[string]any{"plan": "pro"}); err != nil {
		t.Fatalf("ProfileSet: %v", err)
	}
	if err := tel.ProfileSetOnce(context.Background(), "u-go-1", map[string]any{"first_utm_source": "partner"}); err != nil {
		t.Fatalf("ProfileSetOnce: %v", err)
	}
	if err := tel.ProfileIncrement(context.Background(), "u-go-1", map[string]float64{"invoices": 1}); err != nil {
		t.Fatalf("ProfileIncrement: %v", err)
	}
	if err := tel.ProfileUnset(context.Background(), "u-go-1", []string{"legacy"}); err != nil {
		t.Fatalf("ProfileUnset: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tel.Close(ctx)

	mu.Lock()
	defer mu.Unlock()
	if len(gotEvents) != 1 {
		t.Fatalf("expected 1 event, got %d", len(gotEvents))
	}
	ev := gotEvents[0]
	if ev.Properties["tenant"] != "acme" || ev.Properties["event_duration_ms"] == nil {
		t.Fatalf("unexpected super props / duration: %+v", ev.Properties)
	}
	if ev.Context == nil || ev.Context.UTMSource != "partner" || ev.Context.UTMCampaign != "q4" {
		t.Fatalf("unexpected UTM context: %+v", ev.Context)
	}
	if len(gotProfiles) != 4 {
		t.Fatalf("expected 4 profile mutations, got %d", len(gotProfiles))
	}
}

func TestPrecisionRedactionDeterministicIDAndRequiredRules(t *testing.T) {
	props, redacted, _ := RedactProperties(map[string]any{
		"api_key_id":        "kid_01hxyz",
		"leaked_api_key_id": "sk-live1234567890abcdef",
		"api_key":           "raw-key",
		"access_token":      "raw-tok",
		"input_tokens":      1520,
		"output_tokens":     340,
		"cvv":               123,
		"password_id":       "x",
	}, nil)
	if !redacted {
		t.Fatalf("expected redaction")
	}
	if props["api_key_id"] != "kid_01hxyz" || props["input_tokens"] != 1520 || props["output_tokens"] != 340 {
		t.Fatalf("safe metadata or numeric token counters were unexpectedly redacted: %+v", props)
	}
	if props["leaked_api_key_id"] != "[REDACTED_KEY]" || props["api_key"] != "[REDACTED]" || props["access_token"] != "[REDACTED]" || props["cvv"] != "[REDACTED]" || props["password_id"] != "[REDACTED]" {
		t.Fatalf("sensitive values were not redacted: %+v", props)
	}

	explicitRedacted, _, _ := RedactProperties(map[string]any{"api_key_id": "kid_01"}, map[string]struct{}{"api_key_id": {}})
	if explicitRedacted["api_key_id"] != "[REDACTED]" {
		t.Fatalf("expected explicit redact_keys override to redact api_key_id")
	}

	detID := DeterministicEventID("recharge_credited:r-100")
	if detID != "23425d80-0f8d-49a2-a942-3699a7b3feab" || !isValidUUIDv4(detID) {
		t.Fatalf("unexpected deterministic event id: %q", detID)
	}

	var mu sync.Mutex
	var got []CaptureEvent
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := readTestRequestBody(r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var env wireEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		got = append(got, env.Events...)
		mu.Unlock()
		now := formatInstant(time.Now())
		retain := formatInstant(time.Now().Add(24 * time.Hour))
		acks := make([]map[string]any, len(env.Events))
		for i, ev := range env.Events {
			acks[i] = map[string]any{
				"id":           ev.ID,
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
			"service":      env.Service,
			"source":       "server",
			"acknowledged": acks,
		})
	}))
	defer server.Close()

	token := "writer.0123456789abcdef0123456789abcdef"
	client, err := NewClient(ClientOptions{
		Endpoints:   []string{server.URL},
		WriteToken:  token,
		Environment: "production",
		Service:     "billing",
		Release:     "1.0.0",
		BuildID:     "b1",
		Mode:        PolicyStandard,
		Events: map[string]PropertyDefinitions{
			"recharge_credited": {
				"recharge_id": {Type: PropertyString, Required: true},
			},
		},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	if id := client.Track(context.Background(), "recharge_credited", map[string]any{}, nil); id != "" {
		t.Fatalf("expected missing required property to drop")
	}
	if id := client.Track(context.Background(), "recharge_credited", map[string]any{"recharge_id": "r-100"}, &CaptureContext{EventID: "bad"}); id != "" {
		t.Fatalf("expected invalid custom event id to drop")
	}
	bizTime := time.Date(2026, 12, 9, 5, 0, 0, 123000000, time.UTC)
	acceptedID := client.Track(context.Background(), "recharge_credited", map[string]any{
		"recharge_id":  "r-100",
		"api_key_id":   "kid_99",
		"input_tokens": 2048,
	}, &CaptureContext{
		EventID:    strings.ToUpper(detID),
		OccurredAt: bizTime,
	})
	if acceptedID != detID {
		t.Fatalf("expected deterministic id %q, got %q", detID, acceptedID)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client.Close(ctx)

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 1 {
		t.Fatalf("expected 1 event, got %d", len(got))
	}
	if got[0].ID != detID || got[0].OccurredAt != "2026-12-09T05:00:00.123Z" {
		t.Fatalf("unexpected id/occurred_at: %+v", got[0])
	}
	if got[0].Properties["api_key_id"] != "kid_99" || got[0].Properties["input_tokens"] != float64(2048) {
		t.Fatalf("unexpected properties: %+v", got[0].Properties)
	}
}
