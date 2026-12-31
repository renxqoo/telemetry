package telemetry

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func floatPtr(v float64) *float64 {
	return &v
}

func strPtr(v string) *string {
	return &v
}

func boolPtr(v bool) *bool {
	return &v
}

func writeAckEnvelope(w http.ResponseWriter, projectID string, env wireEnvelope) {
	now := time.Now().UTC()
	acks := make([]wireAckItem, len(env.Events))
	for i, ev := range env.Events {
		acks[i] = wireAckItem{
			ID:          ev.ID,
			Status:      "stored",
			ReceivedAt:  formatInstant(now),
			RetainUntil: formatInstant(now.Add(24 * time.Hour)),
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(wireIngestResponse{
		RequestID:    newUUIDv4(),
		ProjectID:    projectID,
		Environment:  env.Environment,
		Source:       "server",
		Service:      env.Service,
		Acknowledged: acks,
	})
}

func readTestRequestBody(r *http.Request) ([]byte, error) {
	if r.Header.Get("Content-Encoding") == "gzip" {
		gz, err := gzip.NewReader(r.Body)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		return io.ReadAll(gz)
	}
	return io.ReadAll(r.Body)
}

func makeAckHandler(t *testing.T, projectID string, onBody func(wireEnvelope, http.Header)) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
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
		if onBody != nil {
			onBody(env, r.Header.Clone())
		}
		writeAckEnvelope(w, projectID, env)
	}
}

func baseClientOpts(endpoint string) ClientOptions {
	return ClientOptions{
		Endpoints:   []string{endpoint},
		WriteToken:  "writer." + strings.Repeat("s", 32),
		Environment: "test",
		Service:     "go-api",
		Release:     "v1.0.0",
		BuildID:     "build-1",
		Events: map[string]PropertyDefinitions{
			"order.created": {
				"amount": {Type: PropertyNumber, Min: floatPtr(0), Max: floatPtr(100000)},
				"tier":   {Type: PropertyString, Enum: []any{"free", "pro"}, MaxBytes: 16},
				"ok":     {Type: PropertyBoolean, Nullable: true},
			},
		},
		ErrorProperties: PropertyDefinitions{
			"stage": {Type: PropertyString, MaxBytes: 32},
		},
		ErrorCodes:   []string{"db_timeout"},
		SafeMessages: map[string]string{"db_timeout": "database timed out"},
		Limits: Limits{
			FlushInterval:  20 * time.Millisecond,
			RetryBase:      10 * time.Millisecond,
			RetryMax:       40 * time.Millisecond,
			RequestTimeout: 2 * time.Second,
		},
	}
}

func TestClientConfigValidation(t *testing.T) {
	badEndpoints := []string{
		"",
		"http://example.com/v1/ingest/server",
		"https://user:pass@example.com/v1/ingest/server",
		"https://example.com/v1/ingest/server?a=1",
		"https://example.com/v1/ingest/server#frag",
		"https://example.com/v1/ingest/server ",
		"https://example.com/v1/ingest/server\u00a0",
		"https://example.com/v1/ingest\\server",
		"https://example.com/v1/\x00ingest",
		"https://:443/v1/ingest/server",
		"https://example.com:99999/v1/ingest/server",
		"ftp://example.com/v1/ingest/server",
	}
	for _, ep := range badEndpoints {
		opts := baseClientOpts(ep)
		if _, err := NewClient(opts); err == nil {
			t.Fatalf("expected invalid endpoint error for %q", ep)
		}
	}

	for _, badToken := range []string{"bad\ntoken", "bad\x01token", "bad\u00a0token", "bad\xfftoken"} {
		opts := baseClientOpts("http://127.0.0.1:4320")
		opts.WriteToken = badToken
		if _, err := NewClient(opts); err == nil {
			t.Fatalf("expected error for invalid write token %q", badToken)
		}
	}

	opts := baseClientOpts("http://127.0.0.1:4320")
	opts.SafeMessages = map[string]string{"unregistered_code": "oops"}
	if _, err := NewClient(opts); err == nil {
		t.Fatal("expected error for safe message on unregistered code")
	}

	opts = baseClientOpts("http://127.0.0.1:4320")
	opts.Limits.BatchSize = 21
	if _, err := NewClient(opts); err == nil {
		t.Fatal("expected error for batch size > 20")
	}

	opts = baseClientOpts("http://127.0.0.1:4320")
	opts.ProjectID = "not-a-uuid"
	if _, err := NewClient(opts); err == nil {
		t.Fatal("expected error for invalid project id")
	}
}

