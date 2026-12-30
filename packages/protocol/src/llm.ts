import { uuidSchema } from './schema.js';
import type { Attribute, Attributes, AttributeValue, SafeSpan } from './traces/types.js';

export const llmAttributeKeys = {
  provider: 'llm.provider',
  taskId: 'llm.task_id',
  requestModel: 'llm.request_model',
  responseModel: 'llm.response_model',
  model: 'llm.model',
  apiKeyId: 'llm.api_key_id',
  finishReason: 'llm.finish_reason',
  fallbackFrom: 'llm.fallback_from',
  routeAttempt: 'llm.route_attempt',
  inputTokens: 'llm.input_tokens',
  cachedInputTokens: 'llm.cached_input_tokens',
  outputTokens: 'llm.output_tokens',
  reasoningTokens: 'llm.reasoning_tokens',
  totalTokens: 'llm.total_tokens',
  ttftMs: 'llm.ttft_ms',
  durationMs: 'llm.duration_ms',
  costMicroUsd: 'llm.cost_micro_usd',
  evalScoreBp: 'llm.eval_score_bp',
  prompt: 'llm.prompt',
  completion: 'llm.completion',
} as const;

export const llmContentKeys: ReadonlySet<string> = new Set([
  llmAttributeKeys.prompt,
  llmAttributeKeys.completion,
]);

export interface LlmModelPrice {
  provider: string;
  model: string;
  input_micro_usd_per_1m: bigint | number | string;
  cached_input_micro_usd_per_1m?: bigint | number | string;
  output_micro_usd_per_1m: bigint | number | string;
  reasoning_micro_usd_per_1m?: bigint | number | string;
  effective_from: string;
}

export interface LlmPolicy {
  capture_content?: boolean;
  content_retention_days?: number;
  prices?: readonly LlmModelPrice[];
}

export interface LlmTokenUsage {
  input_tokens: bigint;
  cached_input_tokens: bigint;
  output_tokens: bigint;
  reasoning_tokens: bigint;
}

export interface LlmSpanValidationResult {
  ok: boolean;
  reason?: string;
  attributes: Attributes;
  modified: boolean;
  strippedContent: number;
}

function toNonNegativeBigInt(value: bigint | number | string | undefined): bigint | null {
  if (value === undefined) return 0n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (!/^\d+$/.test(value)) return null;
  return BigInt(value);
}

export function computeLlmCostMicroUsd(usage: LlmTokenUsage, price: LlmModelPrice): bigint {
  if (
    usage.input_tokens < 0n ||
    usage.cached_input_tokens < 0n ||
    usage.output_tokens < 0n ||
    usage.reasoning_tokens < 0n ||
    usage.cached_input_tokens > usage.input_tokens
  )
    throw new Error('Invalid LLM token usage');
  const pIn = toNonNegativeBigInt(price.input_micro_usd_per_1m);
  const pCached = toNonNegativeBigInt(price.cached_input_micro_usd_per_1m ?? 0n);
  const pOut = toNonNegativeBigInt(price.output_micro_usd_per_1m);
  const pReason = toNonNegativeBigInt(price.reasoning_micro_usd_per_1m ?? 0n);
  if (pIn === null || pCached === null || pOut === null || pReason === null)
    throw new Error('Invalid LLM model price');
  const nonCached = usage.input_tokens - usage.cached_input_tokens;
  const numerator =
    nonCached * pIn +
    usage.cached_input_tokens * pCached +
    usage.output_tokens * pOut +
    usage.reasoning_tokens * pReason;
  return numerator === 0n ? 0n : (numerator + 999_999n) / 1_000_000n;
}

export function selectLlmModelPrice(
  prices: readonly LlmModelPrice[] | undefined,
  provider: string,
  model: string,
  atMs: number,
): LlmModelPrice | undefined {
  if (!prices?.length || !provider || !model || !Number.isFinite(atMs)) return undefined;
  let best: LlmModelPrice | undefined;
  let bestMs = -Infinity;
  for (let i = 0; i < prices.length; i += 1) {
    const item = prices[i]!;
    if (item.provider !== provider || item.model !== model) continue;
    const effectiveMs = Date.parse(item.effective_from);
    if (!Number.isFinite(effectiveMs) || effectiveMs > atMs) continue;
    if (effectiveMs >= bestMs) {
      bestMs = effectiveMs;
      best = item;
    }
  }
  return best;
}

