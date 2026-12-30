package telemetry

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

type PropertyType string

const (
	PropertyString  PropertyType = "string"
	PropertyNumber  PropertyType = "number"
	PropertyBoolean PropertyType = "boolean"
)

type PropertyRule struct {
	Type     PropertyType
	Required bool
	Nullable bool
	Enum     []any
	Min      *float64
	Max      *float64
	MaxBytes int
}

type PropertyDefinitions map[string]PropertyRule

type Mechanism string

const (
	MechanismManual        Mechanism = "manual"
	MechanismHandledResult Mechanism = "handled_result"
)

type CaptureContext struct {
	PageViewID   string
	RequestID    string
	TraceID      string
	SpanID       string
	UserID       string
	SessionID    string
	DeviceID     string
	Route        string
	Platform     string
	DeviceType   string
	OS           string
	Browser      string
	ReferrerHost string
	Locale       string
	Viewport     string
	UTMSource    string
	UTMMedium    string
	UTMCampaign  string
	UTMTerm      string
	UTMContent   string
	Country      string
	Region       string
	City         string
	EventID      string
	OccurredAt   time.Time
}

func DeterministicEventID(businessKey string) string {
	sum := sha256.Sum256([]byte(businessKey))
	sum[6] = (sum[6] & 0x0f) | 0x40
	sum[8] = (sum[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		sum[0:4], sum[4:6], sum[6:8], sum[8:10], sum[10:16])
}

func resolveEventMeta(capture *CaptureContext) (string, string, bool) {
	id := newUUIDv4()
	if capture != nil && capture.EventID != "" {
		candidate := strings.ToLower(strings.TrimSpace(capture.EventID))
		if !isValidUUIDv4(candidate) {
			return "", "", false
		}
		id = candidate
	}
	occurred := formatInstant(time.Now())
	if capture != nil && !capture.OccurredAt.IsZero() {
		occurred = formatInstant(capture.OccurredAt)
		if !isValidInstant(occurred) {
			return "", "", false
		}
	}
	return id, occurred, true
}

type EventContext struct {
	PageViewID   string `json:"page_view_id,omitempty"`
	RequestID    string `json:"request_id,omitempty"`
	TraceID      string `json:"trace_id,omitempty"`
	SpanID       string `json:"span_id,omitempty"`
	UserID       string `json:"user_id,omitempty"`
	SessionID    string `json:"session_id,omitempty"`
	DeviceID     string `json:"device_id,omitempty"`
	Route        string `json:"route,omitempty"`
	Platform     string `json:"platform,omitempty"`
	DeviceType   string `json:"device_type,omitempty"`
	OS           string `json:"os,omitempty"`
	Browser      string `json:"browser,omitempty"`
	ReferrerHost string `json:"referrer_host,omitempty"`
	Locale       string `json:"locale,omitempty"`
	Viewport     string `json:"viewport,omitempty"`
	UTMSource    string `json:"utm_source,omitempty"`
	UTMMedium    string `json:"utm_medium,omitempty"`
	UTMCampaign  string `json:"utm_campaign,omitempty"`
	UTMTerm      string `json:"utm_term,omitempty"`
	UTMContent   string `json:"utm_content,omitempty"`
	Country      string `json:"country,omitempty"`
	Region       string `json:"region,omitempty"`
	City         string `json:"city,omitempty"`
}

type ErrorFrame struct {
	File     string `json:"file"`
	Function string `json:"function,omitempty"`
	Line     int    `json:"line,omitempty"`
	Column   *int   `json:"column,omitempty"`
}

type ErrorData struct {
	Type        string       `json:"type"`
	Mechanism   Mechanism    `json:"mechanism"`
	Handled     bool         `json:"handled"`
	Code        string       `json:"code,omitempty"`
	SafeMessage string       `json:"safe_message,omitempty"`
	Frames      []ErrorFrame `json:"frames"`
}

type LogLevel string

const (
	LogLevelTrace LogLevel = "TRACE"
	LogLevelDebug LogLevel = "DEBUG"
	LogLevelInfo  LogLevel = "INFO"
	LogLevelWarn  LogLevel = "WARN"
	LogLevelError LogLevel = "ERROR"
	LogLevelFatal LogLevel = "FATAL"
)

var logLevels = []LogLevel{LogLevelTrace, LogLevelDebug, LogLevelInfo, LogLevelWarn, LogLevelError, LogLevelFatal}

type CaptureEvent struct {
	Level      LogLevel       `json:"level,omitempty"`
	ID         string         `json:"id"`
	OccurredAt string         `json:"occurred_at"`
	Kind       string         `json:"kind"`
	Name       string         `json:"name"`
	Properties map[string]any `json:"properties"`
	Context    *EventContext  `json:"context,omitempty"`
	Truncated  *bool          `json:"truncated,omitempty"`
	SampleRate *float64       `json:"sample_rate,omitempty"`
	Error      *ErrorData     `json:"error,omitempty"`
}

type SampleRate struct {
	Log   *float64
	Event *float64
	Error *float64
}

type Limits struct {
	QueueCapacity         int
	QueueBytes            int
	ErrorReserve          int
	ErrorReserveSet       bool
	BatchSize             int
	BatchBytes            int
	FlushInterval         time.Duration
	MaxAttempts           int
	RetryBudget           time.Duration
	RetryBase             time.Duration
	RetryMax              time.Duration
	RequestTimeout        time.Duration
	DedupeWindow          time.Duration
	MaxDeduplicatedErrors int
}

type ClientOptions struct {
	DSN                string
	Endpoint           string
	Endpoints          []string
	WriteToken         string
	Environment        string
	Service            string
	Release            string
	BuildID            string
	ProjectID          string
	Mode               PolicyMode
	CaptureSafeMessage bool
	RedactKeys         []string
	Events             map[string]PropertyDefinitions
	Logs               map[string]PropertyDefinitions
	MinLogLevel        LogLevel
	ErrorProperties    PropertyDefinitions
	ErrorCodes         []string
	SafeMessages       map[string]string
	SampleRate         SampleRate
	DisableGzip        bool
	EventFilter        func(CaptureEvent) bool
	Limits             Limits
	HTTPClient         *http.Client
}

type FlushResult struct {
	AcknowledgedIDs []string
	PendingIDs      []string
	DroppedCount    int
	TimedOut        bool
}

type Diagnostics struct {
	Dropped      map[string]int
	QueuedEvents int
	QueuedBytes  int
	State        string
}

type CodedError interface {
	ErrorCode() string
}

type TypedError interface {
	ErrorType() string
}

type SafeError struct {
	Type string
	Code string
	Err  error
}

func (e *SafeError) Error() string {
	if e.Err != nil {
		return e.Err.Error()
	}
	if e.Code != "" {
		return e.Code
	}
	if e.Type != "" {
		return e.Type
	}
	return "error"
}

func (e *SafeError) Unwrap() error {
	return e.Err
}

func (e *SafeError) ErrorCode() string {
	return e.Code
}

func (e *SafeError) ErrorType() string {
	return e.Type
}

type wireEnvelope struct {
	SchemaVersion string         `json:"schema_version"`
	Environment   string         `json:"environment"`
	Service       string         `json:"service"`
	Release       string         `json:"release"`
	BuildID       string         `json:"build_id"`
	Events        []CaptureEvent `json:"events"`
}

type wireAckItem struct {
	ID          string `json:"id"`
	Status      string `json:"status"`
	ReceivedAt  string `json:"received_at"`
	RetainUntil string `json:"retain_until"`
}

type wireIngestResponse struct {
	RequestID    string        `json:"request_id"`
	ProjectID    string        `json:"project_id"`
	Environment  string        `json:"environment"`
	Source       string        `json:"source"`
	Service      string        `json:"service"`
	Acknowledged []wireAckItem `json:"acknowledged"`
}

type wireErrorItem struct {
	Index  *int    `json:"index"`
	ID     *string `json:"id"`
	Reason *string `json:"reason"`
}

type wireErrorDetail struct {
	Code         *string         `json:"code"`
	Message      *string         `json:"message"`
	Retryable    *bool           `json:"retryable"`
	RetryAfterMs *int64          `json:"retry_after_ms"`
	Outcome      string          `json:"outcome"`
	Items        []wireErrorItem `json:"items"`
}

type wireErrorBody struct {
	RequestID string           `json:"request_id"`
	Error     *wireErrorDetail `json:"error"`
}

type attemptResult struct {
	status          int
	acknowledgement *wireIngestResponse
	apiError        *wireErrorBody
	retryAfter      time.Duration
}

type eventEntry struct {
	event      CaptureEvent
	bytes      int
	attempts   int
	firstSent  time.Time
	readyAt    time.Time
	inFlight   bool
	regrouped  bool
	split      bool
	batchLimit int
}

type goTimerState struct {
	accumulated time.Duration
	startedAt   time.Time
	running     bool
}

type wireProfileMutation struct {
	SchemaVersion string             `json:"schema_version"`
	Environment   string             `json:"environment"`
	Service       string             `json:"service,omitempty"`
	UserID        string             `json:"user_id"`
	DeviceID      string             `json:"device_id,omitempty"`
	Set           map[string]any     `json:"set,omitempty"`
	SetOnce       map[string]any     `json:"set_once,omitempty"`
	Increment     map[string]float64 `json:"increment,omitempty"`
	Unset         []string           `json:"unset,omitempty"`
}

type dedupeRecord struct {
	id   string
	seen time.Time
}

type eventObserver struct {
	tracked      map[string]struct{}
	acknowledged map[string]struct{}
	forced       bool
	ch           chan struct{}
}

type Client struct {
	endpoints          []string
	writeToken         string
	environment        string
	service            string
	release            string
	buildID            string
	mode               PolicyMode
	captureSafeMessage bool
	disableGzip        bool
	redactKeys         map[string]struct{}
	events             map[string]PropertyDefinitions
	logs               map[string]PropertyDefinitions
	minLogRank         int
	sampleLog          float64
	errorProperties    PropertyDefinitions
	errorCodes         map[string]struct{}
	safeMessages       map[string]string
	sampleEvent        float64
	sampleError        float64
	eventFilter        func(CaptureEvent) bool
	limits             Limits
	httpClient         *http.Client
	envelopeBaseLen    int

	mu              sync.Mutex
	queue           []*eventEntry
	queuedBytes     int
	dropped         map[string]int
	totalDropped    int
	state           string
	inFlightBatch   bool
	endpointIndex   int
	cooldownUntil   time.Time
	expectedProj    string
	eventAuthFailed bool
	logAuthFailed   bool
	dedupe          map[any]dedupeRecord
	observers       map[*eventObserver]struct{}
	superProps      map[string]any
	timers          map[string]goTimerState
	cancelInFlight  context.CancelFunc
	profileLifetime context.Context
	cancelProfiles  context.CancelFunc
	closeStarted    bool
	closeDone       chan struct{}
	closeResult     FlushResult
	wake            chan struct{}
	done            chan struct{}
	filterMu        sync.Mutex
	filterGIDs      map[uint64]struct{}
}

func defaultLimits(input Limits) (Limits, error) {
	out := Limits{
		QueueCapacity:         200,
		QueueBytes:            262144,
		ErrorReserve:          50,
		BatchSize:             20,
		BatchBytes:            maxBatchJSONBytes,
		FlushInterval:         time.Second,
		MaxAttempts:           5,
		RetryBudget:           60 * time.Second,
		RetryBase:             time.Second,
		RetryMax:              16 * time.Second,
		RequestTimeout:        10 * time.Second,
		DedupeWindow:          time.Second,
		MaxDeduplicatedErrors: 200,
	}
	if input.QueueCapacity != 0 {
		out.QueueCapacity = input.QueueCapacity
	}
	if input.QueueBytes != 0 {
		out.QueueBytes = input.QueueBytes
	}
	if input.ErrorReserveSet || input.ErrorReserve != 0 {
		out.ErrorReserve = input.ErrorReserve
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
	if input.DedupeWindow != 0 {
		out.DedupeWindow = input.DedupeWindow
	}
	if input.MaxDeduplicatedErrors != 0 {
		out.MaxDeduplicatedErrors = input.MaxDeduplicatedErrors
	}
	if out.QueueCapacity < 1 || out.QueueCapacity > 200 ||
		out.QueueBytes < 1 || out.QueueBytes > 262144 ||
		out.ErrorReserve < 0 || out.ErrorReserve > out.QueueCapacity ||
		out.BatchSize < 1 || out.BatchSize > 20 ||
		out.BatchBytes < 1 || out.BatchBytes > maxBatchJSONBytes ||
		out.FlushInterval <= 0 ||
		out.MaxAttempts < 1 || out.MaxAttempts > 5 ||
		out.RetryBudget <= 0 || out.RetryBudget > 60*time.Second ||
		out.RetryBase <= 0 ||
		out.RetryMax <= 0 || out.RetryMax > 16*time.Second ||
		out.RequestTimeout <= 0 ||
		out.DedupeWindow <= 0 ||
		out.MaxDeduplicatedErrors < 1 {
		return Limits{}, errInvalidConfig
	}
	return out, nil
}

func clonePropertyDefinitions(input PropertyDefinitions) (PropertyDefinitions, error) {
	if len(input) > maxEventPropsKeys {
		return nil, errInvalidConfig
	}
	out := make(PropertyDefinitions, len(input))
	for key, rule := range input {
		if !validText(key, 1, 128) || key == "__proto__" {
			return nil, errInvalidConfig
		}
		if rule.Type != PropertyString && rule.Type != PropertyNumber && rule.Type != PropertyBoolean {
			return nil, errInvalidConfig
		}
		if rule.MaxBytes < 0 || rule.MaxBytes > maxStringPropBytes {
			return nil, errInvalidConfig
		}
		if rule.Min != nil && !isSafeFloat(*rule.Min) {
			return nil, errInvalidConfig
		}
		if rule.Max != nil && !isSafeFloat(*rule.Max) {
			return nil, errInvalidConfig
		}
		if rule.Min != nil && rule.Max != nil && *rule.Max < *rule.Min {
			return nil, errInvalidConfig
		}
		if rule.Type != PropertyNumber && (rule.Min != nil || rule.Max != nil) {
			return nil, errInvalidConfig
		}
		copiedRule := PropertyRule{
			Type:     rule.Type,
			Nullable: rule.Nullable,
			Required: rule.Required,
			MaxBytes: rule.MaxBytes,
		}
		if rule.Min != nil {
			v := *rule.Min
			copiedRule.Min = &v
		}
		if rule.Max != nil {
			v := *rule.Max
			copiedRule.Max = &v
		}
		if len(rule.Enum) > 0 {
			copiedRule.Enum = make([]any, 0, len(rule.Enum))
			for _, item := range rule.Enum {
				if item == nil {
					copiedRule.Enum = append(copiedRule.Enum, nil)
					continue
				}
				norm, ok := normalizeRuleValue(item, rule.Type)
				if !ok {
					return nil, errInvalidConfig
				}
				copiedRule.Enum = append(copiedRule.Enum, norm)
			}
		}
		out[key] = copiedRule
	}
	return out, nil
}

func normalizeRuleValue(value any, kind PropertyType) (any, bool) {
	switch kind {
	case PropertyString:
		s, ok := value.(string)
		if !ok || !validText(s, 0, maxStringPropBytes) {
			return nil, false
		}
		return s, true
	case PropertyBoolean:
		b, ok := value.(bool)
		return b, ok
	case PropertyNumber:
		f, ok := toSafeFloat(value)
		return f, ok
	default:
		return nil, false
	}
}

func toSafeFloat(value any) (float64, bool) {
	switch v := value.(type) {
	case int:
		f := float64(v)
		return f, isSafeFloat(f) && int64(f) == int64(v)
	case int8:
		return float64(v), true
	case int16:
		return float64(v), true
	case int32:
		return float64(v), true
	case int64:
		if v < -maxSafeInteger || v > maxSafeInteger {
			return 0, false
		}
		return float64(v), true
	case uint:
		if uint64(v) > maxSafeInteger {
			return 0, false
		}
		return float64(v), true
	case uint8:
		return float64(v), true
	case uint16:
		return float64(v), true
	case uint32:
		return float64(v), true
	case uint64:
		if v > maxSafeInteger {
			return 0, false
		}
		return float64(v), true
	case float32:
		f := float64(v)
		return f, isSafeFloat(f)
	case float64:
		return v, isSafeFloat(v)
	default:
		return 0, false
	}
}

func marshalCompact(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	out := buf.Bytes()
	if len(out) > 0 && out[len(out)-1] == '\n' {
		out = out[:len(out)-1]
	}
	return out, nil
}

func cloneDefinitions(input map[string]PropertyDefinitions) (map[string]PropertyDefinitions, error) {
	events := make(map[string]PropertyDefinitions, len(input))
	for name, defs := range input {
		if !isValidEventName(name) {
			return nil, errInvalidConfig
		}
		cloned, err := clonePropertyDefinitions(defs)
		if err != nil {
			return nil, err
		}
		events[name] = cloned
	}
	return events, nil
}

func NewClient(options ClientOptions) (*Client, error) {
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
	mode := options.Mode
	if mode == "" {
		mode = PolicyStrict
	}
	if mode != PolicyStrict && mode != PolicyStandard {
		return nil, errInvalidConfig
	}
	redactKeys := make(map[string]struct{}, len(options.RedactKeys))
	for _, k := range options.RedactKeys {
		redactKeys[strings.ToLower(k)] = struct{}{}
	}
	endpoints := make([]string, len(options.Endpoints))
	for i, ep := range options.Endpoints {
		validated, err := validateEndpointURL(ep, false)
		if err != nil {
			return nil, err
		}
		endpoints[i] = resolveIngestEndpoint(validated)
	}
	if !validWriteToken(options.WriteToken) {
		return nil, errInvalidConfig
	}
	if !validText(options.Environment, 1, 32) ||
		!validText(options.Service, 1, 64) ||
		!validText(options.Release, 1, 128) ||
		!validText(options.BuildID, 1, 128) {
		return nil, errInvalidConfig
	}
	if options.ProjectID != "" && !isValidProjectID(options.ProjectID) {
		return nil, errInvalidConfig
	}
	limits, err := defaultLimits(options.Limits)
	if err != nil {
		return nil, err
	}
	events, err := cloneDefinitions(options.Events)
	if err != nil {
		return nil, err
	}
	logs, err := cloneDefinitions(options.Logs)
	if err != nil {
		return nil, err
	}
	if options.MinLogLevel == "" {
		options.MinLogLevel = LogLevelInfo
	}
	minLogRank := slices.Index(logLevels, options.MinLogLevel)
	if minLogRank < 0 {
		return nil, errInvalidConfig
	}
	errorProps, err := clonePropertyDefinitions(options.ErrorProperties)
	if err != nil {
		return nil, err
	}
	if len(options.ErrorCodes) > 256 {
		return nil, errInvalidConfig
	}
	errorCodes := make(map[string]struct{}, len(options.ErrorCodes))
	for _, code := range options.ErrorCodes {
		if !validText(code, 1, 64) {
			return nil, errInvalidConfig
		}
		errorCodes[code] = struct{}{}
	}
	safeMessages := make(map[string]string, len(options.SafeMessages))
	for code, message := range options.SafeMessages {
		if _, ok := errorCodes[code]; !ok || !validText(message, 0, 256) {
			return nil, errInvalidConfig
		}
		safeMessages[code] = message
	}
	sampleEvent := 1.0
	if options.SampleRate.Event != nil {
		sampleEvent = *options.SampleRate.Event
	}
	sampleError := 1.0
	if options.SampleRate.Error != nil {
		sampleError = *options.SampleRate.Error
	}
	sampleLog := 1.0
	if options.SampleRate.Log != nil {
		sampleLog = *options.SampleRate.Log
	}
	if math.IsNaN(sampleLog) || sampleLog < 0 || sampleLog > 1 ||
		math.IsNaN(sampleEvent) || sampleEvent < 0 || sampleEvent > 1 ||
		math.IsNaN(sampleError) || sampleError < 0 || sampleError > 1 {
		return nil, errInvalidConfig
	}
	baseEnv, err := marshalCompact(wireEnvelope{
		SchemaVersion: "1",
		Environment:   options.Environment,
		Service:       options.Service,
		Release:       options.Release,
		BuildID:       options.BuildID,
		Events:        []CaptureEvent{},
	})
	if err != nil {
		return nil, err
	}
	profileLifetime, cancelProfiles := context.WithCancel(context.Background())
	client := &Client{
		endpoints:          endpoints,
		writeToken:         options.WriteToken,
		environment:        options.Environment,
		service:            options.Service,
		release:            options.Release,
		buildID:            options.BuildID,
		mode:               mode,
		captureSafeMessage: options.CaptureSafeMessage,
		disableGzip:        options.DisableGzip,
		redactKeys:         redactKeys,
		events:             events,
		logs:               logs,
		minLogRank:         minLogRank,
		sampleLog:          sampleLog,
		errorProperties:    errorProps,
		errorCodes:         errorCodes,
		safeMessages:       safeMessages,
		sampleEvent:        sampleEvent,
		sampleError:        sampleError,
		eventFilter:        options.EventFilter,
		limits:             limits,
		httpClient:         newHTTPClient(options.HTTPClient),
		envelopeBaseLen:    len(baseEnv),
		dropped:            make(map[string]int),
		state:              "active",
		expectedProj:       options.ProjectID,
		dedupe:             make(map[any]dedupeRecord),
		observers:          make(map[*eventObserver]struct{}),
		superProps:         make(map[string]any),
		timers:             make(map[string]goTimerState),
		profileLifetime:    profileLifetime,
		cancelProfiles:     cancelProfiles,
		closeDone:          make(chan struct{}),
		wake:               make(chan struct{}, 1),
		done:               make(chan struct{}),
	}
	go client.loop()
	return client, nil
}

func (c *Client) Track(ctx context.Context, name string, properties map[string]any, capture *CaptureContext) string {
	return c.captureRecord(ctx, "event", "", name, properties, capture)
}

func (c *Client) Log(ctx context.Context, level LogLevel, name string, properties map[string]any, capture *CaptureContext) string {
	return c.captureRecord(ctx, "log", level, name, properties, capture)
}

func (c *Client) captureRecord(ctx context.Context, kind string, level LogLevel, name string, properties map[string]any, capture *CaptureContext) string {
	c.mu.Lock()
	if !c.canAcceptOrCountLocked(kind) {
		c.mu.Unlock()
		return ""
	}
	c.mu.Unlock()
	definitions, rate := c.events, c.sampleEvent
	if kind == "log" {
		rank := slices.Index(logLevels, level)
		if rank < 0 {
			c.countDrop("invalid_log_level")
			return ""
		}
		if rank < c.minLogRank {
			c.countDrop("log_level")
			return ""
		}
		definitions, rate = c.logs, c.sampleLog
	}
	if !isValidEventName(name) {
		c.countDrop("unregistered_" + kind)
		return ""
	}
	defs, ok := definitions[name]
	if !ok && c.mode == PolicyStrict {
		c.countDrop("unregistered_" + kind)
		return ""
	}
	mergedProps := c.mergeSuperProperties(properties)
	props, propTrunc, ok := validateModeProperties(mergedProps, defs, c.mode, c.redactKeys)
	if !ok {
		c.countDrop("invalid_properties")
		return ""
	}
	eventID, occurredAt, metaOK := resolveEventMeta(capture)
	if !metaOK {
		c.countDrop("invalid_event")
		return ""
	}
	evCtx, truncated, err := buildEventContext(ctx, capture)
	if err != nil {
		c.countDrop("invalid_event")
		return ""
	}
	truncated = truncated || propTrunc
	if !sampleDecision(rate) {
		c.countDrop("sampled_out")
		return ""
	}
	event := CaptureEvent{
		ID:         eventID,
		OccurredAt: occurredAt,
		Kind:       kind,
		Level:      level,
		Name:       name,
		Properties: props,
		Context:    evCtx,
	}
	if truncated {
		t := true
		event.Truncated = &t
	}
	if rate < 1 {
		event.SampleRate = &rate
	}
	return c.enqueue(event, nil)
}

func (c *Client) CaptureError(ctx context.Context, err error, capture *CaptureContext) string {
	return c.captureErrorInternal(ctx, err, nil, capture, MechanismManual, true, 2)
}

func (c *Client) CaptureErrorWithProperties(ctx context.Context, err error, properties map[string]any, capture *CaptureContext) string {
	return c.captureErrorInternal(ctx, err, properties, capture, MechanismManual, true, 2)
}

func (c *Client) CaptureErrorWithMechanism(ctx context.Context, err error, properties map[string]any, capture *CaptureContext, mechanism Mechanism, handled bool) string {
	return c.captureErrorInternal(ctx, err, properties, capture, mechanism, handled, 2)
}

func (c *Client) captureErrorInternal(ctx context.Context, err error, properties map[string]any, capture *CaptureContext, mechanism Mechanism, handled bool, skip int) string {
	if nilError(err) {
		c.countDrop("invalid_event")
		return ""
	}
	key := errorDedupeKey(err)
	c.mu.Lock()
	if !c.canAcceptOrCountLocked("error") {
		c.mu.Unlock()
		return ""
	}
	if rec, exists := c.dedupe[key]; exists && time.Since(rec.seen) < c.limits.DedupeWindow {
		c.mu.Unlock()
		return rec.id
	}
	c.mu.Unlock()

	props, propTrunc, ok := validateModeProperties(properties, c.errorProperties, c.mode, c.redactKeys)
	if !ok {
		c.countDrop("invalid_properties")
		return ""
	}
	eventID, occurredAt, metaOK := resolveEventMeta(capture)
	if !metaOK {
		c.countDrop("invalid_event")
		return ""
	}
	evCtx, truncated, ctxErr := buildEventContext(ctx, capture)
	if ctxErr != nil {
		c.countDrop("invalid_event")
		return ""
	}
	truncated = truncated || propTrunc
	if !sampleDecision(c.sampleError) {
		c.countDrop("sampled_out")
		return ""
	}
	if mechanism != MechanismManual && mechanism != MechanismHandledResult {
		mechanism = MechanismManual
	}
	errData, msgTrunc := c.normalizeErrorData(err, mechanism, handled, skip+1)
	truncated = truncated || msgTrunc
	event := CaptureEvent{
		ID:         eventID,
		OccurredAt: occurredAt,
		Kind:       "error",
		Name:       "runtime.error",
		Properties: props,
		Context:    evCtx,
		Error:      errData,
	}
	if truncated {
		t := true
		event.Truncated = &t
	}
	if c.sampleError < 1 {
		rate := c.sampleError
		event.SampleRate = &rate
	}
	return c.enqueue(event, key)
}

func safeErrorString(err error) (msg string) {
	defer func() {
		if recover() != nil {
			msg = ""
		}
	}()
	return err.Error()
}

func isValidStandardCode(code string) bool {
	if !validText(code, 1, 64) {
		return false
	}
	for i := 0; i < len(code); i++ {
		ch := code[i]
		if i == 0 {
			if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
				return false
			}
			continue
		}
		if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '.' || ch == ':' || ch == '-') {
			return false
		}
	}
	return true
}

