package telemetry

import (
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"math/big"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
)

type SpanContext struct {
	TraceID    string
	SpanID     string
	TraceFlags byte
	TraceState string
	IsRemote   bool
}

type TraceStateRule struct {
	SafeValues    []string
	MaxValueBytes int
}

type TraceStateRules map[string]TraceStateRule

var (
	errInvalidTraceID    = errors.New("invalid trace or span id")
	errInvalidTraceState = errors.New("invalid tracestate")
)

func validateHexID(value string, expectedLen int) (string, error) {
	if len(value) != expectedLen || !isHex(value) || isAllZero(value) {
		return "", errInvalidTraceID
	}
	return strings.ToLower(value), nil
}

func isValidTraceStateKey(key string) bool {
	if len(key) == 0 {
		return false
	}
	at := strings.IndexByte(key, '@')
	if at < 0 {
		if len(key) > 256 || key[0] < 'a' || key[0] > 'z' {
			return false
		}
		return isValidTraceStateKeyChars(key[1:])
	}
	tenant := key[:at]
	vendor := key[at+1:]
	if len(tenant) == 0 || len(tenant) > 241 || len(vendor) == 0 || len(vendor) > 14 {
		return false
	}
	if !((tenant[0] >= 'a' && tenant[0] <= 'z') || (tenant[0] >= '0' && tenant[0] <= '9')) {
		return false
	}
	if vendor[0] < 'a' || vendor[0] > 'z' {
		return false
	}
	return isValidTraceStateKeyChars(tenant[1:]) && isValidTraceStateKeyChars(vendor[1:])
}

func isValidTraceStateKeyChars(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '*' || c == '/') {
			return false
		}
	}
	return true
}

func isValidTraceStateValue(val string) bool {
	if len(val) == 0 || len(val) > 256 || val[len(val)-1] == ' ' {
		return false
	}
	for i := 0; i < len(val); i++ {
		c := val[i]
		if c < 0x20 || c > 0x7e || c == ',' || c == '=' {
			return false
		}
	}
	return true
}

func normalizeTraceState(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if len(raw) > 512 {
		return "", errInvalidTraceState
	}
	keys := make(map[string]struct{})
	members := make([]string, 0, 8)
	for _, part := range strings.Split(raw, ",") {
		member := strings.Trim(part, " \t")
		if member == "" {
			continue
		}
		if len(members) >= 32 {
			return "", errInvalidTraceState
		}
		eq := strings.IndexByte(member, '=')
		if eq <= 0 {
			return "", errInvalidTraceState
		}
		key := member[:eq]
		val := member[eq+1:]
		if !isValidTraceStateKey(key) || !isValidTraceStateValue(val) {
			return "", errInvalidTraceState
		}
		if _, dup := keys[key]; dup {
			return "", errInvalidTraceState
		}
		keys[key] = struct{}{}
		members = append(members, key+"="+val)
	}
	return strings.Join(members, ","), nil
}

func filterTraceState(raw string, rules TraceStateRules) (string, error) {
	normalized, err := normalizeTraceState(raw)
	if err != nil {
		return "", err
	}
	if normalized == "" || len(rules) == 0 {
		return "", nil
	}
	kept := make([]string, 0, 4)
	for _, member := range strings.Split(normalized, ",") {
		if member == "" {
			continue
		}
		eq := strings.IndexByte(member, '=')
		key := member[:eq]
		val := member[eq+1:]
		rule, ok := rules[key]
		if !ok {
			continue
		}
		if len(val) <= rule.MaxValueBytes && slices.Contains(rule.SafeValues, val) {
			kept = append(kept, member)
		}
	}
	return strings.Join(kept, ","), nil
}

func validateTraceStateRules(rules TraceStateRules) (TraceStateRules, error) {
	cloned := make(TraceStateRules, len(rules))
	for key, rule := range rules {
		if len(rule.SafeValues) == 0 || rule.MaxValueBytes < 1 || rule.MaxValueBytes > 256 {
			return nil, errInvalidTraceState
		}
		values := make([]string, len(rule.SafeValues))
		for i, v := range rule.SafeValues {
			if len(v) == 0 || len(v) > rule.MaxValueBytes {
				return nil, errInvalidTraceState
			}
			if _, err := normalizeTraceState(key + "=" + v); err != nil {
				return nil, errInvalidTraceState
			}
			values[i] = v
		}
		cloned[key] = TraceStateRule{
			SafeValues:    values,
			MaxValueBytes: rule.MaxValueBytes,
		}
	}
	return cloned, nil
}

