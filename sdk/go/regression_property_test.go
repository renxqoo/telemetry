package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPropertyConcurrentCaptureOfSameErrorHasOneIdentity(t *testing.T) {
	for _, count := range []int{2, 3, 8, 17} {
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
	for _, err := range []error{&failingErrorMetadata{}, fmt.Errorf("wrapped: %w", &failingErrorMetadata{})} {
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
	for _, count := range []int{1, 3, 12} {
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
	for _, size := range []int{1 << 15, 1 << 16} {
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
	if body := <-bodies; !strings.Contains(body, `"droppedAttributesCount":4`) {
		t.Errorf("oversized attributes were not all rejected: %s", body)
	}
}

func TestPropertyReturnedErrorsAndSpecialDoublesReachOTLPWithoutErrorText(t *testing.T) {
	for kind, value := range map[string]float64{"NaN": math.NaN(), "Infinity": math.Inf(1), "-Infinity": math.Inf(-1)} {
		t.Run(kind, func(t *testing.T) {
			bodies := make(chan string, 1)
			tracer := startPropertyTracer(t, func(body []byte) { bodies <- string(body) })
			expected := errors.New("callback error text")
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
}

func TestPropertyFlushingHTTPResponsePreservesItsCommittedStatus(t *testing.T) {
	for _, lateStatus := range []int{http.StatusCreated, http.StatusNotFound, http.StatusServiceUnavailable, 0} {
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