func TestClientTrackCaptureErrorPrivacyAndFrames(t *testing.T) {
	projectID := newUUIDv4()
	var mu sync.Mutex
	var received []wireEnvelope
	var headers []http.Header
	srv := httptest.NewServer(makeAckHandler(t, projectID, func(env wireEnvelope, h http.Header) {
		mu.Lock()
		received = append(received, env)
		headers = append(headers, h)
		mu.Unlock()
	}))
	defer srv.Close()

	opts := baseClientOpts(srv.URL)
	opts.ProjectID = projectID
	client, err := NewClient(opts)
	if err != nil {
		t.Fatalf("NewClient failed: %v", err)
	}
	defer client.Close(context.Background())

	spanCtx := ContextWithSpan(context.Background(), SpanContext{
		TraceID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		SpanID:  "bbbbbbbbbbbbbbbb",
	})
	viewID := newUUIDv4()
	if client.Track(spanCtx, "order.created", map[string]any{"amount": 42}, &CaptureContext{PageViewID: "bad"}) != "" {
		t.Fatal("invalid view identifier sent")
	}
	evID := client.Track(spanCtx, "order.created", map[string]any{
		"amount": 42,
		"tier":   "pro",
		"ok":     nil,
	}, &CaptureContext{
		RequestID: "req-1", PageViewID: viewID,
		Route:   "/orders?secret=token#part",
		TraceID: "0123456789abcdef0123456789abcdef",
	})
	if !isValidUUIDv4(evID) {
		t.Fatalf("expected valid UUIDv4 event id, got %q", evID)
	}

	if id := client.Track(context.Background(), "unregistered", nil, nil); id != "" {
		t.Fatalf("expected unregistered event drop, got %q", id)
	}
	if id := client.Track(context.Background(), "order.created", map[string]any{"amount": -1}, nil); id != "" {
		t.Fatalf("expected out-of-range property drop, got %q", id)
	}
	if id := client.Track(context.Background(), "order.created", map[string]any{"amount": int64(maxSafeInteger + 1)}, nil); id != "" {
		t.Fatalf("expected unsafe integer drop, got %q", id)
	}
	if id := client.Track(context.Background(), "order.created", map[string]any{"amount": math.NaN()}, nil); id != "" {
		t.Fatalf("expected NaN drop, got %q", id)
	}
	if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro\x00"}, nil); id != "" {
		t.Fatalf("expected NUL string drop, got %q", id)
	}
	if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro\xff"}, nil); id != "" {
		t.Fatalf("expected invalid UTF-8 string drop, got %q", id)
	}

	secretErr := &SafeError{
		Type: "DatabaseError",
		Code: "db_timeout",
		Err:  errors.New("PRIVATE_PASSWORD_SHOULD_NEVER_UPLOAD"),
	}
	errID := client.CaptureErrorWithProperties(context.Background(), secretErr, map[string]any{"stage": "commit"}, nil)
	if !isValidUUIDv4(errID) {
		t.Fatalf("expected valid error id, got %q", errID)
	}
	dupID := client.CaptureError(context.Background(), secretErr, nil)
	if dupID != errID {
		t.Fatalf("expected deduplicated error id %q, got %q", errID, dupID)
	}

	res := client.Flush(context.Background())
	if res.TimedOut || len(res.AcknowledgedIDs) != 2 {
		t.Fatalf("unexpected flush result: %+v", res)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(headers) == 0 || headers[0].Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding header on multi-event /v1/ingest/server batch, got %q", headers[0].Get("Content-Encoding"))
	}
	if headers[0].Get("Authorization") != "Bearer "+opts.WriteToken {
		t.Fatalf("unexpected Authorization header: %q", headers[0].Get("Authorization"))
	}
	rawJSON, _ := json.Marshal(received)
	if strings.Contains(string(rawJSON), "PRIVATE_PASSWORD_SHOULD_NEVER_UPLOAD") {
		t.Fatal("raw error message leaked into wire payload")
	}
	if strings.Contains(string(rawJSON), "secret=token") {
		t.Fatal("query string leaked in route field")
	}

	var foundErr *CaptureEvent
	var foundEv *CaptureEvent
	for _, env := range received {
		for i := range env.Events {
			ev := env.Events[i]
			if ev.ID == errID {
				foundErr = &ev
			}
			if ev.ID == evID {
				foundEv = &ev
			}
		}
	}
	if foundEv == nil || foundEv.Context == nil || foundEv.Context.Route != "/orders" || foundEv.Context.TraceID != "0123456789abcdef0123456789abcdef" || foundEv.Context.SpanID != "" {
		t.Fatalf("expected sanitized route /orders and cleared SpanID when overriding TraceID, got %+v", foundEv)
	}
	if foundEv.Context.PageViewID != viewID {
		t.Fatal("view id lost")
	}
	if foundErr == nil || foundErr.Error == nil {
		t.Fatal("expected captured error event")
	}
	if foundErr.Name != "runtime.error" {
		t.Fatalf("expected error event name runtime.error, got %q", foundErr.Name)
	}
	if foundErr.Error.Type != "DatabaseError" || foundErr.Error.Code != "db_timeout" || foundErr.Error.SafeMessage != "database timed out" {
		t.Fatalf("unexpected error data: %+v", foundErr.Error)
	}
	if len(foundErr.Error.Frames) == 0 {
		t.Fatal("expected captured Go stack frames")
	}
}