func hasMissingRequiredProperty(input map[string]any, defs PropertyDefinitions) bool {
	for key, rule := range defs {
		if rule.Required {
			if _, ok := input[key]; !ok {
				return true
			}
		}
	}
	return false
}

func validateModeProperties(input map[string]any, defs PropertyDefinitions, mode PolicyMode, redactKeys map[string]struct{}) (map[string]any, bool, bool) {
	if mode != PolicyStandard {
		props, ok := validateProperties(input, defs)
		return props, false, ok
	}
	if hasMissingRequiredProperty(input, defs) {
		return nil, false, false
	}
	if len(input) == 0 {
		return map[string]any{}, false, true
	}
	if len(input) > 32 {
		return nil, false, false
	}
	out := make(map[string]any, len(input))
	for k, v := range input {
		if k == "__proto__" || !validText(k, 1, 128) {
			return nil, false, false
		}
		if rule, hasRule := defs[k]; hasRule {
			single, ok := validateProperties(map[string]any{k: v}, PropertyDefinitions{k: rule})
			if !ok {
				return nil, false, false
			}
			out[k] = single[k]
			continue
		}
		if v == nil {
			out[k] = nil
			continue
		}
		switch val := v.(type) {
		case string:
			if strings.ContainsRune(val, 0) {
				return nil, false, false
			}
			out[k] = val
		case bool:
			out[k] = val
		case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
			num, ok := normalizeRuleValue(val, PropertyNumber)
			if !ok {
				return nil, false, false
			}
			out[k] = num
		default:
			return nil, false, false
		}
	}
	cleaned, _, truncated := RedactProperties(out, redactKeys)
	raw, err := marshalCompact(cleaned)
	if err != nil || len(raw) > 2048 {
		return nil, false, false
	}
	return cleaned, truncated, true
}

