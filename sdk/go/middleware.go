package telemetry

import (
	"context"
	"errors"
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
	if !r.wrote && (code < 100 || code >= 200 || code == http.StatusSwitchingProtocols) {
		r.status = code
		r.wrote = true
	}
	r.ResponseWriter.WriteHeader(code)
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
			mergedReq := RequestContext{
				RequestID: reqID,
				Route:     route,
			}
			if existing, ok := RequestFromContext(ctx); ok {
				mergedReq.UserID = existing.UserID
				mergedReq.SessionID = existing.SessionID
			}
			ctx = ContextWithRequest(ctx, mergedReq)

			var span *Span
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
				attrs := []Attribute{
					StringAttr("http.request.method", clipUTF8(r.Method, opts.Tracer.limits.MaxValueBytes)),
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

			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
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

			next.ServeHTTP(rec, r.WithContext(ctx))
		})
	}
}
