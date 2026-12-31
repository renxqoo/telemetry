package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func propertyInts(seed uint64, runs, low, high int, edges ...int) []int {
	rng := rand.New(rand.NewPCG(seed, seed+1))
	for range runs {
		n := low + rng.IntN(high-low+1)
		if !slices.Contains(edges, n) {
			edges = append(edges, n)
		}
	}
	return edges
}

func TestPropertyQueuedReplaysDoNotInvalidateBatch(t *testing.T) {
	for _, copies := range propertyInts(120, 3, 2, 10, 2, 3, 7) {
		for _, batchSize := range propertyInts(121, 2, 2, 20, 2, 5) {
			t.Run(fmt.Sprintf("copies=%d/batch=%d", copies, batchSize), func(t *testing.T) {
				var invalid, matches atomic.Int32
				id := DeterministicEventID(t.Name())
				server := httptest.NewServer(makeAckHandler(t, newUUIDv4(), func(env wireEnvelope, _ http.Header) {
					seen := make(map[string]bool)
					for _, item := range env.Events {
						if seen[item.ID] {
							invalid.Add(1)
						}
						seen[item.ID] = true
						if item.ID == id {
							matches.Add(1)
						}
					}
				}))
				t.Cleanup(server.Close)
				options := baseClientOpts(server.URL)
				options.Limits.FlushInterval = time.Minute
				options.Limits.BatchSize = batchSize
				client, err := NewClient(options)
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				t.Cleanup(func() { client.Close(context.Background()) })
				capture := &CaptureContext{EventID: id, OccurredAt: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)}
				for range copies {
					if got := client.Track(ctx, "order.created", nil, capture); got != id {
						t.Fatalf("Track returned %q, want %q", got, id)
					}
				}
				other := client.Track(ctx, "order.created", nil, nil)
				result := client.Flush(ctx)
				if invalid.Load() != 0 || matches.Load() != int32(copies) || result.TimedOut ||
					!slices.Contains(result.AcknowledgedIDs, id) || !slices.Contains(result.AcknowledgedIDs, other) {
					t.Fatalf("invalid IDs on wire %d, copies %d, flush %+v", invalid.Load(), matches.Load(), result)
				}
			})
		}
	}
}

func TestPropertyProfileMutationDoesNotReplayUnknownOutcome(t *testing.T) {
	for _, delta := range propertyInts(122, 3, 2, 5000, 1) {
		t.Run(fmt.Sprint(delta), func(t *testing.T) {
			for _, outcome := range []string{"disconnect", "proxy", "unknown", "not_committed"} {
				t.Run(outcome, func(t *testing.T) {
					var firstCalls, nextCalls atomic.Int32
					first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						firstCalls.Add(1)
						if outcome == "disconnect" {
							panic(http.ErrAbortHandler)
						}
						if outcome == "proxy" {
							w.WriteHeader(http.StatusBadGateway)
							return
						}
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusServiceUnavailable)
						_, _ = fmt.Fprintf(w, `{"request_id":"00000000-0000-4000-8000-000000000001","error":{"code":"storage_unavailable","message":"Unavailable","retryable":true,"outcome":%q}}`, outcome)
					}))
					defer first.Close()
					next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						nextCalls.Add(1)
						w.WriteHeader(http.StatusOK)
					}))
					defer next.Close()
					options := baseClientOpts(first.URL)
					options.Endpoints = append(options.Endpoints, next.URL)
					client, err := NewClient(options)
					if err != nil {
						t.Fatal(err)
					}
					defer client.Close(context.Background())
					err = client.ProfileIncrement(context.Background(), "person", map[string]float64{"visits": float64(delta)})
					wantNext := int32(0)
					if outcome == "not_committed" {
						wantNext = 1
					}
					if firstCalls.Load() != 1 || nextCalls.Load() != wantNext || (err == nil) != (wantNext == 1) {
						t.Fatalf("first calls %d, next calls %d, error %v", firstCalls.Load(), nextCalls.Load(), err)
					}
				})
			}
		})
	}
}