func (c *Client) normalizeErrorData(err error, mechanism Mechanism, handled bool, skip int) (*ErrorData, bool) {
	errType, code := errorMetadata(err)
	out := &ErrorData{
		Type:      errType,
		Mechanism: mechanism,
		Handled:   handled,
		Frames:    captureStackFrames(skip),
	}
	truncated := false
	if _, ok := c.errorCodes[code]; ok {
		out.Code = code
		out.SafeMessage = c.safeMessages[code]
	} else if c.mode == PolicyStandard && isValidStandardCode(code) {
		out.Code = code
	}
	if out.SafeMessage == "" && c.captureSafeMessage {
		rawMsg := strings.TrimSpace(safeErrorString(err))
		if rawMsg != "" {
			clean, _, trunc := RedactText(rawMsg, 256)
			out.SafeMessage = clean
			truncated = trunc
		}
	}
	return out, truncated
}

func nilError(err error) bool {
	value := reflect.ValueOf(err)
	switch value.Kind() {
	case reflect.Invalid:
		return true
	case reflect.Chan, reflect.Func, reflect.Map, reflect.Pointer, reflect.Slice:
		return value.IsNil()
	default:
		return false
	}
}

func errorMetadata(err error) (kind string, code string) {
	kind = "Error"
	defer func() { recover() }()
	var typed TypedError
	if errors.As(err, &typed) {
		if candidate := typed.ErrorType(); isValidErrorType(candidate) {
			kind = candidate
		}
	} else if candidate := reflectErrorType(err); isValidErrorType(candidate) {
		kind = candidate
	}
	var coded CodedError
	if errors.As(err, &coded) {
		code = coded.ErrorCode()
	}
	return
}

