import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { Client } from 'pg';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
it('attributes errors and spans to the correct event owner, preserves occurrence order within one batch and includes the final nanosecond', async () => {
  const db = await startPostgres();
  const sql = new Client({ connectionString: db.url });
  const fixture = createTestConfiguration(),
    project = fixture.configuration.projects[0]!;
  const read = project.service_accounts[1]!;
  read.permissions.push('read:traces');
  const tags = [
    { name: 'ordered', kind: 'sequence', steps: ['view', 'convert'] },
    { name: 'issues', kind: 'error', min: 1 },
    { name: 'timeout', kind: 'trace', min: 1, min_duration_ms: 200, status_code: 2 },
  ];
  const config = createConfigManager({
    ...fixture.configuration,
    projects: [{ ...project, audiences: { tags, segments: [] } }],
  });
  const base = { connectionString: db.url, profile: 'development' as const, nodeId: 'local' };
  const reader = createPostgresStore({ ...base, role: 'query', instanceId: 'signals-read' });
  const writer = createPostgresStore({ ...base, role: 'collector', instanceId: 'signals-write' });
  const api = createQueryApi({
    config,
    store: reader,
    cursorKeys: [{ id: 'c1', secret: fixture.cursorSecret }],
  });
  try {
    await sql.connect();
    await migrate(db.url);
    const url = await api.listen({ host: '127.0.0.1', port: 0 });
    const now = Date.now(),
      trace = '1'.repeat(32);
    const action = (name: string, delta: number, id: string) => ({
      digest: 'a'.repeat(64),
      payload: {
        id,
        kind: 'event' as const,
        name,
        occurred_at: new Date(now + delta).toISOString(),
        properties: {},
        context: { user_id: 'u1', trace_id: trace },
      },
    });
    const error = action('fault', -20, randomUUID());
    await writer.writer.appendBatch(
      {
        scope: {
          projectId: project.id,
          environment: 'test',
          service: 'api',
          source: 'server',
          release: 'v1',
          buildId: 'b1',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          action('view', -50, 'f0000000-0000-4000-8000-000000000000'),
          action('convert', -30, '10000000-0000-4000-8000-000000000000'),
          {
            ...error,
            fingerprint: 'v1:fault',
            payload: {
              ...error.payload,
              kind: 'error',
              error: { type: 'Failure', handled: false, mechanism: 'manual', frames: [] },
            },
          },
        ],
      },
      op(),
    );
    await sql.query(
      `INSERT INTO telemetry.trace_spans(project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,name,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes)
 VALUES($1,'test',$2,'1111111111111111','api',now(),now()+interval '1 day','v1','call',1,0,'',$3::numeric,$3::numeric+250000000,2,250000000,'{}',2)`,
      [project.id, trace, (BigInt(now) * 1000000n - 1n).toString()],
    );
    const post = async (path: string, params: Record<string, unknown>) => {
      const r = await fetch(url + '/v1/analytics/' + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ environment: 'test', ...params }),
      });
      const result = (await r.json()) as Record<string, any>;
      expect(r.status, JSON.stringify(result)).toBe(200);
      return result;
    };
    expect
      .soft((await post('audience', {})).items)
      .toMatchObject([{ user_id: 'u1', event_count: 2, tags: ['ordered', 'issues', 'timeout'] }]);
    expect
      .soft(
        (
          await post('audience', {
            time_field: 'occurred_at',
            from: new Date(now - 1000).toISOString(),
            to: new Date(now).toISOString(),
          })
        ).items,
      )
      .toMatchObject([{ user_id: 'u1', event_count: 2, tags: ['ordered', 'issues', 'timeout'] }]);
    expect
      .soft((await post('query', { tag: 'issues', metric: 'count' })).rows)
      .toMatchObject([{ event_count: 2 }]);
    await sql.query('DROP POLICY analysis_actor ON telemetry.analytics_members');
    expect.soft((await reader.readiness(op())).ready).toBe(false);
    await migrate(db.url);
    expect((await reader.readiness(op())).ready).toBe(true);
    expect(
      (
        await sql.query(
          "SELECT 1 FROM pg_policy WHERE polrelid='telemetry.analytics_members'::regclass AND polname='analysis_actor'",
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await api.close();
    await Promise.all([reader.close(op()), writer.close(op()), sql.end()]);
    await db.stop();
  }
});