type nonComparableError struct {
	tags []string
}

func (e nonComparableError) Error() string {
	return "SECRET_UNCOMPARABLE_ERROR"
}

type zeroSizedError struct{}

func (e *zeroSizedError) Error() string {
	return "zero"
}

func TestClientHandlesNonComparableAndZeroSizedErrors(t *testing.T) {
	projectID := newUUIDv4()
	srv := httptest.NewServer(makeAckHandler(t, projectID, nil))
	defer srv.Close()
	client, err := NewClient(baseClientOpts(srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close(context.Background())

	id1 := client.CaptureError(context.Background(), nonComparableError{tags: []string{"a"}}, nil)
	id2 := client.CaptureError(context.Background(), &zeroSizedError{}, nil)
	id3 := client.CaptureError(context.Background(), &zeroSizedError{}, nil)
	if !isValidUUIDv4(id1) || !isValidUUIDv4(id2) || !isValidUUIDv4(id3) {
		t.Fatalf("expected valid ids, got %q %q %q", id1, id2, id3)
	}
	if id2 == id3 {
		t.Fatal("zero-sized struct pointer errors must not collide on runtime.zerobase")
	}
	res := client.Flush(context.Background())
	if len(res.AcknowledgedIDs) != 3 {
		t.Fatalf("expected 3 acknowledged events, got %+v", res)
	}
}

func TestClientAtomicNonDestructiveEvictionForErrors(t *testing.T) {
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-block
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	defer close(block)

	opts := baseClientOpts(srv.URL)
	opts.Limits = Limits{
		QueueCapacity:   5,
		QueueBytes:      4096,
		ErrorReserve:    2,
		ErrorReserveSet: true,
		BatchSize:       5,
		BatchBytes:      32768,
		FlushInterval:   time.Hour,
		RequestTimeout:  5 * time.Second,
	}
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		client.Close(ctx)
	}()

	client.mu.Lock()
	client.cooldownUntil = time.Now().Add(time.Hour)
	client.mu.Unlock()

	ev1 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	ev2 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	ev3 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	if ev1 == "" || ev2 == "" || ev3 == "" {
		t.Fatal("expected first 3 ordinary events to enqueue")
	}
	if ev4 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil); ev4 != "" {
		t.Fatal("expected 4th ordinary event to be blocked by ErrorReserve")
	}

	errID := client.CaptureErrorWithProperties(context.Background(), errors.New("e1"), map[string]any{"stage": "s1"}, nil)
	if errID == "" {
		t.Fatal("expected error to be accepted into reserved slot")
	}

	client.mu.Lock()
	errBytes := 0
	beforeOrdinary := 0
	for _, it := range client.queue {
		if it.event.Kind == "error" {
			errBytes += it.bytes
		} else {
			beforeOrdinary++
		}
	}
	client.limits.QueueBytes = errBytes + 10
	client.mu.Unlock()

	if eOversize := client.CaptureErrorWithProperties(context.Background(), errors.New("e2"), map[string]any{"stage": strings.Repeat("a", 32)}, nil); eOversize != "" {
		t.Fatalf("expected incoming error to fail byte budget even after evicting all ordinary events, got %q", eOversize)
	}
	client.mu.Lock()
	afterOrdinary := 0
	for _, it := range client.queue {
		if it.event.Kind == "event" {
			afterOrdinary++
		}
	}
	client.mu.Unlock()
	if afterOrdinary != beforeOrdinary {
		t.Fatalf("atomic eviction violated: ordinary events changed from %d to %d despite rejecting incoming error", beforeOrdinary, afterOrdinary)
	}
}