func reflectErrorType(err error) string {
	t := reflect.TypeOf(err)
	if t == nil {
		return "Error"
	}
	for t.Kind() == reflect.Ptr {
		t = t.Elem()
	}
	name := t.Name()
	if name == "" {
		return "Error"
	}
	pkg := t.PkgPath()
	if pkg != "" {
		if idx := strings.LastIndexByte(pkg, '/'); idx >= 0 {
			pkg = pkg[idx+1:]
		}
		candidate := pkg + "." + name
		if isValidErrorType(candidate) {
			return candidate
		}
	}
	return name
}

func captureStackFrames(skip int) []ErrorFrame {
	var pcs [64]uintptr
	n := runtime.Callers(skip, pcs[:])
	if n == 0 {
		return []ErrorFrame{}
	}
	frames := runtime.CallersFrames(pcs[:n])
	result := make([]ErrorFrame, 0, maxFrames)
	for len(result) < maxFrames {
		frame, more := frames.Next()
		if frame.File != "" && frame.Line >= 1 && !isInternalFrame(frame.Function) {
			file := clipUTF8(sanitizeFrameText(frame.File), 512)
			if file != "" {
				fn := clipUTF8(sanitizeFrameText(frame.Function), 128)
				result = append(result, ErrorFrame{
					File:     file,
					Function: fn,
					Line:     frame.Line,
				})
			}
		}
		if !more {
			break
		}
	}
	return result
}

var clientPkgPrefix = reflect.TypeFor[Client]().PkgPath() + "."

func isInternalFrame(fn string) bool {
	if strings.HasPrefix(fn, "runtime.") {
		return true
	}
	if !strings.HasPrefix(fn, clientPkgPrefix) {
		return false
	}
	rest := fn[len(clientPkgPrefix):]
	return !strings.HasPrefix(rest, "Test") && !strings.HasPrefix(rest, "Benchmark")
}

func sanitizeFrameText(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return -1
		}
		return r
	}, s)
}

func errorDedupeKey(err error) any {
	rv := reflect.ValueOf(err)
	if !rv.IsValid() || rv.Kind() != reflect.Ptr || rv.IsNil() || rv.Type().Elem().Size() == 0 {
		return nil
	}
	return err
}

func (c *Client) recordDedupeLocked(key any, id string, now time.Time) {
	for k, rec := range c.dedupe {
		if now.Sub(rec.seen) >= c.limits.DedupeWindow {
			delete(c.dedupe, k)
		}
	}
	if len(c.dedupe) >= c.limits.MaxDeduplicatedErrors {
		clear(c.dedupe)
	}
	c.dedupe[key] = dedupeRecord{id: id, seen: now}
}

func validateProperties(input map[string]any, definitions PropertyDefinitions) (map[string]any, bool) {
	if hasMissingRequiredProperty(input, definitions) {
		return nil, false
	}
	if len(input) == 0 {
		return map[string]any{}, true
	}
	if len(input) > maxEventPropsKeys {
		return nil, false
	}
	result := make(map[string]any, len(input))
	for key, value := range input {
		if !validText(key, 1, 128) {
			return nil, false
		}
		rule, ok := definitions[key]
		if !ok {
			return nil, false
		}
		if value == nil {
			if !rule.Nullable {
				return nil, false
			}
			result[key] = nil
			continue
		}
		norm, ok := normalizeRuleValue(value, rule.Type)
		if !ok {
			return nil, false
		}
		if rule.Type == PropertyString {
			s := norm.(string)
			limit := maxStringPropBytes
			if rule.MaxBytes > 0 && rule.MaxBytes < limit {
				limit = rule.MaxBytes
			}
			if len(s) > limit {
				return nil, false
			}
		}
		if rule.Type == PropertyNumber {
			f := norm.(float64)
			if rule.Min != nil && f < *rule.Min {
				return nil, false
			}
			if rule.Max != nil && f > *rule.Max {
				return nil, false
			}
		}
		if len(rule.Enum) > 0 && !slices.Contains(rule.Enum, norm) {
			return nil, false
		}
		result[key] = norm
	}
	encoded, err := marshalCompact(result)
	if err != nil || len(encoded) > maxEventPropsBytes {
		return nil, false
	}
	return result, true
}

var (
	reContextPlatform     = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)
	reContextReferrerHost = regexp.MustCompile(`^[A-Za-z0-9.-]{1,128}$`)
	reContextLocale       = regexp.MustCompile(`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$`)
	reContextViewport     = regexp.MustCompile(`^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$`)
)

func buildEventContext(ctx context.Context, capture *CaptureContext) (*EventContext, bool, error) {
	merged := CaptureContext{}
	if ctx != nil {
		if reqCtx, ok := RequestFromContext(ctx); ok {
			merged.RequestID = reqCtx.RequestID
			merged.Route = reqCtx.Route
			merged.UserID = reqCtx.UserID
			merged.SessionID = reqCtx.SessionID
		}
		if sc, ok := CurrentContext(ctx); ok {
			merged.TraceID = sc.TraceID
			merged.SpanID = sc.SpanID
		}
	}
	if capture != nil {
		if capture.RequestID != "" {
			merged.RequestID = capture.RequestID
		}
		if capture.TraceID != "" {
			merged.TraceID = capture.TraceID
			if capture.SpanID == "" {
				merged.SpanID = ""
			}
		}
		if capture.SpanID != "" {
			merged.SpanID = capture.SpanID
		}
		if capture.UserID != "" {
			merged.UserID = capture.UserID
		}
		merged.PageViewID = capture.PageViewID
		if capture.SessionID != "" {
			merged.SessionID = capture.SessionID
		}
		if capture.Route != "" {
			merged.Route = capture.Route
		}
		if capture.DeviceID != "" {
			merged.DeviceID = capture.DeviceID
		}
		if capture.Platform != "" {
			merged.Platform = capture.Platform
		}
		if capture.DeviceType != "" {
			merged.DeviceType = capture.DeviceType
		}
		if capture.OS != "" {
			merged.OS = capture.OS
		}
		if capture.Browser != "" {
			merged.Browser = capture.Browser
		}
		if capture.ReferrerHost != "" {
			merged.ReferrerHost = capture.ReferrerHost
		}
		if capture.Locale != "" {
			merged.Locale = capture.Locale
		}
		if capture.Viewport != "" {
			merged.Viewport = capture.Viewport
		}
		if capture.UTMSource != "" {
			merged.UTMSource = capture.UTMSource
		}
		if capture.UTMMedium != "" {
			merged.UTMMedium = capture.UTMMedium
		}
		if capture.UTMCampaign != "" {
			merged.UTMCampaign = capture.UTMCampaign
		}
		if capture.UTMTerm != "" {
			merged.UTMTerm = capture.UTMTerm
		}
		if capture.UTMContent != "" {
			merged.UTMContent = capture.UTMContent
		}
		if capture.Country != "" {
			merged.Country = capture.Country
		}
		if capture.Region != "" {
			merged.Region = capture.Region
		}
		if capture.City != "" {
			merged.City = capture.City
		}
	}
	fields := []string{
		merged.RequestID,
		merged.TraceID,
		merged.SpanID,
		merged.UserID,
		merged.SessionID,
		merged.DeviceID,
		merged.Route,
		merged.Platform,
		merged.DeviceType,
		merged.OS,
		merged.Browser,
		merged.ReferrerHost,
		merged.Locale,
		merged.Viewport,
		merged.UTMSource,
		merged.UTMMedium,
		merged.UTMCampaign,
		merged.UTMTerm,
		merged.UTMContent,
		merged.Country,
		merged.Region,
		merged.City,
	}
	for _, f := range fields {
		if strings.ContainsRune(f, 0) {
			return nil, false, errInvalidConfig
		}
	}
	truncated := false
	out := &EventContext{}
	hasAny := false
	if merged.PageViewID != "" {
		if !isValidUUIDv4(merged.PageViewID) {
			return nil, false, errInvalidConfig
		}
		out.PageViewID = merged.PageViewID
		hasAny = true
	}
	if merged.RequestID != "" {
		clipped := clipUTF8(merged.RequestID, 128)
		truncated = truncated || clipped != merged.RequestID
		out.RequestID = clipped
		hasAny = true
	}
	if merged.TraceID != "" {
		clipped := clipUTF8(merged.TraceID, 128)
		truncated = truncated || clipped != merged.TraceID
		out.TraceID = clipped
		hasAny = true
	}
	if merged.SpanID != "" {
		tid, err1 := validateHexID(merged.TraceID, 32)
		sid, err2 := validateHexID(merged.SpanID, 16)
		if err1 != nil || err2 != nil {
			return nil, false, errInvalidTraceID
		}
		out.TraceID = tid
		out.SpanID = sid
		hasAny = true
	}
	if merged.UserID != "" {
		clipped := clipUTF8(merged.UserID, 128)
		truncated = truncated || clipped != merged.UserID
		out.UserID = clipped
		hasAny = true
	}
	if merged.SessionID != "" {
		clipped := clipUTF8(merged.SessionID, 128)
		truncated = truncated || clipped != merged.SessionID
		out.SessionID = clipped
		hasAny = true
	}
	if merged.DeviceID != "" {
		clipped := clipUTF8(merged.DeviceID, 128)
		truncated = truncated || clipped != merged.DeviceID
		out.DeviceID = clipped
		hasAny = true
	}
	if merged.Platform != "" {
		lowered := strings.ToLower(merged.Platform)
		if !reContextPlatform.MatchString(lowered) {
			return nil, false, errInvalidConfig
		}
		out.Platform = lowered
		hasAny = true
	}
	if merged.DeviceType != "" {
		switch merged.DeviceType {
		case "desktop", "mobile", "tablet", "bot", "unknown":
			out.DeviceType = merged.DeviceType
			hasAny = true
		default:
			return nil, false, errInvalidConfig
		}
	}
	if merged.OS != "" {
		clipped := clipUTF8(merged.OS, 64)
		truncated = truncated || clipped != merged.OS
		out.OS = clipped
		hasAny = true
	}
	if merged.Browser != "" {
		clipped := clipUTF8(merged.Browser, 64)
		truncated = truncated || clipped != merged.Browser
		out.Browser = clipped
		hasAny = true
	}
	if merged.ReferrerHost != "" {
		lowered := strings.ToLower(merged.ReferrerHost)
		if !reContextReferrerHost.MatchString(lowered) {
			return nil, false, errInvalidConfig
		}
		out.ReferrerHost = lowered
		hasAny = true
	}
	if merged.Locale != "" {
		if len(merged.Locale) > 32 || !reContextLocale.MatchString(merged.Locale) {
			return nil, false, errInvalidConfig
		}
		out.Locale = merged.Locale
		hasAny = true
	}
	if merged.Viewport != "" {
		if len(merged.Viewport) > 32 || !reContextViewport.MatchString(merged.Viewport) {
			return nil, false, errInvalidConfig
		}
		out.Viewport = merged.Viewport
		hasAny = true
	}
	if merged.UTMSource != "" {
		clipped := clipUTF8(merged.UTMSource, 128)
		truncated = truncated || clipped != merged.UTMSource
		out.UTMSource = clipped
		hasAny = true
	}
	if merged.UTMMedium != "" {
		clipped := clipUTF8(merged.UTMMedium, 128)
		truncated = truncated || clipped != merged.UTMMedium
		out.UTMMedium = clipped
		hasAny = true
	}
	if merged.UTMCampaign != "" {
		clipped := clipUTF8(merged.UTMCampaign, 128)
		truncated = truncated || clipped != merged.UTMCampaign
		out.UTMCampaign = clipped
		hasAny = true
	}
	if merged.UTMTerm != "" {
		clipped := clipUTF8(merged.UTMTerm, 128)
		truncated = truncated || clipped != merged.UTMTerm
		out.UTMTerm = clipped
		hasAny = true
	}
	if merged.UTMContent != "" {
		clipped := clipUTF8(merged.UTMContent, 128)
		truncated = truncated || clipped != merged.UTMContent
		out.UTMContent = clipped
		hasAny = true
	}
	if merged.Country != "" {
		upper := strings.ToUpper(strings.TrimSpace(merged.Country))
		if len(upper) != 2 || upper[0] < 'A' || upper[0] > 'Z' || upper[1] < 'A' || upper[1] > 'Z' {
			return nil, false, errInvalidConfig
		}
		out.Country = upper
		hasAny = true
	}
	if merged.Region != "" {
		trimmed := strings.TrimSpace(merged.Region)
		if trimmed == "" {
			return nil, false, errInvalidConfig
		}
		for i := 0; i < len(trimmed); i++ {
			if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
				return nil, false, errInvalidConfig
			}
		}
		clipped := clipUTF8(trimmed, 64)
		truncated = truncated || clipped != trimmed
		out.Region = clipped
		hasAny = true
	}
	if merged.City != "" {
		trimmed := strings.TrimSpace(merged.City)
		if trimmed == "" {
			return nil, false, errInvalidConfig
		}
		for i := 0; i < len(trimmed); i++ {
			if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
				return nil, false, errInvalidConfig
			}
		}
		clipped := clipUTF8(trimmed, 64)
		truncated = truncated || clipped != trimmed
		out.City = clipped
		hasAny = true
	}
	if merged.Route != "" {
		clean := merged.Route
		if idx := strings.IndexAny(clean, "?#"); idx >= 0 {
			clean = clean[:idx]
		}
		clipped := clipUTF8(clean, 256)
		truncated = truncated || clipped != merged.Route
		out.Route = clipped
		hasAny = true
	}
	if !hasAny {
		return nil, false, nil
	}
	return out, truncated, nil
}

