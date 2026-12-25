import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeLlmCostMicroUsd,
  isSensitiveKey,
  parseDsn,
  redactProperties,
  redactText,
  utf8Bytes,
} from '../../../protocol/src/index.js';
import { createServerClient, deterministicEventId } from '../server.js';

const vectors = JSON.parse(
  readFileSync(resolve('tests/conformance/vectors.json'), 'utf8'),
) as Record<string, any[]>;

describe('Phase 2 cross-language conformance and batch partition invariants (TypeScript)', () => {
  it('matches every golden conformance vector with zero diffs', () => {
    for (const item of vectors.deterministic_event_id!) {
      expect(deterministicEventId(item.input)).toBe(item.expected);
    }
    for (const item of vectors.is_sensitive_key!) {
      expect(isSensitiveKey(item.key)).toBe(item.expected);
    }
    for (const item of vectors.redact_text!) {
      const res = redactText(item.input, item.max_bytes);
      expect(res.value).toBe(item.expected);
      expect(res.redacted).toBe(item.redacted);
    }
    for (const item of vectors.redact_properties!) {
      const res = redactProperties(item.input);
      expect(res.properties).toEqual(item.expected);
    }
    for (const item of vectors.parse_dsn!) {
      if (item.valid) {
        expect(parseDsn(item.input, { allowLoopbackHttp: true })).toEqual(item.expected);
      } else {
        expect(() => parseDsn(item.input, { allowLoopbackHttp: true })).toThrow();
      }
    }
    for (const item of vectors.llm_cost_micro_usd!) {
      const cost = computeLlmCostMicroUsd(
        {
          input_tokens: BigInt(item.input_tokens),
          cached_input_tokens: BigInt(item.cached_input_tokens),
          output_tokens: BigInt(item.output_tokens),
          reasoning_tokens: BigInt(item.reasoning_tokens),
        },
        {
          provider: 'test',
          model: 'test',
          input_micro_usd_per_1m: item.input_micro_usd_per_1m,
          cached_input_micro_usd_per_1m: item.cached_input_micro_usd_per_1m,
          output_micro_usd_per_1m: item.output_micro_usd_per_1m,
          reasoning_micro_usd_per_1m: item.reasoning_micro_usd_per_1m,
          effective_from: '2026-01-01T00:00:00.000Z',
        },
      );
      expect(cost.toString()).toBe(item.expected);
    }
  });

  it('partitions valid events into disjoint <=20 count and <=32768 UTF-8 byte batches with zero 413 responses', async () => {
    const sentBatches: { ids: string[]; bytes: number }[] = [];
    const transport: typeof fetch = async (_input, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const bytes = utf8Bytes(body);
      expect(bytes).toBeLessThanOrEqual(32768);
      const parsed = JSON.parse(body) as { events: { id: string }[] };
      expect(parsed.events.length).toBeGreaterThan(0);
      expect(parsed.events.length).toBeLessThanOrEqual(20);
      sentBatches.push({ ids: parsed.events.map((e) => e.id), bytes });
      return new Response(
        JSON.stringify({
          request_id: '11111111-1111-4111-8111-111111111111',
          project_id: '0631d87c-624b-4376-b408-7af601572b85',
          environment: 'test',
          service: 'api',
          source: 'server',
          acknowledged: parsed.events.map((e) => ({
            id: e.id,
            status: 'stored',
            received_at: '2026-12-24T00:00:00.000Z',
            retain_until: '2027-01-24T00:00:00.000Z',
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const client = createServerClient({
      endpoint: 'http://127.0.0.1:4310',
      writeToken: 'k.secret',
      environment: 'test',
      service: 'api',
      mode: 'standard',
      compression: 'none',
      limits: { queueCapacity: 150, queueBytes: 262144, errorReserve: 10 },
      transport,
    });
    const expectedIds: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      const id = client.track('partition_probe', {
        idx: i,
        payload_a: '中'.repeat(80),
        payload_b: 'x'.repeat(200),
      });
      expect(id).toBeTruthy();
      expectedIds.push(id!);
    }
    await client.close({ timeoutMs: 5000 });
    const receivedIds = sentBatches.flatMap((b) => b.ids);
    expect(sentBatches.length).toBeGreaterThanOrEqual(3);
    expect(receivedIds.length).toBe(expectedIds.length);
    expect(new Set(receivedIds)).toEqual(new Set(expectedIds));
  });
});
