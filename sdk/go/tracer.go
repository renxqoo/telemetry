package telemetry

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"math/rand/v2"
	"mime"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"
)

type SpanKind int32

const (
	SpanKindUnspecified SpanKind = 0
	SpanKindInternal    SpanKind = 1
	SpanKindServer      SpanKind = 2
	SpanKindClient      SpanKind = 3
	SpanKindProducer    SpanKind = 4
	SpanKindConsumer    SpanKind = 5
)

type StatusCode int32

const (
	StatusUnset StatusCode = 0
	StatusOk    StatusCode = 1
	StatusError StatusCode = 2
)

type AttributeValueKind string

const (
	AttrEmpty  AttributeValueKind = "empty"
	AttrString AttributeValueKind = "string"
	AttrBool   AttributeValueKind = "bool"
	AttrInt    AttributeValueKind = "int"
	AttrDouble AttributeValueKind = "double"
	AttrBytes  AttributeValueKind = "bytes"
	AttrArray  AttributeValueKind = "array"
	AttrKVList AttributeValueKind = "kvlist"
)

type AttributeValue struct {
	Kind   AttributeValueKind
	String string
	Bool   bool
	Int    int64
	Double float64
	Bytes  []byte
	Array  []AttributeValue
	KVList []Attribute
}

type Attribute struct {
	Key   string
	Value AttributeValue
}

func EmptyAttr(key string) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrEmpty}}
}

func StringAttr(key, value string) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrString, String: value}}
}

func BoolAttr(key string, value bool) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrBool, Bool: value}}
}

func Int64Attr(key string, value int64) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrInt, Int: value}}
}

func Float64Attr(key string, value float64) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrDouble, Double: value}}
}

const maxTraceValueBytes = 4096

func BytesAttr(key string, value []byte) Attribute {
	if len(value) <= maxTraceValueBytes {
		value = slices.Clone(value)
	}
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrBytes, Bytes: value}}
}

func ArrayAttr(key string, values ...AttributeValue) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrArray, Array: values}}
}

func KVListAttr(key string, values ...Attribute) Attribute {
	return Attribute{Key: key, Value: AttributeValue{Kind: AttrKVList, KVList: values}}
}

type ScopeConfig struct {
	Name       string
	Version    string
	Attributes []Attribute
}

type SpanLink struct {
	TraceID                string
	SpanID                 string
	TraceState             string
	Flags                  uint32
	Attributes             []Attribute
	DroppedAttributesCount uint32
}

type StartSpanOptions struct {
	Name       string
	Kind       SpanKind
	Parent     *SpanContext
	Attributes []Attribute
	Links      []SpanLink
}

type TracerLimits struct {
	QueueCapacity  int
	QueueBytes     int
	BatchSize      int
	BatchBytes     int
	FlushInterval  time.Duration
	MaxAttempts    int
	RetryBudget    time.Duration
	RetryBase      time.Duration
	RetryMax       time.Duration
	RequestTimeout time.Duration
	ResponseBytes  int
	MaxActiveSpans int
	RecordingBytes int
	ResourceBytes  int
	MaxSpanBytes   int
	MaxAttributes  int
	MaxEvents      int
	MaxLinks       int
	MaxValueDepth  int
	MaxValueNodes  int
	MaxKeyBytes    int
	MaxValueBytes  int
	MaxNameBytes   int
}

type TracerOptions struct {
	DSN                string
	Endpoint           string
	Endpoints          []string
	Environment        string
	Service            string
	WriteToken         string
	SampleRate         float64
	ResourceAttributes []Attribute
	Scope              *ScopeConfig
	TraceStateRules    TraceStateRules
	Limits             TracerLimits
	DisableGzip        bool
	HTTPClient         *http.Client
}

type TraceFlushResult struct {
	ConfirmedSpans   int
	RejectedSpans    int
	UnconfirmedSpans int
	PendingSpans     int
	DroppedSpans     int
	TimedOut         bool
}

type TraceDiagnostics struct {
	Closed         bool
	ActiveSpans    int
	RecordingBytes int
	QueuedSpans    int
	QueuedBytes    int
	Counts         map[string]int
}

type spanContextKey struct{}

func ContextWithSpan(ctx context.Context, sc SpanContext) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, spanContextKey{}, sc)
}

func CurrentContext(ctx context.Context) (SpanContext, bool) {
	if ctx == nil {
		return SpanContext{}, false
	}
	sc, ok := ctx.Value(spanContextKey{}).(SpanContext)
	return sc, ok
}

type otlpAnyValue struct {
	StringValue *string        `json:"stringValue,omitempty"`
	BoolValue   *bool          `json:"boolValue,omitempty"`
	IntValue    *string        `json:"intValue,omitempty"`
	DoubleValue any            `json:"doubleValue,omitempty"`
	BytesValue  *string        `json:"bytesValue,omitempty"`
	ArrayValue  *otlpArrayVal  `json:"arrayValue,omitempty"`
	KVListValue *otlpKVListVal `json:"kvlistValue,omitempty"`
}

type otlpArrayVal struct {
	Values []otlpAnyValue `json:"values"`
}

type otlpKVListVal struct {
	Values []otlpKeyValue `json:"values"`
}

type otlpKeyValue struct {
	Key   string       `json:"key"`
	Value otlpAnyValue `json:"value"`
}

type otlpStatus struct {
	Code    int32  `json:"code"`
	Message string `json:"message"`
}

type otlpSpanEvent struct {
	TimeUnixNano           string         `json:"timeUnixNano"`
	Name                   string         `json:"name"`
	Attributes             []otlpKeyValue `json:"attributes"`
	DroppedAttributesCount uint32         `json:"droppedAttributesCount"`
}

type otlpSpanLink struct {
	TraceID                string         `json:"traceId"`
	SpanID                 string         `json:"spanId"`
	TraceState             string         `json:"traceState"`
	Flags                  uint32         `json:"flags"`
	Attributes             []otlpKeyValue `json:"attributes"`
	DroppedAttributesCount uint32         `json:"droppedAttributesCount"`
}

type otlpSpan struct {
	TraceID                string          `json:"traceId"`
	SpanID                 string          `json:"spanId"`
	ParentSpanID           string          `json:"parentSpanId"`
	TraceState             string          `json:"traceState"`
	Name                   string          `json:"name"`
	Kind                   int32           `json:"kind"`
	Flags                  uint32          `json:"flags"`
	StartTimeUnixNano      string          `json:"startTimeUnixNano"`
	EndTimeUnixNano        string          `json:"endTimeUnixNano"`
	Status                 otlpStatus      `json:"status"`
	Attributes             []otlpKeyValue  `json:"attributes"`
	DroppedAttributesCount uint32          `json:"droppedAttributesCount"`
	Events                 []otlpSpanEvent `json:"events"`
	DroppedEventsCount     uint32          `json:"droppedEventsCount"`
	Links                  []otlpSpanLink  `json:"links"`
	DroppedLinksCount      uint32          `json:"droppedLinksCount"`
}

