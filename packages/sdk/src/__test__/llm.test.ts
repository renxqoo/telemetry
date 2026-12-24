import { describe, expect, it } from 'vitest';
import { createTelemetry } from '../server.js';

describe('TS server SDK withLlmSpan', () => {
  it('records standardized llm.* attributes and computes total_tokens automatically', async () => {
    const captured: { url: string; body: any }[] = [];
    const transport: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const text = typeof init?.body === 'string' ? init.body : '';
      captured.push({ url, body: text ? JSON.parse(text) : null });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const tel = createTelemetry({
      endpoint: 'http://127.0.0.1:4310',
      writeToken: 'k.secret',
      environment: 'test',
      service: 'ai-gateway',
      compression: 'none',
      transport,
    });
    const out = await tel.withLlmSpan(
      {
        name: 'llm.chat.completions',
        provider: 'openai',
        requestModel: 'gpt-4.1',
        apiKeyId: 'key_001',
        fallbackFrom: 'gpt-4o',
        routeAttempt: 2,
      },
      async (_span, recordUsage) => {
        recordUsage({
          responseModel: 'gpt-4.1-2026',
          finishReason: 'stop',
          inputTokens: 120,
          cachedInputTokens: 20,
          outputTokens: 80,
          reasoningTokens: 10,
          ttftMs: 42.5,
          costMicroUsd: 900,
          evalScoreBp: 9500,
        });
        return 'ok';
      },
    );
    expect(out).toBe('ok');
    await tel.close({ timeoutMs: 2000 });
    const traceReq = captured.find((c) => c.url.endsWith('/v1/traces'));
    expect(traceReq).toBeDefined();
    const span = traceReq!.body.resourceSpans[0].scopeSpans[0].spans[0];
    const attrs = new Map(span.attributes.map((a: any) => [a.key, a.value]));
    expect(attrs.get('llm.provider')).toEqual({ stringValue: 'openai' });
    expect(attrs.get('llm.request_model')).toEqual({ stringValue: 'gpt-4.1' });
    expect(attrs.get('llm.response_model')).toEqual({ stringValue: 'gpt-4.1-2026' });
    expect(attrs.get('llm.api_key_id')).toEqual({ stringValue: 'key_001' });
    expect(attrs.get('llm.fallback_from')).toEqual({ stringValue: 'gpt-4o' });
    expect(attrs.get('llm.route_attempt')).toEqual({ intValue: '2' });
    expect(attrs.get('llm.input_tokens')).toEqual({ intValue: '120' });
    expect(attrs.get('llm.cached_input_tokens')).toEqual({ intValue: '20' });
    expect(attrs.get('llm.output_tokens')).toEqual({ intValue: '80' });
    expect(attrs.get('llm.reasoning_tokens')).toEqual({ intValue: '10' });
    expect(attrs.get('llm.total_tokens')).toEqual({ intValue: '210' });
    expect(attrs.get('llm.ttft_ms')).toEqual({ doubleValue: 42.5 });
    expect(attrs.get('llm.cost_micro_usd')).toEqual({ intValue: '900' });
    expect(attrs.get('llm.eval_score_bp')).toEqual({ intValue: '9500' });
  });
});
