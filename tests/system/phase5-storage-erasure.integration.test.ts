import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import { computeLlmCostMicroUsd } from '../../packages/protocol/src/llm.js';
import {
  verifyDualEngineEquivalence,
  type AnalyticsEngineDriver,
  type EquivalenceQueryCase,
} from '../../packages/storage-contract/src/index.js';
import {
  createPostgresStore,
  maintain,
  migrate,
} from '../../packages/storage-postgres/src/index.js';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { startPostgres } from '../support/postgres.js';

describe('Phase 5 dual-engine equivalence and erasure non-resurrection invariants', () => {
  it('proves dual-engine analytical equivalence (zero diffs, catches +1 drift) and erasure non-resurrection after maintenance and replay', async () => {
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
        reasoning_micro_usd_per_1m: 0,
        effective_from: '2025-01-01T00:00:00.000Z',
      },
    ];

    const origin = 'http://127.0.0.1:4317';
    const fixture = createCheckoutFixture(origin);
    const project = fixture.configuration.projects[0]!;
    project.policy_mode = 'standard';
    project.llm_policy = { capture_content: false, prices };
    project.browser_keys[0]!.allow_replay = true;
    const config = createConfigManager(fixture.configuration);

    const writer = createPostgresStore({
      connectionString: db.url,
      role: 'collector',
      profile: 'development',
      instanceId: 'p5-writer',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const reader = createPostgresStore({
      connectionString: db.url,
      role: 'query',
      profile: 'development',
      instanceId: 'p5-reader',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      reader.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );

    const collector = createCollector({ store: writer, config });
    cleanup.defer(() => collector.close());
    const collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });

    const nowIso = new Date().toISOString();
    const erasedEventId = randomUUID();
    const retainedEventId = randomUUID();
    const erasedBatch = {
      schema_version: '1',
      environment: 'test',
      service: 'api',
      release: '1',
      build_id: '1',
      events: [
        {
          id: erasedEventId,
          name: 'order_created',
          kind: 'event',
          occurred_at: nowIso,
          properties: { plan: 'pro' },
          context: { user_id: 'u_erased' },
        },
        {
          id: retainedEventId,
          name: 'order_created',
          kind: 'event',
          occurred_at: nowIso,
          properties: { plan: 'pro' },
          context: { user_id: 'u_retained' },
        },
        {
          id: randomUUID(),
          name: 'page_viewed',
          kind: 'event',
          occurred_at: nowIso,
          properties: { page: 'home' },
          context: { user_id: 'u_retained' },
        },
      ],
    };

    const evRes = await fetch(collectorUrl + '/v1/ingest/server', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify(erasedBatch),
    });
    expect(evRes.status).toBe(200);

    const clickRes = await fetch(collectorUrl + '/v1/ingest/browser', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1',
        project_key: project.browser_keys[0]!.key,
        environment: 'test',
        service: 'web',
        release: '1',
        build_id: '1',
        events: [
          {
            id: randomUUID(),
            name: 'interaction_click',
            kind: 'event',
            occurred_at: nowIso,
            properties: { page_id: 'demo_home', x_ratio: 0.25, y_ratio: 0.5 },
            context: { user_id: 'u_retained' },
          },
        ],
      }),
    });
    expect(clickRes.status).toBe(200);

    const profRes = await fetch(collectorUrl + '/v1/profiles/server', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        environment: 'test',
        user_id: 'u_erased',
        set: { tier: 'vip' },
      }),
    });
    expect(profRes.status).toBe(200);

    const replayId = randomUUID();
    const replayRes = await fetch(collectorUrl + '/v1/ingest/replay', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        schema_version: '1',
        project_key: project.browser_keys[0]!.key,
        environment: 'test',
        service: 'web',
        chunk: {
          replay_id: replayId,
          session_id: randomUUID(),
          user_id: 'u_erased',
          seq: 0,
          frames: [
            { type: 'layout', t: 0, width: 800, height: 600, scroll_x: 0, scroll_y: 0, boxes: [] },
            { type: 'end', t: 100 },
          ],
        },
      }),
    });
    expect(replayRes.status).toBe(200);

    const startNs = BigInt(Date.now()) * 1_000_000n;
    const llmRes = await fetch(collectorUrl + '/v1/traces', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'x-oneaster-environment': 'test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'api' } },
                { key: 'deployment.environment.name', value: { stringValue: 'test' } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: randomBytes(16).toString('hex'),
                    spanId: randomBytes(8).toString('hex'),
                    name: 'llm.chat',
                    kind: 3,
                    startTimeUnixNano: startNs.toString(),
                    endTimeUnixNano: (startNs + 1_000_000_000n).toString(),
                    status: { code: 1 },
                    attributes: [
                      { key: 'llm.provider', value: { stringValue: 'openai' } },
                      { key: 'llm.response_model', value: { stringValue: 'gpt-4.1' } },
                      { key: 'llm.api_key_id', value: { stringValue: 'key_p5' } },
                      { key: 'llm.input_tokens', value: { intValue: '1000' } },
                      { key: 'llm.cached_input_tokens', value: { intValue: '200' } },
                      { key: 'llm.output_tokens', value: { intValue: '250' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(llmRes.status).toBe(200);

    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 3600_000).toISOString();
    const op = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };
    const access = {
      projectId: project.id,
      environment: 'test',
      allowedServices: ['api', 'web'],
      allowedKinds: ['event', 'error', 'span'] as ('event' | 'error' | 'span')[],
      actorKeyId: 'member:p5',
      requestId: 'p5-eq',
      queryDigest: 'p5-digest',
      auditRetentionDays: 30,
    };

    const expectedLlmCost = Number(
      computeLlmCostMicroUsd(
        {
          input_tokens: 1000n,
          cached_input_tokens: 200n,
          output_tokens: 250n,
          reasoning_tokens: 0n,
        },
        prices[0]!,
      ),
    );

    const pgDriver: AnalyticsEngineDriver = {
      name: 'postgresql',
      analytics: reader.analytics!,
      llmReport: (kind, input, a, o) => reader.console!.llmReport!(kind, input, a, o),
    };

    const makeReferenceDriver = (driftCount = 0): AnalyticsEngineDriver => ({
      name: 'independent-columnar-reference',
      analytics: {
        async top() {
          const rows = (
            await sql.query(
              `SELECT name AS key, service, count(*)::int AS cnt FROM telemetry.telemetry_events WHERE project_id=$1 AND kind='event' GROUP BY name, service ORDER BY cnt DESC, name ASC, service ASC`,
              [project.id],
            )
          ).rows as { key: string; service: string; cnt: number }[];
          return rows.map((r, idx) => ({
            key: r.key,
            service: r.service,
            count: r.cnt + (idx === 0 ? driftCount : 0),
          }));
        },
        async breakdown() {
          const rows = (
            await sql.query(
              `SELECT release AS value, count(*)::int AS cnt, count(DISTINCT COALESCE(ctx_user_id, ctx_device_id, ctx_session_id))::int AS u FROM telemetry.telemetry_events WHERE project_id=$1 AND kind='event' GROUP BY release ORDER BY cnt DESC, release ASC`,
              [project.id],
            )
          ).rows as { value: string; cnt: number; u: number }[];
          return {
            dimension: 'release' as const,
            range: { from, to },
            items: rows.map((r) => ({
              value: r.value,
              event_count: r.cnt,
              error_count: 0,
              unique_users: r.u,
            })),
          };
        },
        async heatmap(input) {
          const rows = (
            await sql.query(
              `SELECT
                 LEAST($2::int - 1, GREATEST(0, floor((properties->>'x_ratio')::double precision * $2::int)::int)) AS x,
                 LEAST($3::int - 1, GREATEST(0, floor((properties->>'y_ratio')::double precision * $3::int)::int)) AS y,
                 count(*)::int AS clicks
               FROM telemetry.telemetry_events
               WHERE project_id=$1 AND name='interaction_click' AND properties->>'page_id'=$4
               GROUP BY 1, 2 ORDER BY 1, 2`,
              [project.id, input.columns, input.rows, input.page_id],
            )
          ).rows as { x: number; y: number; clicks: number }[];
          return rows;
        },
      },
      async llmReport(kind) {
        if (kind === 'overview') {
          return {
            totals: {
              request_count: 1,
              error_count: 0,
              fallback_count: 0,
              success_rate: 1,
              input_tokens: 1000,
              cached_input_tokens: 200,
              output_tokens: 250,
              reasoning_tokens: 0,
              total_tokens: 1250,
              cost_micro_usd: expectedLlmCost,
              avg_tps: null,
            },
          };
        }
        return { items: [] };
      },
    });

    const suite: EquivalenceQueryCase[] = [
      {
        name: 'top_events',
        async run(driver, a, o) {
          const items = await driver.analytics.top({ from, to, kind: 'events', limit: 10 }, a, o);
          return items
            .map((i) => ({ key: i.key, service: i.service, count: i.count }))
            .sort((x, y) => y.count - x.count || x.key.localeCompare(y.key));
        },
      },
      {
        name: 'breakdown_release',
        async run(driver, a, o) {
          const res = await driver.analytics.breakdown(
            { from, to, kind: 'event', dimension: 'release', limit: 10 },
            a,
            o,
          );
          return res.items.map((i) => ({
            value: i.value,
            event_count: i.event_count,
            error_count: i.error_count,
            unique_users: i.unique_users,
          }));
        },
      },
      {
        name: 'heatmap_demo_home',
        async run(driver, a, o) {
          return driver.analytics.heatmap(
            { from, to, page_id: 'demo_home', service: 'web', columns: 12, rows: 8 },
            a,
            o,
          );
        },
      },
      {
        name: 'llm_overview_totals',
        async run(driver, a, o) {
          const res = (await driver.llmReport!(
            'overview',
            { from, to, step: '1h', limit: 10, offset: 0 },
            a,
            o,
          )) as { totals: Record<string, unknown> };
          return {
            request_count: res.totals.request_count,
            error_count: res.totals.error_count,
            fallback_count: res.totals.fallback_count,
            success_rate: res.totals.success_rate,
            input_tokens: res.totals.input_tokens,
            cached_input_tokens: res.totals.cached_input_tokens,
            output_tokens: res.totals.output_tokens,
            reasoning_tokens: res.totals.reasoning_tokens,
            total_tokens: res.totals.total_tokens,
            cost_micro_usd: res.totals.cost_micro_usd,
            avg_tps: res.totals.avg_tps,
          };
        },
      },
    ];

    const eqReport = await verifyDualEngineEquivalence(
      pgDriver,
      makeReferenceDriver(0),
      suite,
      access,
      op,
    );
    expect(eqReport.diffs).toEqual([]);
    expect(eqReport.equivalent).toBe(true);
    expect(eqReport.diff_count).toBe(0);

    const driftReport = await verifyDualEngineEquivalence(
      pgDriver,
      makeReferenceDriver(1),
      suite,
      access,
      op,
    );
    expect(driftReport.equivalent).toBe(false);
    expect(driftReport.diff_count).toBe(1);

    await reader.accounts!.manage(
      [{ projectId: project.id, environment: 'test' }],
      'member:p5',
      { action: 'forget', account_id: 'u_erased' },
      op,
    );
    await maintain(db.url);

    const replayAfterForget = await fetch(collectorUrl + '/v1/ingest/server', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        ...erasedBatch,
        events: [erasedBatch.events[0]!],
      }),
    });
    expect([200, 409, 410]).toContain(replayAfterForget.status);

    const remainingErasedEvents = Number(
      (
        await sql.query(
          `SELECT count(*)::int AS cnt FROM telemetry.telemetry_events WHERE project_id=$1 AND ctx_user_id='u_erased'`,
          [project.id],
        )
      ).rows[0]!.cnt,
    );
    const remainingErasedProfiles = Number(
      (
        await sql.query(
          `SELECT count(*)::int AS cnt FROM telemetry.profile_records WHERE project_id=$1 AND user_id='u_erased'`,
          [project.id],
        )
      ).rows[0]!.cnt,
    );
    const remainingErasedReplays = Number(
      (
        await sql.query(
          `SELECT count(*)::int AS cnt FROM telemetry.replay_recordings WHERE project_id=$1 AND user_id='u_erased'`,
          [project.id],
        )
      ).rows[0]!.cnt,
    );
    const remainingRetainedEvents = Number(
      (
        await sql.query(
          `SELECT count(*)::int AS cnt FROM telemetry.telemetry_events WHERE project_id=$1 AND ctx_user_id='u_retained'`,
          [project.id],
        )
      ).rows[0]!.cnt,
    );

    expect(remainingErasedEvents).toBe(0);
    expect(remainingErasedProfiles).toBe(0);
    expect(remainingErasedReplays).toBe(0);
    expect(remainingRetainedEvents).toBe(3);
  });
});