func TestPropertyClosingCancelsProfileRequests(t *testing.T) {
	for _, delta := range propertyInts(123, 2, 2, 5000, 1) {
		t.Run(fmt.Sprint(delta), func(t *testing.T) {
			started := make(chan struct{}, 1)
			canceled := make(chan struct{}, 1)
			var nextCalls atomic.Int32
			first := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				_, _ = readTestRequestBody(r)
				started <- struct{}{}
				<-r.Context().Done()
				canceled <- struct{}{}
			}))
			defer first.Close()
			next := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				nextCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			defer next.Close()
			options := baseClientOpts(first.URL)
			options.Endpoints = append(options.Endpoints, next.URL)
			client, err := NewClient(options)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			defer first.CloseClientConnections()
			result := make(chan error, 1)
			go func() {
				result <- client.ProfileIncrement(context.Background(), "person", map[string]float64{"visits": float64(delta)})
			}()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("profile request did not start")
			}
			client.Close(ctx)
			select {
			case <-canceled:
			case <-ctx.Done():
				t.Fatal("closing did not cancel the active request")
			}
			select {
			case err := <-result:
				if !errors.Is(err, context.Canceled) || nextCalls.Load() != 0 {
					t.Fatalf("profile error %v, follow-up calls %d", err, nextCalls.Load())
				}
			case <-ctx.Done():
				t.Fatal("canceled profile call did not exit")
			}
		})
	}
}

func TestPropertyConcurrentCaptureOfSameErrorHasOneIdentity(t *testing.T) {
	for _, count := range propertyInts(124, 6, 2, 31, 2, 3, 8, 17) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			var sent atomic.Int32
			server := httptest.NewServer(makeAckHandler(t, newUUIDv4(), func(env wireEnvelope, _ http.Header) {
				sent.Add(int32(len(env.Events)))
			}))
			t.Cleanup(server.Close)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			ready := make(chan struct{}, count)
			release := make(chan struct{})
			options := baseClientOpts(server.URL)
			options.EventFilter = func(CaptureEvent) bool {
				ready <- struct{}{}
				select {
				case <-release:
					return true
				case <-ctx.Done():
					return false
				}
			}
			client, err := NewClient(options)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { client.Close(context.Background()) })
			var workers sync.WaitGroup
			ids := make([]string, count)
			shared := errors.New("shared error")
			for index := range ids {
				workers.Add(1)
				go func() {
					defer workers.Done()
					ids[index] = client.CaptureError(ctx, shared, nil)
				}()
			}
			for range count {
				select {
				case <-ready:
				case <-ctx.Done():
					t.Fatal("captures did not reach the filter concurrently")
				}
			}
			close(release)
			workers.Wait()
			for _, id := range ids {
				if id == "" || id != ids[0] {
					t.Fatalf("equivalent captures produced different IDs: %v", ids)
				}
			}
			if result := client.Flush(ctx); result.TimedOut || sent.Load() != 1 {
				t.Fatalf("expected one event on the wire, got %d and %+v", sent.Load(), result)
			}
		})
	}
}

type failingErrorMetadata struct{}

func (*failingErrorMetadata) Error() string     { panic("unused error description") }
func (*failingErrorMetadata) ErrorType() string { panic("unavailable metadata") }

func TestPropertyMissingOrPanickingErrorMetadataDoesNotPanic(t *testing.T) {
	server := httptest.NewServer(makeAckHandler(t, newUUIDv4(), nil))
	t.Cleanup(server.Close)
	client, err := NewClient(baseClientOpts(server.URL))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.Close(context.Background()) })
	var missingSafe *SafeError
	var missingCustom *failingErrorMetadata
	for _, missing := range []error{nil, missingSafe, missingCustom} {
		if id := client.CaptureError(context.Background(), missing, nil); id != "" {
			t.Errorf("missing error was assigned identity %q", id)
		}
	}
	for _, depth := range propertyInts(125, 5, 2, 20, 0, 1) {
		var err error = &failingErrorMetadata{}
		for range depth {
			err = fmt.Errorf("wrapped: %w", err)
		}
		if id := client.CaptureError(context.Background(), err, nil); id == "" {
			t.Errorf("error without usable metadata was dropped")
		}
	}
}

func startPropertyTracer(t *testing.T, inspect func([]byte)) *Tracer {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("invalid OTLP body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if inspect != nil {
			inspect(body)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(server.Close)
	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{server.URL},
		WriteToken:  baseClientOpts(server.URL).WriteToken,
		Environment: "test",
		Service:     "go-api",
		SampleRate:  1,
		DisableGzip: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tracer.Close(context.Background()) })
	return tracer
}

