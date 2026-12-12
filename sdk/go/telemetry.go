package telemetry

import (
	"context"
	"net/http"
	"net/url"
)

type PolicyMode string

const (
	PolicyStrict   PolicyMode = "strict"
	PolicyStandard PolicyMode = "standard"
)

type Options struct {
	DSN                string
	Endpoint           string
	Endpoints          []string
	WriteToken         string
	TraceWriteToken    string
	Environment        string
	Service            string
	Release            string
	BuildID            string
	ProjectID          string
	Mode               PolicyMode
	CaptureSafeMessage *bool
	RedactKeys         []string
	Events             map[string]PropertyDefinitions
	Logs               map[string]PropertyDefinitions
	MinLogLevel        LogLevel
	ErrorProperties    PropertyDefinitions
	ErrorCodes         []string
	SafeMessages       map[string]string
	SampleRate         SampleRate
	TraceSampleRate    *float64
	DisableTracing     bool
	DisableGzip        bool
	ResourceAttributes []Attribute
	Scope              *ScopeConfig
	TraceStateRules    TraceStateRules
	EventFilter        func(CaptureEvent) bool
	Limits             Limits
	TracerLimits       TracerLimits
	HTTPClient         *http.Client
}

type UnifiedFlushResult struct {
	Events FlushResult
	Traces *TraceFlushResult
}

type Telemetry struct {
	client *Client
	tracer *Tracer
}

func toRootOrigin(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return raw
	}
	return parsed.Scheme + "://" + parsed.Host
}

func New(opts Options) (*Telemetry, error) {
	mode := opts.Mode
	if mode == "" {
		mode = PolicyStandard
	}
	captureMsg := mode == PolicyStandard
	if opts.CaptureSafeMessage != nil {
		captureMsg = *opts.CaptureSafeMessage
	}
	release := opts.Release
	if release == "" {
		release = "unknown"
	}
	buildID := opts.BuildID
	if buildID == "" {
		buildID = "unknown"
	}
	client, err := NewClient(ClientOptions{
		DSN:                opts.DSN,
		Endpoint:           opts.Endpoint,
		Endpoints:          opts.Endpoints,
		WriteToken:         opts.WriteToken,
		Environment:        opts.Environment,
		Service:            opts.Service,
		Release:            release,
		BuildID:            buildID,
		ProjectID:          opts.ProjectID,
		Mode:               mode,
		CaptureSafeMessage: captureMsg,
		RedactKeys:         opts.RedactKeys,
		Events:             opts.Events,
		Logs:               opts.Logs,
		MinLogLevel:        opts.MinLogLevel,
		ErrorProperties:    opts.ErrorProperties,
		ErrorCodes:         opts.ErrorCodes,
		SafeMessages:       opts.SafeMessages,
		SampleRate:         opts.SampleRate,
		DisableGzip:        opts.DisableGzip,
		EventFilter:        opts.EventFilter,
		Limits:             opts.Limits,
		HTTPClient:         opts.HTTPClient,
	})
	if err != nil {
		return nil, err
	}
	var tracer *Tracer
	if !opts.DisableTracing {
		traceRate := 1.0
		if opts.TraceSampleRate != nil {
			traceRate = *opts.TraceSampleRate
		}
		traceToken := opts.TraceWriteToken
		if traceToken == "" {
			traceToken = opts.WriteToken
		}
		traceEndpoint := ""
		if opts.Endpoint != "" {
			traceEndpoint = toRootOrigin(opts.Endpoint)
		}
		var traceEndpoints []string
		if len(opts.Endpoints) > 0 {
			traceEndpoints = make([]string, len(opts.Endpoints))
			for i, ep := range opts.Endpoints {
				traceEndpoints[i] = toRootOrigin(ep)
			}
		}
		tracer, err = NewTracer(TracerOptions{
			DSN:                opts.DSN,
			Endpoint:           traceEndpoint,
			Endpoints:          traceEndpoints,
			Environment:        opts.Environment,
			Service:            opts.Service,
			WriteToken:         traceToken,
			SampleRate:         traceRate,
			ResourceAttributes: opts.ResourceAttributes,
			Scope:              opts.Scope,
			TraceStateRules:    opts.TraceStateRules,
			Limits:             opts.TracerLimits,
			DisableGzip:        opts.DisableGzip,
			HTTPClient:         opts.HTTPClient,
		})
		if err != nil {
			_ = client.Close(context.Background())
			return nil, err
		}
	}
	return &Telemetry{client: client, tracer: tracer}, nil
}

