from __future__ import annotations

import contextlib
import contextvars
import gzip
import json
import os
import threading
import time
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple

from .dsn import (
    SpanContext,
    extract_trace_context,
    inject_trace_context,
    parse_dsn,
)
from .llm import LLMSpanOptions, LLMUsage, record_llm_usage
from .redact import redact_properties, redact_text, utf8_bytes

MAX_BATCH_EVENTS = 20
MAX_BATCH_BYTES = 32768
MAX_EVENT_BYTES = 8192
DEFAULT_QUEUE_CAPACITY = 200
DEFAULT_ERROR_RESERVE = 50
VALID_LOG_LEVELS = ("TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL")

_ACTIVE_SPAN_CONTEXT: contextvars.ContextVar[Optional[SpanContext]] = contextvars.ContextVar(
    "oneaster_telemetry_active_span",
    default=None,
)


def _iso_now() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _compact_json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _otlp_attr_value(value: Any) -> Dict[str, Any]:
    if value is None:
        return {}
    if isinstance(value, bool):
        return {"boolValue": value}
    if isinstance(value, int):
        return {"intValue": str(value)}
    if isinstance(value, float):
        return {"doubleValue": value}
    if isinstance(value, str):
        return {"stringValue": value}
    if isinstance(value, (list, tuple)):
        return {"arrayValue": {"values": [_otlp_attr_value(v) for v in value]}}
    if isinstance(value, dict):
        return {
            "kvlistValue": {
                "values": [{"key": str(k), "value": _otlp_attr_value(v)} for k, v in value.items()]
            }
        }
    return {"stringValue": str(value)}


def partition_batches(
    events: Sequence[Dict[str, Any]],
    envelope_overhead: int,
    max_count: int = MAX_BATCH_EVENTS,
    max_bytes: int = MAX_BATCH_BYTES,
) -> Tuple[List[List[Dict[str, Any]]], List[Dict[str, Any]]]:
    batches: List[List[Dict[str, Any]]] = []
    oversized: List[Dict[str, Any]] = []
    current: List[Dict[str, Any]] = []
    current_bytes = envelope_overhead

    for event in events:
        size = utf8_bytes(_compact_json(event))
        if size > MAX_EVENT_BYTES or envelope_overhead + size > max_bytes:
            oversized.append(event)
            continue
        extra = size + (1 if current else 0)
        if current and (len(current) >= max_count or current_bytes + extra > max_bytes):
            batches.append(current)
            current = []
            current_bytes = envelope_overhead
            extra = size
        current.append(event)
        current_bytes += extra

    if current:
        batches.append(current)
    return (batches, oversized)


@dataclass
class CaptureContext:
    user_id: Optional[str] = None
    device_id: Optional[str] = None
    session_id: Optional[str] = None
    request_id: Optional[str] = None
    trace_id: Optional[str] = None
    span_id: Optional[str] = None
    event_id: Optional[str] = None
    occurred_at: Optional[str] = None
    page_view_id: Optional[str] = None


@dataclass
class TelemetryOptions:
    dsn: Optional[str] = None
    endpoint: Optional[str] = None
    write_token: Optional[str] = None
    environment: Optional[str] = None
    service: Optional[str] = None
    release: str = "unknown"
    build_id: str = "unknown"
    mode: str = "standard"
    gzip: bool = True
    timeout_s: float = 10.0
    queue_capacity: int = DEFAULT_QUEUE_CAPACITY
    error_reserve: int = DEFAULT_ERROR_RESERVE
    batch_size: int = MAX_BATCH_EVENTS
    batch_bytes: int = MAX_BATCH_BYTES
    transport: Optional[Callable[[str, bytes, Dict[str, str], float], Tuple[int, bytes]]] = None