func TestPropertyClosedTracerHandlesCannotRetainUpdates(t *testing.T) {
	for _, count := range propertyInts(126, 5, 2, 23, 1, 3, 12) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			tracer := startPropertyTracer(t, nil)
			spans := make([]*Span, count)
			for index := range spans {
				_, spans[index] = tracer.StartSpan(context.Background(), StartSpanOptions{Name: "work"})
			}
			tracer.Close(context.Background())
			before := tracer.Diagnostics()
			for _, span := range spans {
				span.SetAttribute(StringAttr("result", "value"))
				span.AddEvent("finished")
				span.SetStatus(StatusError, "unexpected")
			}
			if after := tracer.Diagnostics(); after.RecordingBytes != before.RecordingBytes || after.ActiveSpans != count {
				t.Errorf("closed handles changed their budget: before=%+v after=%+v", before, after)
			}
			for _, span := range spans {
				span.End()
				span.End()
			}
			if after := tracer.Diagnostics(); after.RecordingBytes != 0 || after.ActiveSpans != 0 {
				t.Errorf("ending closed spans did not release the remaining budget: %+v", after)
			}
		})
	}
}

func TestPropertyRejectedAttributesDoNotAllocateProportionalToInputSize(t *testing.T) {
	bodies := make(chan string, 1)
	tracer := startPropertyTracer(t, func(body []byte) { bodies <- string(body) })
	_, span := tracer.StartSpan(context.Background(), StartSpanOptions{Name: "bounded"})
	sizes := propertyInts(127, 2, 1<<14, 1<<16, 1<<15, 1<<16)
	for _, size := range sizes {
		binary := make([]byte, size*256)
		elements := make([]AttributeValue, size)
		for _, attribute := range []func() Attribute{
			func() Attribute { return BytesAttr("binary", binary) },
			func() Attribute { return ArrayAttr("array", elements...) },
		} {
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			span.SetAttribute(attribute())
			runtime.ReadMemStats(&after)
			if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 1<<20 {
				t.Errorf("rejecting an oversized attribute allocated %d bytes", allocated)
			}
		}
	}
	span.End()
	if flushed := tracer.Flush(context.Background()); flushed.ConfirmedSpans != 1 {
		t.Fatalf("expected one exported span: %+v", flushed)
	}
	if body := <-bodies; !strings.Contains(body, fmt.Sprintf(`"droppedAttributesCount":%d`, 2*len(sizes))) {
		t.Errorf("oversized attributes were not all rejected: %s", body)
	}
}

func TestPropertyReturnedErrorsAndSpecialDoublesReachOTLPWithoutErrorText(t *testing.T) {
	for _, extra := range propertyInts(128, 3, 1, 255, 0) {
		t.Run(fmt.Sprint(extra), func(t *testing.T) {
			for kind, value := range map[string]float64{"NaN": math.NaN(), "Infinity": math.Inf(1), "-Infinity": math.Inf(-1)} {
				t.Run(kind, func(t *testing.T) {
					bodies := make(chan string, 1)
					tracer := startPropertyTracer(t, func(body []byte) { bodies <- string(body) })
					expected := errors.New("callback error text" + strings.Repeat("x", extra))
					err := tracer.WithSpan(context.Background(), StartSpanOptions{Name: "work"}, func(_ context.Context, span *Span) error {
						span.SetAttribute(Float64Attr("counter", value))
						return expected
					})
					if err != expected {
						t.Fatalf("callback error identity changed: %v", err)
					}
					if flushed := tracer.Flush(context.Background()); flushed.ConfirmedSpans != 1 {
						t.Fatalf("expected one exported span: %+v", flushed)
					}
					body := <-bodies
					if !strings.Contains(body, `"status":{"code":2`) ||
						!strings.Contains(body, fmt.Sprintf(`"doubleValue":%q`, kind)) ||
						strings.Contains(body, expected.Error()) {
						t.Errorf("invalid OTLP status, special value or privacy: %s", body)
					}
				})
			}
		})
	}
}