func TestClientRetryFailoverRedirectPartialItemsAndSplit(t *testing.T) {
	projectID := newUUIDv4()
	var calls atomic.Int32
	var seenIDs sync.Map

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		raw, _ := readTestRequestBody(r)
		var env wireEnvelope
		_ = json.Unmarshal(raw, &env)
		for _, ev := range env.Events {
			seenIDs.Store(ev.ID, true)
		}
		if n == 1 {
			w.Header().Set("Retry-After", "0.02")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(wireErrorBody{
				RequestID: newUUIDv4(),
				Error: &wireErrorDetail{
					Code:      strPtr("quota_exceeded"),
					Message:   strPtr("slow down"),
					Retryable: boolPtr(true),
					Outcome:   "not_committed",
				},
			})
			return
		}
		if n == 2 {
			w.Header().Set("Location", "https://evil.example/steal")
			w.WriteHeader(http.StatusFound)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failSrv.Close()

	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := readTestRequestBody(r)
		var env wireEnvelope
		_ = json.Unmarshal(raw, &env)
		for i, ev := range env.Events {
			if ev.Properties["tier"] == "free" {
				idx := i
				badID := ev.ID
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(wireErrorBody{
					RequestID: newUUIDv4(),
					Error: &wireErrorDetail{
						Code:      strPtr("invalid_event"),
						Message:   strPtr("rejected"),
						Retryable: boolPtr(false),
						Outcome:   "not_committed",
						Items:     []wireErrorItem{{Index: &idx, ID: &badID, Reason: strPtr("unregistered_event_or_property")}},
					},
				})
				return
			}
		}
		writeAckEnvelope(w, projectID, env)
	}))
	defer okSrv.Close()

	opts := baseClientOpts(failSrv.URL)
	opts.Endpoints = []string{failSrv.URL, okSrv.URL}
	opts.Limits.MaxAttempts = 5
	opts.Limits.RetryBase = 5 * time.Millisecond
	opts.Limits.RetryMax = 20 * time.Millisecond
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		client.Close(ctx)
	}()

	id1 := client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil)
	id2 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	res := client.Flush(context.Background())
	if res.TimedOut || len(res.AcknowledgedIDs) != 1 || res.AcknowledgedIDs[0] != id2 {
		t.Fatalf("expected surviving id %q acknowledged after 429+302+422 regroup, got %+v", id2, res)
	}
	if _, ok := seenIDs.Load(id1); !ok {
		t.Fatal("expected original id1 to be sent before 422 drop")
	}
	diag := client.Diagnostics()
	if diag.Dropped["invalid_event"] != 1 {
		t.Fatalf("expected invalid_event drop count 1, got %+v", diag.Dropped)
	}
}

func TestPropertyClient413SplitForJSONAndHTML(t *testing.T) {
	for _, count := range propertyInts(147, 6, 3, 18, 2) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			for _, plain := range []bool{true, false} {
				projectID := newUUIDv4()
				var splitTriggered atomic.Bool
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					raw, _ := readTestRequestBody(r)
					var env wireEnvelope
					_ = json.Unmarshal(raw, &env)
					if len(env.Events) > (count+1)/2 {
						splitTriggered.Store(true)
						if plain {
							w.WriteHeader(http.StatusRequestEntityTooLarge)
							_, _ = w.Write([]byte("<html>413</html>"))
							return
						}
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusRequestEntityTooLarge)
						_ = json.NewEncoder(w).Encode(wireErrorBody{
							RequestID: newUUIDv4(),
							Error: &wireErrorDetail{
								Code:      strPtr("payload_too_large"),
								Message:   strPtr("batch too large"),
								Retryable: boolPtr(false),
								Outcome:   "not_committed",
							},
						})
						return
					}
					writeAckEnvelope(w, projectID, env)
				}))
				defer srv.Close()

				opts := baseClientOpts(srv.URL)
				opts.Limits.FlushInterval = time.Minute
				client, err := NewClient(opts)
				if err != nil {
					t.Fatal(err)
				}
				defer client.Close(context.Background())

				client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil)
				for i := 1; i < count; i++ {
					client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
				}
				res := client.Flush(context.Background())
				if !splitTriggered.Load() || len(res.AcknowledgedIDs) != count {
					t.Fatalf("expected 413 split to acknowledge %d events (plain=%t), got %+v", count, plain, res)
				}

			}
		})
	}
}

func TestPropertyClient401RejectsQueuedAndSubsequentEvents(t *testing.T) {
	for _, count := range propertyInts(149, 3, 2, 12, 1) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			unauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(wireErrorBody{
					RequestID: newUUIDv4(),
					Error: &wireErrorDetail{
						Code:      strPtr("unauthenticated"),
						Message:   strPtr("bad token"),
						Retryable: boolPtr(false),
						Outcome:   "not_committed",
					},
				})
			}))
			defer unauthSrv.Close()

			client, err := NewClient(baseClientOpts(unauthSrv.URL))
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close(context.Background())

			for range count {
				client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil)
			}
			client.Flush(context.Background())
			if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil); id != "" {
				t.Fatal("expected client to stop accepting after 401 authorization failure")
			}
			if client.Diagnostics().Dropped["authorization"] != count+1 {
				t.Fatalf("expected authorization drop count %d (queued + post-auth), got %+v", count+1, client.Diagnostics().Dropped)
			}
		})
	}
}

