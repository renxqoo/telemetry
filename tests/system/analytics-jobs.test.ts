import { arb, samples } from '../support/property.js';
import { randomUUID } from 'node:crypto';
import { runCli } from '../../packages/cli/src/index.js';
import { it, expect } from 'vitest';
import { Client } from 'pg';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import { sha256Hex } from '../../packages/application/src/security.js';
import {
  createPostgresStore,
  migrate,
  maintain,
} from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';

const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
it('never publishes an audience version for a time zone rejected by the synchronous query', async () => {
  const db = await startPostgres();
  const fixture = createTestConfiguration();
  const project = fixture.configuration.projects[0]!;
  project.audiences = {
    tags: [{ kind: 'list', environment: 'test', user_ids: ['member'], name: 'listed' }],
    segments: [],
  };
  const config = createConfigManager(fixture.configuration);
  const reader = createPostgresStore({
    connectionString: db.url,
    role: 'query',
    instanceId: 'job-time',
    profile: 'development',
    nodeId: 'local',
  });
  const api = createQueryApi({
    config,
    store: reader,
    cursorKeys: [{ id: 'clock', secret: fixture.cursorSecret }],
  });
  try {
    await migrate(db.url);
    const url = await api.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      authorization: 'Bearer ' + fixture.readToken,
      'content-type': 'application/json',
    };
    for (const time_zone of [
      'PST',
      '+08:00',
      'Mars/Olympus',
      'UTC',
      'Asia/Singapore',
      ...samples(927, 6, (rng) => 'Mars/' + arb.string('abcXYZ', 1, 20)(rng)),
    ]) {
      const valid = time_zone === 'UTC' || time_zone === 'Asia/Singapore';
      const body = JSON.stringify({ environment: 'test', time_zone, tag: 'listed' });
      const send = (suffix: string) =>
        fetch(url + '/v1/analytics/audience' + suffix, { method: 'POST', body, headers });
      const sync = await send('');
      expect(sync.status).toBe(valid ? 200 : 400);
      expect(await sync.json()).toMatchObject(
        valid ? { items: [{ user_id: 'member' }] } : { error: { code: 'invalid_request' } },
      );
      const job = await send('?async=true&interval_seconds=3600');
      expect(job.status).toBe(202);
      const { id } = await job.json();
      expect(await runAnalysisJob(reader, config, op().signal)).toBe(true);
      const result = await fetch(url + '/v1/analytics/jobs/' + id + '?environment=test', {
        headers,
      });
      expect
        .soft(await result.json(), time_zone)
        .toMatchObject(
          valid
            ? { state: 'scheduled', version: 1, items: [{ user_id: 'member' }] }
            : { state: 'failed', version: 0, attempts: 1, error: 'invalid_request', result: null },
        );
    }
  } finally {
    await api.close();
    await reader.close(op());
    await db.stop();
  }
});