func TestPropertyFlushingHTTPResponsePreservesItsCommittedStatus(t *testing.T) {
	for _, lateStatus := range propertyInts(129, 6, 201, 599, http.StatusCreated, http.StatusNotFound, http.StatusServiceUnavailable, 0) {
		t.Run(fmt.Sprint(lateStatus), func(t *testing.T) {
			bodies := make(chan string, 1)
			tracer := startPropertyTracer(t, func(body []byte) { bodies <- string(body) })
			handler := HTTPMiddleware(MiddlewareOptions{Tracer: tracer})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if err := http.NewResponseController(w).Flush(); err != nil {
					t.Fatal(err)
				}
				if lateStatus == 0 {
					panic("handler failed after committing the response")
				}
				w.WriteHeader(lateStatus)
			}))
			response := httptest.NewRecorder()
			var aborted any
			func() {
				defer func() { aborted = recover() }()
				handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/", nil))
			}()
			if (lateStatus == 0 && aborted != http.ErrAbortHandler) || (lateStatus != 0 && aborted != nil) {
				t.Errorf("unexpected abort for late status %d: %v", lateStatus, aborted)
			}
			if response.Code != http.StatusOK || response.Body.Len() != 0 {
				t.Errorf("handler changed the response committed by Flush: status=%d body=%q", response.Code, response.Body.String())
			}
			if flushed := tracer.Flush(context.Background()); flushed.ConfirmedSpans != 1 {
				t.Fatalf("expected one exported span: %+v", flushed)
			}
			if body := <-bodies; !strings.Contains(body, `"key":"http.response.status_code","value":{"intValue":"200"}`) {
				t.Errorf("export did not reflect committed HTTP 200: %s", body)
			}
		})
	}
}

func TestPropertyGoProxyNonJSON400DropsImmediately(t *testing.T) {
	for _, padding := range propertyInts(130, 3, 1, 3000, 0) {
		t.Run(fmt.Sprint(padding), func(t *testing.T) {
			for _, body := range []string{"<html>400 Bad Request</html>", "plain bad request", `{"unexpected":true}`} {
				t.Run(body, func(t *testing.T) {
					var calls atomic.Int32
					srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						calls.Add(1)
						w.WriteHeader(http.StatusBadRequest)
						_, _ = w.Write([]byte(body + strings.Repeat(" ", padding)))
					}))
					defer srv.Close()
					client, err := NewClient(ClientOptions{
						Endpoints:   []string{srv.URL, srv.URL},
						WriteToken:  "writer.01234567890123456789012345678901",
						Environment: "production",
						Service:     "api",
						Release:     "1.0.0",
						BuildID:     "b1",
						Events:      map[string]PropertyDefinitions{"evt": {}},
						Limits:      Limits{MaxAttempts: 4, RetryBase: time.Millisecond, RetryMax: 2 * time.Millisecond},
					})
					if err != nil {
						t.Fatal(err)
					}
					defer client.Close(context.Background())
					client.Track(context.Background(), "evt", nil, nil)
					res := client.Flush(context.Background())
					if calls.Load() != 1 || res.DroppedCount != 1 {
						t.Fatalf("expected single terminal 400 drop, got calls=%d dropped=%d", calls.Load(), res.DroppedCount)
					}
				})
			}
		})
	}
}

