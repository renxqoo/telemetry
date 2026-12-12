package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestStructuredLogWireRedactionAndTraceContext(t *testing.T) {
	project := newUUIDv4()
	var mu sync.Mutex
	var batches [][]map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ingest/server" || r.Header.Get("Authorization") != "Bearer writer.0123456789abcdef0123456789abcdef" {
			t.Errorf("unexpected route or credentials")
		}
		raw, err := readTestRequestBody(r)
		var env wireEnvelope
		var payload struct {
			Events []map[string]any `json:"events"`
		}
		if err != nil || json.Unmarshal(raw, &env) != nil || json.Unmarshal(raw, &payload) != nil {
			http.Error(w, "invalid payload", 400)
			return
		}
		mu.Lock()
		batches = append(batches, payload.Events)
		mu.Unlock()
		writeAckEnvelope(w, project, env)
	}))
	defer srv.Close()
	tel, err := New(Options{
		Endpoint: srv.URL, Environment: "test", Service: "gateway",
		WriteToken: "writer.0123456789abcdef0123456789abcdef", DisableTracing: true,
		Limits: Limits{FlushInterval: time.Hour},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer tel.Close(ctx)
	sc := SpanContext{TraceID: "0123456789abcdef0123456789abcdef", SpanID: "0123456789abcdef", TraceFlags: 1}
	ctx = ContextWithSpan(ctx, sc)
	tel.RegisterProperties(map[string]any{"region": "ap"})
	if tel.Log(ctx, LogLevelDebug, "request.start", nil, nil) != "" || tel.Log(ctx, "info", "request.start", nil, nil) != "" {
		t.Fatal("accepted a suppressed or malformed level")
	}
	id := "1556a741-d596-4237-9a96-2f1cfcd45f93"
	props := map[string]any{"token": "private", "email": "alice@example.com", "attempt": 2}
	got := tel.Log(ctx, LogLevelInfo, "gateway.retry", props, &CaptureContext{RequestID: "req-42", EventID: id, OccurredAt: time.Unix(1735689600, 0)})
	props["attempt"] = 3
	eventID := tel.Track(ctx, "request.finished", nil, nil)
	fatalID := tel.Log(ctx, LogLevelFatal, "gateway.closed", nil, nil)
	if got != id || eventID == "" || fatalID == "" {
		t.Fatal("failed to queue valid signals")
	}
	result := tel.Flush(ctx).Events
	if result.TimedOut || len(result.AcknowledgedIDs) != 3 || !slices.Contains(result.AcknowledgedIDs, id) {
		t.Fatalf("flush: %+v", result)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(batches) != 2 || len(batches[0]) != 1 || len(batches[1]) != 2 {
		t.Fatalf("mixed signal batches: %+v", batches)
	}
	if event := batches[0][0]; event["kind"] != "event" || event["id"] != eventID || event["level"] != nil {
		t.Fatalf("unexpected event: %+v", event)
	}
	log := batches[1][0]
	if log["kind"] != "log" || log["level"] != "INFO" || log["name"] != "gateway.retry" || log["id"] != id || log["occurred_at"] != "2025-01-01T00:00:00.000Z" || log["error"] != nil {
		t.Fatalf("invalid log: %+v", log)
	}
	if next := batches[1][1]; next["kind"] != "log" || next["level"] != "FATAL" || next["id"] != fatalID || next["error"] != nil {
		t.Fatalf("unexpected fatal log: %+v", next)
	}
	fields := log["properties"].(map[string]any)
	if fields["token"] != "[REDACTED]" || fields["email"] != "[REDACTED_EMAIL]" || fields["attempt"] != float64(2) || fields["region"] != "ap" {
		t.Fatalf("incorrect properties: %+v", fields)
	}
	correlation := log["context"].(map[string]any)
	if correlation["request_id"] != "req-42" || correlation["trace_id"] != sc.TraceID || correlation["span_id"] != sc.SpanID {
		t.Fatalf("wrong context: %+v", correlation)
	}
}

func TestStructuredLogValidationAndIndependentSampling(t *testing.T) {
	srv := httptest.NewServer(makeAckHandler(t, newUUIDv4(), nil))
	defer srv.Close()
	opts := baseClientOpts(srv.URL)
	opts.Limits.FlushInterval = time.Hour
	opts.MinLogLevel = LogLevelTrace
	opts.Logs = map[string]PropertyDefinitions{"gateway.retry": {"attempt": {Type: PropertyNumber, Required: true}}}
	opts.SampleRate.Event = floatPtr(0)
	c, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer c.Close(ctx)
	delete(opts.Logs, "gateway.retry")
	if c.Log(ctx, LogLevelInfo, "order.created", nil, nil) != "" || c.Log(ctx, LogLevelInfo, "gateway.retry", nil, nil) != "" ||
		c.Log(ctx, LogLevelInfo, "gateway.retry", map[string]any{"attempt": "2"}, nil) != "" || c.Track(ctx, "gateway.retry", nil, nil) != "" {
		t.Fatal("strict logging accepted a different signal or invalid fields")
	}
	id := c.Log(ctx, LogLevelTrace, "gateway.retry", map[string]any{"attempt": 2}, nil)
	if id == "" || !slices.Equal(c.Close(ctx).AcknowledgedIDs, []string{id}) {
		t.Fatal("configured TRACE log was lost")
	}
	if c.Log(ctx, LogLevelWarn, "gateway.retry", map[string]any{"attempt": 2}, nil) != "" {
		t.Fatal("accepted log after close")
	}
	opts = baseClientOpts(srv.URL)
	opts.Mode = PolicyStandard
	opts.SampleRate.Log = floatPtr(0)
	opts.Limits.FlushInterval = time.Hour
	other, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close(ctx)
	if other.Log(ctx, LogLevelFatal, "gateway.closed", nil, nil) != "" || other.Diagnostics().Dropped["sampled_out"] != 1 {
		t.Fatal("expected independent log sampling")
	}
	event := other.Track(ctx, "job.done", nil, nil)
	if event == "" || !slices.Equal(other.Close(ctx).AcknowledgedIDs, []string{event}) {
		t.Fatal("log sampling affected ordinary events")
	}
}

func TestStructuredLogRejectsInvalidConfiguration(t *testing.T) {
	for _, configure := range []func(*ClientOptions){
		func(o *ClientOptions) { o.MinLogLevel = "VERBOSE" },
		func(o *ClientOptions) { o.Logs = map[string]PropertyDefinitions{"not a name": {}} },
		func(o *ClientOptions) { o.SampleRate.Log = floatPtr(math.NaN()) },
		func(o *ClientOptions) { o.SampleRate.Log = floatPtr(1.1) },
	} {
		opts := baseClientOpts("http://127.0.0.1:4320")
		configure(&opts)
		if c, err := NewClient(opts); err == nil {
			c.Close(context.Background())
			t.Fatal("accepted invalid logging configuration")
		}
	}
}

func TestStructuredLogCannotOccupyErrorReserveOrDisplaceEvents(t *testing.T) {
	block := make(chan struct{})
	release := sync.OnceFunc(func() { close(block) })
	var mu sync.Mutex
	var received []string
	srv := httptest.NewServer(makeAckHandler(t, newUUIDv4(), func(batch wireEnvelope, _ http.Header) {
		<-block
		mu.Lock()
		defer mu.Unlock()
		for _, event := range batch.Events {
			received = append(received, event.ID)
		}
	}))
	defer srv.Close()
	opts := baseClientOpts(srv.URL)
	opts.Mode = PolicyStandard
	opts.Limits = Limits{QueueCapacity: 4, ErrorReserve: 1, FlushInterval: time.Hour}
	c, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer c.Close(ctx)
	defer release()
	event := c.Track(ctx, "first", nil, nil)
	if c.Log(ctx, LogLevelError, "slow", nil, nil) == "" || c.Log(ctx, LogLevelFatal, "slow", nil, nil) == "" || c.Log(ctx, LogLevelInfo, "slow", nil, nil) != "" {
		t.Fatal("logging did not honor the error reserve")
	}
	wanted := []string{event, c.Track(ctx, "second", nil, nil), c.CaptureError(ctx, errors.New("a"), nil), c.CaptureError(ctx, errors.New("b"), nil)}
	if slices.Contains(wanted, "") || c.Diagnostics().Dropped["evicted_log"] != 2 {
		t.Fatalf("wrong eviction priority: %+v", c.Diagnostics())
	}
	release()
	if got := c.Close(ctx); got.TimedOut || len(got.PendingIDs) > 0 {
		t.Fatalf("unexpected pending writes: %+v", got)
	}
	mu.Lock()
	defer mu.Unlock()
	slices.Sort(wanted)
	slices.Sort(received)
	if !slices.Equal(received, wanted) {
		t.Fatalf("incorrect writes after eviction: %v", received)
	}
}

func TestStructuredLogForbiddenDoesNotDisableOtherWrites(t *testing.T) {
	for _, tc := range []struct {
		name      string
		rejectLog bool
		status    int
	}{
		{"logs forbidden", true, 403}, {"events forbidden", false, 403}, {"token invalid", true, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			project := newUUIDv4()
			block := make(chan struct{})
			release := sync.OnceFunc(func() { close(block) })
			started := make(chan struct{})
			notifyStarted := sync.OnceFunc(func() { close(started) })
			var mu sync.Mutex
			var accepted []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := readTestRequestBody(r)
				var env wireEnvelope
				if json.Unmarshal(raw, &env) != nil || len(env.Events) != 1 {
					http.Error(w, "bad batch", 400)
					return
				}
				if (env.Events[0].Kind == "log") == tc.rejectLog {
					notifyStarted()
					<-block
					http.Error(w, "denied", tc.status)
					return
				}
				mu.Lock()
				accepted = append(accepted, env.Events[0].ID)
				mu.Unlock()
				writeAckEnvelope(w, project, env)
			}))
			defer srv.Close()
			opts := baseClientOpts(srv.URL)
			opts.Limits.BatchSize = 1
			opts.Mode = PolicyStandard
			c, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			defer c.Close(ctx)
			defer release()
			enqueue := func(log bool) string {
				if log {
					return c.Log(ctx, LogLevelInfo, "job", nil, nil)
				}
				return c.Track(ctx, "job", nil, nil)
			}
			if enqueue(tc.rejectLog) == "" {
				t.Fatal("first write was not accepted")
			}
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("batch did not start")
			}
			queueID := enqueue(!tc.rejectLog)
			if queueID == "" {
				t.Fatal("second write was not accepted")
			}
			release()
			if result := c.Flush(ctx); result.TimedOut || len(result.PendingIDs) > 0 {
				t.Fatalf("authorization left writes pending: %+v", result)
			}
			mu.Lock()
			delivered := slices.Clone(accepted)
			mu.Unlock()
			if tc.status == 401 && len(delivered) > 0 || tc.status == 403 && !slices.Equal(delivered, []string{queueID}) {
				t.Fatalf("wrong delivered writes on status %d: %v", tc.status, delivered)
			}
			if enqueue(tc.rejectLog) != "" {
				t.Fatal("rejected group still enabled")
			}
			if tc.status == 401 {
				if enqueue(!tc.rejectLog) != "" || c.Diagnostics().Dropped["authorization"] != 4 {
					t.Fatalf("expected all writes disabled: %+v", c.Diagnostics())
				}
			} else {
				if enqueue(!tc.rejectLog) == "" || c.Diagnostics().Dropped["authorization"] != 2 {
					t.Fatalf("other writes lost: %+v", c.Diagnostics())
				}
			}
		})
	}
}
