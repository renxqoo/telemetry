package telemetry

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxEndpointBytes   = 2048
	maxSafeInteger     = 9007199254740991
	maxRetryAfterBytes = 128
	maxRetryDelay      = time.Duration(math.MaxInt32) * time.Millisecond
	maxEventJSONBytes  = 8192
	maxBatchJSONBytes  = 32768
	maxEventPropsBytes = 2048
	maxEventPropsKeys  = 32
	maxStringPropBytes = 256
	maxFrames          = 30
	maxResponseBytes   = 65536
)

var (
	errInvalidConfig    = errors.New("invalid telemetry configuration")
	errOversizedBody    = errors.New("response body exceeds maximum size")
	errRedirectDisabled = errors.New("redirects disabled")
)

func validateEndpointURL(raw string, requireRootPath bool) (string, error) {
	if len(raw) == 0 || len(raw) > maxEndpointBytes || !utf8.ValidString(raw) {
		return "", errInvalidConfig
	}
	if strings.ContainsAny(raw, "?#\\") {
		return "", errInvalidConfig
	}
	for _, r := range raw {
		if r < 32 || r == 127 || unicode.IsSpace(r) {
			return "", errInvalidConfig
		}
	}
	if !strings.HasPrefix(raw, "http://") && !strings.HasPrefix(raw, "https://") {
		return "", errInvalidConfig
	}
	afterScheme := raw[strings.Index(raw, "://")+3:]
	authority := afterScheme
	if slash := strings.IndexByte(afterScheme, '/'); slash >= 0 {
		authority = afterScheme[:slash]
	}
	if authority == "" || strings.Contains(authority, "@") || strings.HasSuffix(authority, ":") {
		return "", errInvalidConfig
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", errInvalidConfig
	}
	if parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return "", errInvalidConfig
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", errInvalidConfig
	}
	hostname := parsed.Hostname()
	if hostname == "" {
		return "", errInvalidConfig
	}
	if portStr := parsed.Port(); portStr != "" {
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return "", errInvalidConfig
		}
	}
	if requireRootPath && parsed.Path != "" && parsed.Path != "/" {
		return "", errInvalidConfig
	}
	if parsed.Scheme == "http" {
		host := strings.ToLower(hostname)
		if host != "127.0.0.1" && host != "::1" && host != "localhost" {
			return "", errInvalidConfig
		}
	}
	return raw, nil
}

func resolveIngestEndpoint(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	if parsed.Path == "" || parsed.Path == "/" {
		return strings.TrimRight(raw, "/") + "/v1/ingest/server"
	}
	return raw
}

func resolveTracesEndpoint(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	base := &url.URL{Scheme: parsed.Scheme, Host: parsed.Host, Path: "/v1/traces"}
	return base.String()
}

func validText(value string, minBytes, maxBytes int) bool {
	if len(value) < minBytes || len(value) > maxBytes || !utf8.ValidString(value) {
		return false
	}
	return !strings.ContainsRune(value, 0)
}

func validWriteToken(token string) bool {
	if len(token) == 0 || !utf8.ValidString(token) {
		return false
	}
	for _, r := range token {
		if r < 33 || r > 126 {
			return false
		}
	}
	return true
}

func isLowerHex(value string) bool {
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isHex(value string) bool {
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isAllZero(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] != '0' {
			return false
		}
	}
	return true
}

func isValidUUIDv4(value string) bool {
	if len(value) != 36 {
		return false
	}
	if value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
		return false
	}
	if value[14] != '4' {
		return false
	}
	switch value[19] {
	case '8', '9', 'a', 'b':
	default:
		return false
	}
	parts := []string{value[0:8], value[9:13], value[14:18], value[19:23], value[24:36]}
	for _, part := range parts {
		if !isLowerHex(part) {
			return false
		}
	}
	return true
}

func isValidProjectID(value string) bool {
	if len(value) != 36 {
		return false
	}
	if value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
		return false
	}
	parts := []string{value[0:8], value[9:13], value[14:18], value[19:23], value[24:36]}
	for _, part := range parts {
		if !isHex(part) {
			return false
		}
	}
	if strings.EqualFold(value, "00000000-0000-0000-0000-000000000000") ||
		strings.EqualFold(value, "ffffffff-ffff-ffff-ffff-ffffffffffff") {
		return true
	}
	if value[14] < '1' || value[14] > '8' {
		return false
	}
	switch value[19] {
	case '8', '9', 'a', 'b', 'A', 'B':
		return true
	default:
		return false
	}
}