func sampleDecision(rate float64) bool {
	if rate <= 0 {
		return false
	}
	if rate >= 1 {
		return true
	}
	return rand.Float64() < rate
}

func cloneEventSnapshot(event CaptureEvent) CaptureEvent {
	snap := event
	if event.Properties != nil {
		snap.Properties = make(map[string]any, len(event.Properties))
		for k, v := range event.Properties {
			snap.Properties[k] = v
		}
	}
	if event.Context != nil {
		ctxCopy := *event.Context
		snap.Context = &ctxCopy
	}
	if event.Truncated != nil {
		v := *event.Truncated
		snap.Truncated = &v
	}
	if event.SampleRate != nil {
		v := *event.SampleRate
		snap.SampleRate = &v
	}
	if event.Error != nil {
		errCopy := *event.Error
		if event.Error.Frames != nil {
			errCopy.Frames = make([]ErrorFrame, len(event.Error.Frames))
			for i, frame := range event.Error.Frames {
				fCopy := frame
				if frame.Column != nil {
					col := *frame.Column
					fCopy.Column = &col
				}
				errCopy.Frames[i] = fCopy
			}
		}
		snap.Error = &errCopy
	}
	return snap
}

func currentGoroutineID() uint64 {
	var buf [64]byte
	n := runtime.Stack(buf[:], false)
	line := buf[:n]
	const prefix = "goroutine "
	if len(line) <= len(prefix) || string(line[:len(prefix)]) != prefix {
		return 0
	}
	var id uint64
	for _, b := range line[len(prefix):] {
		if b < '0' || b > '9' {
			break
		}
		id = id*10 + uint64(b-'0')
	}
	return id
}

func (c *Client) runFilter(event CaptureEvent) (allowed bool, panicked bool) {
	gid := currentGoroutineID()
	if gid != 0 {
		c.filterMu.Lock()
		if c.filterGIDs == nil {
			c.filterGIDs = make(map[uint64]struct{})
		}
		if _, reentrant := c.filterGIDs[gid]; reentrant {
			c.filterMu.Unlock()
			return false, true
		}
		c.filterGIDs[gid] = struct{}{}
		c.filterMu.Unlock()
		defer func() {
			c.filterMu.Lock()
			delete(c.filterGIDs, gid)
			c.filterMu.Unlock()
		}()
	}
	defer func() {
		if recover() != nil {
			allowed = false
			panicked = true
		}
	}()
	return c.eventFilter(cloneEventSnapshot(event)), false
}

func (c *Client) makeRoomLocked(kind string, size int) bool {
	capacity := c.limits.QueueCapacity
	if kind != "error" {
		reserve := c.limits.ErrorReserve
		for _, item := range c.queue {
			if item.event.Kind == "error" {
				reserve--
			}
		}
		capacity -= max(0, reserve)
	}
	var evict []*eventEntry
	bytes := c.queuedBytes + size
	fits := func() bool { return len(c.queue)-len(evict) < capacity && bytes <= c.limits.QueueBytes }
	if fits() {
		return true
	}
	for _, candidate := range []string{"log", "event"} {
		if kind == candidate {
			break
		}
		for _, item := range c.queue {
			if item.event.Kind != candidate || item.inFlight {
				continue
			}
			evict = append(evict, item)
			bytes -= item.bytes
			if fits() {
				for _, drop := range evict {
					reason := "evicted_for_error"
					if drop.event.Kind == "log" {
						reason = "evicted_log"
					}
					c.removeLocked(drop, reason)
				}
				return true
			}
		}
	}
	return false
}

func (c *Client) enqueue(event CaptureEvent, dedupeKey any) string {
	serialized, err := marshalCompact(event)
	if err != nil || len(serialized) > maxEventJSONBytes {
		c.countDrop("payload_too_large")
		return ""
	}
	if c.eventFilter != nil {
		allowed, panicked := c.runFilter(event)
		if panicked {
			c.countDrop("filter_failure")
			return ""
		}
		if !allowed {
			c.countDrop("filtered")
			return ""
		}
	}
	entryBytes := len(serialized)
	if c.envelopeBaseLen+entryBytes > c.limits.BatchBytes {
		c.countDrop("payload_too_large")
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.canAcceptOrCountLocked(event.Kind) {
		return ""
	}
	now := time.Now()
	if rec, exists := c.dedupe[dedupeKey]; exists && now.Sub(rec.seen) < c.limits.DedupeWindow {
		return rec.id
	}
	if !c.makeRoomLocked(event.Kind, entryBytes) {
		c.countDropLocked("queue_overflow")
		return ""
	}
	readyAt := now
	if event.Kind != "error" {
		readyAt = now.Add(c.limits.FlushInterval)
	}
	c.queue = append(c.queue, &eventEntry{
		event:      event,
		bytes:      entryBytes,
		readyAt:    readyAt,
		batchLimit: c.limits.BatchSize,
	})
	c.queuedBytes += entryBytes
	if dedupeKey != nil {
		c.recordDedupeLocked(dedupeKey, event.ID, now)
	}
	logBatch := event.Kind == "log"
	freshCount, freshBytes := c.readyFreshBatchLocked(logBatch)
	if freshBytes >= c.limits.BatchBytes || freshCount >= c.limits.BatchSize {
		for _, item := range c.queue {
			if item.attempts == 0 && (item.event.Kind == "log") == logBatch && item.readyAt.After(now) {
				item.readyAt = now
			}
		}
	}
	c.signalWorker()
	return event.ID
}

func (c *Client) readyFreshBatchLocked(logs bool) (int, int) {
	total := c.envelopeBaseLen
	count := 0
	for _, item := range c.queue {
		if item.attempts == 0 && !item.inFlight && (item.event.Kind == "log") == logs {
			if count > 0 {
				total++
			}
			total += item.bytes
			count++
		}
	}
	return count, total
}

func (c *Client) deniedLocked(kind string) bool {
	if kind == "log" {
		return c.logAuthFailed
	}
	return c.eventAuthFailed
}

func (c *Client) canAcceptOrCountLocked(kind string) bool {
	if c.deniedLocked(kind) {
		c.countDropLocked("authorization")
		return false
	}
	if c.state != "active" {
		c.countDropLocked("closed")
		return false
	}
	return true
}

func (c *Client) countDrop(reason string) {
	c.mu.Lock()
	c.countDropLocked(reason)
	c.mu.Unlock()
}

func (c *Client) countDropLocked(reason string) {
	c.dropped[reason]++
	c.totalDropped++
}

func (c *Client) removeLocked(target *eventEntry, reason string) {
	for i, item := range c.queue {
		if item == target {
			copy(c.queue[i:], c.queue[i+1:])
			c.queue[len(c.queue)-1] = nil
			c.queue = c.queue[:len(c.queue)-1]
			c.queuedBytes -= item.bytes
			if reason != "" {
				c.countDropLocked(reason)
			}
			c.notifyObserversLocked()
			return
		}
	}
}

func (c *Client) notifyObserversLocked() {
	for obs := range c.observers {
		select {
		case obs.ch <- struct{}{}:
		default:
		}
	}
}

func (c *Client) signalWorker() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *Client) Flush(ctx context.Context) FlushResult {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	if c.state == "closed" {
		c.mu.Unlock()
		return FlushResult{}
	}
	now := time.Now()
	tracked := make(map[string]struct{}, len(c.queue))
	for _, item := range c.queue {
		tracked[item.event.ID] = struct{}{}
		if item.attempts == 0 && item.readyAt.After(now) {
			item.readyAt = now
		}
	}
	startDropped := c.totalDropped
	if len(tracked) == 0 {
		c.mu.Unlock()
		return FlushResult{}
	}
	obs := &eventObserver{
		tracked:      tracked,
		acknowledged: make(map[string]struct{}, len(tracked)),
		ch:           make(chan struct{}, 1),
	}
	c.observers[obs] = struct{}{}
	c.signalWorker()
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.observers, obs)
		c.mu.Unlock()
	}()

	for {
		c.mu.Lock()
		pending := c.pendingTrackedLocked(obs.tracked)
		if len(pending) == 0 || c.state == "closed" {
			res := c.buildFlushResultLocked(obs, pending, startDropped, obs.forced)
			c.mu.Unlock()
			return res
		}
		c.mu.Unlock()

		select {
		case <-obs.ch:
		case <-c.done:
			c.mu.Lock()
			pending := c.pendingTrackedLocked(obs.tracked)
			res := c.buildFlushResultLocked(obs, pending, startDropped, obs.forced || len(pending) > 0)
			c.mu.Unlock()
			return res
		case <-ctx.Done():
			c.mu.Lock()
			pending := c.pendingTrackedLocked(obs.tracked)
			res := c.buildFlushResultLocked(obs, pending, startDropped, obs.forced || len(pending) > 0)
			c.mu.Unlock()
			return res
		}
	}
}

