import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { it, expect } from 'vitest';
import { createCollector, createConfigManager } from '../../packages/application/src/index.js';
import type { IngestResponse, TelemetryEvent } from '../../packages/protocol/src/types.js';
import { createTracer } from '../../packages/sdk/src/tracing/server.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createCheckoutFixture } from '../../tests/support/go-checkout.js';
import { startPostgres } from '../../tests/support/postgres.js';

const run = promisify(execFile);
it('matches three independent projects, five signals and repeated IDs against real receipts and PostgreSQL', async () => {
  await using cleanup = new AsyncDisposableStack();
  const db = await startPostgres();
  cleanup.defer(db.stop);
  await migrate(db.url);
  const sql = new Client({ connectionString: db.url });
  await sql.connect();
  cleanup.defer(() => sql.end());
  const origin = 'http://127.0.0.1:4317';
  const fixtures = Array.from({ length: 3 }, (_, index) => {
    const fixture = createCheckoutFixture(origin);
    const project = fixture.configuration.projects[0]!;
    const key = project.browser_keys[0]!;
    key.allow_replay = true;
    key.key += '_' + index;
    for (const account of project.service_accounts) account.key_id += '_' + index;
    const writeToken = project.service_accounts[0]!.key_id + '.' + fixture.writeToken.split('.')[1];
    return { fixture, project, writeToken, key: key.key };
  });
  const config = createConfigManager({
    ...fixtures[0]!.fixture.configuration,
    projects: fixtures.map((x) => x.project),
  });
  const writer = createPostgresStore({
    connectionString: db.url,
    role: 'collector',
    profile: 'development',
    instanceId: 'reconcile',
    nodeId: 'local',
  });
  cleanup.defer(() =>
    writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
  );
  const collector = createCollector({ store: writer, config });
  cleanup.defer(() => collector.close());
  const endpoint = await collector.listen({ host: '127.0.0.1', port: 0 });
  const expected: object[] = [];
  const acknowledged: object[] = [];
  const occurred_at = new Date().toISOString();
  const replay_id = randomUUID();
  const batches: TelemetryEvent[][] = [
    [
      {
        id: randomUUID(),
        name: 'smoke_event',
        kind: 'event',
        occurred_at,
        properties: { action: 'visit' },
      },
      {
        id: randomUUID(),
        name: 'runtime.error',
        kind: 'error',
        occurred_at,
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
        occurred_at,
        properties: { step: 'confirm' },
      },
    ],
  ];
  for (const { project, writeToken, key } of fixtures) {
    const scope = { project_id: project.id, environment: 'test', service: 'api', source: 'server' };
    for (const events of batches) {
      for (const event of events) expected.push({ ...scope, id: event.id, kind: event.kind });
      const response = await fetch(endpoint + '/v1/ingest/server', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + writeToken, 'content-type': 'application/json' },
        body: JSON.stringify({
          schema_version: '1',
          environment: 'test',
          service: 'api',
          release: '1',
          build_id: 'main',
          events,
        }),
      });
      const result = (await response.json()) as IngestResponse;
      expect(response.status, JSON.stringify(result)).toBe(200);
      for (const receipt of result.acknowledged) {
        acknowledged.push({
          project_id: result.project_id,
          environment: result.environment,
          service: result.service,
          source: result.source,
          ...receipt,
          kind: events.find((e) => e.id === receipt.id)!.kind,
        });
      }
    }
    const tracer = createTracer({
      endpoints: [endpoint],
      environment: 'test',
      service: 'api',
      writeToken,
      sampleRate: 1,
    });
    const span = tracer.startSpan({ name: 'ts.gateway.call', kind: 3 });
    const spanKey = {
      ...scope,
      kind: 'span',
      trace_id: span.context.traceId,
      span_id: span.context.spanId,
    };
    expected.push(spanKey);
    span.end();
    const confirmation = await tracer.close({ timeoutMs: 5000 });
    expect(confirmation.confirmedSpans).toBe(1);
    acknowledged.push({ ...spanKey, status: 'accepted' });
    const session_id = randomUUID();
    for (const seq of [0, 1]) {
      const browser = { ...scope, service: 'web', source: 'browser', kind: 'replay' };
      expected.push({ ...browser, replay_id, seq });
      const frames =
        seq === 0
          ? [{ type: 'layout', t: 0, width: 800, height: 600, scroll_x: 0, scroll_y: 0, boxes: [] }]
          : [{ type: 'end', t: 100 }];
      const response = await fetch(endpoint + '/v1/ingest/replay', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          schema_version: '1',
          project_key: key,
          environment: 'test',
          service: 'web',
          chunk: { replay_id, session_id, seq, frames },
        }),
      });
      expect(response.status).toBe(200);
      acknowledged.push({ ...browser, ...(await response.json()) });
    }
  }
  const stored = [
    ...(
      await sql.query(
        'SELECT project_id,environment,service,source,kind,event_id AS id FROM telemetry.telemetry_events',
      )
    ).rows,
    ...(
      await sql.query(
        'SELECT project_id,environment,service,kind,trace_id,span_id FROM telemetry.trace_spans',
      )
    ).rows,
    ...(
      await sql.query(
        "SELECT project_id,environment,service,'browser' AS source,'replay' AS kind,replay_id,seq FROM telemetry.replay_chunks",
      )
    ).rows,
  ];
  async function save(name: string, rows: object[]) {
    const path = join(db.directory, name + '.ndjson');
    await writeFile(path, rows.map((row) => JSON.stringify(row) + '\n').join(''));
    await writeFile(
      path + '.manifest.json',
      JSON.stringify({ schema_version: '1', format: 'ndjson', count: rows.length, complete: true }),
    );
    return path;
  }
  const args = [
    '--no-env-file',
    'scripts/reconcile.ts',
    '--expected',
    await save('expected', expected),
    '--ack',
    await save('ack', acknowledged),
    '--actual',
    await save('actual', stored),
  ];
  const result = await run(process.execPath, args);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    consistent: true,
    project_count: 3,
    totals: { expected: 18, acknowledged: 18, stored: 18 },
  });
  expect(report.scopes).toHaveLength(15);
  for (const { project } of fixtures) expect(result.stdout).not.toContain(project.id);
  await save('actual', stored.slice(1));
  const failed = await run(process.execPath, args).then(
    () => undefined,
    (error: { code: number; stdout: string }) => error,
  );
  expect(failed?.code).toBe(1);
  expect(JSON.parse(failed!.stdout)).toMatchObject({
    consistent: false,
    totals: { missing: 1, ack_without_storage: 1 },
  });
});
