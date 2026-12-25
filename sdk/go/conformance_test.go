package telemetry

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type conformanceVectors struct {
	DeterministicEventID []struct {
		Input    string `json:"input"`
		Expected string `json:"expected"`
	} `json:"deterministic_event_id"`
	IsSensitiveKey []struct {
		Key      string `json:"key"`
		Expected bool   `json:"expected"`
	} `json:"is_sensitive_key"`
	RedactText []struct {
		Input    string `json:"input"`
		MaxBytes int    `json:"max_bytes"`
		Expected string `json:"expected"`
		Redacted bool   `json:"redacted"`
	} `json:"redact_text"`
	RedactProperties []struct {
		Input    map[string]any `json:"input"`
		Expected map[string]any `json:"expected"`
	} `json:"redact_properties"`
	ParseDSN []struct {
		Input    string `json:"input"`
		Valid    bool   `json:"valid"`
		Expected *struct {
			Endpoint    string `json:"endpoint"`
			Credential  string `json:"credential"`
			Environment string `json:"environment"`
			Service     string `json:"service"`
		} `json:"expected"`
	} `json:"parse_dsn"`
}

func TestCrossLanguageGoldenConformance(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "conformance", "vectors.json"))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vec conformanceVectors
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatalf("unmarshal vectors: %v", err)
	}
	for _, item := range vec.DeterministicEventID {
		got := DeterministicEventID(item.Input)
		if got != item.Expected {
			t.Fatalf("DeterministicEventID(%q) = %q, want %q", item.Input, got, item.Expected)
		}
	}
	for _, item := range vec.IsSensitiveKey {
		got := IsSensitiveKey(item.Key, nil)
		if got != item.Expected {
			t.Fatalf("IsSensitiveKey(%q) = %v, want %v", item.Key, got, item.Expected)
		}
	}
	for _, item := range vec.RedactText {
		got, redacted, _ := RedactText(item.Input, item.MaxBytes)
		if got != item.Expected || redacted != item.Redacted {
			t.Fatalf("RedactText(%q) = (%q, %v), want (%q, %v)", item.Input, got, redacted, item.Expected, item.Redacted)
		}
	}
	for _, item := range vec.RedactProperties {
		got, _, _ := RedactProperties(item.Input, nil)
		gotJSON, _ := json.Marshal(got)
		wantJSON, _ := json.Marshal(item.Expected)
		if string(gotJSON) != string(wantJSON) {
			t.Fatalf("RedactProperties = %s, want %s", gotJSON, wantJSON)
		}
	}
	for _, item := range vec.ParseDSN {
		parsed, err := ParseDSN(item.Input)
		if item.Valid {
			if err != nil {
				t.Fatalf("ParseDSN(%q) unexpected error: %v", item.Input, err)
			}
			if parsed.Endpoint != item.Expected.Endpoint ||
				parsed.Token != item.Expected.Credential ||
				parsed.Environment != item.Expected.Environment ||
				parsed.Service != item.Expected.Service {
				t.Fatalf("ParseDSN(%q) = %+v, want %+v", item.Input, parsed, item.Expected)
			}
		} else if err == nil {
			t.Fatalf("ParseDSN(%q) expected error, got %+v", item.Input, parsed)
		}
	}
}