func TestClientConcurrentCloseCoalescingAndForcedFlushTimeout(t *testing.T) {
	for _, count := range propertyInts(148, 3, 2, 10, 1) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			started := make(chan struct{})
			release := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case <-started:
				default:
					close(started)
				}
				select {
				case <-release:
					w.WriteHeader(http.StatusServiceUnavailable)
				case <-r.Context().Done():
				}
			}))
			defer srv.Close()
			defer close(release)

			opts := baseClientOpts(srv.URL)
			opts.Limits.FlushInterval = 5 * time.Millisecond
			opts.Limits.RequestTimeout = 5 * time.Second
			client, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}

			firstID := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("request did not start")
			}
			ids := []string{firstID}
			for i := 1; i < count; i++ {
				ids = append(ids, client.Track(context.Background(), "order.created", nil, nil))
			}

			if client.Diagnostics().State != "flushing" {
				t.Fatalf("expected state flushing while request is in flight, got %q", client.Diagnostics().State)
			}

			flushResCh := make(chan FlushResult, 1)
			go func() {
				flushResCh <- client.Flush(context.Background())
			}()
			time.Sleep(15 * time.Millisecond)

			close1Ch := make(chan FlushResult, 1)
			close2Ch := make(chan FlushResult, 1)
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
				defer cancel()
				close1Ch <- client.Close(ctx)
			}()
			time.Sleep(10 * time.Millisecond)
			go func() {
				close2Ch <- client.Close(context.Background())
			}()

			r1 := <-close1Ch
			r2 := <-close2Ch
			rf := <-flushResCh
			if !r1.TimedOut || !r2.TimedOut {
				t.Fatalf("expected coalesced timed-out Close results, got r1=%+v r2=%+v", r1, r2)
			}
			sortedIDs := func(input []string) []string { out := slices.Clone(input); slices.Sort(out); return out }
			slices.Sort(ids)
			if !slices.Equal(sortedIDs(r1.PendingIDs), ids) || !slices.Equal(sortedIDs(r2.PendingIDs), ids) {
				t.Fatalf("missing pending IDs after shutdown: %+v %+v", r1, r2)
			}
			r1.PendingIDs[0] = "mutated"
			if !slices.Equal(sortedIDs(r2.PendingIDs), ids) || !slices.Equal(sortedIDs(client.Close(context.Background()).PendingIDs), ids) {
				t.Fatal("Close shared the pending ID slice")
			}
			if !rf.TimedOut {
				t.Fatalf("expected waiting Flush observer to report TimedOut=true on forced Close, got %+v", rf)
			}
			if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil); id != "" {
				t.Fatal("expected post-close Track to drop")
			}
			if client.Diagnostics().Dropped["closed"] < count+1 {
				t.Fatalf("expected closed drop counts, got %+v", client.Diagnostics().Dropped)
			}
		})
	}
}

func TestClientFilterPanicAndConcurrencyRace(t *testing.T) {
	projectID := newUUIDv4()
	srv := httptest.NewServer(makeAckHandler(t, projectID, nil))
	defer srv.Close()

	opts := baseClientOpts(srv.URL)
	opts.EventFilter = func(ev CaptureEvent) bool {
		if ev.Properties["tier"] == "free" {
			panic("filter boom")
		}
		return true
	}
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}

	if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil); id != "" {
		t.Fatal("expected panicking filter to drop event")
	}
	if client.Diagnostics().Dropped["filter_failure"] != 1 {
		t.Fatalf("expected filter_failure count 1, got %+v", client.Diagnostics().Dropped)
	}

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				client.Track(context.Background(), "order.created", map[string]any{"tier": "pro", "amount": n*10 + i}, nil)
				client.CaptureError(context.Background(), fmt.Errorf("err-%d-%d", n, i), nil)
			}
		}(g)
	}
	wg.Wait()

	closeRes := client.Close(context.Background())
	if closeRes.TimedOut {
		t.Fatalf("close should not time out: %+v", closeRes)
	}
	if client.Diagnostics().State != "closed" || client.Diagnostics().QueuedEvents != 0 {
		t.Fatalf("expected clean closed state, got %+v", client.Diagnostics())
	}
}

