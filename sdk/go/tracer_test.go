package telemetry

import (
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestW3CPropagationExtractionAndInjection(t *testing.T) {
	rules := TraceStateRules{
		"vendor": {SafeValues: []string{"ok", "v1"}, MaxValueBytes: 8},
	}
	tid := "4bf92f3577b34da6a3ce929d0e0e4736"
	sid := "00f067aa0ba902b7"

	h := http.Header{
		"Traceparent": {"00-" + tid + "-" + sid + "-01"},
		"tracestate":  {" , vendor=ok , secret=drop "},
		"TraceState":  {"other=bad"},
	}
	sc, ok := ExtractTraceContext(h, rules)
	if !ok {
		t.Fatal("expected valid traceparent extraction")
	}
	if sc.TraceID != tid || sc.SpanID != sid || sc.TraceFlags != 1 || sc.TraceState != "vendor=ok" || !sc.IsRemote {
		t.Fatalf("unexpected extracted span context: %+v", sc)
	}

	out := http.Header{"tracestate": {"stale=bad"}}
	if !InjectTraceContext(sc, out, rules) {
		t.Fatal("expected injection success")
	}
	if out.Get("traceparent") != "00-"+tid+"-"+sid+"-01" || out.Get("tracestate") != "vendor=ok" {
		t.Fatalf("unexpected injected headers: %+v", out)
	}
	if !InjectTraceContext(sc, out, nil) {
		t.Fatal("expected injection success without tracestate rules")
	}
	if out.Get("tracestate") != "" {
		t.Fatalf("expected stale tracestate header to be deleted, got %q", out.Get("tracestate"))
	}

	future := http.Header{"traceparent": {"01-" + tid + "-" + sid + "-01-extra"}}
	if _, ok := ExtractTraceContext(future, rules); !ok {
		t.Fatal("expected valid future version 01 traceparent with -extra extension")
	}

	invalidParents := []http.Header{
		{"traceparent": {"ff-" + tid + "-" + sid + "-01"}},
		{"traceparent": {"00-" + tid + "-" + sid + "-01-extra"}},
		{"traceparent": {"01-" + tid + "-" + sid + "-01invalid"}},
		{"traceparent": {"00-" + strings.Repeat("0", 32) + "-" + sid + "-01"}},
		{"traceparent": {"00-" + tid + "-" + strings.Repeat("0", 16) + "-01"}},
		{"traceparent": {"00-" + tid + "-" + sid + "-01", "00-" + tid + "-" + sid + "-01"}},
		{"traceparent": {"00-" + tid + "-" + sid + "-01,00-" + tid + "-" + sid + "-01"}},
	}
	for _, bad := range invalidParents {
		if _, ok := ExtractTraceContext(bad, rules); ok {
			t.Fatalf("expected invalid traceparent rejection for %+v", bad)
		}
	}
}

func TestPropertySampledExactIEEE754Threshold(t *testing.T) {
	two64 := new(big.Int).Lsh(big.NewInt(1), 64)
	rates := []float64{
		0,
		1,
		0.5,
		0.25,
		0.1,
		0.01,
		0.001,
		0.3333333333333333,
		0.9999999999999999,
		math.SmallestNonzeroFloat64,
		math.Ldexp(1, -63),
		math.Ldexp(1, -64),
		math.Ldexp(1, -53),
	}
	prefix := "0123456789abcdef"
	makeTrace := func(low uint64) string {
		var buf [8]byte
		binary.BigEndian.PutUint64(buf[:], low)
		return prefix + hex.EncodeToString(buf[:])
	}
	for _, n := range propertyInts(139, 150, 1, 999999) {
		rates = append(rates, float64(n)/1e6)
	}
	for _, rate := range rates {
		if rate == 0 {
			if Sampled(makeTrace(0), 0) || Sampled(makeTrace(1), 0) {
				t.Fatal("rate=0 must never sample")
			}
			continue
		}
		if rate == 1 {
			if !Sampled(makeTrace(math.MaxUint64), 1) {
				t.Fatal("rate=1 must always sample")
			}
			continue
		}
		rat := new(big.Rat).SetFloat64(rate)
		scaled := new(big.Rat).Mul(rat, new(big.Rat).SetInt(two64))
		threshold := new(big.Int).Quo(scaled.Num(), scaled.Denom())
		if threshold.Sign() == 0 {
			if Sampled(makeTrace(0), rate) {
				t.Fatalf("rate=%g expected false at 0", rate)
			}
			continue
		}
		if threshold.IsUint64() {
			th := threshold.Uint64()
			if !Sampled(makeTrace(th-1), rate) {
				t.Fatalf("rate=%g expected true at threshold-1 (%d)", rate, th-1)
			}
			if Sampled(makeTrace(th), rate) {
				t.Fatalf("rate=%g expected false at threshold (%d)", rate, th)
			}
		}
	}
}

func TestTracerGzipOTLPExportAttributesAndPeriodicFlush(t *testing.T) {
	var mu sync.Mutex
	var capturedBody []byte
	var capturedEncoding string
	var capturedEnv string
	var capturedAuth string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/traces" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var reader io.Reader = r.Body
		enc := r.Header.Get("Content-Encoding")
		if enc == "gzip" {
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
		capturedBody = raw
		capturedEncoding = enc
		capturedEnv = r.Header.Get("X-OneAster-Environment")
		capturedAuth = r.Header.Get("Authorization")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"partialSuccess":{"rejectedSpans":null,"errorMessage":null}}`))
	}))
	defer srv.Close()

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{srv.URL},
		Environment: "test",
		Service:     "go-worker",
		WriteToken:  "writer." + strings.Repeat("t", 32),
		SampleRate:  1,
		ResourceAttributes: []Attribute{
			StringAttr("service.version", "1.2.3"),
		},
		Limits: TracerLimits{
			FlushInterval: 30 * time.Millisecond,
		},
	})
	if err != nil {
		t.Fatalf("NewTracer failed: %v", err)
	}
	defer tracer.Close(context.Background())

	err = tracer.WithSpan(context.Background(), StartSpanOptions{
		Name: "job.run",
		Kind: SpanKindInternal,
		Attributes: []Attribute{
			StringAttr("k_str", "val"),
			BoolAttr("k_bool", true),
			Int64Attr("k_int", 99),
			Float64Attr("k_dbl", 1.5),
			BytesAttr("k_bytes", []byte{1, 2, 3}),
			ArrayAttr("k_arr", AttributeValue{Kind: AttrString, String: "x"}),
			KVListAttr("k_kv", StringAttr("nested", "y")),
			EmptyAttr("k_empty"),
		},
		Links: []SpanLink{{
			TraceID: "0123456789abcdef0123456789abcdef",
			SpanID:  "0123456789abcdef",
			Flags:   1,
		}},
	}, func(ctx context.Context, span *Span) error {
		sc, ok := CurrentContext(ctx)
		if !ok || sc.SpanID != span.Context().SpanID {
			t.Fatal("expected current span context inside WithSpan")
		}
		span.SetAttribute(StringAttr("after", "set"))
		span.AddEvent("step.done", Int64Attr("attempt", 1))
		span.SetStatus(StatusError, "failed_step")
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		done := len(capturedBody) > 0
		mu.Unlock()
		if done {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(capturedBody) == 0 {
		t.Fatal("expected periodic FlushInterval export without explicit Flush")
	}
	if capturedEncoding != "gzip" || capturedEnv != "test" || !strings.HasPrefix(capturedAuth, "Bearer writer.") {
		t.Fatalf("unexpected headers: encoding=%q env=%q auth=%q", capturedEncoding, capturedEnv, capturedAuth)
	}
	var parsed map[string]any
	if err := json.Unmarshal(capturedBody, &parsed); err != nil {
		t.Fatalf("invalid OTLP JSON payload: %v", err)
	}
	if !strings.Contains(string(capturedBody), `"service.name"`) || !strings.Contains(string(capturedBody), `"deployment.environment.name"`) {
		t.Fatalf("missing required resource attributes in %s", string(capturedBody))
	}
}

func TestTracerValidationDuplicatesRedirectFailoverAndNodeBudget(t *testing.T) {
	if _, err := NewTracer(TracerOptions{
		Endpoints:   []string{"http://127.0.0.1:4320/custom"},
		Environment: "test",
		Service:     "svc",
		WriteToken:  "writer." + strings.Repeat("a", 32),
		SampleRate:  1,
	}); err == nil {
		t.Fatal("expected non-root endpoint error")
	}
	if _, err := NewTracer(TracerOptions{
		Endpoints:          []string{"http://127.0.0.1:4320"},
		Environment:        "test",
		Service:            "svc",
		WriteToken:         "writer." + strings.Repeat("a", 32),
		SampleRate:         1,
		ResourceAttributes: []Attribute{StringAttr("service.name", "override")},
	}); err == nil {
		t.Fatal("expected reserved service.name resource attribute rejection")
	}
	if _, err := NewTracer(TracerOptions{
		Endpoints:          []string{"http://127.0.0.1:4320"},
		Environment:        "test",
		Service:            "svc",
		WriteToken:         "writer." + strings.Repeat("a", 32),
		SampleRate:         1,
		ResourceAttributes: []Attribute{StringAttr("dup", "1"), StringAttr("dup", "2")},
	}); err == nil {
		t.Fatal("expected duplicate resource attribute rejection")
	}

	var redirects atomic.Int32
	srv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirects.Add(1)
		w.Header().Set("Location", "https://evil.example/v1/traces")
		w.WriteHeader(http.StatusFound)
	}))
	defer srv1.Close()

	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"partialSuccess":{"rejectedSpans":1,"errorMessage":"policy"}}`))
	}))
	defer srv2.Close()

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{srv1.URL, srv2.URL},
		Environment: "test",
		Service:     "go-api",
		WriteToken:  "writer." + strings.Repeat("b", 32),
		SampleRate:  1,
		Limits: TracerLimits{
			MaxValueNodes: 20,
			FlushInterval: time.Hour,
			RetryBase:     5 * time.Millisecond,
			RetryMax:      20 * time.Millisecond,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer tracer.Close(context.Background())

	_, s1 := tracer.StartSpan(context.Background(), StartSpanOptions{
		Name: "op1",
		Attributes: []Attribute{
			StringAttr("dup", "1"),
			StringAttr("dup", "2"),
		},
		Links: []SpanLink{{
			TraceID:    "0123456789abcdef0123456789abcdef",
			SpanID:     "0123456789abcdef",
			Flags:      1,
			Attributes: []Attribute{StringAttr("ok_link", "v")},
		}},
	})
	for i := 0; i < 40; i++ {
		s1.SetAttribute(Int64Attr("counter", int64(i)))
	}
	s1.End()

	_, s2 := tracer.StartSpan(context.Background(), StartSpanOptions{Name: "op2"})
	s2.End()

	res := tracer.Flush(context.Background())
	if redirects.Load() < 1 || res.ConfirmedSpans != 1 || res.RejectedSpans != 1 {
		t.Fatalf("expected 302 redirect failover + partialSuccess (1 confirmed, 1 rejected), got %+v (redirects=%d)", res, redirects.Load())
	}
	diag := tracer.Diagnostics()
	if diag.Counts["invalid_attributes"] != 1 {
		t.Fatalf("expected duplicate initial attributes dropped once without blocking 40 key replacements, got %+v", diag.Counts)
	}
	if diag.Counts["recording_nodes"] != 0 {
		t.Fatalf("repeated SetAttribute on same key leaked nodes: %+v", diag.Counts)
	}
	if _, err := decodeTraceJSONResponse([]byte(`{"partialSuccess":{"rejectedSpans":"3"}}`), 2); err == nil {
		t.Fatal("expected error when rejectedSpans exceeds batch count")
	}
	if _, err := decodeTraceJSONResponse([]byte(`{"unexpected":1}`), 2); err == nil {
		t.Fatal("expected error on unknown OTLP response field")
	}
}