func TestPropertyGoRunFilterDeepRecursionAndCrossClientIsolation(t *testing.T) {
	for _, depth := range propertyInts(131, 4, 2, 120, 45) {
		t.Run(fmt.Sprint(depth), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
				acks := make([]wireAckItem, len(env.Events))
				for i, ev := range env.Events {
					acks[i] = wireAckItem{
						ID:          ev.ID,
						Status:      "stored",
						ReceivedAt:  "2026-11-01T00:00:00.000Z",
						RetainUntil: "2026-12-01T00:00:00.000Z",
					}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(wireIngestResponse{
					RequestID:    "00000000-0000-4000-8000-000000000001",
					ProjectID:    "11111111-1111-4111-8111-111111111111",
					Environment:  env.Environment,
					Source:       "server",
					Service:      env.Service,
					Acknowledged: acks,
				})
			}))
			defer srv.Close()

			var selfClient *Client
			var deepRecurse func(depth int) string
			deepRecurse = func(depth int) string {
				if depth == 0 {
					return selfClient.Track(context.Background(), "evt", nil, nil)
				}
				return deepRecurse(depth - 1)
			}
			var err error
			selfClient, err = NewClient(ClientOptions{
				Endpoints:   []string{srv.URL},
				WriteToken:  "writer.01234567890123456789012345678901",
				Environment: "production",
				Service:     "api",
				Release:     "1.0.0",
				BuildID:     "b1",
				Events:      map[string]PropertyDefinitions{"evt": {}},
				EventFilter: func(CaptureEvent) bool {
					return deepRecurse(depth) == ""
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer selfClient.Close(context.Background())
			if id := selfClient.Track(context.Background(), "evt", nil, nil); id == "" {
				t.Fatal("expected outer event to succeed while deep recursion dropped")
			}
			if got := selfClient.Diagnostics().Dropped["filter_failure"]; got != 1 {
				t.Fatalf("expected 1 filter_failure from 45-frame deep recursion, got %d", got)
			}

			enteredB := make(chan struct{})
			releaseB := make(chan struct{})
			var clientB *Client
			clientB, err = NewClient(ClientOptions{
				Endpoints:   []string{srv.URL},
				WriteToken:  "writer.01234567890123456789012345678901",
				Environment: "production",
				Service:     "api",
				Release:     "1.0.0",
				BuildID:     "b1",
				Events:      map[string]PropertyDefinitions{"evt": {}, "hold": {}},
				EventFilter: func(e CaptureEvent) bool {
					if e.Name == "hold" {
						close(enteredB)
						<-releaseB
					}
					return true
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer clientB.Close(context.Background())

			var crossID string
			clientA, err := NewClient(ClientOptions{
				Endpoints:   []string{srv.URL},
				WriteToken:  "writer.01234567890123456789012345678901",
				Environment: "production",
				Service:     "api",
				Release:     "1.0.0",
				BuildID:     "b1",
				Events:      map[string]PropertyDefinitions{"evt": {}},
				EventFilter: func(CaptureEvent) bool {
					crossID = clientB.Track(context.Background(), "evt", nil, nil)
					return true
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer clientA.Close(context.Background())

			doneHold := make(chan struct{})
			go func() {
				defer close(doneHold)
				clientB.Track(context.Background(), "hold", nil, nil)
			}()
			<-enteredB
			clientA.Track(context.Background(), "evt", nil, nil)
			close(releaseB)
			<-doneHold
			if crossID == "" {
				t.Fatal("cross-client Track from another client's EventFilter falsely triggered re-entrancy guard")
			}
		})
	}
}

type unwrapOnlyHijackWriter struct {
	inner http.ResponseWriter
}

func (u *unwrapOnlyHijackWriter) Header() http.Header         { return u.inner.Header() }
func (u *unwrapOnlyHijackWriter) Write(b []byte) (int, error) { return u.inner.Write(b) }
func (u *unwrapOnlyHijackWriter) WriteHeader(code int)        { u.inner.WriteHeader(code) }
func (u *unwrapOnlyHijackWriter) Unwrap() http.ResponseWriter { return u.inner }

func TestPropertyGoMiddlewareUnwrapHijackNullMethodInjectAndParity(t *testing.T) {
	headers := http.Header{
		"traceparent": []string{"00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01"},
		"TRACEPARENT": []string{"00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01"},
		"tracestate":  []string{"vendor=old"},
	}
	for _, mask := range propertyInts(132, 10, 1, 2046, 0) {
		key := []byte("traceparent")
		for i := range key {
			if mask&(1<<i) != 0 {
				key[i] -= 32
			}
		}
		headers[string(key)] = []string{"00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01"}
	}
	ctx := SpanContext{
		TraceID:    "11111111111111111111111111111111",
		SpanID:     "2222222222222222",
		TraceFlags: 1,
		TraceState: "",
	}
	if !InjectTraceContext(ctx, headers, nil) {
		t.Fatal("InjectTraceContext failed")
	}
	extracted, ok := ExtractTraceContext(headers, nil)
	if !ok || extracted.TraceID != ctx.TraceID || extracted.SpanID != ctx.SpanID || extracted.TraceState != "" {
		t.Fatalf("non-canonical keys collided after InjectTraceContext: ok=%v got=%+v", ok, extracted)
	}

	fw := &fakeHijackWriter{ResponseWriter: httptest.NewRecorder()}
	wrappedOuter := &unwrapOnlyHijackWriter{inner: fw}
	var panicked any
	func() {
		defer func() { panicked = recover() }()
		HTTPMiddleware(MiddlewareOptions{})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if _, _, err := http.NewResponseController(w).Hijack(); err != nil {
				t.Fatalf("ResponseController.Hijack failed: %v", err)
			}
			panic("post hijack")
		})).ServeHTTP(wrappedOuter, httptest.NewRequest(http.MethodGet, "/ws", nil))
	}()
	if !fw.hijacked || panicked != http.ErrAbortHandler {
		t.Fatalf("expected hijacked ResponseController panic to abort, hijacked=%v panicked=%v", fw.hijacked, panicked)
	}

	bodies := make(chan string, 1)
	tracer := startPropertyTracer(t, func(body []byte) { bodies <- string(body) })
	req := httptest.NewRequest(http.MethodGet, "/orders", nil)
	req.Method = "GET\x00BAD"
	HTTPMiddleware(MiddlewareOptions{
		Tracer:        tracer,
		RouteResolver: func(*http.Request) string { return "/orders/:id" },
	})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})).ServeHTTP(httptest.NewRecorder(), req)
	if res := tracer.Flush(context.Background()); res.ConfirmedSpans != 1 {
		t.Fatalf("expected 1 confirmed span: %+v", res)
	}
	if body := <-bodies; !strings.Contains(body, `"key":"http.route","value":{"stringValue":"/orders/:id"}`) {
		t.Fatalf("NUL in Method dropped http.route attribute: %s", body)
	}

	if _, err := validateEndpointURL("https://example.com:/", true); err == nil {
		t.Fatal("expected empty colon port to be rejected")
	}
	if isValidProjectID("dfcaa731-ac19-0fc1-9df2-12a0ffeb76f9") || isValidProjectID("dfcaa731-ac19-4fc1-0df2-12a0ffeb76f9") {
		t.Fatal("expected invalid RFC 9562 version/variant project UUIDs to be rejected")
	}
	if !isValidProjectID("00000000-0000-0000-0000-000000000000") || !isValidProjectID("dfcaa731-ac19-7fc1-9df2-12a0ffeb76f9") {
		t.Fatal("expected valid nil and v7 project UUIDs to pass")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	authTracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{srv.URL},
		WriteToken:  "writer.01234567890123456789012345678901",
		Environment: "production",
		Service:     "api",
		SampleRate:  1,
		Limits:      TracerLimits{FlushInterval: 5 * time.Millisecond},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer authTracer.Close(context.Background())
	_, s1 := authTracer.StartSpan(context.Background(), StartSpanOptions{Name: "s1"})
	s1.End()
	authTracer.Flush(context.Background())
	_, s2 := authTracer.StartSpan(context.Background(), StartSpanOptions{Name: "s2"})
	diag := authTracer.Diagnostics()
	if diag.ActiveSpans != 0 || diag.RecordingBytes != 0 {
		t.Fatalf("expected zero recording after 401 auth latch, got %+v", diag)
	}
	s2.End()

	client, err := NewClient(ClientOptions{
		Endpoints:   []string{srv.URL},
		WriteToken:  "writer.01234567890123456789012345678901",
		Environment: "production",
		Service:     "api",
		Release:     "1.0.0",
		BuildID:     "b1",
		Events:      map[string]PropertyDefinitions{},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close(context.Background())
	if id := client.CaptureErrorWithMechanism(context.Background(), errors.New("boom"), nil, nil, MechanismManual, true); id == "" {
		t.Fatal("expected CaptureErrorWithMechanism to accept error")
	}
}

func TestPropertyUnifiedTelemetryNormalizesIngestEndpointForTracing(t *testing.T) {
	for _, count := range propertyInts(133, 3, 2, 8, 1) {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			var eventPath, tracePath atomic.Value
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/ingest/server":
					eventPath.Store(r.URL.Path)
					makeAckHandler(t, newUUIDv4(), nil).ServeHTTP(w, r)
				case "/v1/traces":
					tracePath.Store(r.URL.Path)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte("{}"))
				default:
					t.Errorf("unexpected request path: %s", r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()

			for _, ep := range []string{srv.URL, srv.URL + "/v1/ingest/server"} {
				rate := 1.0
				tel, err := New(Options{
					Endpoint:        ep,
					WriteToken:      "writer.01234567890123456789012345678901",
					Environment:     "production",
					Service:         "api",
					Release:         "1.0.0",
					BuildID:         "b1",
					TraceSampleRate: &rate,
				})
				if err != nil {
					t.Fatalf("New(%s) failed: %v", ep, err)
				}
				for range count {
					tel.Track(context.Background(), "order_created", map[string]any{"ok": true}, nil)
					_, sp := tel.StartSpan(context.Background(), StartSpanOptions{Name: "op"})
					sp.End()
				}
				res := tel.Flush(context.Background())
				if len(res.Events.AcknowledgedIDs) != count || res.Traces == nil || res.Traces.ConfirmedSpans != count {
					t.Fatalf("unexpected flush result for %s: %+v", ep, res)
				}
				tel.Close(context.Background())
			}
			if eventPath.Load() != "/v1/ingest/server" || tracePath.Load() != "/v1/traces" {
				t.Fatalf("unexpected endpoints hit: event=%v trace=%v", eventPath.Load(), tracePath.Load())
			}
		})
	}
}

func TestPropertyContextValidationAndNoFalseTruncation(t *testing.T) {
	badCases := []CaptureContext{
		{Platform: "123bad"},
		{Platform: "bad platform"},
		{ReferrerHost: "https://example.com"},
		{ReferrerHost: "bad host!"},
		{Locale: "not_a_locale"},
		{Viewport: "0x800"},
		{Viewport: "1440X900"},
		{Region: "   "},
		{City: "\t\n"},
	}
	for _, n := range propertyInts(134, 8, 1, 9999) {
		badCases = append(badCases, CaptureContext{Viewport: fmt.Sprintf("0x%d", n)}, CaptureContext{Platform: fmt.Sprintf("%dbad", n)})
	}
	for _, tc := range badCases {
		if _, _, err := buildEventContext(context.Background(), &tc); err == nil {
			t.Fatalf("expected invalid context %+v to fail", tc)
		}
	}
	ctx, truncated, err := buildEventContext(context.Background(), &CaptureContext{
		Platform:     "IOS",
		ReferrerHost: "Sub.Example.ORG",
		Locale:       "en-US",
		Viewport:     "1920x1080",
		Country:      "us",
		Region:       "CA",
		City:         "SF",
	})
	if err != nil || truncated {
		t.Fatalf("valid normalized context must not fail or report truncated: ctx=%+v truncated=%v err=%v", ctx, truncated, err)
	}
	if ctx.Platform != "ios" || ctx.ReferrerHost != "sub.example.org" || ctx.Country != "US" {
		t.Fatalf("unexpected normalized fields: %+v", ctx)
	}
	_, overTruncated, err := buildEventContext(context.Background(), &CaptureContext{
		OS: strings.Repeat("a", 80),
	})
	if err != nil || !overTruncated {
		t.Fatalf("oversized OS should report truncated=true: truncated=%v err=%v", overTruncated, err)
	}
}

func TestPropertySuperPropertiesReentrancyAndPanicNoDeadlock(t *testing.T) {
	for _, repeats := range propertyInts(135, 3, 2, 10, 1) {
		t.Run(fmt.Sprint(repeats), func(t *testing.T) {
			srv := httptest.NewServer(makeAckHandler(t, newUUIDv4(), nil))
			defer srv.Close()
			opts := baseClientOpts(srv.URL)
			opts.Mode = PolicyStandard
			client, err := NewClient(opts)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close(context.Background())

			client.RegisterProperties(map[string]any{
				"reentrant": func() any {
					for range repeats {
						client.RegisterProperties(map[string]any{"nested": "ok"})
					}
					return "safe"
				},
				"boom": func() any {
					panic("callback exploded")
				},
			})
			done := make(chan string, 1)
			go func() {
				done <- client.Track(context.Background(), "ev", map[string]any{"x": 1}, nil)
			}()
			select {
			case id := <-done:
				if id == "" {
					t.Fatal("expected event to be tracked despite panicking/reentrant super-property")
				}
			case <-time.After(2 * time.Second):
				t.Fatal("deadlock in mergeSuperProperties")
			}
		})
	}
}

func TestPropertyConcurrentProfileMutationsAndCloseRaceFree(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/profiles/") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		makeAckHandler(t, newUUIDv4(), nil).ServeHTTP(w, r)
	}))
	defer srv.Close()

	counts := slices.Repeat([]int{6}, 6)
	for run, count := range append(counts, propertyInts(136, 6, 2, 20)...) {
		opts := baseClientOpts(srv.URL)
		opts.Mode = PolicyStandard
		client, err := NewClient(opts)
		if err != nil {
			t.Fatal(err)
		}
		if err := client.ProfileIncrement(context.Background(), "u1", map[string]float64{"big": float64(int64(1)<<53 + 2)}); err == nil {
			t.Fatal("expected unsafe integer in ProfileIncrement to fail")
		}
		var wg sync.WaitGroup
		for g := range count {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				uid := fmt.Sprintf("u_%d_%d", run, idx)
				_ = client.ProfileSet(context.Background(), uid, map[string]any{"tier": "pro"})
				_ = client.ProfileIncrement(context.Background(), uid, map[string]float64{"runs": 1})
				_ = client.ProfileUnset(context.Background(), uid, []string{"old"})
			}(g)
		}
		client.Close(context.Background())
		wg.Wait()
	}
}