func TestPropertyUTF8ClipInstantsAndRetryAfterBounds(t *testing.T) {
	samples := []string{
		"hello",
		"你好世界🌍🚀",
		strings.Repeat("中", 100),
		"a😀b😀c😀d",
		strings.Repeat("\xff", 128),
		"ok\xfe\xfftail",
	}
	for _, n := range propertyInts(142, 40, 1, 250) {
		samples = append(samples, strings.Repeat("a", n%21)+"中🌍"+string([]byte{byte(n)})+"tail")
	}
	for _, s := range samples {
		for maxLen := 0; maxLen <= 20; maxLen++ {
			clipped := clipUTF8(s, maxLen)
			if len(clipped) > maxLen {
				t.Fatalf("clipUTF8 exceeded maxLen %d: %d", maxLen, len(clipped))
			}
			if !utf8.ValidString(clipped) {
				t.Fatalf("clipUTF8 produced invalid UTF-8: %q", clipped)
			}
		}
	}

	badInstants := []string{
		"0000-01-01T00:00:00.000Z",
		"2026-02-30T00:00:00.000Z",
		"2026-12-08T10:00:00Z",
		"2026-12-08T10:00:00.123456Z",
		"2026-12-08T10:00:00.000+00:00",
	}
	for _, ts := range badInstants {
		if isValidInstant(ts) {
			t.Fatalf("expected invalid instant %q", ts)
		}
	}
	if !isValidInstant(formatInstant(time.Now())) {
		t.Fatal("formatInstant must always pass isValidInstant")
	}
	futureDate := time.Now().UTC().Add(3 * time.Second).Format(http.TimeFormat)
	if d := parseRetryAfter(futureDate, time.Now().UTC()); d <= 0 || d > 5*time.Second {
		t.Fatalf("expected positive HTTP-date Retry-After duration, got %v", d)
	}
	if d := parseRetryAfter("not-a-date", time.Now().UTC()); d != 0 {
		t.Fatalf("expected 0 for invalid Retry-After, got %v", d)
	}
	if d := parseRetryAfter("999999999999999", time.Now().UTC()); d != maxRetryDelay {
		t.Fatalf("expected huge Retry-After to clamp to maxRetryDelay %v, got %v", maxRetryDelay, d)
	}
	if d := clampRetryMs(maxSafeInteger); d != maxRetryDelay {
		t.Fatalf("expected maxSafeInteger ms to clamp to maxRetryDelay %v, got %v", maxRetryDelay, d)
	}
}

