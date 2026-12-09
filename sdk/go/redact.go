package telemetry

import (
	"net/url"
	"regexp"
	"strings"
)

var defaultSensitiveKeyFragments = []string{
	"password",
	"passwd",
	"secret",
	"token",
	"api_key",
	"apikey",
	"authorization",
	"cookie",
	"set_cookie",
	"credit_card",
	"card_number",
	"cvv",
	"cvc",
	"ssn",
	"private_key",
	"access_key",
	"client_secret",
	"bearer",
	"jwt",
	"auth_header",
	"passphrase",
}

var (
	reAuthHeader = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`)
	reJWT        = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)
	reSecretKey  = regexp.MustCompile(`\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AKIA|ASIA)[A-Za-z0-9_-]{12,}\b`)
	reEmail      = regexp.MustCompile(`\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`)
	reURL        = regexp.MustCompile(`(?i)\bhttps?://[^\s"'<>]+`)
	reCard       = regexp.MustCompile(`\b(?:\d[ -]?){13,19}\b`)
)

func luhnCheck(digits string) bool {
	sum := 0
	doubleNext := false
	for i := len(digits) - 1; i >= 0; i-- {
		d := int(digits[i] - '0')
		if d < 0 || d > 9 {
			return false
		}
		if doubleNext {
			d *= 2
			if d > 9 {
				d -= 9
			}
		}
		sum += d
		doubleNext = !doubleNext
	}
	return sum%10 == 0
}

func IsSensitiveKey(key string, extra map[string]struct{}) bool {
	lower := strings.ToLower(key)
	if len(extra) > 0 {
		if _, ok := extra[lower]; ok {
			return true
		}
		if _, ok := extra[key]; ok {
			return true
		}
	}
	for _, frag := range defaultSensitiveKeyFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}

func RedactText(input string, maxBytes int) (string, bool, bool) {
	if maxBytes <= 0 {
		maxBytes = 256
	}
	text := strings.ReplaceAll(input, "\x00", "")
	redacted := text != input

	next := reAuthHeader.ReplaceAllString(text, "$1 [REDACTED]")
	if next != text {
		redacted = true
		text = next
	}
	next = reJWT.ReplaceAllString(text, "[REDACTED_JWT]")
	if next != text {
		redacted = true
		text = next
	}
	next = reSecretKey.ReplaceAllString(text, "[REDACTED_KEY]")
	if next != text {
		redacted = true
		text = next
	}
	next = reURL.ReplaceAllStringFunc(text, func(raw string) string {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Host == "" {
			return raw
		}
		return parsed.Scheme + "://" + parsed.Host + parsed.Path
	})
	if next != text {
		redacted = true
		text = next
	}
	next = reEmail.ReplaceAllString(text, "[REDACTED_EMAIL]")
	if next != text {
		redacted = true
		text = next
	}
	next = reCard.ReplaceAllStringFunc(text, func(raw string) string {
		digits := strings.ReplaceAll(strings.ReplaceAll(raw, "-", ""), " ", "")
		if len(digits) >= 13 && len(digits) <= 19 && luhnCheck(digits) {
			return "[REDACTED_CARD]"
		}
		return raw
	})
	if next != text {
		redacted = true
		text = next
	}

	clipped := clipUTF8(text, maxBytes)
	return clipped, redacted, clipped != text
}

func RedactProperties(input map[string]any, extra map[string]struct{}) (map[string]any, bool, bool) {
	out := make(map[string]any, len(input))
	redacted := false
	truncated := false
	for k, v := range input {
		if v == nil {
			out[k] = nil
			continue
		}
		if IsSensitiveKey(k, extra) {
			out[k] = "[REDACTED]"
			redacted = true
			continue
		}
		if s, ok := v.(string); ok {
			clean, r, t := RedactText(s, 256)
			out[k] = clean
			if r {
				redacted = true
			}
			if t {
				truncated = true
			}
			continue
		}
		out[k] = v
	}
	return out, redacted, truncated
}
