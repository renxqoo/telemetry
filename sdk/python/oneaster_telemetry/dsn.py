from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Dict, Optional
from urllib.parse import unquote, urlsplit

from .redact import utf8_bytes

RE_HEX_32 = re.compile(r"^[0-9a-fA-F]{32}$")
RE_HEX_16 = re.compile(r"^[0-9a-fA-F]{16}$")
RE_HEX_2 = re.compile(r"^[0-9a-fA-F]{2}$")
RE_ZERO = re.compile(r"^0+$")


@dataclass(frozen=True)
class ParsedDsn:
    endpoint: str
    credential: str
    environment: str
    service: str


@dataclass(frozen=True)
class SpanContext:
    trace_id: str
    span_id: str
    trace_flags: int = 1
    trace_state: str = ""
    is_remote: bool = False


def deterministic_event_id(business_key: str) -> str:
    digest = bytearray(hashlib.sha256(business_key.encode("utf-8")).digest()[:16])
    digest[6] = (digest[6] & 0x0F) | 0x40
    digest[8] = (digest[8] & 0x3F) | 0x80
    hx = digest.hex()
    return f"{hx[0:8]}-{hx[8:12]}-{hx[12:16]}-{hx[16:20]}-{hx[20:32]}"


def parse_dsn(raw: str, allow_loopback_http: bool = True) -> ParsedDsn:
    if not isinstance(raw, str) or utf8_bytes(raw) > 2048 or "?" in raw or "#" in raw:
        raise ValueError("Invalid DSN")
    if any(ord(c) <= 32 or ord(c) == 92 or ord(c) == 127 for c in raw):
        raise ValueError("Invalid DSN")
    if not (raw.startswith("http://") or raw.startswith("https://")):
        raise ValueError("Invalid DSN")
    after_scheme = raw[raw.index("://") + 3 :]
    slash = after_scheme.find("/")
    authority = after_scheme[:slash] if slash >= 0 else after_scheme
    at = authority.find("@")
    if at <= 0 or authority.find("@", at + 1) >= 0:
        raise ValueError("Invalid DSN")
    raw_host_port = authority[at + 1 :]
    if not raw_host_port:
        raise ValueError("Invalid DSN")
    parsed = urlsplit(raw)
    if parsed.scheme not in ("http", "https") or parsed.password is not None or not parsed.username:
        raise ValueError("Invalid DSN")
    credential = unquote(parsed.username)
    if (
        not credential
        or "\0" in credential
        or any(ch.isspace() for ch in credential)
        or utf8_bytes(credential) > 512
    ):
        raise ValueError("Invalid DSN")
    hostname = (parsed.hostname or "").lower()
    if parsed.scheme == "http" and (
        not allow_loopback_http or hostname not in ("127.0.0.1", "::1", "localhost")
    ):
        raise ValueError("Invalid DSN")
    port_suffix = f":{parsed.port}" if parsed.port is not None else ""
    host_display = f"[{hostname}]" if ":" in hostname else hostname
    origin = f"{parsed.scheme}://{host_display}{port_suffix}"
    segments = [seg for seg in parsed.path.split("/") if seg]
    if len(segments) != 2:
        raise ValueError("Invalid DSN")
    environment = unquote(segments[0])
    service = unquote(segments[1])
    if (
        not environment
        or "\0" in environment
        or utf8_bytes(environment) > 32
        or not service
        or "\0" in service
        or utf8_bytes(service) > 64
    ):
        raise ValueError("Invalid DSN")
    return ParsedDsn(
        endpoint=origin,
        credential=credential,
        environment=environment,
        service=service,
    )


def format_traceparent(ctx: SpanContext) -> str:
    return f"00-{ctx.trace_id.lower()}-{ctx.span_id.lower()}-{ctx.trace_flags & 0xFF:02x}"


def parse_traceparent(raw: str, trace_state: str = "") -> Optional[SpanContext]:
    if not isinstance(raw, str):
        return None
    parts = raw.strip().split("-")
    if len(parts) != 4:
        return None
    version, tid, sid, flags = parts
    if version != "00":
        return None
    if not RE_HEX_32.match(tid) or RE_ZERO.match(tid):
        return None
    if not RE_HEX_16.match(sid) or RE_ZERO.match(sid):
        return None
    if not RE_HEX_2.match(flags):
        return None
    return SpanContext(
        trace_id=tid.lower(),
        span_id=sid.lower(),
        trace_flags=int(flags, 16),
        trace_state=trace_state.strip(),
        is_remote=True,
    )


def extract_trace_context(headers: Dict[str, str]) -> Optional[SpanContext]:
    lowered = {k.lower(): v for k, v in headers.items()}
    tp = lowered.get("traceparent")
    if not tp:
        return None
    return parse_traceparent(tp, lowered.get("tracestate", ""))


def inject_trace_context(ctx: SpanContext) -> Dict[str, str]:
    out = {"traceparent": format_traceparent(ctx)}
    if ctx.trace_state:
        out["tracestate"] = ctx.trace_state
    return out
