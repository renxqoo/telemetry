package telemetry

import (
	"context"
	"math"
)

type LLMSpanOptions struct {
	Name          string
	Provider      string
	RequestModel  string
	ResponseModel string
	Model         string
	APIKeyID      string
	FallbackFrom  string
	RouteAttempt  int64
	Attributes    []Attribute
}

type LLMUsage struct {
	ResponseModel     string
	FinishReason      string
	InputTokens       int64
	CachedInputTokens int64
	OutputTokens      int64
	ReasoningTokens   int64
	TotalTokens       *int64
	TTFTMs            *float64
	CostMicroUSD      *int64
	EvalScoreBP       *int64
	Prompt            string
	Completion        string
}

func RecordLLMUsage(span *Span, usage LLMUsage) {
	if span == nil {
		return
	}
	if usage.ResponseModel != "" {
		span.SetAttribute(StringAttr("llm.response_model", usage.ResponseModel))
	}
	if usage.FinishReason != "" {
		span.SetAttribute(StringAttr("llm.finish_reason", usage.FinishReason))
	}
	if usage.InputTokens >= 0 {
		span.SetAttribute(Int64Attr("llm.input_tokens", usage.InputTokens))
	}
	if usage.CachedInputTokens >= 0 {
		span.SetAttribute(Int64Attr("llm.cached_input_tokens", usage.CachedInputTokens))
	}
	if usage.OutputTokens >= 0 {
		span.SetAttribute(Int64Attr("llm.output_tokens", usage.OutputTokens))
	}
	if usage.ReasoningTokens >= 0 {
		span.SetAttribute(Int64Attr("llm.reasoning_tokens", usage.ReasoningTokens))
	}
	if usage.TotalTokens != nil && *usage.TotalTokens >= 0 {
		span.SetAttribute(Int64Attr("llm.total_tokens", *usage.TotalTokens))
	} else if usage.InputTokens > 0 || usage.OutputTokens > 0 || usage.ReasoningTokens > 0 {
		span.SetAttribute(Int64Attr("llm.total_tokens", usage.InputTokens+usage.OutputTokens+usage.ReasoningTokens))
	}
	if usage.TTFTMs != nil && !math.IsNaN(*usage.TTFTMs) && !math.IsInf(*usage.TTFTMs, 0) && *usage.TTFTMs >= 0 {
		span.SetAttribute(Float64Attr("llm.ttft_ms", *usage.TTFTMs))
	}
	if usage.CostMicroUSD != nil && *usage.CostMicroUSD >= 0 {
		span.SetAttribute(Int64Attr("llm.cost_micro_usd", *usage.CostMicroUSD))
	}
	if usage.EvalScoreBP != nil && *usage.EvalScoreBP >= 0 && *usage.EvalScoreBP <= 10000 {
		span.SetAttribute(Int64Attr("llm.eval_score_bp", *usage.EvalScoreBP))
	}
	if usage.Prompt != "" {
		span.SetAttribute(StringAttr("llm.prompt", usage.Prompt))
	}
	if usage.Completion != "" {
		span.SetAttribute(StringAttr("llm.completion", usage.Completion))
	}
}

func (t *Telemetry) WithLLMSpan(ctx context.Context, opts LLMSpanOptions, fn func(context.Context, *Span) error) error {
	name := opts.Name
	if name == "" {
		name = "llm." + opts.Provider
	}
	attrs := make([]Attribute, 0, len(opts.Attributes)+7)
	attrs = append(attrs, opts.Attributes...)
	if opts.Provider != "" {
		attrs = append(attrs, StringAttr("llm.provider", opts.Provider))
	}
	if opts.RequestModel != "" {
		attrs = append(attrs, StringAttr("llm.request_model", opts.RequestModel))
	}
	if opts.ResponseModel != "" {
		attrs = append(attrs, StringAttr("llm.response_model", opts.ResponseModel))
	}
	if opts.Model != "" {
		attrs = append(attrs, StringAttr("llm.model", opts.Model))
	}
	if opts.APIKeyID != "" {
		attrs = append(attrs, StringAttr("llm.api_key_id", opts.APIKeyID))
	}
	if opts.FallbackFrom != "" {
		attrs = append(attrs, StringAttr("llm.fallback_from", opts.FallbackFrom))
	}
	if opts.RouteAttempt >= 1 {
		attrs = append(attrs, Int64Attr("llm.route_attempt", opts.RouteAttempt))
	}
	return t.WithSpan(ctx, StartSpanOptions{
		Name:       name,
		Kind:       SpanKindClient,
		Attributes: attrs,
	}, fn)
}
