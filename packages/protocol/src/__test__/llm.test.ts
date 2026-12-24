import { describe, expect, it } from 'vitest';
import {
  computeLlmCostMicroUsd,
  computeLlmTps,
  llmAttributeKeys,
  selectLlmModelPrice,
  validateAndEnrichLlmSpan,
  type LlmModelPrice,
} from '../llm.js';
import type { SafeSpan } from '../traces/types.js';

function baseSpan(attributes: SafeSpan['attributes'], durationMs = 1000): SafeSpan {
  const startNs = 1_766_534_400_000_000_000n;
  const durNs = BigInt(Math.round(durationMs * 1_000_000));
  return {
    trace_id: 'a'.repeat(32),
    span_id: 'b'.repeat(16),
    parent_span_id: null,
    trace_state: '',
    name: 'llm.chat.completions',
    kind: 3,
    flags: 1,
    status: { code: 1, message: '' },
    start_time_unix_nano: startNs.toString(),
    end_time_unix_nano: (startNs + durNs).toString(),
    duration_ns: durNs.toString(),
    attributes,
    events: [],
    links: [],
    dropped_attributes_count: 0,
    dropped_events_count: 0,
    dropped_links_count: 0,
    resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
    scope: {
      name: 'oneaster',
      version: '1.0.0',
      attributes: [],
      dropped_attributes_count: 0,
      schema_url: '',
    },
    collector_dropped: {},
  };
}

