import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import type { TelemetryEvent } from '../../packages/protocol/src/types.js';
import { createTracer } from '../../packages/sdk/src/tracing/server.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createCheckoutFixture } from '../../tests/support/go-checkout.js';
import { startPostgres } from '../../tests/support/postgres.js';
import { verifyDatabaseTruth } from '../verify-truth.js';

describe('verifyDatabaseTruth deterministic invariants', () => {
  it('passes with zero mismatches on healthy ingested data and detects every injected corruption', async () => {
    await using cleanup = new AsyncDisposableStack();
    const db = await startPostgres();
    cleanup.defer(db.stop);
    await migrate(db.url);
    const sql = new Client({ connectionString: db.url });
    await sql.connect();
    cleanup.defer(() => sql.end());

    const origin = 'http://127.0.0.1:4317';
    const fixture = createCheckoutFixture(origin);
    const project = fixture.configuration.projects[0]!;
    project.browser_keys[0]!.allow_replay = true;
    const config = createConfigManager(fixture.configuration);
    const writer = createPostgresStore({
      connectionString: db.url,
      role: 'collector',
      profile: 'development',
      instanceId: 'truth-test',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const collector = createCollector({ store: writer, config });
    cleanup.defer(() => collector.close());
    const endpoint = await collector.listen({ host: '127.0.0.1', port: 0 });

    const now = new Date().toISOString();
    const batches: TelemetryEvent[][] = [
      [
        {
          id: randomUUID(),
          name: 'smoke_event',
          kind: 'event',
          occurred_at: now,
          properties: { action: 'visit' },
        },
        {
          id: randomUUID(),
          name: 'runtime.error',
          kind: 'error',
          occurred_at: now,
          properties: { step: 'checkout' },
          error: { type: 'Error', handled: true, mechanism: 'manual', frames: [] },
        },
      ],
      [
        {
          id: randomUUID(),
          name: 'checkout.stage',
          kind: 'log',
          level: 'INFO',
          occurred_at: now,
          properties: { step: 'confirm' },
        },
      ],
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const batch of batches) {
        const res = await fetch(endpoint + '/v1/ingest/server', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + fixture.writeToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            schema_version: '1',
            environment: 'test',
            service: 'api',
            release: '1',
            build_id: 'main',
            events: batch,
          }),
        });
        expect(res.status).toBe(200);
      }
    }

    const tracer = createTracer({
      endpoints: [endpoint],
      environment: 'test',
      service: 'api',
      writeToken: fixture.writeToken,
      sampleRate: 1,
    });
    const span = tracer.startSpan({ name: 'checkout.truth', kind: 2 });
    span.end();
    await tracer.flush();
    await tracer.close({ timeoutMs: 5000 });

    const replayId = randomUUID();
    const sessionId = randomUUID();
    const replayRes = await fetch(endpoint + '/v1/ingest/replay', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        schema_version: '1',
        project_key: project.browser_keys[0]!.key,
        environment: 'test',
        service: 'web',
        chunk: {
          replay_id: replayId,
          session_id: sessionId,
          seq: 0,
          frames: [
            { type: 'layout', t: 0, width: 800, height: 600, scroll_x: 0, scroll_y: 0, boxes: [] },
            { type: 'end', t: 120 },
          ],
        },
      }),
    });
    expect(replayRes.status).toBe(200);

    const healthy = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(healthy.consistent).toBe(true);
    expect(healthy.total_mismatches).toBe(0);
    expect(healthy.totals).toEqual({
      events: 1,
      errors: 1,
      logs: 1,
      spans: 1,
      replays: 1,
      issues: 1,
    });

    await sql.query(
      `UPDATE telemetry.event_rollups_hourly SET event_count = event_count + 1 WHERE project_id = $1 AND kind = 'event'`,
      [project.id],
    );
    const badRollup = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(badRollup.consistent).toBe(false);
    expect(badRollup.checks.event_rollup_mismatches).toBe(1);
    await sql.query(
      `UPDATE telemetry.event_rollups_hourly SET event_count = event_count - 1 WHERE project_id = $1 AND kind = 'event'`,
      [project.id],
    );

    await sql.query(
      `UPDATE telemetry.trace_rollups_hourly SET span_count = span_count + 1 WHERE project_id = $1`,
      [project.id],
    );
    const badTrace = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(badTrace.consistent).toBe(false);
    expect(badTrace.checks.trace_rollup_mismatches).toBe(1);
    await sql.query(
      `UPDATE telemetry.trace_rollups_hourly SET span_count = span_count - 1 WHERE project_id = $1`,
      [project.id],
    );

    await sql.query(
      `UPDATE telemetry.issue_shards SET event_count = event_count + 1 WHERE project_id = $1`,
      [project.id],
    );
    const badIssue = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(badIssue.consistent).toBe(false);
    expect(badIssue.checks.issue_shard_mismatches).toBe(1);
    await sql.query(
      `UPDATE telemetry.issue_shards SET event_count = event_count - 1 WHERE project_id = $1`,
      [project.id],
    );

    await sql.query(
      `UPDATE telemetry.replay_recordings SET frame_count = frame_count + 1 WHERE project_id = $1 AND replay_id = $2`,
      [project.id, replayId],
    );
    const badReplay = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(badReplay.consistent).toBe(false);
    expect(badReplay.checks.replay_integrity_mismatches).toBe(1);
    await sql.query(
      `UPDATE telemetry.replay_recordings SET frame_count = frame_count - 1 WHERE project_id = $1 AND replay_id = $2`,
      [project.id, replayId],
    );

    await sql.query(
      `DELETE FROM telemetry.ingest_receipts WHERE project_id = $1 AND event_id = $2`,
      [project.id, batches[0]![0]!.id],
    );
    const badReceipt = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(badReceipt.consistent).toBe(false);
    expect(badReceipt.checks.receipt_mismatches).toBe(1);
  });
});