func TestClient409And413WithItemsAndStrictAckRejection(t *testing.T) {
	projectID := newUUIDv4()
	var stage atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := readTestRequestBody(r)
		var env wireEnvelope
		_ = json.Unmarshal(raw, &env)
		s := stage.Add(1)
		if s == 1 {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"request_id":"` + newUUIDv4() + `","project_id":"` + projectID + `","environment":"wrong","source":"server","service":"go-api","acknowledged":[]}`))
			return
		}
		if s == 2 && len(env.Events) == 2 {
			idx := 0
			badID := env.Events[0].ID
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_ = json.NewEncoder(w).Encode(wireErrorBody{
				RequestID: newUUIDv4(),
				Error: &wireErrorDetail{
					Code:      strPtr("payload_too_large"),
					Message:   strPtr("one item too big"),
					Retryable: boolPtr(false),
					Outcome:   "not_committed",
					Items:     []wireErrorItem{{Index: &idx, ID: &badID, Reason: strPtr("event_too_large")}},
				},
			})
			return
		}
		writeAckEnvelope(w, projectID, env)
	}))
	defer srv.Close()

	opts := baseClientOpts(srv.URL)
	opts.Limits.FlushInterval = time.Hour
	opts.Limits.RetryBase = 5 * time.Millisecond
	opts.Limits.RetryMax = 15 * time.Millisecond
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close(context.Background())

	client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil)
	id2 := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	res := client.Flush(context.Background())
	if res.TimedOut || len(res.AcknowledgedIDs) != 1 || res.AcknowledgedIDs[0] != id2 {
		t.Fatalf("expected invalid 200 retry + 413 item drop + survivor ack, got %+v", res)
	}
	if client.Diagnostics().Dropped["payload_too_large"] != 1 {
		t.Fatalf("expected payload_too_large drop count 1, got %+v", client.Diagnostics().Dropped)
	}

	conflictSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(wireErrorBody{
			RequestID: newUUIDv4(),
			Error: &wireErrorDetail{
				Code:      strPtr("event_conflict"),
				Message:   strPtr("conflict"),
				Retryable: boolPtr(false),
				Outcome:   "not_committed",
			},
		})
	}))
	defer conflictSrv.Close()
	c2, err := NewClient(baseClientOpts(conflictSrv.URL))
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close(context.Background())
	c2.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	c2.Flush(context.Background())
	if c2.Diagnostics().Dropped["invalid_response_items"] != 1 {
		t.Fatalf("expected invalid_response_items drop for 409 without items, got %+v", c2.Diagnostics().Dropped)
	}
}

func TestRegressionEventFilterReentrantDropsWithoutStackOverflow(t *testing.T) {
	for _, nested := range propertyInts(143, 4, 2, 12, 1) {
		t.Run(fmt.Sprint(nested), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))
			defer srv.Close()
			var client *Client
			var calls atomic.Int32
			opts := baseClientOpts(srv.URL)
			opts.EventFilter = func(ev CaptureEvent) bool {
				if calls.Add(1) < 4 {
					for range nested {
						if id := client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil); id != "" {
							t.Errorf("re-entrant Track must be rejected")
						}
					}
				}
				return true
			}
			var err error
			client, err = NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close(context.Background())
			client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			if calls.Load() != 1 {
				t.Fatalf("expected EventFilter to run once without re-entry, ran %d times", calls.Load())
			}
			if client.Diagnostics().Dropped["filter_failure"] != nested {
				t.Fatalf("expected %d filter_failure for re-entrant Track, got %+v", nested, client.Diagnostics().Dropped)
			}
		})
	}
}

func TestRegressionLowRateEventsCoalesceIntoSingleBatch(t *testing.T) {
	for _, count := range propertyInts(144, 4, 3, 18, 2) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			var requests atomic.Int32
			var mu sync.Mutex
			var batchSizes []int
			srv := httptest.NewServer(makeAckHandler(t, newUUIDv4(), func(env wireEnvelope, _ http.Header) {
				requests.Add(1)
				mu.Lock()
				batchSizes = append(batchSizes, len(env.Events))
				mu.Unlock()
			}))
			defer srv.Close()

			opts := baseClientOpts(srv.URL)
			opts.Limits.FlushInterval = 60 * time.Millisecond
			opts.Limits.BatchSize = 20
			client, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close(context.Background())

			client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			time.Sleep(20 * time.Millisecond)
			for i := 1; i < count; i++ {
				client.Track(context.Background(), "order.created", map[string]any{"tier": "free"}, nil)
			}
			time.Sleep(90 * time.Millisecond)

			mu.Lock()
			sizes := slices.Clone(batchSizes)
			mu.Unlock()
			if requests.Load() != 1 || !slices.Equal(sizes, []int{count}) {
				t.Fatalf("expected 1 coalesced batch of %d events, got requests=%d sizes=%v", count, requests.Load(), sizes)
			}
		})
	}
}

func TestPropertyProxyNonCollector401And404(t *testing.T) {
	for _, attempts := range propertyInts(145, 4, 2, 5, 5) {
		t.Run(fmt.Sprint(attempts), func(t *testing.T) {
			var authCalls atomic.Int32
			authSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				authCalls.Add(1)
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte("<html>401 Unauthorized</html>"))
			}))
			defer authSrv.Close()
			opts := baseClientOpts(authSrv.URL)
			opts.Limits.RetryBase = time.Millisecond
			opts.Limits.MaxAttempts = attempts
			cAuth, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			defer cAuth.Close(context.Background())
			cAuth.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			cAuth.Flush(context.Background())
			if authCalls.Load() != 1 || cAuth.Diagnostics().Dropped["authorization"] != 1 {
				t.Fatalf("expected 1 call and auth latch on HTML 401, got calls=%d dropped=%+v", authCalls.Load(), cAuth.Diagnostics().Dropped)
			}

			var nfCalls atomic.Int32
			nfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				nfCalls.Add(1)
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte("<html>404</html>"))
			}))
			defer nfSrv.Close()
			opts2 := baseClientOpts(nfSrv.URL)
			opts2.Limits.RetryBase = time.Millisecond
			opts2.Limits.MaxAttempts = attempts
			cNF, err := NewClient(opts2)
			if err != nil {
				t.Fatal(err)
			}
			defer cNF.Close(context.Background())
			cNF.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			cNF.Flush(context.Background())
			if nfCalls.Load() != 1 {
				t.Fatalf("expected 1 call on HTML 404, got %d", nfCalls.Load())
			}
		})
	}
}

func TestRegressionCloseReturnsIndependentSliceCopies(t *testing.T) {
	for _, count := range propertyInts(146, 4, 2, 15, 1) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			srv := httptest.NewServer(makeAckHandler(t, newUUIDv4(), nil))
			defer srv.Close()
			opts := baseClientOpts(srv.URL)
			opts.Limits.FlushInterval = time.Minute
			client, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			for range count {
				client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
			}
			first := client.Close(context.Background())
			if len(first.AcknowledgedIDs) != count {
				t.Fatalf("expected %d acknowledged IDs, got %+v", count, first)
			}
			orig := slices.Clone(first.AcknowledgedIDs)
			for i := range first.AcknowledgedIDs {
				first.AcknowledgedIDs[i] = "mutated"
			}
			second := client.Close(context.Background())
			if !slices.Equal(second.AcknowledgedIDs, orig) {
				t.Fatalf("Close returned aliased slice: expected %v, got %+v", orig, second.AcknowledgedIDs)
			}
		})
	}
}

func TestClientIngestGzipCompressionAndDisableGzip(t *testing.T) {
	projectID := newUUIDv4()
	var mu sync.Mutex
	var encodings []string
	var wireLens []int
	var decodedLens []int
	var profileEncodings []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wireRaw, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		enc := r.Header.Get("Content-Encoding")
		raw := wireRaw
		if enc == "gzip" {
			gz, gzErr := gzip.NewReader(strings.NewReader(string(wireRaw)))
			if gzErr != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			raw, err = io.ReadAll(gz)
			_ = gz.Close()
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		if r.URL.Path == "/v1/profiles/server" {
			var mut wireProfileMutation
			if err := json.Unmarshal(raw, &mut); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			profileEncodings = append(profileEncodings, enc)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"request_id":"` + newUUIDv4() + `"}`))
			return
		}
		var env wireEnvelope
		if err := json.Unmarshal(raw, &env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		encodings = append(encodings, enc)
		wireLens = append(wireLens, len(wireRaw))
		decodedLens = append(decodedLens, len(raw))
		mu.Unlock()
		writeAckEnvelope(w, projectID, env)
	}))
	defer srv.Close()

	opts := baseClientOpts(srv.URL)
	opts.Mode = PolicyStandard
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close(context.Background())

	client.Track(context.Background(), "order.created", map[string]any{"tier": "pro"}, nil)
	if res := client.Flush(context.Background()); len(res.AcknowledgedIDs) != 1 {
		t.Fatalf("expected 1 acked small event, got %+v", res)
	}

	for i := 0; i < 6; i++ {
		client.Track(context.Background(), "order.created", map[string]any{"tier": "pro", "note": strings.Repeat("a", 64)}, nil)
	}
	if res := client.Flush(context.Background()); len(res.AcknowledgedIDs) != 6 {
		t.Fatalf("expected 6 acked large batch events, got %+v", res)
	}

	if err := client.ProfileSet(context.Background(), "user-gzip-1", map[string]any{
		"bio1": strings.Repeat("telemetry ", 18),
		"bio2": strings.Repeat("telemetry ", 18),
		"bio3": strings.Repeat("telemetry ", 18),
		"bio4": strings.Repeat("telemetry ", 18),
		"plan": "pro",
	}); err != nil {
		t.Fatalf("ProfileSet gzip failed: %v", err)
	}

	plainOpts := baseClientOpts(srv.URL)
	plainOpts.Mode = PolicyStandard
	plainOpts.DisableGzip = true
	plainClient, err := NewClient(plainOpts)
	if err != nil {
		t.Fatal(err)
	}
	defer plainClient.Close(context.Background())

	for i := 0; i < 6; i++ {
		plainClient.Track(context.Background(), "order.created", map[string]any{"tier": "pro", "note": strings.Repeat("c", 64)}, nil)
	}
	if res := plainClient.Flush(context.Background()); len(res.AcknowledgedIDs) != 6 {
		t.Fatalf("expected 6 acked plain events, got %+v", res)
	}
	if err := plainClient.ProfileSet(context.Background(), "user-plain-1", map[string]any{
		"bio1": strings.Repeat("telemetry ", 18),
		"bio2": strings.Repeat("telemetry ", 18),
		"bio3": strings.Repeat("telemetry ", 18),
		"bio4": strings.Repeat("telemetry ", 18),
	}); err != nil {
		t.Fatalf("ProfileSet plain failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(encodings) != 3 {
		t.Fatalf("expected 3 ingest batches, got %d (%v)", len(encodings), encodings)
	}
	if encodings[0] != "" {
		t.Fatalf("expected small batch (<512B) to stay uncompressed, got %q (decoded=%d)", encodings[0], decodedLens[0])
	}
	if encodings[1] != "gzip" || wireLens[1] >= decodedLens[1] {
		t.Fatalf("expected large batch to be gzipped smaller than raw, enc=%q wire=%d raw=%d", encodings[1], wireLens[1], decodedLens[1])
	}
	if encodings[2] != "" {
		t.Fatalf("expected DisableGzip batch to stay uncompressed, got %q", encodings[2])
	}
	if len(profileEncodings) != 2 || profileEncodings[0] != "gzip" || profileEncodings[1] != "" {
		t.Fatalf("expected profile encodings [gzip, \"\"], got %v", profileEncodings)
	}
}
