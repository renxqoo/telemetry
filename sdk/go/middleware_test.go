package telemetry

import (
	"bufio"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestHTTPMiddlewareContextPropagationAndPanicRecovery(t *testing.T) {
	projectID := newUUIDv4()
	var mu sync.Mutex
	var events []CaptureEvent
	var tracePayloads []string

	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest/server":
			makeAckHandler(t, projectID, func(env wireEnvelope, _ http.Header) {
				mu.Lock()
				events = append(events, env.Events...)
				mu.Unlock()
			})(w, r)
		case "/v1/traces":
			var reader io.Reader = r.Body
			if r.Header.Get("Content-Encoding") == "gzip" {
				gz, err := gzip.NewReader(r.Body)
				if err != nil {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				defer gz.Close()
				reader = gz
			}
			raw, _ := io.ReadAll(reader)
			mu.Lock()
			tracePayloads = append(tracePayloads, string(raw))
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer collector.Close()

	opts := baseClientOpts(collector.URL)
	opts.ErrorCodes = append(opts.ErrorCodes, "panic_recovered")
	opts.SafeMessages["panic_recovered"] = "unexpected server panic"
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close(context.Background())

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{collector.URL},
		Environment: "test",
		Service:     "go-api",
		WriteToken:  opts.WriteToken,
		SampleRate:  1,
		Limits:      TracerLimits{FlushInterval: time.Hour},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer tracer.Close(context.Background())

	outerUser := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := ContextWithRequest(r.Context(), RequestContext{UserID: "u-42", SessionID: "s-9"})
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
	mw := HTTPMiddleware(MiddlewareOptions{
		Client:         client,
		Tracer:         tracer,
		PanicErrorCode: "panic_recovered",
		RouteResolver: func(r *http.Request) string {
			return r.URL.Path + "?secret=1"
		},
	})

	longRoute := "/" + strings.Repeat("r", 260)
	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {
		client.Track(r.Context(), "order.created", map[string]any{"tier": "pro"}, nil)
		w.WriteHeader(http.StatusEarlyHints)
		w.WriteHeader(http.StatusCreated)
		rc := http.NewResponseController(w)
		_ = rc.Flush()
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/boom", func(w http.ResponseWriter, r *http.Request) {
		panic("TOP_SECRET_PANIC_VALUE")
	})
	mux.HandleFunc("/panic-after-write", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial"))
		_ = http.NewResponseController(w).Flush()
		panic("STREAM_PANIC")
	})
	mux.HandleFunc(longRoute, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	app := httptest.NewServer(outerUser(mw(mux)))
	defer app.Close()

	parentTrace := "4bf92f3577b34da6a3ce929d0e0e4736"
	parentSpan := "00f067aa0ba902b7"

	req1, _ := http.NewRequest(http.MethodGet, app.URL+"/ok", nil)
	req1.Header.Set("traceparent", "00-"+parentTrace+"-"+parentSpan+"-01")
	req1.Header.Set("X-Request-Id", "req-go-123")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil || resp1.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 from /ok, got err=%v resp=%v", err, resp1)
	}
	_ = resp1.Body.Close()

	req2, _ := http.NewRequest(http.MethodGet, app.URL+"/boom", nil)
	req2.Header.Set("traceparent", "00-"+parentTrace+"-"+parentSpan+"-01")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil || resp2.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 from /boom, got err=%v resp=%v", err, resp2)
	}
	_ = resp2.Body.Close()

	req3, _ := http.NewRequest(http.MethodGet, app.URL+"/panic-after-write", nil)
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil || resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /panic-after-write, got err=%v resp=%v", err, resp3)
	}
	partial, readErr := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	if string(partial) != "partial" || readErr == nil {
		t.Fatalf("expected interrupted stream after panic, got %q, read error=%v", partial, readErr)
	}

	req4, _ := http.NewRequest(http.MethodGet, app.URL+longRoute, nil)
	resp4, err := http.DefaultClient.Do(req4)
	if err != nil || resp4.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from long route, got err=%v resp=%v", err, resp4)
	}
	_ = resp4.Body.Close()

	abortHandler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic(http.ErrAbortHandler)
	}))
	var abortRepanicked any
	func() {
		defer func() {
			abortRepanicked = recover()
		}()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/abort", nil)
		abortHandler.ServeHTTP(rec, req)
	}()
	if abortRepanicked != http.ErrAbortHandler {
		t.Fatalf("expected http.ErrAbortHandler to re-panic untouched, got %v", abortRepanicked)
	}

	clientRes := client.Flush(context.Background())
	traceRes := tracer.Flush(context.Background())
	if clientRes.TimedOut || len(clientRes.PendingIDs) != 0 || traceRes.TimedOut || traceRes.ConfirmedSpans != 5 {
		t.Fatalf("unexpected flush totals: client=%+v trace=%+v", clientRes, traceRes)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) != 3 {
		t.Fatalf("expected 3 delivered events (/ok + 2 panics), got %d", len(events))
	}
	rawEvents, _ := json.Marshal(events)
	if strings.Contains(string(rawEvents), "TOP_SECRET_PANIC_VALUE") || strings.Contains(string(rawEvents), "STREAM_PANIC") {
		t.Fatal("raw panic message leaked to telemetry")
	}
	if strings.Contains(string(rawEvents), "secret=1") {
		t.Fatal("query string leaked in middleware route")
	}

	var okEvent *CaptureEvent
	var panicEv *CaptureEvent
	for i := range events {
		ev := events[i]
		if ev.Kind == "event" {
			okEvent = &ev
		} else if ev.Kind == "error" && ev.Context != nil && ev.Context.Route == "/boom" {
			panicEv = &ev
		}
	}
	if okEvent == nil || okEvent.Context == nil ||
		okEvent.Context.RequestID != "req-go-123" ||
		okEvent.Context.Route != "/ok" ||
		okEvent.Context.UserID != "u-42" ||
		okEvent.Context.SessionID != "s-9" ||
		okEvent.Context.TraceID != parentTrace ||
		okEvent.Context.SpanID == "" {
		t.Fatalf("expected propagated context including outer UserID/SessionID on /ok event, got %+v", okEvent)
	}
	if panicEv == nil || panicEv.Error == nil ||
		panicEv.Name != "runtime.error" ||
		panicEv.Error.Type != "PanicError" ||
		panicEv.Error.Code != "panic_recovered" ||
		panicEv.Error.SafeMessage != "unexpected server panic" ||
		panicEv.Error.Handled {
		t.Fatalf("unexpected panic error event: %+v", panicEv)
	}
	joinedTraces := strings.Join(tracePayloads, "\n")
	if !strings.Contains(joinedTraces, parentTrace) || !strings.Contains(joinedTraces, parentSpan) {
		t.Fatalf("expected parent trace/span in exported OTLP payload: %s", joinedTraces)
	}
	if !strings.Contains(joinedTraces, `"intValue":"201"`) {
		t.Fatalf("expected 1xx Early Hints skipped so final status 201 recorded: %s", joinedTraces)
	}
}

