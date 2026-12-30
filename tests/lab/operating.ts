import assert from 'node:assert/strict';
import { Client } from 'pg';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import {
  createPostgresStore,
  migrate,
  maintain,
} from '../../packages/storage-postgres/src/index.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.service_accounts[1]!.permissions.push('read:journeys', 'admin:control');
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
    async function post(path: string, body: object) {
      const response = await fetch(origin + '/v1/' + path, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as Record<string, any>;
      assert.ok(response.ok, data.error?.code);
      return data;
    }
    const read = async (days: number, detail: boolean) => {
      const start = performance.now();
      const data = await post('analytics/' + (detail ? 'journey' : 'pages'), {
        environment: 'test',
        from: new Date(end - days * 86400000).toISOString(),
        to: new Date(end).toISOString(),
        ...(detail ? { user_id: 'visitor-0', limit: 100 } : {}),
      });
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
    const path = 'admin/projects/' + project.id + '/definitions';
    const draft = await post(path, {
      environment: 'test',
      expected_revision: 1,
      grace_seconds: 60,
      actions: { registration: 'registration' },
      goals: [
        {
          key: 'orders',
          label: '订单',
          owner: 'lab',
          service: 'api',
          entry: 'checkout',
          success: 'paid',
          refund: 'returned',
          join_property: 'order_id',
          refund_key: 'refund_id',
          amount_property: 'minor',
          currency_property: 'currency',
          window_seconds: 120,
          registration: 'registration',
          ltv_days: 7,
        },
      ],
    });
    await post(path + '/' + draft.version + '/publish', { expected_revision: draft.revision });
    const day = (offset: number) => new Date(end - offset * 86400000).toISOString();
    const task = await post('analytics/query?async=true', {
      environment: 'test',
      service: 'web',
      kind: 'event',
      event_names: ['$pageview', 'page_view'],
      metric: 'count',
      time_field: 'occurred_at',
      from: day(1),
      to: day(0),
    });
    assert.equal(await runAnalysisJob(reader, config, operation().signal), true);
    const source = { environment: 'test', id: task.id, version: 1 };
    const migration = await post('analytics/migration', { ...source, action: 'preview' });
    assert.equal(migration.before, 288);
    assert.equal(migration.after, 288);
    assert.equal(migration.ready, true);
    const applied = await post('analytics/migration', {
      ...source,
      action: 'apply',
      digest: migration.digest,
    });
    assert.equal(applied.version, 2);
    async function archives() {
      const { rows } = await sql.query(
        `SELECT count(*)::int AS snapshots,count(rollback_task)::int AS reversible FROM telemetry.analytics_history WHERE job_id=$1`,
        [task.id],
      );
      return rows[0];
    }
    assert.deepEqual(await archives(), { snapshots: 1, reversible: 1 });
    await sql.query(
      "UPDATE telemetry.analytics_jobs SET expires_at=now()-interval '1 day' WHERE id=$1",
      [task.id],
    );
    await maintain(db.url);
    const expired = await archives();
    assert.deepEqual(expired, { snapshots: 0, reversible: 0 });
    console.log(JSON.stringify({ migrated_views: migration.after, expired }));
    const inserted = await sql.query(
      `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
    SELECT $1,'test','api','server',now(),gen_random_uuid()::text,'event',$2::timestamptz+elapsed,'local','api',name,
       CASE WHEN name='registration' THEN '{}'::jsonb ELSE jsonb_strip_nulls(jsonb_build_object('minor',minor,'order_id','order-'||n,'currency','CNY','refund_id',CASE WHEN name='returned' THEN 'refund-'||n END)) END,
       jsonb_build_object('user_id','buyer-'||n),'1',now()+interval '1 day'
    FROM (VALUES ('registration',interval '0 day',10000,0),('paid',interval '1 day',5000,1000),('returned',interval '2 days',1000,200),('returned',interval '2 days 1 minute',1000,200)) batch(name,elapsed,accounts,minor)
    CROSS JOIN LATERAL generate_series(1,accounts) n`,
      [project.id, day(10)],
    );
    assert.equal(inserted.rowCount, 17000);
    const report = (offset: number) =>
      post('analytics/indicators', {
        service: 'api',
        environment: 'test',
        from: day(offset),
        to: day(offset - 1),
      });
    const samples = [];
    for (let i = 0; i < 21; i++) {
      const start = performance.now();
      const cohort = (await report(10)).growth.lifetime[0];
      samples.push(performance.now() - start);
      assert.equal(cohort.cohort, 10000);
      assert.equal(cohort.status, 'observed');
      assert.equal(cohort.duplicates, 1000);
      const [balance] = cohort.by_currency;
      assert.equal(balance.orders, 5000);
      assert.equal(balance.paying_accounts, 5000);
      assert.equal(balance.gross_minor, '5000000');
      assert.equal(balance.refund_minor, '200000');
      assert.equal(balance.net_minor, '4800000');
      assert.equal(balance.ltv_minor, '480.00');
    }
    const returns = (await report(8)).growth.revenue[0];
    assert.equal(returns.unmatched_refunds, 1000);
    assert.equal(returns.by_currency[0].net_minor, '-200000');
    console.log(
      JSON.stringify({ registration_days: 7, records: inserted.rowCount, ...timings(samples) }),
    );
  } finally {
    await Promise.allSettled([api.close(), reader.close(operation()), sql.end()]);
  }
} finally {
  await db.stop();
}