func cloneFlushResult(res FlushResult) FlushResult {
	res.AcknowledgedIDs = slices.Clone(res.AcknowledgedIDs)
	res.PendingIDs = slices.Clone(res.PendingIDs)
	return res
}

func (c *Client) Close(ctx context.Context) FlushResult {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	if c.closeStarted {
		doneCh := c.closeDone
		c.mu.Unlock()
		select {
		case <-doneCh:
			c.mu.Lock()
			res := cloneFlushResult(c.closeResult)
			c.mu.Unlock()
			return res
		case <-ctx.Done():
			return FlushResult{TimedOut: true}
		}
	}
	c.closeStarted = true
	c.state = "closing"
	c.cancelProfiles()
	clear(c.dedupe)
	now := time.Now()
	tracked := make(map[string]struct{}, len(c.queue))
	for _, item := range c.queue {
		tracked[item.event.ID] = struct{}{}
		if item.attempts == 0 && item.readyAt.After(now) {
			item.readyAt = now
		}
	}
	startDropped := c.totalDropped
	obs := &eventObserver{
		tracked:      tracked,
		acknowledged: make(map[string]struct{}, len(tracked)),
		ch:           make(chan struct{}, 1),
	}
	c.observers[obs] = struct{}{}
	c.signalWorker()
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.observers, obs)
		c.mu.Unlock()
		close(c.closeDone)
	}()

	for {
		c.mu.Lock()
		pending := c.pendingTrackedLocked(obs.tracked)
		if len(pending) == 0 || len(c.queue) == 0 {
			c.state = "closed"
			if c.cancelInFlight != nil {
				c.cancelInFlight()
			}
			c.signalWorker()
			c.mu.Unlock()
			<-c.done
			c.mu.Lock()
			c.writeToken = ""
			res := c.buildFlushResultLocked(obs, nil, startDropped, false)
			c.closeResult = res
			c.mu.Unlock()
			return cloneFlushResult(res)
		}
		c.mu.Unlock()

		select {
		case <-obs.ch:
		case <-c.done:
			c.mu.Lock()
			c.writeToken = ""
			pending := c.pendingTrackedLocked(obs.tracked)
			res := c.buildFlushResultLocked(obs, pending, startDropped, len(pending) > 0)
			c.closeResult = res
			c.mu.Unlock()
			return cloneFlushResult(res)
		case <-ctx.Done():
			c.mu.Lock()
			pending := c.pendingTrackedLocked(obs.tracked)
			c.state = "closed"
			if c.cancelInFlight != nil {
				c.cancelInFlight()
			}
			for other := range c.observers {
				if other != obs && len(c.pendingTrackedLocked(other.tracked)) > 0 {
					other.forced = true
				}
			}
			for _, item := range slices.Clone(c.queue) {
				c.removeLocked(item, "closed")
			}
			c.notifyObserversLocked()
			c.signalWorker()
			c.mu.Unlock()
			<-c.done
			c.mu.Lock()
			c.writeToken = ""
			res := c.buildFlushResultLocked(obs, pending, startDropped, len(pending) > 0)
			c.closeResult = res
			c.mu.Unlock()
			return cloneFlushResult(res)
		}
	}
}

func (c *Client) Diagnostics() Diagnostics {
	c.mu.Lock()
	defer c.mu.Unlock()
	dropped := make(map[string]int, len(c.dropped))
	for k, v := range c.dropped {
		dropped[k] = v
	}
	state := c.state
	if state == "active" && c.inFlightBatch {
		state = "flushing"
	}
	return Diagnostics{
		Dropped:      dropped,
		QueuedEvents: len(c.queue),
		QueuedBytes:  c.queuedBytes,
		State:        state,
	}
}

func (c *Client) pendingTrackedLocked(tracked map[string]struct{}) []string {
	var pending []string
	for _, item := range c.queue {
		if _, ok := tracked[item.event.ID]; ok {
			pending = append(pending, item.event.ID)
		}
	}
	return pending
}

func (c *Client) buildFlushResultLocked(obs *eventObserver, pending []string, startDropped int, timedOut bool) FlushResult {
	acked := make([]string, 0, len(obs.acknowledged))
	for id := range obs.acknowledged {
		acked = append(acked, id)
	}
	slices.Sort(acked)
	return FlushResult{
		AcknowledgedIDs: acked,
		PendingIDs:      pending,
		DroppedCount:    c.totalDropped - startDropped,
		TimedOut:        timedOut,
	}
}

func (c *Client) loop() {
	defer close(c.done)
	for {
		c.mu.Lock()
		if c.state == "closed" {
			c.mu.Unlock()
			return
		}
		batch, wait := c.selectBatchLocked(time.Now())
		if len(batch) == 0 {
			if c.state == "closing" && len(c.queue) == 0 {
				c.state = "closed"
				c.notifyObserversLocked()
				c.mu.Unlock()
				return
			}
			c.mu.Unlock()
			if wait <= 0 {
				<-c.wake
			} else {
				timer := time.NewTimer(wait)
				select {
				case <-c.wake:
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
				case <-timer.C:
				}
			}
			continue
		}
		now := time.Now()
		budget := c.limits.RequestTimeout
		for _, item := range batch {
			item.attempts++
			if item.firstSent.IsZero() {
				item.firstSent = now
			}
			item.inFlight = true
			rem := c.limits.RetryBudget - now.Sub(item.firstSent)
			if rem < budget {
				budget = rem
			}
		}
		if budget < time.Millisecond {
			budget = time.Millisecond
		}
		ep := c.endpoints[c.endpointIndex]
		expectedProj := c.expectedProj
		reqCtx, cancel := context.WithTimeout(context.Background(), budget)
		c.cancelInFlight = cancel
		c.inFlightBatch = true
		c.mu.Unlock()

		res := c.sendBatch(reqCtx, ep, batch, expectedProj)
		cancel()

		c.mu.Lock()
		c.cancelInFlight = nil
		c.inFlightBatch = false
		for _, item := range batch {
			item.inFlight = false
		}
		c.handleResultLocked(batch, res)
		c.mu.Unlock()
	}
}

func (c *Client) selectBatchLocked(now time.Time) ([]*eventEntry, time.Duration) {
	for _, item := range slices.Clone(c.queue) {
		if !item.firstSent.IsZero() && now.Sub(item.firstSent) >= c.limits.RetryBudget {
			c.removeLocked(item, "retry_budget")
		}
	}
	if len(c.queue) == 0 {
		return nil, 0
	}
	if now.Before(c.cooldownUntil) {
		wait := c.cooldownUntil.Sub(now)
		for _, item := range c.queue {
			if !item.firstSent.IsZero() {
				exp := item.firstSent.Add(c.limits.RetryBudget).Sub(now)
				if exp < wait {
					wait = exp
				}
			}
		}
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		return nil, wait
	}
	eligible := make([]*eventEntry, 0, len(c.queue))
	hasDueEvent, hasDueLog := false, false
	var nextWake time.Time
	for _, item := range c.queue {
		if !item.readyAt.After(now) {
			eligible = append(eligible, item)
			if item.attempts == 0 {
				switch item.event.Kind {
				case "event":
					hasDueEvent = true
				case "log":
					hasDueLog = true
				}
			}
		} else if nextWake.IsZero() || item.readyAt.Before(nextWake) {
			nextWake = item.readyAt
		}
		if !item.firstSent.IsZero() {
			exp := item.firstSent.Add(c.limits.RetryBudget)
			if nextWake.IsZero() || exp.Before(nextWake) {
				nextWake = exp
			}
		}
	}
	if hasDueEvent || hasDueLog {
		for _, item := range c.queue {
			if item.readyAt.After(now) && item.attempts == 0 && (hasDueEvent && item.event.Kind == "event" || hasDueLog && item.event.Kind == "log") {
				eligible = append(eligible, item)
			}
		}
	}
	if len(eligible) == 0 {
		if nextWake.IsZero() {
			return nil, 0
		}
		wait := nextWake.Sub(now)
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		return nil, wait
	}
	priority := func(kind string) int {
		switch kind {
		case "error":
			return 0
		case "log":
			return 2
		default:
			return 1
		}
	}
	slices.SortStableFunc(eligible, func(a, b *eventEntry) int { return priority(a.event.Kind) - priority(b.event.Kind) })
	logBatch := eligible[0].event.Kind == "log"
	selected := make([]*eventEntry, 0, c.limits.BatchSize)
	selectedIDs := make(map[string]struct{}, c.limits.BatchSize)
	batchLimit := c.limits.BatchSize
	batchBytes := c.envelopeBaseLen
	for _, item := range eligible {
		if (item.event.Kind == "log") != logBatch {
			break
		}
		if _, exists := selectedIDs[item.event.ID]; exists {
			continue
		}
		limit := batchLimit
		if item.batchLimit < limit {
			limit = item.batchLimit
		}
		if len(selected) >= limit {
			break
		}
		candidateBytes := batchBytes + item.bytes
		if len(selected) > 0 {
			candidateBytes++
		}
		if candidateBytes > c.limits.BatchBytes {
			if len(selected) == 0 {
				c.removeLocked(item, "payload_too_large")
			}
			continue
		}
		selected = append(selected, item)
		selectedIDs[item.event.ID] = struct{}{}
		batchBytes = candidateBytes
		batchLimit = limit
	}
	if len(selected) == 0 && len(c.queue) > 0 && !nextWake.IsZero() {
		wait := nextWake.Sub(now)
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		return nil, wait
	}
	return selected, 0
}

