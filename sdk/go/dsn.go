package telemetry

import (
	"net/url"
	"strings"
)

type ParsedDSN struct {
	Endpoint    string
	Token       string
	Environment string
	Service     string
}

func ParseDSN(raw string) (ParsedDSN, error) {
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "?#\x00\\") {
		return ParsedDSN{}, errInvalidConfig
	}
	for _, r := range raw {
		if r <= 32 || r == 127 {
			return ParsedDSN{}, errInvalidConfig
		}
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.User == nil {
		return ParsedDSN{}, errInvalidConfig
	}
	if _, hasPass := parsed.User.Password(); hasPass {
		return ParsedDSN{}, errInvalidConfig
	}
	token := parsed.User.Username()
	if !validWriteToken(token) {
		return ParsedDSN{}, errInvalidConfig
	}
	origin := parsed.Scheme + "://" + parsed.Host
	if _, err := validateEndpointURL(origin, true); err != nil {
		return ParsedDSN{}, errInvalidConfig
	}
	trimmed := strings.Trim(parsed.Path, "/")
	parts := strings.Split(trimmed, "/")
	if len(parts) != 2 {
		return ParsedDSN{}, errInvalidConfig
	}
	env, err1 := url.PathUnescape(parts[0])
	svc, err2 := url.PathUnescape(parts[1])
	if err1 != nil || err2 != nil || !validText(env, 1, 32) || !validText(svc, 1, 64) {
		return ParsedDSN{}, errInvalidConfig
	}
	return ParsedDSN{
		Endpoint:    origin,
		Token:       token,
		Environment: env,
		Service:     svc,
	}, nil
}