func TestTracerCloseTimeoutUnconfirmedSubsetObserverAndCoalescing(t *testing.T) {
	inFlight := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-inFlight:
		default:
			close(inFlight)
		}
		select {
		case <-release:
			w.WriteHeader(http.StatusServiceUnavailable)
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{srv.URL},
		Environment: "test",
		Service:     "go-api",
		WriteToken:  "writer." + strings.Repeat("d", 32),
		SampleRate:  1,
		Limits: TracerLimits{
			BatchSize:      1,
			FlushInterval:  5 * time.Millisecond,
			RequestTimeout: 5 * time.Second,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	_, s1 := tracer.StartSpan(context.Background(), StartSpanOptions{Name: "inflight-span"})
	s1.End()
	<-inFlight

	flushCh := make(chan TraceFlushResult, 1)
	go func() {
		flushCh <- tracer.Flush(context.Background())
	}()
	time.Sleep(15 * time.Millisecond)

	_, s2 := tracer.StartSpan(context.Background(), StartSpanOptions{Name: "queued-span"})
	s2.End()

	close1Ch := make(chan TraceFlushResult, 1)
	close2Ch := make(chan TraceFlushResult, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer cancel()
		close1Ch <- tracer.Close(ctx)
	}()
	time.Sleep(10 * time.Millisecond)
	go func() {
		close2Ch <- tracer.Close(context.Background())
	}()

	r1 := <-close1Ch
	r2 := <-close2Ch
	rf := <-flushCh

	if !r1.TimedOut || r1.UnconfirmedSpans != 1 || r1.DroppedSpans != 1 || r1.PendingSpans != 0 {
		t.Fatalf("expected Close timeout to classify 1 in-flight as unconfirmed, 1 queued as dropped, and 0 pending, got %+v", r1)
	}
	if r2 != r1 {
		t.Fatalf("expected concurrent Close to receive coalesced result %+v, got %+v", r1, r2)
	}
	if !rf.TimedOut || rf.UnconfirmedSpans != 1 {
		t.Fatalf("expected subset Flush observer to see TimedOut=true and UnconfirmedSpans=1, got %+v", rf)
	}
}

func TestTracerBudgetsRateLimitNonRetryableAndWithSpanPanic(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if n == 1 {
			w.Header().Set("Retry-After", "0.01")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if n == 2 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	tracer, err := NewTracer(TracerOptions{
		Endpoints:   []string{srv.URL},
		Environment: "test",
		Service:     "go-api",
		WriteToken:  "writer." + strings.Repeat("c", 32),
		SampleRate:  1,
		Limits: TracerLimits{
			MaxActiveSpans: 1,
			MaxAttributes:  3,
			MaxEvents:      1,
			MaxLinks:       1,
			FlushInterval:  time.Hour,
			RetryBase:      5 * time.Millisecond,
			RetryMax:       15 * time.Millisecond,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer tracer.Close(context.Background())

	_, active1 := tracer.StartSpan(context.Background(), StartSpanOptions{
		Name: "active-1",
		Links: []SpanLink{
			{TraceID: "bad", SpanID: "bad"},
		},
	})
	_, droppedActive := tracer.StartSpan(context.Background(), StartSpanOptions{Name: "active-2"})
	droppedActive.End()

	active1.SetAttribute(StringAttr("a1", "1"))
	active1.SetAttribute(StringAttr("a2", "2"))
	active1.SetAttribute(StringAttr("a3", "3"))
	active1.SetAttribute(StringAttr("a4", "4"))
	active1.SetAttribute(StringAttr("bad\x00key", "x"))
	active1.AddEvent("ev1")
	active1.AddEvent("ev2")
	active1.End()

	res1 := tracer.Flush(context.Background())
	if res1.RejectedSpans != 1 || calls.Load() != 2 {
		t.Fatalf("expected 429 retry then 400 reject, got res=%+v calls=%d", res1, calls.Load())
	}
	diag := tracer.Diagnostics()
	if diag.Counts["active_spans"] != 1 || diag.Counts["dropped_attributes"] != 1 || diag.Counts["dropped_events"] != 1 || diag.Counts["invalid_links"] != 1 {
		t.Fatalf("unexpected diagnostics counts: %+v", diag.Counts)
	}

	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("expected WithSpan to re-panic")
			}
		}()
		_ = tracer.WithSpan(context.Background(), StartSpanOptions{Name: "panic-span"}, func(ctx context.Context, span *Span) error {
			panic("boom")
		})
	}()
	res2 := tracer.Flush(context.Background())
	if res2.ConfirmedSpans != 1 {
		t.Fatalf("expected 1 confirmed span from panicking WithSpan, got %+v", res2)
	}
}

func TestRegressionTracerAuthLatch401AndRetry500AndResourceBudget(t *testing.T) {
	for _, resourceBytes := range propertyInts(140, 4, 301, 420, 300) {
		t.Run(fmt.Sprint(resourceBytes), func(t *testing.T) {
			var authCalls atomic.Int32
			authSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				authCalls.Add(1)
				w.WriteHeader(http.StatusUnauthorized)
			}))
			defer authSrv.Close()
			authTracer, err := NewTracer(TracerOptions{
				Endpoints:   []string{authSrv.URL},
				Environment: "production",
				Service:     "go-api",
				WriteToken:  "writer." + strings.Repeat("e", 32),
				SampleRate:  1,
				Limits:      TracerLimits{FlushInterval: time.Hour, RetryBase: time.Millisecond},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer authTracer.Close(context.Background())
			_, s1 := authTracer.StartSpan(context.Background(), StartSpanOptions{Name: "first"})
			s1.End()
			r1 := authTracer.Flush(context.Background())
			if r1.RejectedSpans != 1 {
				t.Fatalf("expected 1 rejected span on 401, got %+v", r1)
			}
			_, s2 := authTracer.StartSpan(context.Background(), StartSpanOptions{Name: "second"})
			s2.End()
			authTracer.Flush(context.Background())
			if authCalls.Load() != 1 || authTracer.Diagnostics().Counts["authorization"] != 1 {
				t.Fatalf("expected 401 auth latch after 1 call, got calls=%d counts=%+v", authCalls.Load(), authTracer.Diagnostics().Counts)
			}

			var retryCalls atomic.Int32
			s500 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				retryCalls.Add(1)
				w.WriteHeader(http.StatusInternalServerError)
			}))
			defer s500.Close()
			s200 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				retryCalls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{}`))
			}))
			defer s200.Close()
			retryTracer, err := NewTracer(TracerOptions{
				Endpoints:   []string{s500.URL, s200.URL},
				Environment: "production",
				Service:     "go-api",
				WriteToken:  "writer." + strings.Repeat("f", 32),
				SampleRate:  1,
				Limits:      TracerLimits{FlushInterval: time.Hour, RetryBase: time.Millisecond, MaxAttempts: 3},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer retryTracer.Close(context.Background())
			_, sr := retryTracer.StartSpan(context.Background(), StartSpanOptions{Name: "retry500"})
			sr.End()
			rr := retryTracer.Flush(context.Background())
			if rr.ConfirmedSpans != 1 || retryCalls.Load() != 2 {
				t.Fatalf("expected 500 failover to second endpoint, got res=%+v calls=%d", rr, retryCalls.Load())
			}

			budgetTracer, err := NewTracer(TracerOptions{
				Endpoints:   []string{s200.URL},
				Environment: "production",
				Service:     "go-api",
				WriteToken:  "writer." + strings.Repeat("g", 32),
				SampleRate:  1,
				ResourceAttributes: []Attribute{
					StringAttr("host.label", strings.Repeat("r", resourceBytes)),
				},
				Limits: TracerLimits{
					FlushInterval:  time.Hour,
					MaxSpanBytes:   450,
					RecordingBytes: 2048,
					ResourceBytes:  2048,
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer budgetTracer.Close(context.Background())
			_, sb := budgetTracer.StartSpan(context.Background(), StartSpanOptions{
				Name:       "near-limit",
				Attributes: []Attribute{StringAttr("payload", strings.Repeat("x", 150))},
			})
			sb.End()
			if budgetTracer.Diagnostics().Counts["recording_bytes"] == 0 {
				t.Fatalf("expected MaxSpanBytes to account for resource and scope overhead, got %+v", budgetTracer.Diagnostics())
			}
			budgetTracer.Close(context.Background())
			budgetTracer.mu.Lock()
			tokenAfterClose := budgetTracer.writeToken
			budgetTracer.mu.Unlock()
			if tokenAfterClose != "" {
				t.Fatalf("expected Tracer.Close to scrub writeToken on normal close, got %q", tokenAfterClose)
			}
		})
	}
}