func (t *Telemetry) Client() *Client { return t.client }
func (t *Telemetry) Tracer() *Tracer { return t.tracer }

func (t *Telemetry) Track(ctx context.Context, name string, properties map[string]any, capture *CaptureContext) string {
	return t.client.Track(ctx, name, properties, capture)
}

func (t *Telemetry) Log(ctx context.Context, level LogLevel, name string, properties map[string]any, capture *CaptureContext) string {
	return t.client.Log(ctx, level, name, properties, capture)
}

func (t *Telemetry) RegisterProperties(properties map[string]any) {
	t.client.RegisterProperties(properties)
}

func (t *Telemetry) UnregisterProperty(key string) {
	t.client.UnregisterProperty(key)
}

func (t *Telemetry) TrackTimerStart(eventName string) {
	t.client.TrackTimerStart(eventName)
}

func (t *Telemetry) TrackTimerPause(eventName string) {
	t.client.TrackTimerPause(eventName)
}

func (t *Telemetry) TrackTimerResume(eventName string) {
	t.client.TrackTimerResume(eventName)
}

func (t *Telemetry) TrackTimerEnd(ctx context.Context, eventName string, properties map[string]any, capture *CaptureContext) string {
	return t.client.TrackTimerEnd(ctx, eventName, properties, capture)
}

func (t *Telemetry) ProfileSet(ctx context.Context, userID string, properties map[string]any) error {
	return t.client.ProfileSet(ctx, userID, properties)
}

func (t *Telemetry) ProfileSetOnce(ctx context.Context, userID string, properties map[string]any) error {
	return t.client.ProfileSetOnce(ctx, userID, properties)
}

func (t *Telemetry) ProfileIncrement(ctx context.Context, userID string, deltas map[string]float64) error {
	return t.client.ProfileIncrement(ctx, userID, deltas)
}

func (t *Telemetry) ProfileUnset(ctx context.Context, userID string, keys []string) error {
	return t.client.ProfileUnset(ctx, userID, keys)
}

func (t *Telemetry) CaptureError(ctx context.Context, err error, capture *CaptureContext) string {
	return t.client.CaptureError(ctx, err, capture)
}

func (t *Telemetry) CaptureErrorWithProperties(ctx context.Context, err error, properties map[string]any, capture *CaptureContext) string {
	return t.client.CaptureErrorWithProperties(ctx, err, properties, capture)
}

func (t *Telemetry) StartSpan(ctx context.Context, opts StartSpanOptions) (context.Context, *Span) {
	if t.tracer == nil {
		return ctx, nil
	}
	return t.tracer.StartSpan(ctx, opts)
}

func (t *Telemetry) WithSpan(ctx context.Context, opts StartSpanOptions, fn func(context.Context, *Span) error) error {
	if t.tracer == nil {
		return fn(ctx, nil)
	}
	return t.tracer.WithSpan(ctx, opts, fn)
}

func (t *Telemetry) Middleware(opts MiddlewareOptions) func(http.Handler) http.Handler {
	opts.Client = t.client
	opts.Tracer = t.tracer
	return HTTPMiddleware(opts)
}

func (t *Telemetry) Flush(ctx context.Context) UnifiedFlushResult {
	res := UnifiedFlushResult{Events: t.client.Flush(ctx)}
	if t.tracer != nil {
		tr := t.tracer.Flush(ctx)
		res.Traces = &tr
	}
	return res
}

func (t *Telemetry) Close(ctx context.Context) UnifiedFlushResult {
	res := UnifiedFlushResult{Events: t.client.Close(ctx)}
	if t.tracer != nil {
		tr := t.tracer.Close(ctx)
		res.Traces = &tr
	}
	return res
}