it('publishes frozen members, changes and totals with isolated claims, cancellation and expiry', async () => {
  const db = await startPostgres();
  const sql = new Client({ connectionString: db.url });
  const fixture = createTestConfiguration(),
    project = fixture.configuration.projects[0]!;
  project.service_accounts[1]!.permissions.push('manage:alerts', 'admin:control');
  const other = randomUUID();
  project.service_accounts.push({
    ...project.service_accounts[1]!,
    key_id: 'other',
    secret_sha256: sha256Hex(other),
  });
  const config = createConfigManager({
    ...fixture.configuration,
    projects: [
      {
        ...project,
        event_governance: { quality: { unknown_events: 1 } },
        audiences: {
          tags: [
            { kind: 'profile', property: 'trial', value: true, name: 'trial' },
            { kind: 'list', environment: 'test', user_ids: ['alice'], name: 'mobile' },
          ],
          segments: [],
        },
      },
    ],
  });
  const base = { connectionString: db.url, profile: 'development' as const, nodeId: 'local' };
  const reader = createPostgresStore({ ...base, role: 'query', instanceId: 'jobs-reader' });
  const writer = createPostgresStore({ ...base, role: 'collector', instanceId: 'jobs-writer' });
  const api = createQueryApi({
    config,
    store: reader,
    allowPrivateWebhooks: true,
    cursorKeys: [{ id: 'c1', secret: fixture.cursorSecret }],
  });
  const change = (userId: string, trial: boolean) =>
    writer.profiles!.mutate(
      { projectId: fixture.projectId, environment: 'test', userId, set: { trial } },
      op(),
    );
  const drain = () => runAnalysisJob(reader, config, op().signal);
  try {
    await sql.connect();
    await migrate(db.url);
    await migrate(db.url);
    const url = await api.listen({ host: '127.0.0.1', port: 0 });
    const request = async (
      path: string,
      body?: Record<string, unknown>,
      status = 200,
      token = fixture.readToken,
    ) => {
      const response = await fetch(url + '/v1/analytics/' + path, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify({ environment: 'test', ...body }) : undefined,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      });
      const data = (await response.json()) as Record<string, any>;
      expect(response.status, JSON.stringify(data)).toBe(status);
      return data;
    };
    for (const kind of ['audience_change', 'data_quality']) {
      const rule = await fetch(url + '/v1/alerts/rules', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          environment: 'test',
          name: 'alerts',
          kind,
          cooldown_seconds: 0,
          channels: [{ type: 'webhook', url: 'http://127.0.0.1:8765/notify' }],
        }),
      });
      expect(rule.status, await rule.text()).toBe(201);
    }
    const alerts = async (job: string) =>
      (
        await sql.query(
          "SELECT payload FROM telemetry.alert_outbox WHERE payload->>'job_id'=$1 ORDER BY (payload->>'version')::integer",
          [job],
        )
      ).rows.map((r) => r.payload);
    const beforeProfiles = new Date(Date.now() - 1000).toISOString();
    await change('alice', true);
    expect
      .soft(
        (
          await request('audience', {
            tag: 'trial',
            to: beforeProfiles,
            from: new Date(Date.now() - 60000).toISOString(),
          })
        ).items,
      )
      .toMatchObject([{ user_id: 'alice', event_count: 0 }]);
    await change('bob', false);
    const { id } = await request(
      'audience?async=true&save_as=trials&interval_seconds=120',
      { tag: 'trial' },
      202,
    );
    const cli = async (args: string[], group = 'analytics') => {
      let output = '',
        error = '';
      const result = await runCli([group, ...args, '--environment', 'test'], {
        env: { TELEMETRY_ENDPOINTS: url, TELEMETRY_TOKEN: fixture.readToken },
        stdout: (s) => {
          output += s;
        },
        stderr: (s) => {
          error += s;
        },
      });
      expect(result, error).toBe(0);
      return JSON.parse(output);
    };
    const key = 'jobs/' + id;
    const details = key + '?environment=test';
    expect(await request(details)).toMatchObject({ state: 'queued' });
    await request(details, undefined, 404, 'other.' + other);
    expect((await Promise.all([drain(), drain()])).sort((a, b) => Number(a) - Number(b))).toEqual([
      false,
      true,
    ]);
    expect(await request(details)).toMatchObject({
      state: 'scheduled',
      version: 1,
      result: { total: 1, joined: 1, departed: 0 },
      items: [{ user_id: 'alice' }],
    });
    await change('alice', false);
    await change('bob', true);
    await request(key + '/refresh?environment=test', {});
    expect(await drain()).toBe(true);
    expect(await request(details + '&changes=true')).toMatchObject({
      version: 2,
      result: { total: 1, joined: 1, departed: 1 },
      items: [
        { user_id: 'alice', change: 'departed' },
        { user_id: 'bob', change: 'joined' },
      ],
    });
    expect
      .soft(await request(details + '&version=1'))
      .toMatchObject({ version: 1, items: [{ user_id: 'alice' }] });
    expect.soft(await alerts(id)).toMatchObject([
      { kind: 'audience_change', version: 1, joined: 1, departed: 0 },
      { kind: 'audience_change', version: 2, joined: 1, departed: 1 },
    ]);
    expect(await cli(['job', '--id', id, '--version', '1'])).toMatchObject({
      version: 1,
      items: [{ user_id: 'alice' }],
    });
    expect(await cli(['job', '--id', id, '--action', 'cancel'])).toMatchObject({
      id,
      action: 'cancel',
    });
    expect(await drain()).toBe(false);
    expect(await request(details)).toMatchObject({ state: 'cancelled' });
    await request('audience?async=true&interval_seconds=0', { tag: 'trial' }, 400);
    const once = await cli(['query', '--async', 'true', '--kind', 'event', '--metric', 'count']);
    await drain();
    expect(await request('jobs/' + once.id + '?environment=test')).toMatchObject({
      state: 'completed',
      result: { rows: [{ event_count: 0 }] },
    });
    const clock = Date.now();
    await writer.writer.appendBatch(
      {
        scope: {
          projectId: fixture.projectId,
          environment: 'test',
          service: 'api',
          source: 'server',
          release: 'v1',
          buildId: 'test',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          ['alice', 'opened'],
          ['bob', 'opened'],
          ['bob', 'success'],
        ].map(([user_id, name], i) => ({
          digest: 'b'.repeat(64),
          payload: {
            name: name!,
            id: randomUUID(),
            kind: 'event',
            context: { user_id },
            properties: {},
            occurred_at: new Date(clock - 100 + i).toISOString(),
          },
        })),
      },
      op(),
    );
    const frozen = { snapshot_id: id, snapshot_version: 1 };
    expect(
      (await cli(['query', '--snapshot_id', id, '--snapshot_version', '1'])).rows,
    ).toMatchObject([{ value: 1 }]);
    expect((await request('audience', frozen)).items).toMatchObject([{ user_id: 'alice' }]);
    expect((await request('query', frozen)).rows).toMatchObject([{ value: 1 }]);
    expect((await request('query', { snapshot_id: id })).rows).toMatchObject([{ value: 2 }]);
    expect((await request('query', frozen, 200, 'other.' + other)).rows).toMatchObject([
      { value: 0 },
    ]);
    const funnel = await request(
      'funnel?async=true&save_as=dropped',
      {
        steps: [{ name: 'opened' }, { name: 'success' }],
        drilldown: { step: 1, status: 'dropped' },
      },
      202,
    );
    expect(await drain()).toBe(true);
    expect(await request('jobs/' + funnel.id + '?environment=test')).toMatchObject({
      state: 'completed',
      items: [{ user_id: 'alice' }],
    });
    const sequence = await request(
      'model?async=true&save_as=buyers',
      { model: 'sequence', steps: ['opened', 'success'], window_seconds: 10, drilldown: {} },
      202,
    );
    await drain();
    expect(await request('jobs/' + sequence.id + '?environment=test')).toMatchObject({
      state: 'completed',
      items: [{ user_id: 'bob' }],
    });
    const quality = await request(
      'governance?async=true&interval_seconds=3600',
      { from: new Date(clock - 60000).toISOString(), to: new Date(clock).toISOString() },
      202,
    );
    await drain();
    expect(await request('jobs/' + quality.id + '?environment=test')).toMatchObject({
      state: 'scheduled',
      result: { alerts: expect.any(Array) },
    });
    expect
      .soft(await alerts(quality.id))
      .toMatchObject([{ kind: 'data_quality', version: 1, alerts: 1 }]);
    await request('jobs/' + quality.id + '/cancel?environment=test', {});
    await sql.query(
      "UPDATE telemetry.analytics_jobs SET expires_at=now()-interval '1 day' WHERE id=$1",
      [id],
    );
    await maintain(db.url);
    const lost = await request('query?async=true', { kind: 'event', metric: 'count' }, 202);
    const abandoned = await reader.jobs!.claim(op());
    expect(abandoned?.id).toBe(lost.id);
    const expire = async () =>
      sql.query(
        "UPDATE telemetry.analytics_jobs SET next_run=now()-interval '1 minute' WHERE id=$1",
        [lost.id],
      );
    await expire();
    await reader.jobs!.finish(abandoned!, { result: { rows: [] } }, op());
    expect
      .soft(await request('jobs/' + lost.id + '?environment=test'))
      .toMatchObject({ state: 'running', version: 0 });
    for (let n = 0; n < 3; n++) {
      await reader.jobs!.claim(op());
      await expire();
    }
    expect
      .soft(await request('jobs/' + lost.id + '?environment=test'))
      .toMatchObject({ state: 'failed' });
    await sql.query("UPDATE telemetry.analytics_jobs SET state='failed' WHERE id=$1", [lost.id]);
    for (let i = 0; i < 31; i++)
      await request('query?async=true', { kind: 'event', metric: 'count' }, 202);
    const race = await Promise.all(
      [1, 2].map(() =>
        fetch(url + '/v1/analytics/query?async=true', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + fixture.readToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ environment: 'test', metric: 'count' }),
        }),
      ),
    );
    expect.soft(race.map((r) => r.status).sort((a, b) => a - b)).toEqual([202, 503]);
    await request('jobs/' + lost.id + '/retry?environment=test', {}, 503);
    await request(details, undefined, 404);
    expect(
      (await sql.query('SELECT * FROM telemetry.analytics_members WHERE job_id=$1', [id])).rowCount,
    ).toBe(0);
    const manage = async (change: Record<string, unknown>) =>
      cli(
        ['manage', '--projects', fixture.projectId, '--spec', JSON.stringify(change)],
        'accounts',
      );
    await manage({ action: 'merge', source: 'alice', target: 'bob' });
    expect(
      await cli(
        [
          'query',
          '--spec',
          JSON.stringify({ action: 'resolve', namespace: 'user', external_id: 'alice' }),
        ],
        'accounts',
      ),
    ).toMatchObject({ account_id: 'bob' });
    expect
      .soft((await request('audience', { tag: 'trial' })).items)
      .toMatchObject([{ user_id: 'bob', event_count: 3 }]);
    expect
      .soft((await request('query', { tag: 'trial', metric: 'unique_users' })).rows)
      .toMatchObject([{ value: 1 }]);
    for (const filter of [{ tag: 'mobile' }, { user_id: 'alice' }, { snapshot_id: funnel.id }]) {
      expect
        .soft((await request('audience', filter)).items)
        .toMatchObject([{ user_id: 'bob', event_count: 3 }]);
    }
    expect
      .soft((await request('query', { snapshot_id: funnel.id })).rows)
      .toMatchObject([{ value: 3 }]);
    expect
      .soft((await request('jobs/' + funnel.id + '?environment=test')).items)
      .toEqual([{ user_id: 'alice' }]);
    await manage({ action: 'forget', account_id: 'bob' });
    await maintain(db.url);
    await request('jobs/' + sequence.id + '?environment=test', undefined, 404);
    await request('jobs/' + once.id + '?environment=test');
    expect(
      (await sql.query('SELECT count(*)::int AS n FROM telemetry.analytics_members')).rows[0].n,
    ).toBe(0);
  } finally {
    await api.close();
    await Promise.all([reader.close(op()), writer.close(op()), sql.end()]);
    await db.stop();
  }
});