describe('LLM deterministic protocol math and invariants', () => {
  it('computes exact BigInt micro-USD cost with ceiling division and no float drift', () => {
    const price: LlmModelPrice = {
      provider: 'openai',
      model: 'gpt-4.1',
      input_micro_usd_per_1m: 2_000_000n,
      cached_input_micro_usd_per_1m: 500_000n,
      output_micro_usd_per_1m: 8_000_000n,
      reasoning_micro_usd_per_1m: 8_000_000n,
      effective_from: '2026-01-01T00:00:00.000Z',
    };
    expect(
      computeLlmCostMicroUsd(
        { input_tokens: 0n, cached_input_tokens: 0n, output_tokens: 0n, reasoning_tokens: 0n },
        price,
      ),
    ).toBe(0n);
    expect(
      computeLlmCostMicroUsd(
        { input_tokens: 1n, cached_input_tokens: 0n, output_tokens: 0n, reasoning_tokens: 0n },
        price,
      ),
    ).toBe(2n);
    expect(
      computeLlmCostMicroUsd(
        { input_tokens: 1n, cached_input_tokens: 1n, output_tokens: 0n, reasoning_tokens: 0n },
        price,
      ),
    ).toBe(1n);
    expect(
      computeLlmCostMicroUsd(
        {
          input_tokens: 1_000_000n,
          cached_input_tokens: 400_000n,
          output_tokens: 250_000n,
          reasoning_tokens: 50_000n,
        },
        price,
      ),
    ).toBe(3_800_000n);
    expect(() =>
      computeLlmCostMicroUsd(
        { input_tokens: 10n, cached_input_tokens: 11n, output_tokens: 0n, reasoning_tokens: 0n },
        price,
      ),
    ).toThrow();
  });

  it('selects latest price version effective at or before span start time', () => {
    const prices: LlmModelPrice[] = [
      {
        provider: 'anthropic',
        model: 'claude-sonnet',
        input_micro_usd_per_1m: 3_000_000,
        output_micro_usd_per_1m: 15_000_000,
        effective_from: '2026-01-01T00:00:00.000Z',
      },
      {
        provider: 'anthropic',
        model: 'claude-sonnet',
        input_micro_usd_per_1m: 2_500_000,
        output_micro_usd_per_1m: 12_000_000,
        effective_from: '2026-06-01T00:00:00.000Z',
      },
    ];
    expect(
      selectLlmModelPrice(prices, 'anthropic', 'claude-sonnet', Date.parse('2025-12-31T00:00:00Z')),
    ).toBeUndefined();
    expect(
      selectLlmModelPrice(prices, 'anthropic', 'claude-sonnet', Date.parse('2026-03-01T00:00:00Z'))
        ?.input_micro_usd_per_1m,
    ).toBe(3_000_000);
    expect(
      selectLlmModelPrice(prices, 'anthropic', 'claude-sonnet', Date.parse('2026-06-01T00:00:00Z'))
        ?.input_micro_usd_per_1m,
    ).toBe(2_500_000);
  });

  it('returns null TPS on zero denominator or zero output tokens and exact ratio otherwise', () => {
    expect(computeLlmTps(0, 1000, 100)).toBeNull();
    expect(computeLlmTps(50, 100, 100)).toBeNull();
    expect(computeLlmTps(50, 90, 100)).toBeNull();
    expect(computeLlmTps(50, 1000, null)).toBeNull();
    expect(computeLlmTps(90, 1000, 100)).toBe(100);
  });

  it('rejects token conservation violations and enriches total_tokens, ttft_ms, and micro-USD cost', () => {
    const prices: LlmModelPrice[] = [
      {
        provider: 'openai',
        model: 'gpt-4.1',
        input_micro_usd_per_1m: 2_000_000,
        cached_input_micro_usd_per_1m: 500_000,
        output_micro_usd_per_1m: 8_000_000,
        reasoning_micro_usd_per_1m: 8_000_000,
        effective_from: '2025-01-01T00:00:00.000Z',
      },
    ];
    const invalidCached = validateAndEnrichLlmSpan(
      baseSpan([
        { key: llmAttributeKeys.provider, value: { type: 'string', value: 'openai' } },
        { key: llmAttributeKeys.inputTokens, value: { type: 'int', value: '100' } },
        { key: llmAttributeKeys.cachedInputTokens, value: { type: 'int', value: '101' } },
      ]),
    );
    expect(invalidCached.ok).toBe(false);
    expect(invalidCached.reason).toBe('cached_tokens_exceed_input_tokens');

    const invalidTotal = validateAndEnrichLlmSpan(
      baseSpan([
        { key: llmAttributeKeys.provider, value: { type: 'string', value: 'openai' } },
        { key: llmAttributeKeys.inputTokens, value: { type: 'int', value: '100' } },
        { key: llmAttributeKeys.outputTokens, value: { type: 'int', value: '50' } },
        { key: llmAttributeKeys.totalTokens, value: { type: 'int', value: '149' } },
      ]),
    );
    expect(invalidTotal.ok).toBe(false);
    expect(invalidTotal.reason).toBe('total_tokens_mismatch');

    const invalidTtft = validateAndEnrichLlmSpan(
      baseSpan(
        [
          { key: llmAttributeKeys.provider, value: { type: 'string', value: 'openai' } },
          { key: llmAttributeKeys.ttftMs, value: { type: 'double', value: 501 } },
        ],
        500,
      ),
    );
    expect(invalidTtft.ok).toBe(false);
    expect(invalidTtft.reason).toBe('ttft_out_of_range');

    const valid = validateAndEnrichLlmSpan(
      baseSpan(
        [
          { key: llmAttributeKeys.provider, value: { type: 'string', value: 'openai' } },
          { key: llmAttributeKeys.responseModel, value: { type: 'string', value: 'gpt-4.1' } },
          { key: llmAttributeKeys.inputTokens, value: { type: 'int', value: '1000' } },
          { key: llmAttributeKeys.cachedInputTokens, value: { type: 'int', value: '400' } },
          { key: llmAttributeKeys.outputTokens, value: { type: 'int', value: '250' } },
          { key: 'stream.first_chunk_ms', value: { type: 'double', value: 120 } },
          { key: llmAttributeKeys.prompt, value: { type: 'string', value: 'secret prompt' } },
          {
            key: llmAttributeKeys.completion,
            value: { type: 'string', value: 'secret completion' },
          },
        ],
        1000,
      ),
      { capture_content: false, prices },
    );
    expect(valid.ok).toBe(true);
    expect(valid.strippedContent).toBe(2);
    const byKey = new Map(valid.attributes.map((a) => [a.key, a.value]));
    expect(byKey.has(llmAttributeKeys.prompt)).toBe(false);
    expect(byKey.has(llmAttributeKeys.completion)).toBe(false);
    expect(byKey.get(llmAttributeKeys.totalTokens)).toEqual({ type: 'int', value: '1250' });
    expect(byKey.get(llmAttributeKeys.ttftMs)).toEqual({ type: 'double', value: 120 });
    expect(byKey.get(llmAttributeKeys.costMicroUsd)).toEqual({ type: 'int', value: '3400' });
  });
});
