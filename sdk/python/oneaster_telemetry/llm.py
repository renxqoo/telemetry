from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple


@dataclass(frozen=True)
class LLMModelPrice:
    provider: str
    model: str
    input_micro_usd_per_1m: int
    output_micro_usd_per_1m: int
    cached_input_micro_usd_per_1m: int = 0
    reasoning_micro_usd_per_1m: int = 0
    effective_from: str = "1970-01-01T00:00:00.000Z"


@dataclass
class LLMSpanOptions:
    provider: str
    name: Optional[str] = None
    request_model: Optional[str] = None
    response_model: Optional[str] = None
    model: Optional[str] = None
    api_key_id: Optional[str] = None
    fallback_from: Optional[str] = None
    route_attempt: Optional[int] = None
    attributes: Dict[str, Any] = field(default_factory=dict)


@dataclass
class LLMUsage:
    response_model: Optional[str] = None
    finish_reason: Optional[str] = None
    input_tokens: Optional[int] = None
    cached_input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    reasoning_tokens: Optional[int] = None
    total_tokens: Optional[int] = None
    ttft_ms: Optional[float] = None
    cost_micro_usd: Optional[int] = None
    eval_score_bp: Optional[int] = None
    prompt: Optional[str] = None
    completion: Optional[str] = None


def compute_llm_cost_micro_usd(
    input_tokens: int,
    output_tokens: int,
    price: LLMModelPrice,
    cached_input_tokens: int = 0,
    reasoning_tokens: int = 0,
) -> int:
    if (
        input_tokens < 0
        or cached_input_tokens < 0
        or output_tokens < 0
        or reasoning_tokens < 0
        or cached_input_tokens > input_tokens
    ):
        raise ValueError("Invalid LLM token usage")
    non_cached = input_tokens - cached_input_tokens
    numerator = (
        non_cached * price.input_micro_usd_per_1m
        + cached_input_tokens * price.cached_input_micro_usd_per_1m
        + output_tokens * price.output_micro_usd_per_1m
        + reasoning_tokens * price.reasoning_micro_usd_per_1m
    )
    return 0 if numerator == 0 else (numerator + 999_999) // 1_000_000


def compute_llm_tps(
    output_tokens: int,
    duration_ms: float,
    ttft_ms: Optional[float],
) -> Optional[float]:
    if output_tokens <= 0 or ttft_ms is None or ttft_ms < 0 or duration_ms <= ttft_ms:
        return None
    return (output_tokens * 1000.0) / (duration_ms - ttft_ms)


def record_llm_usage(span: Any, usage: LLMUsage) -> None:
    if usage.response_model:
        span.set_attribute("llm.response_model", usage.response_model)
    if usage.finish_reason:
        span.set_attribute("llm.finish_reason", usage.finish_reason)
    if usage.input_tokens is not None and usage.input_tokens >= 0:
        span.set_attribute("llm.input_tokens", int(usage.input_tokens))
    if usage.cached_input_tokens is not None and usage.cached_input_tokens >= 0:
        span.set_attribute("llm.cached_input_tokens", int(usage.cached_input_tokens))
    if usage.output_tokens is not None and usage.output_tokens >= 0:
        span.set_attribute("llm.output_tokens", int(usage.output_tokens))
    if usage.reasoning_tokens is not None and usage.reasoning_tokens >= 0:
        span.set_attribute("llm.reasoning_tokens", int(usage.reasoning_tokens))
    if usage.total_tokens is not None and usage.total_tokens >= 0:
        span.set_attribute("llm.total_tokens", int(usage.total_tokens))
    elif (
        usage.input_tokens is not None
        or usage.output_tokens is not None
        or usage.reasoning_tokens is not None
    ):
        total = (usage.input_tokens or 0) + (usage.output_tokens or 0) + (usage.reasoning_tokens or 0)
        span.set_attribute("llm.total_tokens", int(total))
    if usage.ttft_ms is not None and usage.ttft_ms >= 0:
        span.set_attribute("llm.ttft_ms", float(usage.ttft_ms))
    if usage.cost_micro_usd is not None and usage.cost_micro_usd >= 0:
        span.set_attribute("llm.cost_micro_usd", int(usage.cost_micro_usd))
    if usage.eval_score_bp is not None and 0 <= usage.eval_score_bp <= 10000:
        span.set_attribute("llm.eval_score_bp", int(usage.eval_score_bp))
    if usage.prompt is not None:
        span.set_attribute("llm.prompt", usage.prompt)
    if usage.completion is not None:
        span.set_attribute("llm.completion", usage.completion)


def instrument_openai(client: Any, telemetry: Any, api_key_id: Optional[str] = None) -> Any:
    completions = getattr(getattr(client, "chat", None), "completions", None)
    original = getattr(completions, "create", None)
    if not callable(original):
        return client

    def wrapped(*args: Any, **kwargs: Any) -> Any:
        model = str(kwargs.get("model", ""))
        opts = LLMSpanOptions(
            name="llm.openai.chat.completions",
            provider="openai",
            request_model=model or None,
            api_key_id=api_key_id,
        )
        with telemetry.with_llm_span(opts) as span:
            response = original(*args, **kwargs)
            usage = getattr(response, "usage", None)
            if usage is not None:
                prompt_details = getattr(usage, "prompt_tokens_details", None)
                comp_details = getattr(usage, "completion_tokens_details", None)
                record_llm_usage(
                    span,
                    LLMUsage(
                        response_model=getattr(response, "model", None) or model or None,
                        input_tokens=getattr(usage, "prompt_tokens", None),
                        cached_input_tokens=getattr(prompt_details, "cached_tokens", None),
                        output_tokens=getattr(usage, "completion_tokens", None),
                        reasoning_tokens=getattr(comp_details, "reasoning_tokens", None),
                    ),
                )
            return response

    setattr(completions, "create", wrapped)
    return client


def instrument_genai(client: Any, telemetry: Any, api_key_id: Optional[str] = None) -> Any:
    models = getattr(client, "models", None)
    original = getattr(models, "generate_content", None)
    if not callable(original):
        return client

    def wrapped(*args: Any, **kwargs: Any) -> Any:
        model = str(kwargs.get("model", ""))
        opts = LLMSpanOptions(
            name="llm.google.generate_content",
            provider="google",
            request_model=model or None,
            api_key_id=api_key_id,
        )
        with telemetry.with_llm_span(opts) as span:
            response = original(*args, **kwargs)
            meta = getattr(response, "usage_metadata", None)
            if meta is not None:
                record_llm_usage(
                    span,
                    LLMUsage(
                        response_model=model or None,
                        input_tokens=getattr(meta, "prompt_token_count", None),
                        cached_input_tokens=getattr(meta, "cached_content_token_count", None),
                        output_tokens=getattr(meta, "candidates_token_count", None),
                        reasoning_tokens=getattr(meta, "thoughts_token_count", None),
                    ),
                )
            return response

    setattr(models, "generate_content", wrapped)
    return client