it('queries a 10000-member snapshot without timing out when event and profile statistics are cold', async () => {
  const db = await startPostgres();
  const sql = new Client({ connectionString: db.url });
  const fixture = createTestConfiguration(),
    project = fixture.configuration.projects[0]!;
  project.audiences = {
    tags: [
      { name: 'verified', kind: 'profile', property: 'visits', value: 2 },
      { name: 'twice', kind: 'event', event_name: 'opened', min: 2 },
    ],
    segments: [{ name: 'active', all: ['verified', 'twice'] }],
  };
  const config = createConfigManager(fixture.configuration);
  const reader = createPostgresStore({
    connectionString: db.url,
    role: 'query',
    instanceId: 'snapshot',
    profile: 'development',
    nodeId: 'local',
  });
  const api = createQueryApi({
    config,
    store: reader,
    cursorKeys: [{ id: 'c1', secret: fixture.cursorSecret }],
  });
  try {
    await sql.connect();
    await migrate(db.url);
    await sql.query(
      `INSERT INTO telemetry.profile_records(project_id,environment,user_id,properties,first_seen_at,last_seen_at,updated_at)
  SELECT $1,'test','u'||n,'{"visits":2}',now(),now(),now() FROM generate_series(1,10000) n`,
      [project.id],
    );
    await sql.query(
      `INSERT INTO telemetry.telemetry_events
  (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
  SELECT $1,'test','api','server',now(),gen_random_uuid()::text,'event',now(),'r','b','opened','{}',jsonb_build_object('user_id','u'||n),'1',now()+interval '1 day'
  FROM generate_series(1,10000) n CROSS JOIN generate_series(1,2)`,
      [project.id],
    );
    const origin = await api.listen({ host: '127.0.0.1', port: 0 });
    const request = async (path: string, body?: object) => {
      const response = await fetch(origin + '/v1/analytics/' + path, {
        headers: {
          authorization: 'Bearer ' + fixture.readToken,
          'content-type': 'application/json',
        },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify({ environment: 'test', ...body }) : undefined,
      });
      const data = (await response.json()) as Record<string, any>;
      expect(response.ok, path + ' ' + JSON.stringify(data.error)).toBe(true);
      return data;
    };
    const { id } = await request('audience?async=true', { segment: 'active' });
    const drain = async () => runAnalysisJob(reader, config, op().signal);
    await drain();
    const key = 'jobs/' + id;
    expect(await request(key + '?environment=test')).toMatchObject({
      state: 'completed',
      result: { total: 10000, joined: 10000 },
    });
    for (const selector of [{ snapshot_id: id, snapshot_version: 1 }, { segment: 'active' }]) {
      const report = await request('query', { ...selector, metric: 'count' });
      expect(report.rows).toMatchObject([{ value: 20000, unique_users: 10000 }]);
    }
    await request(key + '/refresh?environment=test', {});
    await drain();
    expect(await request(key + '?environment=test')).toMatchObject({
      state: 'completed',
      version: 2,
      result: { total: 10000, joined: 0, departed: 0 },
    });
  } finally {
    await api.close();
    await Promise.all([reader.close(op()), sql.end()]);
    await db.stop();
  }
});
