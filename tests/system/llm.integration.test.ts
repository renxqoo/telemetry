import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { computeLlmCostMicroUsd } from '../../packages/protocol/src/llm.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { verifyDatabaseTruth } from '../../scripts/verify-truth.js';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { startPostgres } from '../support/postgres.js';

function otlpInt(value: number | bigint) {
  return { intValue: String(value) };
}
function otlpStr(value: string) {
  return { stringValue: value };
}
function otlpDouble(value: number) {
  return { doubleValue: value };
}

describe('Phase 1 LLM observability end-to-end deterministic invariants', () => {
  it('enforces token conservation, exact micro-USD parity across rollups and APIs, privacy redaction, fallback attribution, and truth detection', async () => {
    await using cleanup = new AsyncDisposableStack();
    const db = await startPostgres();
    cleanup.defer(db.stop);
    await migrate(db.url);
    const sql = new Client({ connectionString: db.url });
    await sql.connect();
    cleanup.defer(() => sql.end());

    const prices = [
      {
        provider: 'openai',
        model: 'gpt-4.1',
        input_micro_usd_per_1m: 2_000_000,
        cached_input_micro_usd_per_1m: 500_000,
        output_micro_usd_per_1m: 8_000_000,
        reasoning_micro_usd_per_1m: 8_000_000,
        effective_from: '2025-01-01T00:00:00.000Z',
      },
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        input_micro_usd_per_1m: 3_000_000,
        cached_input_micro_usd_per_1m: 300_000,
        output_micro_usd_per_1m: 15_000_000,
        reasoning_micro_usd_per_1m: 15_000_000,
        effective_from: '2025-01-01T00:00:00.000Z',
      },
    ];

    const fixture = createCheckoutFixture('http://127.0.0.1:4317');
    const project = fixture.configuration.projects[0]!;
    project.policy_mode = 'standard';
    project.llm_policy = { capture_content: true, prices };
    const config = createConfigManager(fixture.configuration);

    const writer = createPostgresStore({
      connectionString: db.url,
      role: 'collector',
      profile: 'development',
      instanceId: 'llm-writer',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const reader = createPostgresStore({
      connectionString: db.url,
      role: 'query',
      profile: 'development',
      instanceId: 'llm-reader',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      reader.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );

    const collector = createCollector({ store: writer, config });
    cleanup.defer(() => collector.close());
    const collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });

    const queryApi = createQueryApi({
      store: reader,
      config,
      cursorKeys: [{ id: 'k1', secret: 's'.repeat(32) }],
    });
    cleanup.defer(() => queryApi.close());
    const queryUrl = await queryApi.listen({ host: '127.0.0.1', port: 0 });

    const baseNs = BigInt(Date.now()) * 1_000_000n;
    const samples = [
      {
        provider: 'openai',
        model: 'gpt-4.1',
        key: 'key_alpha',
        inTok: 1200n,
        cachedTok: 400n,
        outTok: 300n,
        reasonTok: 0n,
        ttftMs: 120,
        durMs: 1120,
        status: 1,
        fallbackFrom: '',
      },
      {
        provider: 'openai',
        model: 'gpt-4.1',
        key: 'key_beta',
        inTok: 800n,
        cachedTok: 0n,
        outTok: 0n,
        reasonTok: 0n,
        ttftMs: null,
        durMs: 450,
        status: 2,
        fallbackFrom: '',
      },
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        key: 'key_alpha',
        inTok: 2000n,
        cachedTok: 1000n,
        outTok: 500n,
        reasonTok: 100n,
        ttftMs: 200,
        durMs: 2200,
        status: 1,
        fallbackFrom: 'gpt-4.1',
      },
    ];

    const secretLeak =
      'Bearer superSecretToken123456 sk-live-secret123456789012 alice@example.com 4111111111111111';
    const validSpans = samples.map((s, idx) => {
      const start = baseNs + BigInt(idx) * 10_000_000n;
      const end = start + BigInt(s.durMs) * 1_000_000n;
      const attributes: { key: string; value: Record<string, unknown> }[] = [
        { key: 'llm.provider', value: otlpStr(s.provider) },
        { key: 'llm.response_model', value: otlpStr(s.model) },
        { key: 'llm.api_key_id', value: otlpStr(s.key) },
        { key: 'llm.input_tokens', value: otlpInt(s.inTok) },
        { key: 'llm.cached_input_tokens', value: otlpInt(s.cachedTok) },
        { key: 'llm.output_tokens', value: otlpInt(s.outTok) },
        { key: 'llm.reasoning_tokens', value: otlpInt(s.reasonTok) },
        { key: 'llm.prompt', value: otlpStr(secretLeak) },
      ];
      if (s.ttftMs !== null) attributes.push({ key: 'llm.ttft_ms', value: otlpDouble(s.ttftMs) });
      if (s.fallbackFrom)
        attributes.push({ key: 'llm.fallback_from', value: otlpStr(s.fallbackFrom) });
      return {
        traceId: randomBytes(16).toString('hex'),
        spanId: randomBytes(8).toString('hex'),
        name: 'llm.chat',
        kind: 3,
        startTimeUnixNano: start.toString(),
        endTimeUnixNano: end.toString(),
        status: { code: s.status },
        attributes,
      };
    });

    const invalidSpan = {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      name: 'llm.chat.invalid',
      kind: 3,
      startTimeUnixNano: baseNs.toString(),
      endTimeUnixNano: (baseNs + 500_000_000n).toString(),
      status: { code: 1 },
      attributes: [
        { key: 'llm.provider', value: otlpStr('openai') },
        { key: 'llm.input_tokens', value: otlpInt(100) },
        { key: 'llm.output_tokens', value: otlpInt(50) },
        { key: 'llm.total_tokens', value: otlpInt(999) },
      ],
    };

    const otlpBody = JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: otlpStr('api') },
              { key: 'deployment.environment.name', value: otlpStr('test') },
            ],
          },
          scopeSpans: [{ spans: [...validSpans, invalidSpan] }],
        },
      ],
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch(collectorUrl + '/v1/traces', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.writeToken,
          'x-oneaster-environment': 'test',
          'content-type': 'application/json',
        },
        body: otlpBody,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { partialSuccess?: { rejectedSpans?: string } };
      expect(Number(body.partialSuccess?.rejectedSpans ?? 0)).toBe(1);
    }

    let expectedCost = 0n;
    let expectedIn = 0n;
    let expectedCached = 0n;
    let expectedOut = 0n;
    let expectedReason = 0n;
    for (const s of samples) {
      const price = prices.find((p) => p.provider === s.provider && p.model === s.model)!;
      expectedCost += computeLlmCostMicroUsd(
        {
          input_tokens: s.inTok,
          cached_input_tokens: s.cachedTok,
          output_tokens: s.outTok,
          reasoning_tokens: s.reasonTok,
        },
        price,
      );
      expectedIn += s.inTok;
      expectedCached += s.cachedTok;
      expectedOut += s.outTok;
      expectedReason += s.reasonTok;
    }
    const expectedTotal = expectedIn + expectedOut + expectedReason;

    const storedPayloads = (
      await sql.query(`SELECT safe_payload::text AS txt FROM telemetry.trace_spans`)
    ).rows as { txt: string }[];
    expect(storedPayloads).toHaveLength(3);
    for (const row of storedPayloads) {
      expect(row.txt).not.toContain('superSecretToken123456');
      expect(row.txt).not.toContain('sk-live-secret123456789012');
      expect(row.txt).not.toContain('alice@example.com');
      expect(row.txt).not.toContain('4111111111111111');
    }

    const truth = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(truth.consistent).toBe(true);
    expect(truth.checks.llm_rollup_mismatches).toBe(0);

    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 3600_000).toISOString();
    const qs = `environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&step=1h`;

    const overviewRes = await fetch(`${queryUrl}/v1/llm/overview?${qs}`, {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as { totals: Record<string, any> };
    expect(overview.totals.request_count).toBe(3);
    expect(Date.parse(overview.totals.last_received_at)).toBeGreaterThanOrEqual(Date.parse(from));
    expect(Date.parse(overview.totals.last_received_at)).toBeLessThan(Date.parse(to));
    expect(overview.totals.error_count).toBe(1);
    expect(overview.totals.fallback_count).toBe(1);
    expect(overview.totals.success_rate).toBeCloseTo(2 / 3, 12);
    expect(overview.totals.input_tokens).toBe(Number(expectedIn));
    expect(overview.totals.cached_input_tokens).toBe(Number(expectedCached));
    expect(overview.totals.output_tokens).toBe(Number(expectedOut));
    expect(overview.totals.reasoning_tokens).toBe(Number(expectedReason));
    expect(overview.totals.total_tokens).toBe(Number(expectedTotal));
    expect(overview.totals.cost_micro_usd).toBe(Number(expectedCost));
    expect(overview.totals.avg_tps).toBeCloseTo(((300 + 500) * 1000) / (1000 + 2000), 9);

    const modelsRes = await fetch(`${queryUrl}/v1/llm/models?${qs}`, {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    const models = (await modelsRes.json()) as { items: Record<string, any>[] };
    expect(models.items.reduce((s, r) => s + r.cost_micro_usd, 0)).toBe(Number(expectedCost));

    const keysRes = await fetch(`${queryUrl}/v1/llm/keys?${qs}`, {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    const keys = (await keysRes.json()) as { items: Record<string, any>[] };
    expect(keys.items.reduce((s, r) => s + r.cost_micro_usd, 0)).toBe(Number(expectedCost));

    const fbRes = await fetch(`${queryUrl}/v1/llm/fallbacks?${qs}`, {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    const fb = (await fbRes.json()) as { items: Record<string, any>[] };
    expect(fb.items).toHaveLength(1);
    expect(fb.items[0]).toMatchObject({
      provider: 'anthropic',
      fallback_from: 'gpt-4.1',
      model: 'claude-sonnet-4',
      fallback_count: 1,
      error_count: 0,
      success_rate: 1,
    });

    const additional = JSON.parse(otlpBody);
    additional.resourceSpans[0].scopeSpans[0].spans = validSpans.slice(0, 2).map((s, i) => ({
      ...s,
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      endTimeUnixNano: String(BigInt(s.startTimeUnixNano) + 4000000000n),
      attributes: [
        { key: 'llm.task_id', value: otlpStr('78922ffa-7eff-41bc-84cd-bbb7d28eb2cf') },
        ...s.attributes.map((a) =>
          a.key === 'llm.api_key_id'
            ? { key: a.key, value: otlpStr('speed_test') }
            : a.key === 'llm.ttft_ms'
              ? { key: a.key, value: otlpDouble(1000) }
              : a.key === 'llm.output_tokens'
                ? { key: a.key, value: otlpInt(i ? 60n : 120n) }
                : a,
        ),
      ],
    }));
    const sent = await fetch(collectorUrl + '/v1/traces', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'x-oneaster-environment': 'test',
        'content-type': 'application/json',
      },
      body: JSON.stringify(additional),
    });
    expect(sent.status).toBe(200);
    const speed = await fetch(queryUrl + '/v1/llm/keys?' + qs, {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    const data = (await speed.json()) as { items: Record<string, any>[] };
    expect(data.items.find((i) => i.api_key_id === 'speed_test')).toMatchObject({
      request_count: 2,
      avg_tps: 40,
      task_count: 1,
      successful_tasks: 1,
      task_success_rate: 1,
      success_rate: 0.5,
      task_attempts: 2,
      priced_count: 2,
      cost_micro_usd: 4840,
      generation_samples: 1,
      output_tokens: 180,
    });
    await sql.query(
      `UPDATE telemetry.llm_rollups_hourly SET cost_micro_usd = cost_micro_usd + 1 WHERE project_id = $1 AND provider = 'openai' AND model = 'gpt-4.1' AND api_key_id = 'key_alpha'`,
      [project.id],
    );
    const corrupted = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(corrupted.consistent).toBe(false);
    expect(corrupted.checks.llm_rollup_mismatches).toBe(1);
  });
});