type otlpScope struct {
	Name       string         `json:"name"`
	Version    string         `json:"version"`
	Attributes []otlpKeyValue `json:"attributes"`
}

type spanQueueEntry struct {
	payload    []byte
	bytes      int
	sequence   uint64
	enqueuedAt time.Time
}

type traceBatch struct {
	entries  []*spanQueueEntry
	body     []byte
	first    time.Time
	attempts int
	unknown  bool
	readyAt  time.Time
}

type traceObserver struct {
	boundary uint64
	entries  map[*spanQueueEntry]struct{}
	result   TraceFlushResult
	forced   bool
	ch       chan struct{}
}

type attrBudget struct {
	nodes    int
	bytes    int
	maxNodes int
	maxBytes int
}

type Tracer struct {
	endpoints          []string
	environment        string
	service            string
	writeToken         string
	sampleRate         float64
	traceStateRules    TraceStateRules
	limits             TracerLimits
	useGzip            bool
	httpClient         *http.Client
	resourceAttrs      []otlpKeyValue
	resourceNodeCount  int
	scope              otlpScope
	envelopeHead       []byte
	envelopeTail       []byte
	envelopeOverhead   int
	resourceScopeBytes int

	mu             sync.Mutex
	activeSpans    int
	recordingBytes int
	counts         map[string]int
	queue          []*spanQueueEntry
	queuedBytes    int
	sequence       uint64
	batch          *traceBatch
	endpointIndex  int
	cooldownUntil  time.Time
	authFailed     bool
	closing        bool
	stopped        bool
	observers      map[*traceObserver]struct{}
	cancelInFlight context.CancelFunc
	closeStarted   bool
	closeDone      chan struct{}
	closeResult    TraceFlushResult
	wake           chan struct{}
	done           chan struct{}
}

type Span struct {
	tracer *Tracer
	ctx    SpanContext
	start  time.Time

	mu      sync.Mutex
	data    *otlpSpan
	nodes   int
	charged int
	ended   bool
}

func defaultTracerLimits(input TracerLimits) (TracerLimits, error) {
	out := TracerLimits{
		QueueCapacity:  2048,
		QueueBytes:     8388608,
		BatchSize:      256,
		BatchBytes:     1048576,
		FlushInterval:  time.Second,
		MaxAttempts:    5,
		RetryBudget:    30 * time.Second,
		RetryBase:      200 * time.Millisecond,
		RetryMax:       5 * time.Second,
		RequestTimeout: 5 * time.Second,
		ResponseBytes:  65536,
		MaxActiveSpans: 1024,
		RecordingBytes: 8388608,
		ResourceBytes:  65536,
		MaxSpanBytes:   262144,
		MaxAttributes:  128,
		MaxEvents:      128,
		MaxLinks:       128,
		MaxValueDepth:  8,
		MaxValueNodes:  4096,
		MaxKeyBytes:    128,
		MaxValueBytes:  maxTraceValueBytes,
		MaxNameBytes:   256,
	}
	if input.QueueCapacity != 0 {
		out.QueueCapacity = input.QueueCapacity
	}
	if input.QueueBytes != 0 {
		out.QueueBytes = input.QueueBytes
	}
	if input.BatchSize != 0 {
		out.BatchSize = input.BatchSize
	}
	if input.BatchBytes != 0 {
		out.BatchBytes = input.BatchBytes
	}
	if input.FlushInterval != 0 {
		out.FlushInterval = input.FlushInterval
	}
	if input.MaxAttempts != 0 {
		out.MaxAttempts = input.MaxAttempts
	}
	if input.RetryBudget != 0 {
		out.RetryBudget = input.RetryBudget
	}
	if input.RetryBase != 0 {
		out.RetryBase = input.RetryBase
	}
	if input.RetryMax != 0 {
		out.RetryMax = input.RetryMax
	}
	if input.RequestTimeout != 0 {
		out.RequestTimeout = input.RequestTimeout
	}
	if input.ResponseBytes != 0 {
		out.ResponseBytes = input.ResponseBytes
	}
	if input.MaxActiveSpans != 0 {
		out.MaxActiveSpans = input.MaxActiveSpans
	}
	if input.RecordingBytes != 0 {
		out.RecordingBytes = input.RecordingBytes
	}
	if input.ResourceBytes != 0 {
		out.ResourceBytes = input.ResourceBytes
	}
	if input.MaxSpanBytes != 0 {
		out.MaxSpanBytes = input.MaxSpanBytes
	}
	if input.MaxAttributes != 0 {
		out.MaxAttributes = input.MaxAttributes
	}
	if input.MaxEvents != 0 {
		out.MaxEvents = input.MaxEvents
	}
	if input.MaxLinks != 0 {
		out.MaxLinks = input.MaxLinks
	}
	if input.MaxValueDepth != 0 {
		out.MaxValueDepth = input.MaxValueDepth
	}
	if input.MaxValueNodes != 0 {
		out.MaxValueNodes = input.MaxValueNodes
	}
	if input.MaxKeyBytes != 0 {
		out.MaxKeyBytes = input.MaxKeyBytes
	}
	if input.MaxValueBytes != 0 {
		out.MaxValueBytes = input.MaxValueBytes
	}
	if input.MaxNameBytes != 0 {
		out.MaxNameBytes = input.MaxNameBytes
	}
	if out.QueueCapacity < 1 ||
		out.QueueBytes < out.BatchBytes ||
		out.BatchSize < 1 || out.BatchSize > 256 ||
		out.BatchBytes < 1 || out.BatchBytes > 1048576 ||
		out.FlushInterval <= 0 ||
		out.MaxAttempts < 1 || out.MaxAttempts > 5 ||
		out.RetryBudget <= 0 || out.RetryBudget > 30*time.Second ||
		out.RetryBase <= 0 ||
		out.RetryMax <= 0 ||
		out.RequestTimeout <= 0 ||
		out.ResponseBytes < 1 ||
		out.MaxActiveSpans < 1 ||
		out.RecordingBytes < 1 ||
		out.ResourceBytes < 1 ||
		out.MaxSpanBytes < 1 || out.MaxSpanBytes > 262144 ||
		out.MaxAttributes < 1 || out.MaxAttributes > 128 ||
		out.MaxEvents < 1 || out.MaxEvents > 128 ||
		out.MaxLinks < 1 || out.MaxLinks > 128 ||
		out.MaxValueDepth < 1 || out.MaxValueDepth > 8 ||
		out.MaxValueNodes < 1 || out.MaxValueNodes > 4096 ||
		out.MaxKeyBytes < 1 || out.MaxKeyBytes > 128 ||
		out.MaxValueBytes < 1 || out.MaxValueBytes > maxTraceValueBytes ||
		out.MaxNameBytes < 1 || out.MaxNameBytes > 256 {
		return TracerLimits{}, errInvalidConfig
	}
	return out, nil
}