func isValidInstant(value string) bool {
	if len(value) != 24 || strings.HasPrefix(value, "0000-") {
		return false
	}
	parsed, err := time.Parse("2006-01-02T15:04:05.000Z", value)
	if err != nil {
		return false
	}
	return parsed.UTC().Format("2006-01-02T15:04:05.000Z") == value
}

func formatInstant(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func isValidEventName(value string) bool {
	if len(value) == 0 || len(value) > 64 {
		return false
	}
	if value[0] < 'a' || value[0] > 'z' {
		return false
	}
	for i := 1; i < len(value); i++ {
		c := value[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-') {
			return false
		}
	}
	return true
}

func isValidErrorType(value string) bool {
	if len(value) == 0 || len(value) > 64 {
		return false
	}
	if !((value[0] >= 'a' && value[0] <= 'z') || (value[0] >= 'A' && value[0] <= 'Z')) {
		return false
	}
	for i := 1; i < len(value); i++ {
		c := value[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-') {
			return false
		}
	}
	return true
}

func isSafeFloat(v float64) bool {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return false
	}
	if math.Trunc(v) == v && math.Abs(v) > maxSafeInteger {
		return false
	}
	return true
}

func clipUTF8(value string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(value) <= maxBytes && utf8.ValidString(value) {
		return value
	}
	var out strings.Builder
	out.Grow(min(len(value), maxBytes))
	size := 0
	for _, r := range value {
		rl := utf8.RuneLen(r)
		if rl < 0 {
			rl = utf8.RuneLen(utf8.RuneError)
			r = utf8.RuneError
		}
		if size+rl > maxBytes {
			break
		}
		out.WriteRune(r)
		size += rl
	}
	return out.String()
}

func newUUIDv4() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(fmt.Sprintf("telemetry: crypto/rand failed: %v", err))
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	var out [36]byte
	hex.Encode(out[0:8], b[0:4])
	out[8] = '-'
	hex.Encode(out[9:13], b[4:6])
	out[13] = '-'
	hex.Encode(out[14:18], b[6:8])
	out[18] = '-'
	hex.Encode(out[19:23], b[8:10])
	out[23] = '-'
	hex.Encode(out[24:36], b[10:16])
	return string(out[:])
}

func randomHexID(byteLen int) string {
	buf := make([]byte, byteLen)
	for {
		if _, err := rand.Read(buf); err != nil {
			panic(fmt.Sprintf("telemetry: crypto/rand failed: %v", err))
		}
		nonZero := false
		for _, v := range buf {
			if v != 0 {
				nonZero = true
				break
			}
		}
		if nonZero {
			return hex.EncodeToString(buf)
		}
	}
}

func clampRetryDuration(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	if d > maxRetryDelay {
		return maxRetryDelay
	}
	return d
}

func clampRetryMs(ms int64) time.Duration {
	if ms <= 0 {
		return 0
	}
	maxMs := int64(maxRetryDelay / time.Millisecond)
	if ms >= maxMs {
		return maxRetryDelay
	}
	return time.Duration(ms) * time.Millisecond
}

func parseRetryAfter(header string, now time.Time) time.Duration {
	if header == "" || len(header) >= maxRetryAfterBytes {
		return 0
	}
	trimmed := strings.TrimSpace(header)
	if isPureDecimal(trimmed) {
		seconds, err := strconv.ParseFloat(trimmed, 64)
		if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds <= 0 {
			return 0
		}
		maxSeconds := float64(maxRetryDelay) / float64(time.Second)
		if seconds >= maxSeconds {
			return maxRetryDelay
		}
		return clampRetryDuration(time.Duration(math.Ceil(seconds * float64(time.Second))))
	}
	if parsed, err := http.ParseTime(trimmed); err == nil {
		return clampRetryDuration(parsed.Sub(now))
	}
	return 0
}

func isPureDecimal(s string) bool {
	if len(s) == 0 {
		return false
	}
	dot := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '.' {
			if dot || i == 0 || i == len(s)-1 {
				return false
			}
			dot = true
			continue
		}
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func readBounded(ctx context.Context, body io.Reader, limit int) ([]byte, error) {
	if body == nil {
		return nil, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	limited := io.LimitReader(body, int64(limit)+1)
	data, err := io.ReadAll(limited)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return nil, ctxErr
	}
	if err != nil {
		return nil, err
	}
	if len(data) > limit {
		return nil, errOversizedBody
	}
	return data, nil
}

func newHTTPClient(base *http.Client) *http.Client {
	transport := http.DefaultTransport
	if base != nil && base.Transport != nil {
		transport = base.Transport
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errRedirectDisabled
		},
	}
}