const ingestGzipMinBytes = 512

func gzipBytes(body []byte) ([]byte, bool) {
	var compressed bytes.Buffer
	gz := gzip.NewWriter(&compressed)
	if _, err := gz.Write(body); err != nil {
		return nil, false
	}
	if err := gz.Close(); err != nil {
		return nil, false
	}
	return compressed.Bytes(), true
}

func maybeGzipPayload(body []byte) ([]byte, string) {
	if len(body) < ingestGzipMinBytes {
		return body, ""
	}
	compressed, ok := gzipBytes(body)
	if !ok || len(compressed) >= len(body) {
		return body, ""
	}
	return compressed, "gzip"
}

func (c *Client) sendBatch(ctx context.Context, endpoint string, batch []*eventEntry, expectedProj string) attemptResult {
	events := make([]CaptureEvent, len(batch))
	for i, item := range batch {
		events[i] = item.event
	}
	body, err := marshalCompact(wireEnvelope{
		SchemaVersion: "1",
		Environment:   c.environment,
		Service:       c.service,
		Release:       c.release,
		BuildID:       c.buildID,
		Events:        events,
	})
	if err != nil {
		return attemptResult{status: 0}
	}
	wireBody, encoding := body, ""
	if !c.disableGzip {
		wireBody, encoding = maybeGzipPayload(body)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(wireBody))
	if err != nil {
		return attemptResult{status: 0}
	}
	req.Header.Set("Content-Type", "application/json")
	if encoding != "" {
		req.Header.Set("Content-Encoding", encoding)
	}
	req.Header.Set("Authorization", "Bearer "+c.writeToken)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return attemptResult{status: 0}
	}
	defer resp.Body.Close()
	retryAfter := parseRetryAfter(resp.Header.Get("Retry-After"), time.Now())
	raw, err := readBounded(ctx, resp.Body, maxResponseBytes)
	if err != nil {
		if resp.StatusCode == http.StatusTooManyRequests {
			return attemptResult{status: http.StatusTooManyRequests, retryAfter: retryAfter}
		}
		if resp.StatusCode == http.StatusBadRequest ||
			resp.StatusCode == http.StatusUnauthorized ||
			resp.StatusCode == http.StatusForbidden ||
			resp.StatusCode == http.StatusNotFound ||
			resp.StatusCode == http.StatusRequestEntityTooLarge ||
			resp.StatusCode == http.StatusUnsupportedMediaType {
			return attemptResult{status: resp.StatusCode}
		}
		return attemptResult{status: 0}
	}
	if resp.StatusCode == http.StatusOK {
		ack, ok := parseIngestAck(raw, c.environment, c.service, expectedProj, batch)
		if !ok {
			return attemptResult{status: 0}
		}
		return attemptResult{status: http.StatusOK, acknowledgement: ack}
	}
	apiErr, ok := parseIngestError(raw, batch)
	if !ok {
		if resp.StatusCode == http.StatusTooManyRequests {
			return attemptResult{status: http.StatusTooManyRequests, retryAfter: retryAfter}
		}
		if resp.StatusCode == http.StatusBadRequest ||
			resp.StatusCode == http.StatusUnauthorized ||
			resp.StatusCode == http.StatusForbidden ||
			resp.StatusCode == http.StatusNotFound ||
			resp.StatusCode == http.StatusRequestEntityTooLarge ||
			resp.StatusCode == http.StatusUnsupportedMediaType {
			return attemptResult{status: resp.StatusCode}
		}
		if resp.StatusCode >= 500 {
			return attemptResult{status: resp.StatusCode}
		}
		return attemptResult{status: 0}
	}
	if apiErr.Error.RetryAfterMs != nil && *apiErr.Error.RetryAfterMs > 0 {
		bodyDelay := clampRetryMs(*apiErr.Error.RetryAfterMs)
		if bodyDelay > retryAfter {
			retryAfter = bodyDelay
		}
	}
	return attemptResult{
		status:     resp.StatusCode,
		apiError:   apiErr,
		retryAfter: retryAfter,
	}
}

func parseIngestAck(raw []byte, env, service, expectedProj string, batch []*eventEntry) (*wireIngestResponse, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var res wireIngestResponse
	if err := dec.Decode(&res); err != nil {
		return nil, false
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, false
	}
	if !isValidUUIDv4(res.RequestID) || !isValidProjectID(res.ProjectID) {
		return nil, false
	}
	if res.Environment != env || res.Service != service || res.Source != "server" {
		return nil, false
	}
	if expectedProj != "" && res.ProjectID != expectedProj {
		return nil, false
	}
	if len(res.Acknowledged) != len(batch) {
		return nil, false
	}
	ids := make(map[string]struct{}, len(batch))
	for _, item := range batch {
		ids[item.event.ID] = struct{}{}
	}
	for _, ack := range res.Acknowledged {
		if !isValidUUIDv4(ack.ID) || (ack.Status != "stored" && ack.Status != "already_present") {
			return nil, false
		}
		if !isValidInstant(ack.ReceivedAt) || !isValidInstant(ack.RetainUntil) || ack.RetainUntil <= ack.ReceivedAt {
			return nil, false
		}
		if _, ok := ids[ack.ID]; !ok {
			return nil, false
		}
		delete(ids, ack.ID)
	}
	return &res, len(ids) == 0
}

func parseIngestError(raw []byte, batch []*eventEntry) (*wireErrorBody, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var body wireErrorBody
	if err := dec.Decode(&body); err != nil {
		return nil, false
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, false
	}
	if !isValidUUIDv4(body.RequestID) || body.Error == nil ||
		body.Error.Code == nil || body.Error.Message == nil || body.Error.Retryable == nil {
		return nil, false
	}
	if len(*body.Error.Code) > 64 || len(*body.Error.Message) > 256 {
		return nil, false
	}
	if body.Error.Outcome != "not_committed" && body.Error.Outcome != "unknown" {
		return nil, false
	}
	if body.Error.RetryAfterMs != nil && (*body.Error.RetryAfterMs < 0 || *body.Error.RetryAfterMs > maxSafeInteger) {
		return nil, false
	}
	if len(body.Error.Items) > 20 {
		return nil, false
	}
	seen := make(map[int]struct{}, len(body.Error.Items))
	for _, item := range body.Error.Items {
		if item.Index == nil || *item.Index < 0 || *item.Index >= len(batch) || item.Reason == nil || len(*item.Reason) > 64 {
			return nil, false
		}
		if _, dup := seen[*item.Index]; dup {
			return nil, false
		}
		if item.ID != nil && (!isValidUUIDv4(*item.ID) || *item.ID != batch[*item.Index].event.ID) {
			return nil, false
		}
		seen[*item.Index] = struct{}{}
	}
	return &body, true
}

func (c *Client) retryEntryLocked(item *eventEntry, retryAfter time.Duration, jitter float64, now time.Time) time.Time {
	backoff := float64(c.limits.RetryBase) * math.Pow(2, float64(item.attempts-1))
	if backoff > float64(c.limits.RetryMax) {
		backoff = float64(c.limits.RetryMax)
	}
	delay := time.Duration(math.Ceil(backoff * jitter))
	if retryAfter > delay {
		delay = retryAfter
	}
	delay = clampRetryDuration(delay)
	readyAt := now.Add(delay)
	if item.attempts >= c.limits.MaxAttempts {
		c.removeLocked(item, "retry_attempts")
	} else if readyAt.Sub(item.firstSent) >= c.limits.RetryBudget {
		c.removeLocked(item, "retry_budget")
	} else {
		item.readyAt = readyAt
	}
	return readyAt
}