func ValidateSpanContext(ctx SpanContext, rules TraceStateRules) (SpanContext, error) {
	tid, err := validateHexID(ctx.TraceID, 32)
	if err != nil {
		return SpanContext{}, err
	}
	sid, err := validateHexID(ctx.SpanID, 16)
	if err != nil {
		return SpanContext{}, err
	}
	state, err := filterTraceState(ctx.TraceState, rules)
	if err != nil {
		state = ""
	}
	return SpanContext{
		TraceID:    tid,
		SpanID:     sid,
		TraceFlags: ctx.TraceFlags,
		TraceState: state,
		IsRemote:   ctx.IsRemote,
	}, nil
}

func ExtractTraceContext(headers http.Header, rules TraceStateRules) (SpanContext, bool) {
	if headers == nil {
		return SpanContext{}, false
	}
	var parentValues []string
	var stateKeys []string
	for name, vals := range headers {
		switch strings.ToLower(name) {
		case "traceparent":
			parentValues = append(parentValues, vals...)
		case "tracestate":
			stateKeys = append(stateKeys, name)
		}
	}
	sort.Strings(stateKeys)
	var stateValues []string
	for _, key := range stateKeys {
		stateValues = append(stateValues, headers[key]...)
	}
	if len(parentValues) != 1 {
		return SpanContext{}, false
	}
	parent := parentValues[0]
	if strings.Contains(parent, ",") || len(parent) < 55 {
		return SpanContext{}, false
	}
	if parent[2] != '-' || parent[35] != '-' || parent[52] != '-' {
		return SpanContext{}, false
	}
	version := parent[0:2]
	tid := parent[3:35]
	sid := parent[36:52]
	flagsHex := parent[53:55]
	rest := parent[55:]
	if !isLowerHex(version) || !isLowerHex(tid) || !isLowerHex(sid) || !isLowerHex(flagsHex) {
		return SpanContext{}, false
	}
	if version == "ff" {
		return SpanContext{}, false
	}
	if version == "00" && rest != "" {
		return SpanContext{}, false
	}
	if rest != "" {
		if rest[0] != '-' || len(rest) < 2 {
			return SpanContext{}, false
		}
		for i := 1; i < len(rest); i++ {
			if rest[i] < 0x21 || rest[i] > 0x7e {
				return SpanContext{}, false
			}
		}
	}
	flagsVal, err := strconv.ParseUint(flagsHex, 16, 8)
	if err != nil {
		return SpanContext{}, false
	}
	state := ""
	if len(stateValues) > 0 {
		if normalized, err := normalizeTraceState(strings.Join(stateValues, ",")); err == nil {
			state = normalized
		}
	}
	validated, err := ValidateSpanContext(SpanContext{
		TraceID:    tid,
		SpanID:     sid,
		TraceFlags: byte(flagsVal),
		TraceState: state,
		IsRemote:   true,
	}, rules)
	if err != nil {
		return SpanContext{}, false
	}
	return validated, true
}

func InjectTraceContext(ctx SpanContext, headers http.Header, rules TraceStateRules) bool {
	if headers == nil {
		return false
	}
	safe, err := ValidateSpanContext(ctx, rules)
	if err != nil {
		return false
	}
	for k := range headers {
		if strings.EqualFold(k, "traceparent") || strings.EqualFold(k, "tracestate") {
			delete(headers, k)
		}
	}
	headers.Set("traceparent", fmt.Sprintf("00-%s-%s-%02x", safe.TraceID, safe.SpanID, safe.TraceFlags&1))
	if safe.TraceState != "" {
		headers.Set("tracestate", safe.TraceState)
	}
	return true
}

func Sampled(traceID string, rate float64) bool {
	if len(traceID) != 32 || rate <= 0 || math.IsNaN(rate) {
		return false
	}
	if rate >= 1 {
		return true
	}
	bits := math.Float64bits(rate)
	exp := int((bits>>52)&0x7ff) - 1011
	mantissa := (bits & 0xfffffffffffff) | (uint64(1) << 52)
	threshold := new(big.Int).SetUint64(mantissa)
	if exp >= 0 {
		threshold.Lsh(threshold, uint(exp))
	} else {
		threshold.Rsh(threshold, uint(-exp))
	}
	raw, err := hex.DecodeString(traceID[16:])
	if err != nil || len(raw) != 8 {
		return false
	}
	sampleVal := new(big.Int).SetBytes(raw)
	return sampleVal.Cmp(threshold) < 0
}