func otlpAnyValueNodes(v otlpAnyValue) int {
	total := 1
	if v.ArrayValue != nil {
		for _, item := range v.ArrayValue.Values {
			total += otlpAnyValueNodes(item)
		}
	}
	if v.KVListValue != nil {
		for _, item := range v.KVListValue.Values {
			total += otlpAnyValueNodes(item.Value)
		}
	}
	return total
}

func convertAttrValue(v AttributeValue, depth int, limits TracerLimits, budget *attrBudget) (otlpAnyValue, error) {
	if depth > limits.MaxValueDepth {
		return otlpAnyValue{}, errInvalidConfig
	}
	budget.nodes++
	if budget.nodes > budget.maxNodes {
		return otlpAnyValue{}, errInvalidConfig
	}
	budget.bytes += 32
	if budget.bytes > budget.maxBytes {
		return otlpAnyValue{}, errInvalidConfig
	}
	switch v.Kind {
	case AttrEmpty, "":
		return otlpAnyValue{}, nil
	case AttrString:
		if !validText(v.String, 0, limits.MaxValueBytes) {
			return otlpAnyValue{}, errInvalidConfig
		}
		budget.bytes += len(v.String) + 2
		if budget.bytes > budget.maxBytes {
			return otlpAnyValue{}, errInvalidConfig
		}
		s := v.String
		return otlpAnyValue{StringValue: &s}, nil
	case AttrBool:
		b := v.Bool
		return otlpAnyValue{BoolValue: &b}, nil
	case AttrInt:
		s := strconv.FormatInt(v.Int, 10)
		budget.bytes += len(s) + 2
		if budget.bytes > budget.maxBytes {
			return otlpAnyValue{}, errInvalidConfig
		}
		return otlpAnyValue{IntValue: &s}, nil
	case AttrDouble:
		var encoded any = v.Double
		switch {
		case math.IsNaN(v.Double):
			encoded = "NaN"
		case math.IsInf(v.Double, 1):
			encoded = "Infinity"
		case math.IsInf(v.Double, -1):
			encoded = "-Infinity"
		}
		return otlpAnyValue{DoubleValue: encoded}, nil
	case AttrBytes:
		if len(v.Bytes) > limits.MaxValueBytes {
			return otlpAnyValue{}, errInvalidConfig
		}
		encoded := base64.StdEncoding.EncodeToString(v.Bytes)
		budget.bytes += len(encoded) + 2
		if budget.bytes > budget.maxBytes {
			return otlpAnyValue{}, errInvalidConfig
		}
		return otlpAnyValue{BytesValue: &encoded}, nil
	case AttrArray:
		if len(v.Array) > budget.maxNodes-budget.nodes || len(v.Array) > (budget.maxBytes-budget.bytes)/32 {
			return otlpAnyValue{}, errInvalidConfig
		}
		values := make([]otlpAnyValue, len(v.Array))
		for i, item := range v.Array {
			converted, err := convertAttrValue(item, depth+1, limits, budget)
			if err != nil {
				return otlpAnyValue{}, err
			}
			values[i] = converted
		}
		return otlpAnyValue{ArrayValue: &otlpArrayVal{Values: values}}, nil
	case AttrKVList:
		converted, err := convertAttributes(v.KVList, depth+1, limits, budget)
		if err != nil {
			return otlpAnyValue{}, err
		}
		return otlpAnyValue{KVListValue: &otlpKVListVal{Values: converted}}, nil
	default:
		return otlpAnyValue{}, errInvalidConfig
	}
}

func convertAttributes(attrs []Attribute, depth int, limits TracerLimits, budget *attrBudget) ([]otlpKeyValue, error) {
	if len(attrs) > limits.MaxAttributes {
		return nil, errInvalidConfig
	}
	seen := make(map[string]struct{}, len(attrs))
	out := make([]otlpKeyValue, 0, len(attrs))
	for _, attr := range attrs {
		if !validText(attr.Key, 1, limits.MaxKeyBytes) {
			return nil, errInvalidConfig
		}
		if _, dup := seen[attr.Key]; dup {
			return nil, errInvalidConfig
		}
		seen[attr.Key] = struct{}{}
		budget.bytes += len(attr.Key) + 16
		if budget.bytes > budget.maxBytes {
			return nil, errInvalidConfig
		}
		val, err := convertAttrValue(attr.Value, depth, limits, budget)
		if err != nil {
			return nil, err
		}
		out = append(out, otlpKeyValue{Key: attr.Key, Value: val})
	}
	return out, nil
}