func (c *Client) handleResultLocked(batch []*eventEntry, res attemptResult) {
	if c.state == "closed" {
		return
	}
	if res.acknowledgement != nil {
		if c.expectedProj == "" {
			c.expectedProj = res.acknowledgement.ProjectID
		}
		for _, item := range batch {
			for obs := range c.observers {
				if _, ok := obs.tracked[item.event.ID]; ok {
					obs.acknowledged[item.event.ID] = struct{}{}
				}
			}
			c.removeLocked(item, "")
		}
		return
	}
	if res.status == http.StatusUnauthorized || res.status == http.StatusForbidden {
		if res.status == http.StatusUnauthorized {
			c.logAuthFailed, c.eventAuthFailed = true, true
		} else if batch[0].event.Kind == "log" {
			c.logAuthFailed = true
		} else {
			c.eventAuthFailed = true
		}
		for _, item := range slices.Clone(c.queue) {
			if c.deniedLocked(item.event.Kind) {
				c.removeLocked(item, "authorization")
			}
		}
		return
	}
	if res.status == http.StatusBadRequest || res.status == http.StatusNotFound || res.status == http.StatusUnsupportedMediaType {
		for _, item := range batch {
			c.removeLocked(item, "invalid_request")
		}
		return
	}
	now := time.Now()
	if res.status == http.StatusConflict || res.status == http.StatusGone || res.status == http.StatusUnprocessableEntity {
		var items []wireErrorItem
		if res.apiError != nil && res.apiError.Error != nil {
			items = res.apiError.Error.Items
		}
		if len(items) == 0 {
			reason := "invalid_response_items"
			if res.status == http.StatusGone {
				reason = "event_expired"
			}
			for _, item := range batch {
				c.removeLocked(item, reason)
			}
			return
		}
		invalid := make(map[int]struct{}, len(items))
		for _, it := range items {
			invalid[*it.Index] = struct{}{}
		}
		badReason := "invalid_event"
		if res.status == http.StatusConflict {
			badReason = "event_conflict"
		} else if res.status == http.StatusGone {
			badReason = "event_expired"
		}
		jitter := 0.5 + rand.Float64()*0.5
		for idx, item := range batch {
			if _, isBad := invalid[idx]; isBad {
				c.removeLocked(item, badReason)
			} else if item.regrouped {
				c.removeLocked(item, "regroup_limit")
			} else {
				item.regrouped = true
				c.retryEntryLocked(item, 0, jitter, now)
			}
		}
		return
	}
	if res.status == http.StatusRequestEntityTooLarge {
		var items []wireErrorItem
		if res.apiError != nil && res.apiError.Error != nil {
			items = res.apiError.Error.Items
		}
		if len(items) > 0 {
			invalid := make(map[int]struct{}, len(items))
			for _, it := range items {
				invalid[*it.Index] = struct{}{}
			}
			jitter := 0.5 + rand.Float64()*0.5
			for idx, item := range batch {
				if _, isBad := invalid[idx]; isBad {
					c.removeLocked(item, "payload_too_large")
				} else if item.regrouped {
					c.removeLocked(item, "regroup_limit")
				} else {
					item.regrouped = true
					c.retryEntryLocked(item, 0, jitter, now)
				}
			}
			return
		}
		jitter := 0.5 + rand.Float64()*0.5
		for _, item := range batch {
			if len(batch) == 1 || item.split {
				c.removeLocked(item, "payload_too_large")
			} else {
				item.split = true
				item.batchLimit = (len(batch) + 1) / 2
				c.retryEntryLocked(item, 0, jitter, now)
			}
		}
		return
	}
	if res.status != http.StatusTooManyRequests {
		c.endpointIndex = (c.endpointIndex + 1) % len(c.endpoints)
	}
	jitter := 0.5 + rand.Float64()*0.5
	for _, item := range batch {
		retryAfter := time.Duration(0)
		if res.status == http.StatusTooManyRequests {
			retryAfter = res.retryAfter
		}
		readyAt := c.retryEntryLocked(item, retryAfter, jitter, now)
		if res.status == http.StatusTooManyRequests && readyAt.After(c.cooldownUntil) {
			c.cooldownUntil = readyAt
		}
	}
}

func (c *Client) RegisterProperties(properties map[string]any) {
	if len(properties) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == "closing" || c.state == "closed" {
		return
	}
	for k, v := range properties {
		if k == "" || k == "__proto__" || strings.ContainsRune(k, 0) || len(k) > 128 {
			continue
		}
		if v == nil {
			delete(c.superProps, k)
			continue
		}
		if _, exists := c.superProps[k]; exists || len(c.superProps) < 32 {
			c.superProps[k] = v
		}
	}
}

func (c *Client) UnregisterProperty(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.superProps, key)
}

func evalSuperPropFunc(fn func() any) (val any, ok bool) {
	defer func() {
		if recover() != nil {
			val = nil
			ok = false
		}
	}()
	val = fn()
	return val, val != nil
}

func (c *Client) mergeSuperProperties(properties map[string]any) map[string]any {
	c.mu.Lock()
	if len(c.superProps) == 0 {
		c.mu.Unlock()
		return properties
	}
	snapshot := make(map[string]any, len(c.superProps))
	for k, v := range c.superProps {
		snapshot[k] = v
	}
	c.mu.Unlock()
	merged := make(map[string]any, len(snapshot)+len(properties))
	for k, v := range snapshot {
		if fn, ok := v.(func() any); ok {
			if val, valid := evalSuperPropFunc(fn); valid {
				merged[k] = val
			}
		} else {
			merged[k] = v
		}
	}
	for k, v := range properties {
		merged[k] = v
	}
	return merged
}

func (c *Client) TrackTimerStart(eventName string) {
	if eventName == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == "closing" || c.state == "closed" {
		return
	}
	if _, exists := c.timers[eventName]; !exists && len(c.timers) >= 64 {
		return
	}
	c.timers[eventName] = goTimerState{startedAt: time.Now(), running: true}
}

func (c *Client) TrackTimerPause(eventName string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st, ok := c.timers[eventName]
	if !ok || !st.running {
		return
	}
	st.accumulated += time.Since(st.startedAt)
	st.running = false
	c.timers[eventName] = st
}

func (c *Client) TrackTimerResume(eventName string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	st, ok := c.timers[eventName]
	if !ok || st.running {
		return
	}
	st.startedAt = time.Now()
	st.running = true
	c.timers[eventName] = st
}

func (c *Client) TrackTimerEnd(ctx context.Context, eventName string, properties map[string]any, capture *CaptureContext) string {
	c.mu.Lock()
	st, ok := c.timers[eventName]
	if !ok {
		c.mu.Unlock()
		return ""
	}
	delete(c.timers, eventName)
	c.mu.Unlock()
	elapsed := st.accumulated
	if st.running {
		elapsed += time.Since(st.startedAt)
	}
	ms := elapsed.Milliseconds()
	if ms < 0 {
		ms = 0
	}
	merged := make(map[string]any, len(properties)+1)
	for k, v := range properties {
		merged[k] = v
	}
	merged["event_duration_ms"] = ms
	return c.Track(ctx, eventName, merged, capture)
}

func (c *Client) ProfileSet(ctx context.Context, userID string, properties map[string]any) error {
	props, _, ok := validateModeProperties(properties, nil, PolicyStandard, c.redactKeys)
	if !ok || len(props) == 0 {
		return errInvalidConfig
	}
	return c.sendProfile(ctx, wireProfileMutation{
		SchemaVersion: "1",
		Environment:   c.environment,
		Service:       c.service,
		UserID:        userID,
		Set:           props,
	})
}

func (c *Client) ProfileSetOnce(ctx context.Context, userID string, properties map[string]any) error {
	props, _, ok := validateModeProperties(properties, nil, PolicyStandard, c.redactKeys)
	if !ok || len(props) == 0 {
		return errInvalidConfig
	}
	return c.sendProfile(ctx, wireProfileMutation{
		SchemaVersion: "1",
		Environment:   c.environment,
		Service:       c.service,
		UserID:        userID,
		SetOnce:       props,
	})
}

func (c *Client) ProfileIncrement(ctx context.Context, userID string, deltas map[string]float64) error {
	if len(deltas) == 0 || len(deltas) > 32 {
		return errInvalidConfig
	}
	valid := make(map[string]float64, len(deltas))
	for k, v := range deltas {
		if k == "" || k == "__proto__" || strings.ContainsRune(k, 0) || len(k) > 128 || math.IsNaN(v) || math.IsInf(v, 0) || (math.Trunc(v) == v && math.Abs(v) > maxSafeInteger) {
			return errInvalidConfig
		}
		valid[k] = v
	}
	return c.sendProfile(ctx, wireProfileMutation{
		SchemaVersion: "1",
		Environment:   c.environment,
		Service:       c.service,
		UserID:        userID,
		Increment:     valid,
	})
}

func (c *Client) ProfileUnset(ctx context.Context, userID string, keys []string) error {
	if len(keys) == 0 || len(keys) > 32 {
		return errInvalidConfig
	}
	for _, k := range keys {
		if k == "" || k == "__proto__" || strings.ContainsRune(k, 0) || len(k) > 128 {
			return errInvalidConfig
		}
	}
	return c.sendProfile(ctx, wireProfileMutation{
		SchemaVersion: "1",
		Environment:   c.environment,
		Service:       c.service,
		UserID:        userID,
		Unset:         keys,
	})
}

func (c *Client) sendProfile(ctx context.Context, mutation wireProfileMutation) error {
	if mutation.UserID == "" || strings.ContainsRune(mutation.UserID, 0) || len(mutation.UserID) > 128 {
		return errInvalidConfig
	}
	c.mu.Lock()
	if c.state == "closing" || c.state == "closed" || c.eventAuthFailed || c.writeToken == "" {
		c.mu.Unlock()
		return errors.New("telemetry client closed or unauthorized")
	}
	writeToken := c.writeToken
	c.mu.Unlock()
	body, err := marshalCompact(mutation)
	if err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancelOperation := context.WithCancel(ctx)
	stop := context.AfterFunc(c.profileLifetime, cancelOperation)
	defer cancelOperation()
	defer stop()
	wireBody, encoding := body, ""
	if !c.disableGzip {
		wireBody, encoding = maybeGzipPayload(body)
	}
	var lastErr error
	for _, ep := range c.endpoints {
		if err := c.profileLifetime.Err(); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !strings.HasSuffix(ep, "/v1/ingest/server") {
			continue
		}
		profileURL := strings.TrimSuffix(ep, "/v1/ingest/server") + "/v1/profiles/server"
		reqCtx, cancel := context.WithTimeout(ctx, c.limits.RequestTimeout)
		req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodPost, profileURL, bytes.NewReader(wireBody))
		if reqErr != nil {
			cancel()
			lastErr = reqErr
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		if encoding != "" {
			req.Header.Set("Content-Encoding", encoding)
		}
		req.Header.Set("Authorization", "Bearer "+writeToken)
		resp, doErr := c.httpClient.Do(req)
		if doErr != nil {
			cancel()
			return doErr
		}
		raw, readErr := readBounded(reqCtx, resp.Body, maxResponseBytes)
		_ = resp.Body.Close()
		cancel()
		if err := c.profileLifetime.Err(); err != nil {
			return err
		}
		if resp.StatusCode == http.StatusOK {
			return nil
		}
		lastErr = errors.New("profile request failed")
		apiErr, valid := parseIngestError(raw, nil)
		if resp.StatusCode < 500 || readErr != nil || !valid || !*apiErr.Error.Retryable || apiErr.Error.Outcome != "not_committed" {
			return lastErr
		}
	}
	if lastErr == nil {
		return errInvalidConfig
	}
	return lastErr
}