class Span:
    def __init__(
        self,
        telemetry: "Telemetry",
        name: str,
        kind: int,
        parent: Optional[SpanContext],
        attributes: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._telemetry = telemetry
        self._name = name
        self._kind = kind
        self._start_ns = time.time_ns()
        self._end_ns = 0
        self._ended = False
        self._status_code = 0
        self._status_message = ""
        self._parent_span_id = parent.span_id if parent else ""
        trace_id = parent.trace_id if parent else os.urandom(16).hex()
        span_id = os.urandom(8).hex()
        self.context = SpanContext(
            trace_id=trace_id,
            span_id=span_id,
            trace_flags=parent.trace_flags if parent else 1,
            trace_state=parent.trace_state if parent else "",
            is_remote=False,
        )
        self._attributes: Dict[str, Any] = dict(attributes or {})
        self._lock = threading.Lock()

    def set_attribute(self, key: str, value: Any) -> None:
        with self._lock:
            if not self._ended:
                self._attributes[key] = value

    def set_status(self, code: int, message: str = "") -> None:
        with self._lock:
            if not self._ended:
                self._status_code = code
                self._status_message = message

    def record_usage(self, usage: LLMUsage) -> None:
        record_llm_usage(self, usage)

    def end(self) -> None:
        with self._lock:
            if self._ended:
                return
            self._ended = True
            self._end_ns = max(time.time_ns(), self._start_ns)
            payload: Dict[str, Any] = {
                "traceId": self.context.trace_id,
                "spanId": self.context.span_id,
                "name": self._name,
                "kind": self._kind,
                "startTimeUnixNano": str(self._start_ns),
                "endTimeUnixNano": str(self._end_ns),
                "status": {"code": self._status_code, "message": self._status_message},
                "attributes": [
                    {"key": k, "value": _otlp_attr_value(v)} for k, v in self._attributes.items()
                ],
            }
            if self._parent_span_id:
                payload["parentSpanId"] = self._parent_span_id
        self._telemetry._enqueue_span(payload)


def _default_transport(
    url: str,
    body: bytes,
    headers: Dict[str, str],
    timeout_s: float,
) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return (resp.status, resp.read())
    except urllib.error.HTTPError as err:
        return (err.code, err.read())


class Telemetry:
    def __init__(self, options: TelemetryOptions) -> None:
        parsed = parse_dsn(options.dsn) if options.dsn else None
        self.endpoint = (options.endpoint or (parsed.endpoint if parsed else "")).rstrip("/")
        self.write_token = options.write_token or (parsed.credential if parsed else "")
        self.environment = options.environment or (parsed.environment if parsed else "")
        self.service = options.service or (parsed.service if parsed else "")
        if not self.endpoint or not self.write_token or not self.environment or not self.service:
            raise ValueError("Missing endpoint, write_token, environment, or service")
        self.release = options.release
        self.build_id = options.build_id
        self.mode = options.mode
        self.use_gzip = options.gzip
        self.timeout_s = options.timeout_s
        self.queue_capacity = options.queue_capacity
        self.error_reserve = options.error_reserve
        self.batch_size = min(options.batch_size, MAX_BATCH_EVENTS)
        self.batch_bytes = min(options.batch_bytes, MAX_BATCH_BYTES)
        self._transport = options.transport or _default_transport
        self._lock = threading.Lock()
        self._enabled = True
        self._closed = False
        self._events: List[Dict[str, Any]] = []
        self._logs: List[Dict[str, Any]] = []
        self._spans: List[Dict[str, Any]] = []
        self._cooldown_until = 0.0
        self.diagnostics: Dict[str, int] = {
            "accepted_events": 0,
            "dropped_events": 0,
            "oversized_events": 0,
            "accepted_spans": 0,
            "http_413": 0,
            "http_429": 0,
        }

    def set_enabled(self, enabled: bool) -> None:
        with self._lock:
            self._enabled = bool(enabled)
            if not self._enabled:
                self._events.clear()
                self._logs.clear()
                self._spans.clear()

    def is_enabled(self) -> bool:
        with self._lock:
            return self._enabled and not self._closed

    def current_context(self) -> Optional[SpanContext]:
        return _ACTIVE_SPAN_CONTEXT.get()

    @staticmethod
    def extract_trace_context(headers: Dict[str, str]) -> Optional[SpanContext]:
        return extract_trace_context(headers)

    @staticmethod
    def inject_trace_context(ctx: SpanContext) -> Dict[str, str]:
        return inject_trace_context(ctx)

    def _build_context(self, capture: Optional[CaptureContext]) -> Dict[str, str]:
        ctx: Dict[str, str] = {}
        active = _ACTIVE_SPAN_CONTEXT.get()
        if active is not None:
            ctx["trace_id"] = active.trace_id
            ctx["span_id"] = active.span_id
        if capture is not None:
            if capture.user_id:
                ctx["user_id"] = capture.user_id
            if capture.device_id:
                ctx["device_id"] = capture.device_id
            if capture.page_view_id is not None:
                view = uuid.UUID(capture.page_view_id)
                if view.version != 4 or str(view) != capture.page_view_id:
                    raise ValueError("Invalid page_view_id")
                ctx["page_view_id"] = capture.page_view_id
            if capture.session_id:
                ctx["session_id"] = capture.session_id
            if capture.request_id:
                ctx["request_id"] = capture.request_id
            if capture.trace_id:
                ctx["trace_id"] = capture.trace_id
            if capture.span_id:
                ctx["span_id"] = capture.span_id
        return ctx

    def _enqueue_record(self, record: Dict[str, Any], is_log: bool) -> Optional[str]:
        size = utf8_bytes(_compact_json(record))
        with self._lock:
            if not self._enabled or self._closed:
                return None
            if size > MAX_EVENT_BYTES:
                self.diagnostics["oversized_events"] += 1
                return None
            target = self._logs if is_log else self._events
            if len(target) >= self.queue_capacity:
                if not is_log and record.get("kind") == "error":
                    idx = next((i for i, item in enumerate(target) if item.get("kind") != "error"), -1)
                    if idx >= 0:
                        target.pop(idx)
                        self.diagnostics["dropped_events"] += 1
                    else:
                        self.diagnostics["dropped_events"] += 1
                        return None
                else:
                    self.diagnostics["dropped_events"] += 1
                    return None
            elif (
                not is_log
                and record.get("kind") != "error"
                and len(target) >= self.queue_capacity - self.error_reserve
            ):
                self.diagnostics["dropped_events"] += 1
                return None
            target.append(record)
            return str(record["id"])

    def track(
        self,
        name: str,
        properties: Optional[Dict[str, Any]] = None,
        context: Optional[CaptureContext] = None,
    ) -> Optional[str]:
        cleaned_props, _, _ = redact_properties(properties or {})
        event_id = (context.event_id if context and context.event_id else None) or str(uuid.uuid4())
        occurred_at = (context.occurred_at if context and context.occurred_at else None) or _iso_now()
        record: Dict[str, Any] = {
            "id": event_id,
            "name": name,
            "kind": "event",
            "occurred_at": occurred_at,
            "properties": cleaned_props,
            "context": self._build_context(context),
        }
        return self._enqueue_record(record, is_log=False)

    def capture_error(
        self,
        error: BaseException,
        code: Optional[str] = None,
        properties: Optional[Dict[str, Any]] = None,
        context: Optional[CaptureContext] = None,
        handled: bool = True,
    ) -> Optional[str]:
        cleaned_props, _, _ = redact_properties(properties or {})
        safe_msg, _, _ = redact_text(str(error), 256)
        event_id = (context.event_id if context and context.event_id else None) or str(uuid.uuid4())
        occurred_at = (context.occurred_at if context and context.occurred_at else None) or _iso_now()
        err_payload: Dict[str, Any] = {
            "type": type(error).__name__,
            "handled": handled,
            "mechanism": "manual",
            "safe_message": safe_msg,
            "frames": [],
        }
        if code:
            err_payload["code"] = code
        record: Dict[str, Any] = {
            "id": event_id,
            "name": "runtime.error",
            "kind": "error",
            "occurred_at": occurred_at,
            "properties": cleaned_props,
            "context": self._build_context(context),
            "error": err_payload,
        }
        return self._enqueue_record(record, is_log=False)

    def log(
        self,
        level: str,
        name: str,
        properties: Optional[Dict[str, Any]] = None,
        context: Optional[CaptureContext] = None,
    ) -> Optional[str]:
        normalized = level.upper()
        if normalized not in VALID_LOG_LEVELS:
            raise ValueError(f"Invalid log level: {level}")
        cleaned_props, _, _ = redact_properties(properties or {})
        event_id = (context.event_id if context and context.event_id else None) or str(uuid.uuid4())
        occurred_at = (context.occurred_at if context and context.occurred_at else None) or _iso_now()
        record: Dict[str, Any] = {
            "id": event_id,
            "name": name,
            "kind": "log",
            "level": normalized,
            "occurred_at": occurred_at,
            "properties": cleaned_props,
            "context": self._build_context(context),
        }
        return self._enqueue_record(record, is_log=True)

    def start_span(
        self,
        name: str,
        kind: int = 1,
        parent: Optional[SpanContext] = None,
        attributes: Optional[Dict[str, Any]] = None,
    ) -> Span:
        effective_parent = parent if parent is not None else _ACTIVE_SPAN_CONTEXT.get()
        return Span(self, name, kind, effective_parent, attributes)

    @contextlib.contextmanager
    def with_span(
        self,
        name: str,
        kind: int = 1,
        parent: Optional[SpanContext] = None,
        attributes: Optional[Dict[str, Any]] = None,
    ) -> Iterator[Span]:
        span = self.start_span(name, kind=kind, parent=parent, attributes=attributes)
        token = _ACTIVE_SPAN_CONTEXT.set(span.context)
        try:
            yield span
        except BaseException as exc:
            span.set_status(2, type(exc).__name__)
            raise
        finally:
            _ACTIVE_SPAN_CONTEXT.reset(token)
            span.end()

    @contextlib.contextmanager
    def with_llm_span(
        self,
        options: LLMSpanOptions,
        parent: Optional[SpanContext] = None,
    ) -> Iterator[Span]:
        attrs: Dict[str, Any] = dict(options.attributes)
        attrs["llm.provider"] = options.provider
        if options.request_model:
            attrs["llm.request_model"] = options.request_model
        if options.response_model:
            attrs["llm.response_model"] = options.response_model
        if options.model:
            attrs["llm.model"] = options.model
        if options.api_key_id:
            attrs["llm.api_key_id"] = options.api_key_id
        if options.fallback_from:
            attrs["llm.fallback_from"] = options.fallback_from
        if options.route_attempt is not None:
            attrs["llm.route_attempt"] = int(options.route_attempt)
        span_name = options.name or f"llm.{options.provider}"
        with self.with_span(span_name, kind=3, parent=parent, attributes=attrs) as span:
            yield span

    def _enqueue_span(self, span_payload: Dict[str, Any]) -> None:
        with self._lock:
            if not self._enabled or self._closed:
                return
            self._spans.append(span_payload)

    def _post_json(
        self,
        path: str,
        payload: Dict[str, Any],
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, bytes]:
        raw = _compact_json(payload).encode("utf-8")
        headers: Dict[str, str] = {
            "Authorization": f"Bearer {self.write_token}",
            "Content-Type": "application/json",
        }
        if extra_headers:
            headers.update(extra_headers)
        if self.use_gzip:
            body = gzip.compress(raw)
            headers["Content-Encoding"] = "gzip"
        else:
            body = raw
        status, resp_body = self._transport(self.endpoint + path, body, headers, self.timeout_s)
        if status == 413:
            with self._lock:
                self.diagnostics["http_413"] += 1
        elif status == 429:
            with self._lock:
                self.diagnostics["http_429"] += 1
                self._cooldown_until = time.monotonic() + 1.0
        return (status, resp_body)

    def _flush_event_list(self, items: List[Dict[str, Any]]) -> int:
        if not items:
            return 0
        envelope_shell = {
            "schema_version": "1",
            "environment": self.environment,
            "service": self.service,
            "release": self.release,
            "build_id": self.build_id,
            "events": [],
        }
        overhead = utf8_bytes(_compact_json(envelope_shell))
        batches, oversized = partition_batches(
            items,
            envelope_overhead=overhead,
            max_count=self.batch_size,
            max_bytes=self.batch_bytes,
        )
        if oversized:
            with self._lock:
                self.diagnostics["oversized_events"] += len(oversized)
        accepted = 0
        for batch in batches:
            envelope = dict(envelope_shell)
            envelope["events"] = batch
            status, body = self._post_json("/v1/ingest/server", envelope)
            if status == 200:
                parsed = json.loads(body.decode("utf-8")) if body else {}
                accepted += len(parsed.get("acknowledged", []))
        with self._lock:
            self.diagnostics["accepted_events"] += accepted
        return accepted

    def _flush_spans(self, spans: List[Dict[str, Any]]) -> int:
        if not spans:
            return 0
        accepted = 0
        for i in range(0, len(spans), 256):
            chunk = spans[i : i + 256]
            payload = {
                "resourceSpans": [
                    {
                        "resource": {
                            "attributes": [
                                {"key": "service.name", "value": {"stringValue": self.service}},
                                {
                                    "key": "deployment.environment.name",
                                    "value": {"stringValue": self.environment},
                                },
                            ]
                        },
                        "scopeSpans": [{"spans": chunk}],
                    }
                ]
            }
            status, body = self._post_json(
                "/v1/traces",
                payload,
                extra_headers={"X-Oneaster-Environment": self.environment},
            )
            if status == 200:
                parsed = json.loads(body.decode("utf-8")) if body else {}
                rejected = int(parsed.get("partialSuccess", {}).get("rejectedSpans", 0))
                accepted += max(0, len(chunk) - rejected)
        with self._lock:
            self.diagnostics["accepted_spans"] += accepted
        return accepted

    def flush(self) -> Dict[str, int]:
        with self._lock:
            if time.monotonic() < self._cooldown_until:
                return {"events": 0, "logs": 0, "spans": 0}
            events = self._events[:]
            logs = self._logs[:]
            spans = self._spans[:]
            self._events.clear()
            self._logs.clear()
            self._spans.clear()
        ev_acc = self._flush_event_list(events)
        log_acc = self._flush_event_list(logs)
        sp_acc = self._flush_spans(spans)
        return {"events": ev_acc, "logs": log_acc, "spans": sp_acc}

    def close(self) -> Dict[str, int]:
        result = self.flush()
        with self._lock:
            self._closed = True
            self._enabled = False
        return result
