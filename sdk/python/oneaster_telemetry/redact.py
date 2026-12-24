from __future__ import annotations

import re
from typing import Any, Dict, Iterable, Optional, Set, Tuple
from urllib.parse import urlsplit

DEFAULT_SENSITIVE_KEY_FRAGMENTS = (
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
)

HARD_SENSITIVE_KEY_FRAGMENTS = (
    "password",
    "passwd",
    "passphrase",
    "credit_card",
    "card_number",
    "cvv",
    "cvc",
    "ssn",
    "cookie",
    "set_cookie",
    "private_key",
)

SAFE_METADATA_SUFFIXES = (
    "_id",
    "_count",
    "_type",
    "_status",
    "_len",
    "_length",
    "_prefix",
)

RE_AUTH_HEADER = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)
RE_JWT = re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")
RE_SECRET_KEY = re.compile(
    r"\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AKIA|ASIA)[A-Za-z0-9_-]{12,}\b"
)
RE_EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
RE_URL = re.compile(r"\bhttps?://[^\s\"'<>]+", re.IGNORECASE)
RE_CREDENTIAL_URI = re.compile(
    r"\b([a-z][a-z0-9+.-]{1,15}://)([^\s/@:?#]*:[^\s/@?#]+)@([^\s\"'<>]+)",
    re.IGNORECASE,
)
RE_CARD = re.compile(r"\b(?:\d[ -]?){13,19}\b")


def utf8_bytes(value: str) -> int:
    return len(value.encode("utf-8"))


def clip_utf8(value: str, max_bytes: int) -> Tuple[str, bool]:
    if max_bytes <= 0:
        return ("", len(value) > 0)
    raw = value.encode("utf-8")
    if len(raw) <= max_bytes:
        return (value, False)
    out = []
    used = 0
    for ch in value:
        size = len(ch.encode("utf-8"))
        if used + size > max_bytes:
            return ("".join(out), True)
        out.append(ch)
        used += size
    return ("".join(out), False)


def _luhn_valid(digits: str) -> bool:
    total = 0
    double_next = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if d < 0 or d > 9:
            return False
        if double_next:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        double_next = not double_next
    return total % 10 == 0


def _has_extra(key: str, lower: str, extra_keys: Optional[Set[str]]) -> bool:
    if not extra_keys:
        return False
    return lower in extra_keys or key in extra_keys


def _is_safe_metadata_key(lower: str) -> bool:
    if not any(lower.endswith(suffix) for suffix in SAFE_METADATA_SUFFIXES):
        return False
    return not any(frag in lower for frag in HARD_SENSITIVE_KEY_FRAGMENTS)


def _is_numeric_token_metric(lower: str, is_num: bool) -> bool:
    if not is_num or "token" not in lower:
        return False
    for frag in DEFAULT_SENSITIVE_KEY_FRAGMENTS:
        if frag != "token" and frag in lower:
            return False
    return True


def is_sensitive_key(key: str, extra_keys: Optional[Iterable[str]] = None) -> bool:
    extra = set(extra_keys) if extra_keys is not None else None
    lower = key.lower()
    if _has_extra(key, lower, extra):
        return True
    if _is_safe_metadata_key(lower):
        return False
    return any(frag in lower for frag in DEFAULT_SENSITIVE_KEY_FRAGMENTS)


def _strip_url(match: re.Match[str]) -> str:
    raw = match.group(0)
    try:
        parsed = urlsplit(raw)
        if not parsed.scheme or not parsed.netloc:
            return raw
        host = parsed.netloc.rsplit("@", 1)[-1]
        path = parsed.path or "/"
        return f"{parsed.scheme.lower()}://{host.lower()}{path}"
    except Exception:
        return raw


def _strip_credential_uri(match: re.Match[str]) -> str:
    scheme = match.group(1)
    rest = match.group(3)
    cut_q = rest.find("?")
    cut_h = rest.find("#")
    cuts = [c for c in (cut_q, cut_h) if c >= 0]
    cleaned_rest = rest[: min(cuts)] if cuts else rest
    return f"{scheme}[REDACTED]@{cleaned_rest}"


def _strip_card(match: re.Match[str]) -> str:
    raw = match.group(0)
    digits = raw.replace(" ", "").replace("-", "")
    if 13 <= len(digits) <= 19 and _luhn_valid(digits):
        return "[REDACTED_CARD]"
    return raw


def redact_text(value: str, max_bytes: int = 256) -> Tuple[str, bool, bool]:
    text = value.replace("\0", "") if "\0" in value else value
    redacted = text != value
    if len(text) >= 14:
        after = RE_AUTH_HEADER.sub(lambda m: f"{m.group(1)} [REDACTED]", text)
        if after != text:
            redacted = True
            text = after
    if len(text) >= 35 and "eyJ" in text:
        after = RE_JWT.sub("[REDACTED_JWT]", text)
        if after != text:
            redacted = True
            text = after
    if len(text) >= 14:
        after = RE_SECRET_KEY.sub("[REDACTED_KEY]", text)
        if after != text:
            redacted = True
            text = after
    if len(text) >= 8 and "://" in text:
        after = RE_URL.sub(_strip_url, text)
        if after != text:
            redacted = True
            text = after
        if "@" in text:
            after_cred = RE_CREDENTIAL_URI.sub(_strip_credential_uri, text)
            if after_cred != text:
                redacted = True
                text = after_cred
    if len(text) >= 6 and "@" in text:
        after = RE_EMAIL.sub("[REDACTED_EMAIL]", text)
        if after != text:
            redacted = True
            text = after
    if len(text) >= 13 and sum(1 for c in text if "0" <= c <= "9") >= 13:
        after = RE_CARD.sub(_strip_card, text)
        if after != text:
            redacted = True
            text = after
    clipped, truncated = clip_utf8(text, max_bytes)
    return (clipped, redacted, truncated)


def redact_properties(
    props: Dict[str, Any],
    extra_keys: Optional[Iterable[str]] = None,
) -> Tuple[Dict[str, Any], bool, bool]:
    extra = set(extra_keys) if extra_keys is not None else None
    result: Dict[str, Any] = {}
    redacted = False
    truncated = False
    for key, val in props.items():
        if val is None:
            result[key] = None
            continue
        lower = key.lower()
        is_num = isinstance(val, (int, float)) and not isinstance(val, bool)
        if _has_extra(key, lower, extra) or (
            not _is_numeric_token_metric(lower, is_num) and is_sensitive_key(key, extra)
        ):
            result[key] = "[REDACTED]"
            redacted = True
            continue
        if isinstance(val, str):
            cleaned, did_redact, did_trunc = redact_text(val, 256)
            result[key] = cleaned
            if did_redact:
                redacted = True
            if did_trunc:
                truncated = True
            continue
        result[key] = val
    return (result, redacted, truncated)