func TestPropertyRedactTextNonHTTPCredentialURIs(t *testing.T) {
	for _, extra := range propertyInts(137, 6, 1, 150, 0) {
		t.Run(fmt.Sprint(extra), func(t *testing.T) {
			schemes := []string{"postgres", "postgresql", "mysql", "redis", "rediss", "mongodb", "mongodb+srv", "amqp", "amqps", "kafka", "ftp", "sftp", "ldap", "ldaps", "nats", "smtp", "clickhouse", "mssql", "ws", "wss"}
			for i, scheme := range schemes {
				secretPass := fmt.Sprintf("Sup3rS3cretPass_%02d", i) + strings.Repeat("z", extra)
				secretToken := fmt.Sprintf("Tok3nVal_%02d", i)
				uri := fmt.Sprintf("%s://dbuser:%s@db-%d.internal:5432/prod?token=%s#hash_%s", scheme, secretPass, i, secretToken, secretToken)
				out, redacted, _ := RedactText("connect error "+uri+" end", 512)
				if !redacted {
					t.Fatalf("expected %s URI to be redacted: %s", scheme, out)
				}
				if strings.Contains(out, secretPass) || strings.Contains(out, secretToken) || strings.Contains(out, "dbuser") {
					t.Fatalf("secret leaked in redacted %s URI: %s", scheme, out)
				}
				wantPrefix := fmt.Sprintf("%s://[REDACTED]@db-%d.internal:5432/prod", scheme, i)
				if !strings.Contains(out, wantPrefix) {
					t.Fatalf("expected %q in %q", wantPrefix, out)
				}
			}
		})
	}
}

func TestPropertyNonJSONErrorsNeverAcknowledgeRejectedEvents(t *testing.T) {
	for _, extra := range propertyInts(138, 4, 1, 2000, 0) {
		t.Run(fmt.Sprint(extra), func(t *testing.T) {
			for _, status := range []int{http.StatusUnauthorized, http.StatusNotFound, http.StatusRequestEntityTooLarge} {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "text/plain")
					w.WriteHeader(status)
					_, _ = w.Write([]byte("plain text error gateway" + strings.Repeat("x", extra)))
				}))
				defer srv.Close()
				opts := baseClientOpts(srv.URL)
				opts.Mode = PolicyStandard
				opts.Limits.MaxAttempts = 1
				client, err := NewClient(opts)
				if err != nil {
					t.Fatal(err)
				}
				defer client.Close(context.Background())
				if id := client.Track(context.Background(), "ev", map[string]any{"k": "v"}, nil); id == "" {
					t.Fatal("event was not queued")
				}
				res := client.Flush(context.Background())
				if len(res.AcknowledgedIDs) != 0 || res.DroppedCount != 1 {
					t.Fatalf("status %d must not acknowledge events: %+v", status, res)
				}
			}
		})
	}
}
