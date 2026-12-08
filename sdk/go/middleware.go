package telemetry

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
)

type RequestContext struct {
	RequestID string
	Route     string
	UserID    string
	SessionID string
}

type requestContextKey struct{}

func ContextWithRequest(ctx context.Context, reqCtx RequestContext) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, requestContextKey{}, reqCtx)
}

func RequestFromContext(ctx context.Context) (RequestContext, bool) {
	if ctx == nil {
		return RequestContext{}, false
	}
	reqCtx, ok := ctx.Value(requestContextKey{}).(RequestContext)
	return reqCtx, ok
}

type MiddlewareOptions struct {
	Client          *Client
	Tracer          *Tracer
	RequestIDHeader string
	RouteResolver   func(*http.Request) string
	PanicErrorCode  string
	Repanic         bool
}

type panicError struct {
	code string
}

func (e *panicError) Error() string {
	return "panic"
}

func (e *panicError) ErrorType() string {
	return "PanicError"
}

func (e *panicError) ErrorCode() string {
	return e.code
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (r *statusRecorder) WriteHeader(code int) {
	r.ResponseWriter.WriteHeader(code)
	if !r.wrote && (code >= 200 || code == http.StatusSwitchingProtocols) {
		r.status = code
		r.wrote = true
	}
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if !r.wrote {
		r.status = http.StatusOK
		r.wrote = true
	}
	return r.ResponseWriter.Write(b)
}

func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

func (r *statusRecorder) FlushError() error {
	err := http.NewResponseController(r.ResponseWriter).Flush()
	if !r.wrote && !errors.Is(err, http.ErrNotSupported) {
		r.status = http.StatusOK
		r.wrote = true
	}
	return err
}

type hijackRecorder struct {
	*statusRecorder
	h http.Hijacker
}

func (r *hijackRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := r.h.Hijack()
	if err == nil {
		r.wrote = true
	}
	return conn, rw, err
}

type flushRecorder struct {
	*statusRecorder
	f http.Flusher
}

func (r *flushRecorder) Flush() {
	if !r.wrote {
		r.status = http.StatusOK
		r.wrote = true
	}
	r.f.Flush()
}

type hijackFlushRecorder struct {
	*statusRecorder
	h http.Hijacker
	f http.Flusher
}

func (r *hijackFlushRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := r.h.Hijack()
	if err == nil {
		r.wrote = true
	}
	return conn, rw, err
}

func (r *hijackFlushRecorder) Flush() {
	if !r.wrote {
		r.status = http.StatusOK
		r.wrote = true
	}
	r.f.Flush()
}

func unwrapHijacker(w http.ResponseWriter) (http.Hijacker, bool) {
	type rwUnwrapper interface {
		Unwrap() http.ResponseWriter
	}
	cur := w
	for i := 0; i < 64 && cur != nil; i++ {
		if h, ok := cur.(http.Hijacker); ok {
			return h, true
		}
		u, ok := cur.(rwUnwrapper)
		if !ok {
			break
		}
		next := u.Unwrap()
		if next == cur {
			break
		}
		cur = next
	}
	return nil, false
}

func wrapResponseWriter(w http.ResponseWriter) (*statusRecorder, http.ResponseWriter) {
	rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
	h, okH := unwrapHijacker(w)
	f, okF := w.(http.Flusher)
	switch {
	case okH && okF:
		return rec, &hijackFlushRecorder{statusRecorder: rec, h: h, f: f}
	case okH:
		return rec, &hijackRecorder{statusRecorder: rec, h: h}
	case okF:
		return rec, &flushRecorder{statusRecorder: rec, f: f}
	default:
		return rec, rec
	}
}

func HTTPMiddleware(opts MiddlewareOptions) func(http.Handler) http.Handler {
	reqHeader := opts.RequestIDHeader
	if reqHeader == "" {
		reqHeader = "X-Request-Id"
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := r.Context()
			reqID := strings.TrimSpace(r.Header.Get(reqHeader))
			if reqID == "" || strings.ContainsRune(reqID, 0) {
				reqID = newUUIDv4()
			} else {
				reqID = clipUTF8(reqID, 128)
			}
			mergedReq := RequestContext{
				RequestID: reqID,
			}
			if existing, ok := RequestFromContext(ctx); ok {
				mergedReq.UserID = existing.UserID
				mergedReq.SessionID = existing.SessionID
			}
			ctx = ContextWithRequest(ctx, mergedReq)

			var span *Span
			rec, wrappedW := wrapResponseWriter(w)
			defer func() {
				if recovered := recover(); recovered != nil {
					if recovered == http.ErrAbortHandler {
						if span != nil {
							span.End()
						}
						panic(recovered)
					}
					statusCode := http.StatusInternalServerError
					if rec.wrote {
						statusCode = rec.status
					}
					if span != nil {
						span.SetAttribute(Int64Attr("http.response.status_code", int64(statusCode)))
						span.SetStatus(StatusError, "panic")
						span.End()
					}
					if opts.Client != nil {
						opts.Client.captureErrorInternal(
							ctx,
							&panicError{code: opts.PanicErrorCode},
							nil,
							nil,
							MechanismHandledResult,
							false,
							3,
						)
					}
					if opts.Repanic {
						panic(recovered)
					}
					if rec.wrote {
						panic(http.ErrAbortHandler)
					}
					http.Error(rec, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
					return
				}
				if span != nil {
					span.SetAttribute(Int64Attr("http.response.status_code", int64(rec.status)))
					if rec.status >= 500 {
						span.SetStatus(StatusError, "server_error")
					}
					span.End()
				}
			}()

			route := ""
			if opts.RouteResolver != nil {
				route = opts.RouteResolver(r)
			}
			if idx := strings.IndexAny(route, "?#"); idx >= 0 {
				route = route[:idx]
			}
			if strings.ContainsRune(route, 0) {
				route = ""
			}
			route = clipUTF8(route, 256)
			mergedReq.Route = route
			ctx = ContextWithRequest(ctx, mergedReq)

			if opts.Tracer != nil {
				var parent *SpanContext
				if extracted, ok := ExtractTraceContext(r.Header, opts.Tracer.traceStateRules); ok {
					parent = &extracted
				}
				spanName := strings.TrimSpace(r.Method)
				if route != "" {
					if spanName != "" {
						spanName = spanName + " " + route
					} else {
						spanName = route
					}
				}
				if spanName == "" || strings.ContainsRune(spanName, 0) {
					spanName = "HTTP"
				}
				spanName = clipUTF8(spanName, opts.Tracer.limits.MaxNameBytes)
				if spanName == "" {
					spanName = "HTTP"
				}
				attrs := make([]Attribute, 0, 2)
				if r.Method != "" && !strings.ContainsRune(r.Method, 0) {
					attrs = append(attrs, StringAttr("http.request.method", clipUTF8(r.Method, opts.Tracer.limits.MaxValueBytes)))
				}
				if route != "" {
					attrs = append(attrs, StringAttr("http.route", clipUTF8(route, opts.Tracer.limits.MaxValueBytes)))
				}
				ctx, span = opts.Tracer.StartSpan(ctx, StartSpanOptions{
					Name:       spanName,
					Kind:       SpanKindServer,
					Parent:     parent,
					Attributes: attrs,
				})
			}

			next.ServeHTTP(wrappedW, r.WithContext(ctx))
		})
	}
}