func NewTracer(options TracerOptions) (*Tracer, error) {
	if options.DSN != "" {
		parsed, err := ParseDSN(options.DSN)
		if err != nil {
			return nil, err
		}
		if len(options.Endpoints) == 0 && options.Endpoint == "" {
			options.Endpoints = []string{parsed.Endpoint}
		}
		if options.WriteToken == "" {
			options.WriteToken = parsed.Token
		}
		if options.Environment == "" {
			options.Environment = parsed.Environment
		}
		if options.Service == "" {
			options.Service = parsed.Service
		}
	}
	if len(options.Endpoints) == 0 && options.Endpoint != "" {
		options.Endpoints = []string{options.Endpoint}
	}
	if len(options.Endpoints) < 1 || len(options.Endpoints) > 8 {
		return nil, errInvalidConfig
	}
	if !validWriteToken(options.WriteToken) {
		return nil, errInvalidConfig
	}
	if math.IsNaN(options.SampleRate) || options.SampleRate < 0 || options.SampleRate > 1 {
		return nil, errInvalidConfig
	}
	if !validText(options.Service, 1, 64) || !validText(options.Environment, 1, 32) {
		return nil, errInvalidConfig
	}
	endpoints := make([]string, len(options.Endpoints))
	for i, ep := range options.Endpoints {
		validated, err := validateEndpointURL(ep, true)
		if err != nil {
			return nil, err
		}
		endpoints[i] = resolveTracesEndpoint(validated)
	}
	rules, err := validateTraceStateRules(options.TraceStateRules)
	if err != nil {
		return nil, err
	}
	limits, err := defaultTracerLimits(options.Limits)
	if err != nil {
		return nil, err
	}
	resBudget := attrBudget{maxNodes: limits.MaxValueNodes, maxBytes: limits.ResourceBytes}
	userRes, err := convertAttributes(options.ResourceAttributes, 0, limits, &resBudget)
	if err != nil {
		return nil, err
	}
	for _, attr := range userRes {
		if attr.Key == "service.name" || attr.Key == "deployment.environment.name" {
			return nil, errInvalidConfig
		}
	}
	reqRes, err := convertAttributes([]Attribute{
		StringAttr("service.name", options.Service),
		StringAttr("deployment.environment.name", options.Environment),
	}, 0, limits, &resBudget)
	if err != nil {
		return nil, err
	}
	if len(userRes)+len(reqRes) > limits.MaxAttributes {
		return nil, errInvalidConfig
	}
	resourceAttrs := append(userRes, reqRes...)
	scopeName := "oneaster.manual"
	scopeVersion := "1"
	var scopeInputAttrs []Attribute
	if options.Scope != nil {
		if options.Scope.Name != "" {
			scopeName = options.Scope.Name
		}
		if options.Scope.Version != "" {
			scopeVersion = options.Scope.Version
		}
		scopeInputAttrs = options.Scope.Attributes
	}
	if !validText(scopeName, 1, limits.MaxNameBytes) || !validText(scopeVersion, 0, limits.MaxNameBytes) {
		return nil, errInvalidConfig
	}
	scopeAttrs, err := convertAttributes(scopeInputAttrs, 0, limits, &resBudget)
	if err != nil {
		return nil, err
	}
	scope := otlpScope{
		Name:       scopeName,
		Version:    scopeVersion,
		Attributes: scopeAttrs,
	}
	resJSON, err := marshalCompact(resourceAttrs)
	if err != nil {
		return nil, err
	}
	scopeJSON, err := marshalCompact(scope)
	if err != nil {
		return nil, err
	}
	if len(resJSON)+len(scopeJSON) > limits.ResourceBytes {
		return nil, errInvalidConfig
	}
	head := []byte(`{"resourceSpans":[{"resource":{"attributes":` + string(resJSON) + `},"scopeSpans":[{"scope":` + string(scopeJSON) + `,"spans":[`)
	tail := []byte(`]}]}]}`)
	if len(head)+len(tail) >= limits.BatchBytes {
		return nil, errInvalidConfig
	}
	tracer := &Tracer{
		endpoints:          endpoints,
		environment:        options.Environment,
		service:            options.Service,
		writeToken:         options.WriteToken,
		sampleRate:         options.SampleRate,
		traceStateRules:    rules,
		limits:             limits,
		useGzip:            !options.DisableGzip,
		httpClient:         newHTTPClient(options.HTTPClient),
		resourceAttrs:      resourceAttrs,
		resourceNodeCount:  resBudget.nodes,
		scope:              scope,
		envelopeHead:       head,
		envelopeTail:       tail,
		envelopeOverhead:   len(head) + len(tail),
		resourceScopeBytes: len(resJSON) + len(scopeJSON),
		counts:             make(map[string]int),
		observers:          make(map[*traceObserver]struct{}),
		closeDone:          make(chan struct{}),
		wake:               make(chan struct{}, 1),
		done:               make(chan struct{}),
	}
	go tracer.loop()
	return tracer, nil
}