export function computeLlmTps(
  outputTokens: number,
  durationMs: number,
  ttftMs: number | null,
): number | null {
  if (
    !Number.isFinite(outputTokens) ||
    outputTokens <= 0 ||
    ttftMs === null ||
    !Number.isFinite(ttftMs) ||
    ttftMs < 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= ttftMs
  )
    return null;
  return (outputTokens * 1000) / (durationMs - ttftMs);
}

function readStringAttr(map: Map<string, AttributeValue>, key: string): string | undefined {
  const val = map.get(key);
  return val?.type === 'string' && val.value.length > 0 ? val.value : undefined;
}

function readIntAttr(
  map: Map<string, AttributeValue>,
  key: string,
): { present: boolean; valid: boolean; value: bigint } {
  const val = map.get(key);
  if (!val) return { present: false, valid: true, value: 0n };
  if (val.type === 'int') {
    if (!/^\d+$/.test(val.value)) return { present: true, valid: false, value: 0n };
    return { present: true, valid: true, value: BigInt(val.value) };
  }
  if (val.type === 'double' && typeof val.value === 'number' && Number.isSafeInteger(val.value)) {
    if (val.value < 0) return { present: true, valid: false, value: 0n };
    return { present: true, valid: true, value: BigInt(val.value) };
  }
  return { present: true, valid: false, value: 0n };
}

function readNumberAttr(
  map: Map<string, AttributeValue>,
  key: string,
): { present: boolean; valid: boolean; value: number } {
  const val = map.get(key);
  if (!val) return { present: false, valid: true, value: 0 };
  if (val.type === 'double' && typeof val.value === 'number' && Number.isFinite(val.value))
    return { present: true, valid: true, value: val.value };
  if (val.type === 'int' && /^-?\d+$/.test(val.value)) {
    const n = Number(val.value);
    if (Number.isFinite(n)) return { present: true, valid: true, value: n };
  }
  return { present: true, valid: false, value: 0 };
}

