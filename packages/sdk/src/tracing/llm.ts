import { llmAttributeKeys } from '../../../protocol/src/llm.js';
import type { Attributes, SpanContext, SpanHandle } from './types.js';

export interface LlmSpanOptions {
  name?: string;
  provider: string;
  requestModel?: string;
  responseModel?: string;
  model?: string;
  apiKeyId?: string;
  fallbackFrom?: string;
  routeAttempt?: number;
  parent?: SpanContext;
  attributes?: Attributes;
}

export interface LlmSpanUsage {
  responseModel?: string;
  finishReason?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  ttftMs?: number;
  costMicroUsd?: number;
  evalScoreBp?: number;
  prompt?: string;
  completion?: string;
}

export function buildLlmInitialAttributes(options: LlmSpanOptions): Attributes {
  const attrs: Attributes = [
    ...(options.attributes ?? []),
    { key: llmAttributeKeys.provider, value: { type: 'string', value: options.provider } },
  ];
  if (options.requestModel)
    attrs.push({
      key: llmAttributeKeys.requestModel,
      value: { type: 'string', value: options.requestModel },
    });
  if (options.responseModel)
    attrs.push({
      key: llmAttributeKeys.responseModel,
      value: { type: 'string', value: options.responseModel },
    });
  if (options.model)
    attrs.push({ key: llmAttributeKeys.model, value: { type: 'string', value: options.model } });
  if (options.apiKeyId)
    attrs.push({
      key: llmAttributeKeys.apiKeyId,
      value: { type: 'string', value: options.apiKeyId },
    });
  if (options.fallbackFrom)
    attrs.push({
      key: llmAttributeKeys.fallbackFrom,
      value: { type: 'string', value: options.fallbackFrom },
    });
  if (options.routeAttempt !== undefined && Number.isSafeInteger(options.routeAttempt))
    attrs.push({
      key: llmAttributeKeys.routeAttempt,
      value: { type: 'int', value: String(options.routeAttempt) },
    });
  return attrs;
}

export function recordLlmUsage(span: SpanHandle, usage: LlmSpanUsage): void {
  if (usage.responseModel)
    span.setAttribute(llmAttributeKeys.responseModel, {
      type: 'string',
      value: usage.responseModel,
    });
  if (usage.finishReason)
    span.setAttribute(llmAttributeKeys.finishReason, {
      type: 'string',
      value: usage.finishReason,
    });
  const setInt = (key: string, value: number | undefined) => {
    if (value !== undefined && Number.isSafeInteger(value) && value >= 0)
      span.setAttribute(key, { type: 'int', value: String(value) });
  };
  setInt(llmAttributeKeys.inputTokens, usage.inputTokens);
  setInt(llmAttributeKeys.cachedInputTokens, usage.cachedInputTokens);
  setInt(llmAttributeKeys.outputTokens, usage.outputTokens);
  setInt(llmAttributeKeys.reasoningTokens, usage.reasoningTokens);
  if (usage.totalTokens !== undefined) setInt(llmAttributeKeys.totalTokens, usage.totalTokens);
  else if (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.reasoningTokens !== undefined
  )
    setInt(
      llmAttributeKeys.totalTokens,
      (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0),
    );
  if (usage.ttftMs !== undefined && Number.isFinite(usage.ttftMs) && usage.ttftMs >= 0)
    span.setAttribute(llmAttributeKeys.ttftMs, { type: 'double', value: usage.ttftMs });
  setInt(llmAttributeKeys.costMicroUsd, usage.costMicroUsd);
  setInt(llmAttributeKeys.evalScoreBp, usage.evalScoreBp);
  if (usage.prompt !== undefined)
    span.setAttribute(llmAttributeKeys.prompt, { type: 'string', value: usage.prompt });
  if (usage.completion !== undefined)
    span.setAttribute(llmAttributeKeys.completion, { type: 'string', value: usage.completion });
}