func (t *Tracer) StartSpan(ctx context.Context, opts StartSpanOptions) (context.Context, *Span) {
	var parent *SpanContext
	var candidate *SpanContext
	if opts.Parent != nil {
		candidate = opts.Parent
	} else if current, ok := CurrentContext(ctx); ok {
		candidate = &current
	}
	if candidate != nil {
		if valid, err := ValidateSpanContext(*candidate, t.traceStateRules); err == nil {
			parent = &valid
		} else {
			t.incCount("invalid_parent", 1)
		}
	}
	var traceID string
	var flags byte
	traceState := ""
	if parent != nil {
		traceID = parent.TraceID
		flags = parent.TraceFlags
		traceState = parent.TraceState
	} else {
		traceID = randomHexID(16)
		if Sampled(traceID, t.sampleRate) {
			flags = 1
		}
	}
	sc := SpanContext{
		TraceID:    traceID,
		SpanID:     randomHexID(8),
		TraceFlags: flags,
		TraceState: traceState,
		IsRemote:   false,
	}
	started := time.Now()
	span := &Span{
		tracer: t,
		ctx:    sc,
		start:  started,
	}
	derivedCtx := ContextWithSpan(ctx, sc)

	t.mu.Lock()
	if t.closing || t.stopped {
		t.counts["closing"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if t.authFailed {
		t.counts["authorization"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if (flags & 1) == 0 {
		t.counts["sampled_out"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if t.activeSpans >= t.limits.MaxActiveSpans {
		t.counts["active_spans"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	remainingRec := t.limits.RecordingBytes - t.recordingBytes
	t.mu.Unlock()

	if !validText(opts.Name, 1, t.limits.MaxNameBytes) {
		t.incCount("invalid_span", 1)
		return derivedCtx, span
	}
	kind := opts.Kind
	if kind == SpanKindUnspecified {
		kind = SpanKindInternal
	}
	startNs := strconv.FormatInt(started.UnixNano(), 10)
	parentID := ""
	if parent != nil {
		parentID = parent.SpanID
	}
	data := &otlpSpan{
		TraceID:           traceID,
		SpanID:            sc.SpanID,
		ParentSpanID:      parentID,
		TraceState:        traceState,
		Name:              opts.Name,
		Kind:              int32(kind),
		Flags:             uint32(flags),
		StartTimeUnixNano: startNs,
		EndTimeUnixNano:   startNs,
		Status:            otlpStatus{Code: int32(StatusUnset), Message: ""},
		Attributes:        []otlpKeyValue{},
		Events:            []otlpSpanEvent{},
		Links:             []otlpSpanLink{},
	}
	baseBytes, err := marshalCompact(data)
	if err != nil {
		return derivedCtx, span
	}
	maxInitial := t.limits.MaxSpanBytes
	if remainingRec < maxInitial {
		maxInitial = remainingRec
	}
	maxInitial -= len(baseBytes)
	if maxInitial < 0 {
		maxInitial = 0
	}
	initBudget := attrBudget{
		nodes:    t.resourceNodeCount,
		maxNodes: t.limits.MaxValueNodes,
		maxBytes: maxInitial,
	}
	if len(opts.Attributes) > 0 {
		nextBudget := initBudget
		attrs, attrErr := convertAttributes(opts.Attributes, 0, t.limits, &nextBudget)
		if attrErr != nil {
			data.DroppedAttributesCount = cappedAddUint32(data.DroppedAttributesCount, len(opts.Attributes))
			t.incCount("invalid_attributes", 1)
		} else {
			data.Attributes = attrs
			initBudget = nextBudget
		}
	}
	if len(opts.Links) > t.limits.MaxLinks {
		data.DroppedLinksCount = cappedAddUint32(data.DroppedLinksCount, len(opts.Links))
		t.incCount("invalid_links", 1)
	} else {
		for _, link := range opts.Links {
			linkCtx, linkErr := ValidateSpanContext(SpanContext{
				TraceID:    link.TraceID,
				SpanID:     link.SpanID,
				TraceFlags: byte(link.Flags & 0xff),
				TraceState: link.TraceState,
				IsRemote:   true,
			}, t.traceStateRules)
			if linkErr != nil {
				data.DroppedLinksCount = cappedAddUint32(data.DroppedLinksCount, 1)
				t.incCount("invalid_links", 1)
				continue
			}
			nextBudget := initBudget
			linkAttrs, attrErr := convertAttributes(link.Attributes, 0, t.limits, &nextBudget)
			if attrErr != nil {
				data.DroppedLinksCount = cappedAddUint32(data.DroppedLinksCount, 1)
				t.incCount("invalid_links", 1)
				continue
			}
			initBudget = nextBudget
			data.Links = append(data.Links, otlpSpanLink{
				TraceID:                linkCtx.TraceID,
				SpanID:                 linkCtx.SpanID,
				TraceState:             linkCtx.TraceState,
				Flags:                  link.Flags,
				Attributes:             linkAttrs,
				DroppedAttributesCount: link.DroppedAttributesCount,
			})
		}
	}
	encoded, err := marshalCompact(data)
	if err != nil {
		return derivedCtx, span
	}
	size := len(encoded)
	t.mu.Lock()
	if t.authFailed {
		t.counts["authorization"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if t.closing || t.stopped {
		t.counts["closing"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if t.activeSpans >= t.limits.MaxActiveSpans {
		t.counts["active_spans"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	if size+t.resourceScopeBytes > t.limits.MaxSpanBytes || t.recordingBytes+size > t.limits.RecordingBytes {
		t.counts["recording_bytes"]++
		t.mu.Unlock()
		return derivedCtx, span
	}
	t.activeSpans++
	t.recordingBytes += size
	t.mu.Unlock()

	span.data = data
	span.nodes = initBudget.nodes
	span.charged = size
	return derivedCtx, span
}

func (t *Tracer) WithSpan(ctx context.Context, opts StartSpanOptions, fn func(context.Context, *Span) error) error {
	spanCtx, span := t.StartSpan(ctx, opts)
	defer func() {
		if recovered := recover(); recovered != nil {
			span.SetStatus(StatusError, "panic")
			span.End()
			panic(recovered)
		}
		span.End()
	}()
	err := fn(spanCtx, span)
	if err != nil {
		span.SetStatus(StatusError, "")
	}
	return err
}

func (s *Span) Context() SpanContext {
	return s.ctx
}

func (s *Span) recordingLocked() bool {
	if s.ended || s.data == nil {
		return false
	}
	s.tracer.mu.Lock()
	defer s.tracer.mu.Unlock()
	return !s.tracer.closing && !s.tracer.stopped && !s.tracer.authFailed
}

func (s *Span) bumpDroppedLocked(field *uint32) {
	prev := *field
	*field = cappedAddUint32(prev, 1)
	if *field == prev {
		return
	}
	if !s.commitUpdateLocked(s.nodes) {
		*field = prev
	}
}

func (s *Span) SetAttribute(attr Attribute) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.recordingLocked() {
		return
	}
	if !validText(attr.Key, 1, s.tracer.limits.MaxKeyBytes) {
		s.bumpDroppedLocked(&s.data.DroppedAttributesCount)
		s.tracer.incCount("invalid_attributes", 1)
		return
	}
	replaced := -1
	baseNodes := s.nodes
	for i, existing := range s.data.Attributes {
		if existing.Key == attr.Key {
			replaced = i
			baseNodes -= otlpAnyValueNodes(existing.Value)
			if baseNodes < s.tracer.resourceNodeCount {
				baseNodes = s.tracer.resourceNodeCount
			}
			break
		}
	}
	if replaced < 0 && len(s.data.Attributes) >= s.tracer.limits.MaxAttributes {
		s.bumpDroppedLocked(&s.data.DroppedAttributesCount)
		s.tracer.incCount("dropped_attributes", 1)
		return
	}
	b := attrBudget{
		nodes:    baseNodes,
		maxNodes: s.tracer.limits.MaxValueNodes,
		maxBytes: s.tracer.limits.MaxSpanBytes,
	}
	val, err := convertAttrValue(attr.Value, 0, s.tracer.limits, &b)
	if err != nil {
		s.bumpDroppedLocked(&s.data.DroppedAttributesCount)
		s.tracer.incCount("invalid_attributes", 1)
		return
	}
	prevAttrs := slices.Clone(s.data.Attributes)
	if replaced >= 0 {
		s.data.Attributes[replaced] = otlpKeyValue{Key: attr.Key, Value: val}
	} else {
		s.data.Attributes = append(s.data.Attributes, otlpKeyValue{Key: attr.Key, Value: val})
	}
	if !s.commitUpdateLocked(b.nodes) {
		s.data.Attributes = prevAttrs
		s.bumpDroppedLocked(&s.data.DroppedAttributesCount)
	}
}

func (s *Span) AddEvent(name string, attrs ...Attribute) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.recordingLocked() {
		return
	}
	if !validText(name, 1, s.tracer.limits.MaxNameBytes) {
		s.bumpDroppedLocked(&s.data.DroppedEventsCount)
		s.tracer.incCount("invalid_events", 1)
		return
	}
	if len(s.data.Events) >= s.tracer.limits.MaxEvents {
		s.bumpDroppedLocked(&s.data.DroppedEventsCount)
		s.tracer.incCount("dropped_events", 1)
		return
	}
	b := attrBudget{
		nodes:    s.nodes,
		maxNodes: s.tracer.limits.MaxValueNodes,
		maxBytes: s.tracer.limits.MaxSpanBytes,
	}
	converted, err := convertAttributes(attrs, 0, s.tracer.limits, &b)
	if err != nil {
		s.bumpDroppedLocked(&s.data.DroppedEventsCount)
		s.tracer.incCount("invalid_events", 1)
		return
	}
	elapsed := time.Since(s.start)
	if elapsed < 0 {
		elapsed = 0
	}
	evTime := s.start.Add(elapsed).UnixNano()
	prevEvents := slices.Clone(s.data.Events)
	s.data.Events = append(s.data.Events, otlpSpanEvent{
		TimeUnixNano:           strconv.FormatInt(evTime, 10),
		Name:                   name,
		Attributes:             converted,
		DroppedAttributesCount: 0,
	})
	if !s.commitUpdateLocked(b.nodes) {
		s.data.Events = prevEvents
		s.bumpDroppedLocked(&s.data.DroppedEventsCount)
	}
}

func (s *Span) SetStatus(code StatusCode, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.recordingLocked() {
		return
	}
	if code != StatusUnset && code != StatusOk && code != StatusError {
		return
	}
	msg := ""
	if code == StatusError && validText(message, 0, s.tracer.limits.MaxNameBytes) {
		msg = message
	}
	prev := s.data.Status
	s.data.Status = otlpStatus{Code: int32(code), Message: msg}
	if !s.commitUpdateLocked(s.nodes) {
		s.data.Status = prev
	}
}

func (s *Span) End() {
	s.mu.Lock()
	if s.ended {
		s.mu.Unlock()
		return
	}
	s.ended = true
	data := s.data
	charged := s.charged
	s.data = nil
	s.charged = 0
	s.mu.Unlock()

	if data == nil {
		return
	}
	elapsed := time.Since(s.start)
	if elapsed < 0 {
		elapsed = 0
	}
	endNs := s.start.Add(elapsed).UnixNano()
	if endNs < s.start.UnixNano() {
		endNs = s.start.UnixNano()
	}
	data.EndTimeUnixNano = strconv.FormatInt(endNs, 10)
	encoded, err := marshalCompact(data)

	s.tracer.mu.Lock()
	if charged > 0 {
		s.tracer.recordingBytes -= charged
		s.tracer.activeSpans--
	}
	if err != nil || len(encoded)+s.tracer.resourceScopeBytes > s.tracer.limits.MaxSpanBytes {
		s.tracer.counts["dropped"]++
		s.tracer.mu.Unlock()
		return
	}
	if s.tracer.authFailed {
		s.tracer.counts["authorization"]++
		s.tracer.mu.Unlock()
		return
	}
	if s.tracer.closing || s.tracer.stopped {
		s.tracer.counts["dropped"]++
		s.tracer.mu.Unlock()
		return
	}
	if len(s.tracer.queue) >= s.tracer.limits.QueueCapacity || s.tracer.queuedBytes+len(encoded) > s.tracer.limits.QueueBytes {
		s.tracer.counts["dropped"]++
		s.tracer.mu.Unlock()
		return
	}
	s.tracer.sequence++
	s.tracer.queue = append(s.tracer.queue, &spanQueueEntry{
		payload:    encoded,
		bytes:      len(encoded),
		sequence:   s.tracer.sequence,
		enqueuedAt: time.Now(),
	})
	s.tracer.queuedBytes += len(encoded)
	s.tracer.signalWorker()
	s.tracer.mu.Unlock()
}

func (s *Span) commitUpdateLocked(nextNodes int) bool {
	if nextNodes > s.tracer.limits.MaxValueNodes {
		s.tracer.incCount("recording_nodes", 1)
		return false
	}
	encoded, err := marshalCompact(s.data)
	if err != nil {
		return false
	}
	size := len(encoded)
	s.tracer.mu.Lock()
	defer s.tracer.mu.Unlock()
	if s.tracer.authFailed || s.tracer.closing || s.tracer.stopped {
		return false
	}
	if size+s.tracer.resourceScopeBytes > s.tracer.limits.MaxSpanBytes || s.tracer.recordingBytes-s.charged+size > s.tracer.limits.RecordingBytes {
		s.tracer.counts["recording_bytes"]++
		return false
	}
	s.tracer.recordingBytes += size - s.charged
	s.charged = size
	s.nodes = nextNodes
	return true
}

func (t *Tracer) Flush(ctx context.Context) TraceFlushResult {
	if ctx == nil {
		ctx = context.Background()
	}
	t.mu.Lock()
	if t.stopped {
		t.mu.Unlock()
		return TraceFlushResult{}
	}
	if len(t.queue) == 0 {
		t.mu.Unlock()
		return TraceFlushResult{}
	}
	entries := make(map[*spanQueueEntry]struct{}, len(t.queue))
	var boundary uint64
	for _, e := range t.queue {
		entries[e] = struct{}{}
		if e.sequence > boundary {
			boundary = e.sequence
		}
	}
	obs := &traceObserver{
		boundary: boundary,
		entries:  entries,
		ch:       make(chan struct{}, 1),
	}
	t.observers[obs] = struct{}{}
	t.signalWorker()
	t.mu.Unlock()

	defer func() {
		t.mu.Lock()
		delete(t.observers, obs)
		t.mu.Unlock()
	}()

	for {
		t.mu.Lock()
		if len(obs.entries) == 0 || t.stopped {
			res := obs.result
			res.PendingSpans = len(obs.entries)
			res.TimedOut = obs.forced || len(obs.entries) > 0
			t.mu.Unlock()
			return res
		}
		t.mu.Unlock()

		select {
		case <-obs.ch:
		case <-t.done:
			t.mu.Lock()
			res := obs.result
			res.PendingSpans = len(obs.entries)
			res.TimedOut = obs.forced || len(obs.entries) > 0
			t.mu.Unlock()
			return res
		case <-ctx.Done():
			t.mu.Lock()
			res := obs.result
			res.PendingSpans = len(obs.entries)
			res.TimedOut = obs.forced || len(obs.entries) > 0
			t.mu.Unlock()
			return res
		}
	}
}

func (t *Tracer) Close(ctx context.Context) TraceFlushResult {
	if ctx == nil {
		ctx = context.Background()
	}
	t.mu.Lock()
	if t.closeStarted {
		doneCh := t.closeDone
		t.mu.Unlock()
		select {
		case <-doneCh:
			t.mu.Lock()
			res := t.closeResult
			t.mu.Unlock()
			return res
		case <-ctx.Done():
			return TraceFlushResult{TimedOut: true}
		}
	}
	t.closeStarted = true
	t.closing = true
	entries := make(map[*spanQueueEntry]struct{}, len(t.queue))
	var boundary uint64
	for _, e := range t.queue {
		entries[e] = struct{}{}
		if e.sequence > boundary {
			boundary = e.sequence
		}
	}
	obs := &traceObserver{
		boundary: boundary,
		entries:  entries,
		ch:       make(chan struct{}, 1),
	}
	t.observers[obs] = struct{}{}
	t.signalWorker()
	t.mu.Unlock()

	defer func() {
		t.mu.Lock()
		delete(t.observers, obs)
		t.mu.Unlock()
		close(t.closeDone)
	}()

	for {
		t.mu.Lock()
		if len(obs.entries) == 0 || len(t.queue) == 0 {
			t.stopped = true
			if t.cancelInFlight != nil {
				t.cancelInFlight()
			}
			t.signalWorker()
			t.mu.Unlock()
			<-t.done
			t.mu.Lock()
			t.writeToken = ""
			res := obs.result
			res.PendingSpans = len(obs.entries)
			t.closeResult = res
			t.mu.Unlock()
			return res
		}
		t.mu.Unlock()

		select {
		case <-obs.ch:
		case <-t.done:
			t.mu.Lock()
			t.writeToken = ""
			res := obs.result
			res.PendingSpans = len(obs.entries)
			res.TimedOut = len(obs.entries) > 0
			t.closeResult = res
			t.mu.Unlock()
			return res
		case <-ctx.Done():
			t.mu.Lock()
			pendingBefore := len(obs.entries)
			t.stopped = true
			wasInFlight := t.cancelInFlight != nil
			if t.cancelInFlight != nil {
				t.cancelInFlight()
			}
			for other := range t.observers {
				if other != obs && len(other.entries) > 0 {
					other.forced = true
				}
			}
			if t.batch != nil {
				isUnknown := t.batch.unknown || wasInFlight
				for _, e := range t.batch.entries {
					if isUnknown {
						t.settleLocked([]*spanQueueEntry{e}, 0, 0, 1, 0)
					} else {
						t.settleLocked([]*spanQueueEntry{e}, 0, 0, 0, 1)
					}
				}
				t.batch = nil
			}
			for _, e := range slices.Clone(t.queue) {
				t.settleLocked([]*spanQueueEntry{e}, 0, 0, 0, 1)
			}
			t.notifyObserversLocked()
			t.signalWorker()
			res := obs.result
			res.PendingSpans = len(obs.entries)
			res.TimedOut = pendingBefore > 0
			t.closeResult = res
			t.mu.Unlock()
			<-t.done
			t.mu.Lock()
			t.writeToken = ""
			t.mu.Unlock()
			return res
		}
	}
}

func (t *Tracer) Diagnostics() TraceDiagnostics {
	t.mu.Lock()
	defer t.mu.Unlock()
	counts := make(map[string]int, len(t.counts))
	for k, v := range t.counts {
		counts[k] = v
	}
	return TraceDiagnostics{
		Closed:         t.closing || t.stopped,
		ActiveSpans:    t.activeSpans,
		RecordingBytes: t.recordingBytes,
		QueuedSpans:    len(t.queue),
		QueuedBytes:    t.queuedBytes,
		Counts:         counts,
	}
}

func (t *Tracer) incCount(key string, amount int) {
	if amount == 0 {
		return
	}
	t.mu.Lock()
	t.counts[key] += amount
	t.mu.Unlock()
}

func (t *Tracer) signalWorker() {
	select {
	case t.wake <- struct{}{}:
	default:
	}
}

func (t *Tracer) notifyObserversLocked() {
	for obs := range t.observers {
		select {
		case obs.ch <- struct{}{}:
		default:
		}
	}
}

func (t *Tracer) settleLocked(entries []*spanQueueEntry, confirmed, rejected, unconfirmed, dropped int) {
	for obs := range t.observers {
		allOwned := len(entries) > 0
		for _, e := range entries {
			if _, ok := obs.entries[e]; !ok {
				allOwned = false
				break
			}
		}
		if allOwned {
			obs.result.ConfirmedSpans += confirmed
			obs.result.RejectedSpans += rejected
			obs.result.UnconfirmedSpans += unconfirmed
			obs.result.DroppedSpans += dropped
			for _, e := range entries {
				delete(obs.entries, e)
			}
		}
	}
	toRemove := make(map[*spanQueueEntry]struct{}, len(entries))
	for _, e := range entries {
		toRemove[e] = struct{}{}
	}
	kept := t.queue[:0]
	for _, e := range t.queue {
		if _, rm := toRemove[e]; rm {
			t.queuedBytes -= e.bytes
		} else {
			kept = append(kept, e)
		}
	}
	clear(t.queue[len(kept):])
	t.queue = kept
	if confirmed > 0 {
		t.counts["confirmed"] += confirmed
	}
	if rejected > 0 {
		t.counts["rejected"] += rejected
	}
	if unconfirmed > 0 {
		t.counts["unconfirmed"] += unconfirmed
	}
	if dropped > 0 {
		t.counts["dropped"] += dropped
	}
	t.notifyObserversLocked()
	for obs := range t.observers {
		if len(obs.entries) == 0 {
			delete(t.observers, obs)
		}
	}
}

func (t *Tracer) loop() {
	defer close(t.done)
	for {
		t.mu.Lock()
		if t.stopped {
			t.mu.Unlock()
			return
		}
		now := time.Now()
		if len(t.queue) == 0 {
			if t.closing {
				t.stopped = true
				t.notifyObserversLocked()
				t.mu.Unlock()
				return
			}
			t.mu.Unlock()
			<-t.wake
			continue
		}
		wait := t.waitUntilReadyLocked(now)
		if wait > 0 {
			t.mu.Unlock()
			timer := time.NewTimer(wait)
			select {
			case <-t.wake:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			case <-timer.C:
			}
			continue
		}
		if t.batch == nil {
			if !t.buildNextBatchLocked(now) {
				t.mu.Unlock()
				continue
			}
		}
		current := t.batch
		if now.Sub(current.first) >= t.limits.RetryBudget || current.attempts >= t.limits.MaxAttempts {
			if current.unknown {
				t.settleLocked(current.entries, 0, 0, len(current.entries), 0)
			} else {
				t.settleLocked(current.entries, 0, 0, 0, len(current.entries))
			}
			t.batch = nil
			t.mu.Unlock()
			continue
		}
		current.attempts++
		cutoff := t.limits.RequestTimeout
		rem := t.limits.RetryBudget - now.Sub(current.first)
		if rem < cutoff {
			cutoff = rem
		}
		if cutoff < time.Millisecond {
			cutoff = time.Millisecond
		}
		ep := t.endpoints[t.endpointIndex]
		body := current.body
		spanCount := len(current.entries)
		reqCtx, cancel := context.WithTimeout(context.Background(), cutoff)
		t.cancelInFlight = cancel
		t.mu.Unlock()

		status, rejected, retryAfter, unknown := t.sendTraceBatch(reqCtx, ep, body, spanCount)
		cancel()

		t.mu.Lock()
		t.cancelInFlight = nil
		if t.stopped {
			t.mu.Unlock()
			return
		}
		if status == http.StatusOK && !unknown {
			t.settleLocked(current.entries, spanCount-rejected, rejected, 0, 0)
			t.batch = nil
			t.mu.Unlock()
			continue
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			t.authFailed = true
			if current.unknown {
				t.settleLocked(current.entries, 0, 0, spanCount, 0)
			} else {
				t.settleLocked(current.entries, 0, spanCount, 0, 0)
			}
			t.batch = nil
			for _, e := range slices.Clone(t.queue) {
				t.settleLocked([]*spanQueueEntry{e}, 0, 0, 0, 1)
				t.counts["authorization"]++
			}
			t.mu.Unlock()
			continue
		}
		if status != 0 && status != http.StatusTooManyRequests && !unknown {
			if current.unknown {
				t.settleLocked(current.entries, 0, 0, spanCount, 0)
			} else {
				t.settleLocked(current.entries, 0, spanCount, 0, 0)
			}
			t.batch = nil
			t.mu.Unlock()
			continue
		}
		current.unknown = current.unknown || unknown
		if status != http.StatusTooManyRequests {
			t.endpointIndex = (t.endpointIndex + 1) % len(t.endpoints)
		}
		backoff := float64(t.limits.RetryBase) * math.Pow(2, float64(current.attempts-1))
		if backoff > float64(t.limits.RetryMax) {
			backoff = float64(t.limits.RetryMax)
		}
		delay := time.Duration(rand.Float64() * backoff)
		if retryAfter > delay {
			delay = retryAfter
		}
		delay = clampRetryDuration(delay)
		after := time.Now()
		current.readyAt = after.Add(delay)
		if status == http.StatusTooManyRequests && current.readyAt.After(t.cooldownUntil) {
			t.cooldownUntil = current.readyAt
		}
		if current.readyAt.Sub(current.first) >= t.limits.RetryBudget || current.attempts >= t.limits.MaxAttempts {
			if current.unknown {
				t.settleLocked(current.entries, 0, 0, spanCount, 0)
			} else {
				t.settleLocked(current.entries, 0, 0, 0, spanCount)
			}
			t.batch = nil
		}
		t.mu.Unlock()
	}
}

func (t *Tracer) waitUntilReadyLocked(now time.Time) time.Duration {
	ready := t.cooldownUntil
	if t.batch != nil && t.batch.readyAt.After(ready) {
		ready = t.batch.readyAt
	}
	hasPendingObserver := false
	for obs := range t.observers {
		if len(obs.entries) > 0 {
			hasPendingObserver = true
			break
		}
	}
	if t.batch == nil && !t.closing && !hasPendingObserver && len(t.queue) < t.limits.BatchSize && t.queuedBytes+t.envelopeOverhead < t.limits.BatchBytes {
		flushTarget := t.queue[0].enqueuedAt.Add(t.limits.FlushInterval)
		if flushTarget.After(ready) {
			ready = flushTarget
		}
	}
	if t.batch != nil {
		expiry := t.batch.first.Add(t.limits.RetryBudget)
		if ready.After(expiry) {
			ready = expiry
		}
	}
	if !ready.After(now) {
		return 0
	}
	return ready.Sub(now)
}

func (t *Tracer) buildNextBatchLocked(now time.Time) bool {
	var boundary uint64 = math.MaxUint64
	for obs := range t.observers {
		if len(obs.entries) > 0 && obs.boundary < boundary {
			boundary = obs.boundary
		}
	}
	entries := make([]*spanQueueEntry, 0, min(len(t.queue), t.limits.BatchSize))
	var buf bytes.Buffer
	buf.Write(t.envelopeHead)
	totalBytes := t.envelopeOverhead
	for _, item := range t.queue {
		if len(entries) >= t.limits.BatchSize || (len(entries) > 0 && item.sequence > boundary) {
			break
		}
		addBytes := len(item.payload)
		if len(entries) > 0 {
			addBytes++
		}
		if totalBytes+addBytes > t.limits.BatchBytes {
			if len(entries) == 0 {
				t.settleLocked([]*spanQueueEntry{item}, 0, 0, 0, 1)
			}
			break
		}
		if len(entries) > 0 {
			buf.WriteByte(',')
		}
		buf.Write(item.payload)
		entries = append(entries, item)
		totalBytes += addBytes
	}
	if len(entries) == 0 {
		return false
	}
	buf.Write(t.envelopeTail)
	t.batch = &traceBatch{
		entries: entries,
		body:    buf.Bytes(),
		first:   now,
	}
	return true
}

func (t *Tracer) sendTraceBatch(ctx context.Context, endpoint string, body []byte, spanCount int) (status int, rejected int, retryAfter time.Duration, unknown bool) {
	wireBody := body
	contentEncoding := ""
	if t.useGzip {
		var compressed bytes.Buffer
		gz := gzip.NewWriter(&compressed)
		if _, err := gz.Write(body); err == nil {
			if err := gz.Close(); err == nil && compressed.Len() <= t.limits.BatchBytes {
				wireBody = compressed.Bytes()
				contentEncoding = "gzip"
			}
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(wireBody))
	if err != nil {
		return 0, 0, 0, true
	}
	req.Header.Set("Authorization", "Bearer "+t.writeToken)
	req.Header.Set("X-OneAster-Environment", t.environment)
	req.Header.Set("Content-Type", "application/json")
	if contentEncoding != "" {
		req.Header.Set("Content-Encoding", contentEncoding)
	}
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return 0, 0, 0, true
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		raw, err := readBounded(ctx, resp.Body, t.limits.ResponseBytes)
		if err != nil {
			return 0, 0, 0, true
		}
		mediaType, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			return 0, 0, 0, true
		}
		rej, err := decodeTraceJSONResponse(raw, spanCount)
		if err != nil {
			return 0, 0, 0, true
		}
		return http.StatusOK, rej, 0, false
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode == http.StatusInternalServerError || resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusGatewayTimeout {
		return resp.StatusCode, 0, parseRetryAfter(resp.Header.Get("Retry-After"), time.Now()), true
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return http.StatusTooManyRequests, 0, parseRetryAfter(resp.Header.Get("Retry-After"), time.Now()), false
	}
	return resp.StatusCode, 0, 0, false
}

func decodeTraceJSONResponse(raw []byte, spanCount int) (int, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || top == nil {
		return 0, errors.New("invalid trace response")
	}
	for k := range top {
		if k != "partialSuccess" {
			return 0, errors.New("unexpected trace response field")
		}
	}
	psRaw, ok := top["partialSuccess"]
	if !ok || string(bytes.TrimSpace(psRaw)) == "null" {
		return 0, nil
	}
	var ps map[string]json.RawMessage
	if err := json.Unmarshal(psRaw, &ps); err != nil || ps == nil {
		return 0, errors.New("invalid partialSuccess")
	}
	var rejected uint64
	for k, v := range ps {
		switch k {
		case "rejectedSpans":
			trimmed := bytes.TrimSpace(v)
			if len(trimmed) == 0 {
				return 0, errors.New("invalid rejectedSpans")
			}
			if string(trimmed) == "null" {
				rejected = 0
				continue
			}
			var rawNum string
			if trimmed[0] == '"' {
				if err := json.Unmarshal(trimmed, &rawNum); err != nil {
					return 0, err
				}
			} else {
				rawNum = string(trimmed)
			}
			if !isDigitsOnly(rawNum) {
				return 0, errors.New("invalid rejectedSpans")
			}
			val, err := strconv.ParseUint(rawNum, 10, 64)
			if err != nil {
				return 0, err
			}
			rejected = val
		case "errorMessage":
			trimmed := bytes.TrimSpace(v)
			if string(trimmed) != "null" {
				var msg string
				if err := json.Unmarshal(trimmed, &msg); err != nil {
					return 0, err
				}
			}
		default:
			return 0, errors.New("unexpected partialSuccess field")
		}
	}
	if rejected > uint64(spanCount) {
		return 0, errors.New("rejectedSpans exceeds batch count")
	}
	return int(rejected), nil
}

func isDigitsOnly(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func cappedAddUint32(base uint32, delta int) uint32 {
	if delta <= 0 {
		return base
	}
	sum := uint64(base) + uint64(delta)
	if sum > math.MaxUint32 {
		return math.MaxUint32
	}
	return uint32(sum)
}