export function validateAndEnrichLlmSpan(
  span: SafeSpan,
  policy?: LlmPolicy,
): LlmSpanValidationResult {
  const allowContent = policy?.capture_content === true;
  let strippedContent = 0;
  let modified = false;
  const filtered: Attributes = [];
  const map = new Map<string, AttributeValue>();

  for (let i = 0; i < span.attributes.length; i += 1) {
    const attr = span.attributes[i]!;
    if (!allowContent && llmContentKeys.has(attr.key)) {
      strippedContent += 1;
      modified = true;
      continue;
    }
    filtered.push(attr);
    map.set(attr.key, attr.value);
  }

  const provider = readStringAttr(map, llmAttributeKeys.provider);
  if (!provider) return { ok: true, attributes: filtered, modified, strippedContent };

  if (
    map.has(llmAttributeKeys.taskId) &&
    !uuidSchema.safeParse(readStringAttr(map, llmAttributeKeys.taskId)).success
  )
    return {
      ok: false,
      reason: 'invalid_llm_task_id',
      attributes: filtered,
      modified,
      strippedContent,
    };
  const inputTokens = readIntAttr(map, llmAttributeKeys.inputTokens);
  const cachedTokens = readIntAttr(map, llmAttributeKeys.cachedInputTokens);
  const outputTokens = readIntAttr(map, llmAttributeKeys.outputTokens);
  const reasoningTokens = readIntAttr(map, llmAttributeKeys.reasoningTokens);
  const totalTokens = readIntAttr(map, llmAttributeKeys.totalTokens);
  const costMicroUsd = readIntAttr(map, llmAttributeKeys.costMicroUsd);
  const evalScoreBp = readIntAttr(map, llmAttributeKeys.evalScoreBp);
  const routeAttempt = readIntAttr(map, llmAttributeKeys.routeAttempt);
  const ttftAttr = readNumberAttr(map, llmAttributeKeys.ttftMs);
  const streamFirstChunk = readNumberAttr(map, 'stream.first_chunk_ms');

  if (
    !inputTokens.valid ||
    !cachedTokens.valid ||
    !outputTokens.valid ||
    !reasoningTokens.valid ||
    !totalTokens.valid ||
    !costMicroUsd.valid ||
    !evalScoreBp.valid ||
    !routeAttempt.valid ||
    !ttftAttr.valid
  )
    return {
      ok: false,
      reason: 'invalid_llm_numeric_attribute',
      attributes: filtered,
      modified,
      strippedContent,
    };

  if (cachedTokens.value > inputTokens.value)
    return {
      ok: false,
      reason: 'cached_tokens_exceed_input_tokens',
      attributes: filtered,
      modified,
      strippedContent,
    };

  const hasComponentTokens = inputTokens.present || outputTokens.present || reasoningTokens.present;
  const expectedTotal = inputTokens.value + outputTokens.value + reasoningTokens.value;
  if (totalTokens.present && hasComponentTokens && totalTokens.value !== expectedTotal)
    return {
      ok: false,
      reason: 'total_tokens_mismatch',
      attributes: filtered,
      modified,
      strippedContent,
    };

  if (evalScoreBp.present && evalScoreBp.value > 10000n)
    return {
      ok: false,
      reason: 'eval_score_out_of_range',
      attributes: filtered,
      modified,
      strippedContent,
    };

  if (routeAttempt.present && routeAttempt.value < 1n)
    return {
      ok: false,
      reason: 'route_attempt_out_of_range',
      attributes: filtered,
      modified,
      strippedContent,
    };

  const durationMs = Number(BigInt(span.duration_ns)) / 1e6;
  const effectiveTtft = ttftAttr.present
    ? ttftAttr.value
    : streamFirstChunk.present && streamFirstChunk.valid
      ? streamFirstChunk.value
      : null;

  if (ttftAttr.present && (ttftAttr.value < 0 || ttftAttr.value > durationMs + 1e-6))
    return {
      ok: false,
      reason: 'ttft_out_of_range',
      attributes: filtered,
      modified,
      strippedContent,
    };

  const nextAttrs: Attributes = [...filtered];
  const upsert = (key: string, value: AttributeValue) => {
    const idx = nextAttrs.findIndex((item) => item.key === key);
    const entry: Attribute = { key, value };
    if (idx >= 0) nextAttrs[idx] = entry;
    else nextAttrs.push(entry);
    modified = true;
  };

  if (!totalTokens.present && hasComponentTokens)
    upsert(llmAttributeKeys.totalTokens, { type: 'int', value: expectedTotal.toString() });

  if (
    !ttftAttr.present &&
    effectiveTtft !== null &&
    effectiveTtft >= 0 &&
    effectiveTtft <= durationMs + 1e-6
  )
    upsert(llmAttributeKeys.ttftMs, { type: 'double', value: effectiveTtft });

  if (!costMicroUsd.present && hasComponentTokens && policy?.prices?.length) {
    const model =
      readStringAttr(map, llmAttributeKeys.responseModel) ??
      readStringAttr(map, llmAttributeKeys.model) ??
      readStringAttr(map, llmAttributeKeys.requestModel) ??
      '';
    const startMs = Number(BigInt(span.start_time_unix_nano) / 1_000_000n);
    const price = selectLlmModelPrice(policy.prices, provider, model, startMs);
    if (price) {
      const computed = computeLlmCostMicroUsd(
        {
          input_tokens: inputTokens.value,
          cached_input_tokens: cachedTokens.value,
          output_tokens: outputTokens.value,
          reasoning_tokens: reasoningTokens.value,
        },
        price,
      );
      upsert(llmAttributeKeys.costMicroUsd, { type: 'int', value: computed.toString() });
    }
  }

  return { ok: true, attributes: nextAttrs, modified, strippedContent };
}
