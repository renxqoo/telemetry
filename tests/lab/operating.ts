import assert from 'node:assert/strict';
import { Client } from 'pg';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.service_accounts[1]!.permissions.push('read:journeys');
const end = Date.now();
const config = createConfigManager(fixture.configuration);
const db = await startPostgres();
try {
  const sql = new Client({ connectionString: db.url });
  const reader = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'query',
    instanceId: 'op-perf',
    nodeId: 'local',
  });
  const api = createQueryApi({
    config,
    store: reader,
    cursorKeys: [{ id: 'local', secret: fixture.cursorSecret }],
  });
  const operation = () => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 10000,
  });

  function timings(values: number[]) {
    const samples = values.slice(1).sort((a, b) => a - b);
    const p = (q: number) => Math.round(samples[Math.ceil(samples.length * q) - 1]!);
    return {
      first_ms: Math.round(values[0]!),
      warm_samples: samples.length,
      p50_ms: p(0.5),
      p95_ms: p(0.95),
      p99_ms: p(0.99),
    };
  }
  try {
    await migrate(db.url);
    await sql.connect();
    await reader.control!.seedIfEmpty(fixture.configuration, 'lab', operation());
    const origin = await api.listen({ host: '127.0.0.1', port: 0 });
    await sql.query(
      `WITH views AS MATERIALIZED (
 SELECT $2::timestamptz - n*interval '5 min' AS entered,
 jsonb_build_object('page_key','item','content_id',n::text,'tab_id',gen_random_uuid()::text,'page_view_id',gen_random_uuid()::text,'session_id',gen_random_uuid()::text,'user_id','visitor-'||(n%120)::text) AS context
 FROM generate_series(1,8640) n)
 INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
 SELECT $1,'test','web','browser',now(),gen_random_uuid()::text,'event',entered+elapsed,'local','web',name,props::jsonb,context,'1',now()+interval '1 day'
 FROM views CROSS JOIN (VALUES ('page_view',interval '0 seconds','{}'),('page_leave',interval '20 seconds','{"duration_ms":20000}')) AS samples(name,elapsed,props)`,
      [project.id, new Date(end).toISOString()],
    );
    const read = async (days: number, detail: boolean) => {
      const start = performance.now();
      const response = await fetch(origin + '/v1/analytics/' + (detail ? 'journey' : 'pages'), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          environment: 'test',
          from: new Date(end - days * 86400000).toISOString(),
          to: new Date(end).toISOString(),
          ...(detail ? { user_id: 'visitor-0', limit: 100 } : {}),
        }),
      });
      const data = (await response.json()) as Record<string, any>;
      assert.equal(response.status, 200, data.error?.code);
      const duration = performance.now() - start;
      if (detail) {
        assert.equal(data.total, 72);
        assert.equal(data.rows.length, 72);
        assert.ok(data.rows.every((v: Record<string, unknown>) => v.duration_ms === 20000));
      } else {
        assert.equal(data.totals.values.views, days * 288);
        assert.equal(data.totals.values.visitors, 120);
        assert.equal(data.totals.values.visible_sum_ms, days * 5760000);
        assert.equal(data.totals.quality.coverage, 1);
      }
      return duration;
    };
    for (const [days, detail] of [
      [1, false],
      [7, false],
      [30, false],
      [30, true],
    ] as const) {
      const times = [];
      for (let i = 0; i < 21; i++) times.push(await read(days, detail));
      console.log(JSON.stringify({ days, detail, ...timings(times) }));
    }
    const concurrent = await Promise.all([read(30, false), read(30, true)]);
    console.log(JSON.stringify({ concurrency: 2, requests_ms: concurrent.map(Math.round) }));
  } finally {
    await Promise.allSettled([api.close(), reader.close(operation()), sql.end()]);
  }
} finally {
  await db.stop();
}