type fakeHijackWriter struct {
	http.ResponseWriter
	hijacked bool
	flushed  bool
}

func (f *fakeHijackWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	f.hijacked = true
	return nil, nil, nil
}

func (f *fakeHijackWriter) Flush() {
	f.flushed = true
}

func TestRegressionMiddlewarePreservesHijackerFlusherAndRecoversRouteResolverPanic(t *testing.T) {
	for _, invalidStatus := range propertyInts(141, 5, -9999, -1, 0) {
		t.Run(fmt.Sprint(invalidStatus), func(t *testing.T) {
			mw := HTTPMiddleware(MiddlewareOptions{
				RouteResolver: func(r *http.Request) string {
					if r.URL.Path == "/resolver-panic" {
						panic("resolver-boom")
					}
					return r.URL.Path
				},
			})
			var sawHijacker, sawFlusher bool
			handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if h, ok := w.(http.Hijacker); ok {
					sawHijacker = true
					_, _, _ = h.Hijack()
				}
				if f, ok := w.(http.Flusher); ok {
					sawFlusher = true
					f.Flush()
				}
				if r.URL.Path == "/hijack-panic" {
					panic("after-hijack")
				}
			}))
			fw := &fakeHijackWriter{ResponseWriter: httptest.NewRecorder()}
			handler.ServeHTTP(fw, httptest.NewRequest(http.MethodGet, "/ws", nil))
			if !sawHijacker || !fw.hijacked || !sawFlusher || !fw.flushed {
				t.Fatalf("expected direct Hijacker and Flusher assertions to work, got hijacker=%v/%v flusher=%v/%v", sawHijacker, fw.hijacked, sawFlusher, fw.flushed)
			}

			nonHijackRec := httptest.NewRecorder()
			var plainSawHijacker bool
			mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, plainSawHijacker = w.(http.Hijacker)
			})).ServeHTTP(nonHijackRec, httptest.NewRequest(http.MethodGet, "/plain", nil))
			if plainSawHijacker {
				t.Fatal("middleware must not expose http.Hijacker when underlying writer does not implement it")
			}

			resolverRec := httptest.NewRecorder()
			handler.ServeHTTP(resolverRec, httptest.NewRequest(http.MethodGet, "/resolver-panic", nil))
			if resolverRec.Code != http.StatusInternalServerError {
				t.Fatalf("expected RouteResolver panic to return 500, got %d", resolverRec.Code)
			}

			var hijackPanic any
			func() {
				defer func() { hijackPanic = recover() }()
				fw2 := &fakeHijackWriter{ResponseWriter: httptest.NewRecorder()}
				handler.ServeHTTP(fw2, httptest.NewRequest(http.MethodGet, "/hijack-panic", nil))
			}()
			if hijackPanic != http.ErrAbortHandler {
				t.Fatalf("expected post-hijack panic to abort with http.ErrAbortHandler, got %v", hijackPanic)
			}

			invalidStatusRec := httptest.NewRecorder()
			mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(invalidStatus)
			})).ServeHTTP(invalidStatusRec, httptest.NewRequest(http.MethodGet, "/bad-status", nil))
			if invalidStatusRec.Code != http.StatusInternalServerError {
				t.Fatalf("expected WriteHeader(%d) panic before wire commit to recover with 500, got %d", invalidStatus, invalidStatusRec.Code)
			}
		})
	}
}
