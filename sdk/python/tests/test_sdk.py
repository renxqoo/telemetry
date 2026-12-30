from __future__ import annotations

import asyncio
import gzip
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Tuple

ROOT = Path(__file__).resolve().parents[1]
REPO = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from oneaster_telemetry import (
    MAX_BATCH_BYTES,
    MAX_BATCH_EVENTS,
    CaptureContext,
    LLMModelPrice,
    LLMSpanOptions,
    LLMUsage,
    Telemetry,
    TelemetryOptions,
    compute_llm_cost_micro_usd,
    compute_llm_tps,
    deterministic_event_id,
    extract_trace_context,
    inject_trace_context,
    instrument_genai,
    instrument_openai,
    is_sensitive_key,
    parse_dsn,
    partition_batches,
    redact_properties,
    redact_text,
    utf8_bytes,
)


class TestConformanceAndPythonSdk(unittest.TestCase):
    def test_cross_language_golden_vectors(self) -> None:
        vectors = json.loads((REPO / "tests" / "conformance" / "vectors.json").read_text("utf-8"))

        for item in vectors["deterministic_event_id"]:
            self.assertEqual(deterministic_event_id(item["input"]), item["expected"])

        for item in vectors["is_sensitive_key"]:
            self.assertEqual(is_sensitive_key(item["key"]), item["expected"])

        for item in vectors["redact_text"]:
            val, redacted, _ = redact_text(item["input"], item["max_bytes"])
            self.assertEqual(val, item["expected"])
            self.assertEqual(redacted, item["redacted"])

        for item in vectors["redact_properties"]:
            props, _, _ = redact_properties(item["input"])
            self.assertEqual(props, item["expected"])

        for item in vectors["parse_dsn"]:
            if item["valid"]:
                parsed = parse_dsn(item["input"], allow_loopback_http=True)
                self.assertEqual(
                    {
                        "endpoint": parsed.endpoint,
                        "credential": parsed.credential,
                        "environment": parsed.environment,
                        "service": parsed.service,
                    },
                    item["expected"],
                )
            else:
                with self.assertRaises(ValueError):
                    parse_dsn(item["input"], allow_loopback_http=True)

        for item in vectors["llm_cost_micro_usd"]:
            price = LLMModelPrice(
                provider="test",
                model="test",
                input_micro_usd_per_1m=item["input_micro_usd_per_1m"],
                cached_input_micro_usd_per_1m=item["cached_input_micro_usd_per_1m"],
                output_micro_usd_per_1m=item["output_micro_usd_per_1m"],
                reasoning_micro_usd_per_1m=item["reasoning_micro_usd_per_1m"],
            )
            cost = compute_llm_cost_micro_usd(
                input_tokens=item["input_tokens"],
                output_tokens=item["output_tokens"],
                price=price,
                cached_input_tokens=item["cached_input_tokens"],
                reasoning_tokens=item["reasoning_tokens"],
            )
            self.assertEqual(str(cost), item["expected"])

    def test_batch_partition_conservation_and_zero_413(self) -> None:
        events = [
            {
                "id": deterministic_event_id(f"ev:{i}"),
                "name": "partition_probe",
                "kind": "event",
                "occurred_at": "2026-12-24T00:00:00.000Z",
                "properties": {"idx": i, "txt": "中" * 300, "pad": "a" * 800},
                "context": {},
            }
            for i in range(65)
        ]
        overhead = utf8_bytes(
            json.dumps(
                {
                    "schema_version": "1",
                    "environment": "test",
                    "service": "py-api",
                    "release": "1",
                    "build_id": "1",
                    "events": [],
                },
                separators=(",", ":"),
            )
        )
        batches, oversized = partition_batches(events, overhead)
        self.assertEqual(len(oversized), 0)
        flattened = [ev["id"] for batch in batches for ev in batch]
        self.assertEqual(flattened, [ev["id"] for ev in events])
        for batch in batches:
            self.assertLessEqual(len(batch), MAX_BATCH_EVENTS)
            env_bytes = utf8_bytes(
                json.dumps(
                    {
                        "schema_version": "1",
                        "environment": "test",
                        "service": "py-api",
                        "release": "1",
                        "build_id": "1",
                        "events": batch,
                    },
                    separators=(",", ":"),
                    ensure_ascii=False,
                )
            )
            self.assertLessEqual(env_bytes, MAX_BATCH_BYTES)

    def test_asyncio_32_concurrent_coroutines_zero_cross_leak(self) -> None:
        captured_requests: List[Tuple[str, Dict[str, Any]]] = []

        def fake_transport(
            url: str, body: bytes, headers: Dict[str, str], _timeout: float
        ) -> Tuple[int, bytes]:
            raw = gzip.decompress(body) if headers.get("Content-Encoding") == "gzip" else body
            payload = json.loads(raw.decode("utf-8"))
            captured_requests.append((url, payload))
            if url.endswith("/v1/ingest/server"):
                ack = [{"id": e["id"], "status": "stored"} for e in payload["events"]]
                return (200, json.dumps({"acknowledged": ack}).encode("utf-8"))
            return (200, b"{}")

        tel = Telemetry(
            TelemetryOptions(
                dsn="http://k.secret@127.0.0.1:4410/test/py-worker",
                transport=fake_transport,
                queue_capacity=500,
                error_reserve=50,
            )
        )
        expected_map: Dict[str, Tuple[str, str]] = {}

        async def worker(idx: int) -> None:
            with tel.with_span(f"job.{idx}", kind=2) as span:
                await asyncio.sleep(0.002 * ((idx % 5) + 1))
                ev_id = tel.track(
                    "job_step",
                    {"idx": idx},
                    CaptureContext(event_id=deterministic_event_id(f"coro:{idx}"), page_view_id=deterministic_event_id(f"page:{idx}")),
                )
                assert ev_id is not None
                expected_map[ev_id] = (span.context.trace_id, span.context.span_id)
                await asyncio.sleep(0.001)
                current = tel.current_context()
                assert current is not None
                self.assertEqual(current.trace_id, span.context.trace_id)
                self.assertEqual(current.span_id, span.context.span_id)

        async def run_all() -> None:
            await asyncio.gather(*(worker(i) for i in range(32)))

        with self.assertRaises(ValueError):
            tel.track("job_step", context=CaptureContext(page_view_id="invalid"))
        asyncio.run(run_all())
        result = tel.close()
        self.assertEqual(result["events"], 32)
        self.assertEqual(result["spans"], 32)
        self.assertEqual(tel.diagnostics["http_413"], 0)

        stored_events = [
            ev
            for url, payload in captured_requests
            if url.endswith("/v1/ingest/server")
            for ev in payload["events"]
        ]
        self.assertEqual(len(stored_events), 32)
        cross_leaks = 0
        for ev in stored_events:
            self.assertEqual(ev["context"]["page_view_id"], deterministic_event_id("page:" + str(ev["properties"]["idx"])))
            exp_tid, exp_sid = expected_map[ev["id"]]
            if ev["context"].get("trace_id") != exp_tid or ev["context"].get("span_id") != exp_sid:
                cross_leaks += 1
        self.assertEqual(cross_leaks, 0)

    def test_openai_and_genai_instrumentation_and_trace_propagation(self) -> None:
        trace_payloads: List[Dict[str, Any]] = []

        def fake_transport(
            url: str, body: bytes, headers: Dict[str, str], _timeout: float
        ) -> Tuple[int, bytes]:
            raw = gzip.decompress(body) if headers.get("Content-Encoding") == "gzip" else body
            if url.endswith("/v1/traces"):
                trace_payloads.append(json.loads(raw.decode("utf-8")))
            return (200, b"{}")

        tel = Telemetry(
            TelemetryOptions(
                dsn="http://k.secret@127.0.0.1:4410/test/py-ai",
                transport=fake_transport,
            )
        )

        fake_openai = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(
                    create=lambda **kwargs: SimpleNamespace(
                        model="gpt-4.1-2026",
                        usage=SimpleNamespace(
                            prompt_tokens=1000,
                            completion_tokens=200,
                            prompt_tokens_details=SimpleNamespace(cached_tokens=250),
                            completion_tokens_details=SimpleNamespace(reasoning_tokens=50),
                        ),
                    )
                )
            )
        )
        instrument_openai(fake_openai, tel, api_key_id="key_py_openai")
        fake_openai.chat.completions.create(model="gpt-4.1")

        fake_genai = SimpleNamespace(
            models=SimpleNamespace(
                generate_content=lambda **kwargs: SimpleNamespace(
                    usage_metadata=SimpleNamespace(
                        prompt_token_count=400,
                        cached_content_token_count=100,
                        candidates_token_count=120,
                        thoughts_token_count=30,
                    )
                )
            )
        )
        instrument_genai(fake_genai, tel, api_key_id="key_py_gemini")
        fake_genai.models.generate_content(model="gemini-2.5-pro")

        with tel.with_llm_span(LLMSpanOptions(provider="anthropic", model="claude")) as span:
            headers = inject_trace_context(span.context)
            extracted = extract_trace_context(headers)
            assert extracted is not None
            self.assertEqual(extracted.trace_id, span.context.trace_id)
            self.assertEqual(extracted.span_id, span.context.span_id)
            span.record_usage(LLMUsage(input_tokens=10, output_tokens=20))

        self.assertIsNone(compute_llm_tps(0, 1000.0, 100.0))
        self.assertEqual(compute_llm_tps(90, 1000.0, 100.0), 100.0)

        res = tel.close()
        self.assertEqual(res["spans"], 3)
        spans = trace_payloads[0]["resourceSpans"][0]["scopeSpans"][0]["spans"]
        openai_attrs = {a["key"]: a["value"] for a in spans[0]["attributes"]}
        self.assertEqual(openai_attrs["llm.provider"], {"stringValue": "openai"})
        self.assertEqual(openai_attrs["llm.total_tokens"], {"intValue": "1250"})
        genai_attrs = {a["key"]: a["value"] for a in spans[1]["attributes"]}
        self.assertEqual(genai_attrs["llm.provider"], {"stringValue": "google"})
        self.assertEqual(genai_attrs["llm.total_tokens"], {"intValue": "550"})


if __name__ == "__main__":
    unittest.main()
