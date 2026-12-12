import { arb, forAllAsync } from '../../../../tests/support/property.js';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createPostgresStore, migrate, maintain } from '../../../storage-postgres/src/index.js';
import {
  createAlertWorker,
  createQueryApi,
  createCollector,
  createConfigManager,
} from '../index.js';
import { sha256Hex } from '../security.js';
import { inject } from './inject.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.policy_mode = 'standard';
project.redact_keys = ['customer_key'];
const restricted = randomUUID();
project.service_accounts.push({
  ...project.service_accounts[1]!,
  key_id: 'restricted',
  secret_sha256: sha256Hex(restricted),
  permissions: ['manage:alerts', 'read:errors'],
});
project.service_accounts[0]!.permissions.push('write:logs');
project.service_accounts[1]!.permissions.push('manage:alerts', 'read:logs');
function serviceToken(service: string) {
  const secret = randomUUID();
  const key_id = 'reader_' + service;
  project.service_accounts.push({
    ...project.service_accounts[1]!,
    key_id,
    secret_sha256: sha256Hex(secret),
    services: [service],
  });
  return key_id + '.' + secret;
}
const webToken = serviceToken('web'),
  apiToken = serviceToken('api');
const config = createConfigManager(fixture.configuration);
let db: Awaited<ReturnType<typeof startPostgres>>;
let admin: Client;
type Store = ReturnType<typeof createPostgresStore>;
let queryStore: Store, collectorStore: Store, workerStore: Store;
let query: ReturnType<typeof createQueryApi>,
  collector: ReturnType<typeof createCollector>,
  worker: ReturnType<typeof createAlertWorker>;
const calls: { url: string; body: string }[] = [];
let failCount = 0;
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
const channel = { type: 'webhook', url: 'https://hooks.example.org/primary' };
const base = {
  name: 'test',
  environment: 'test',
  service: 'api',
  window_seconds: 60,
  cooldown_seconds: 180,
  channels: [channel],
};
const log = {
  ...base,
  kind: 'log_threshold',
  event_name: 'upstream',
  log_level: 'ERROR',
  log_match: { attempt: 3, retry: true },
  threshold_value: 2,
};
const baseline = { windows: 3, min_samples: 2, factor: 2, direction: 'above', min_delta: 1 };
const restrictedToken = 'restricted.' + restricted;
beforeAll(async () => {
  db = await startPostgres();
  admin = new Client({ connectionString: db.url });
  await admin.connect();
  await migrate(db.url);
  await maintain(db.url);
  const store = (role: 'collector' | 'query' | 'worker') =>
    createPostgresStore({
      role,
      connectionString: db.url,
      profile: 'development',
      nodeId: 'local',
      instanceId: 'alerts-' + role,
    });
  queryStore = store('query');
  collectorStore = store('collector');
  workerStore = store('worker');
  query = createQueryApi({
    store: queryStore,
    config,
    cursorKeys: [{ id: 'test', secret: fixture.cursorSecret }],
  });
  collector = createCollector({ store: collectorStore, config });
  worker = createAlertWorker({
    store: workerStore,
    config,
    resolveHost: async () => ['93.184.216.34'],
    fetch: async (url, init) => {
      calls.push({
        url: url instanceof Request ? url.url : url.toString(),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (failCount > 0) {
        failCount--;
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 204 });
    },
  });
});
beforeEach(async () => {
  calls.length = 0;
  failCount = 0;
  await admin.query('UPDATE telemetry.alert_rules SET enabled=false');
});
afterAll(async () => {
  await worker?.stop();
  await Promise.all([query?.close(), collector?.close()]);
  await Promise.all([
    queryStore?.close(op()),
    collectorStore?.close(op()),
    workerStore?.close(op()),
    admin?.end(),
  ]);
  await db?.stop();
});
const request = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object,
  token = fixture.readToken,
) =>
  inject(query, {
    method,
    url: '/v1/alerts/' + path,
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
const create = async (payload: object) => {
  const result = await request('POST', 'rules', payload);
  expect(result.statusCode, result.body).toBe(201);
  return result.json();
};
async function evaluate(rule: Awaited<ReturnType<typeof create>>) {
  return workerStore.alerts!.evaluateThresholdRule(rule, op());
}
const deliveries = async (id: string, token = fixture.readToken) =>
  (await request('GET', 'deliveries?environment=test&rule_id=' + id, undefined, token)).json()
    .items;
async function samples(
  name: string,
  counts: number[],
  user: string | null = null,
  source = 'server',
) {
  for (const [slot, n] of counts.entries()) {
    if (!n) continue;
    await admin.query(
      `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
 SELECT $1,'test','api',$2,statement_timestamp()-($3::int*60+20)*interval '1 second',gen_random_uuid()::text,'event',statement_timestamp(),'r','b',$4,'{}',jsonb_build_object('user_id',$5::text),'1',now()+interval '2 days' FROM generate_series(1,$6::int)`,
      [project.id, source, slot, name, user, n],
    );
  }
}
async function ingestLogs() {
  const item = {
    kind: 'log',
    level: 'ERROR',
    name: 'upstream',
    properties: { attempt: 3, retry: true, extra: 'do-not-send' },
    occurred_at: new Date().toISOString(),
  };
  const events = [
    item,
    item,
    { ...item, name: 'other' },
    { ...item, level: 'FATAL' },
    { ...item, properties: { attempt: '3', retry: true } },
    { ...item, properties: { attempt: 3, retry: false } },
  ].map((e) => ({ ...e, id: randomUUID() }));
  const r = await inject(collector, {
    method: 'POST',
    url: '/v1/ingest/server',
    headers: { authorization: 'Bearer ' + fixture.writeToken },
    payload: {
      schema_version: '1',
      environment: 'test',
      service: 'api',
      release: 'r',
      build_id: 'b',
      events,
    },
  });
  expect(r.statusCode, r.body).toBe(200);
}
it('only authorized log rules observe exact names, levels and structured properties, and cooling retains delivery records', async () => {
  expect((await request('POST', 'rules', log, restrictedToken)).statusCode).toBe(403);
  expect(
    (await request('POST', 'rules', { ...log, log_match: { customer_key: 'hidden' } })).statusCode,
  ).toBe(400);
  await ingestLogs();
  const rule = await create(log);
  expect(rule.log_match).toEqual(log.log_match);
  const path = 'rules/' + rule.id + '?environment=test';
  expect((await request('GET', path, undefined, restrictedToken)).statusCode).toBe(404);
  expect((await request('PATCH', path, { threshold_value: 1 }, restrictedToken)).statusCode).toBe(
    404,
  );
  expect((await request('DELETE', path, undefined, restrictedToken)).statusCode).toBe(404);
  expect(await evaluate(rule)).toMatchObject({ observed_value: 2, breached: true });
  expect(await worker.runOnce()).toMatchObject({ sent: 1 });
  expect(await worker.runOnce()).toMatchObject({ suppressed: 1, sent: 0 });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body).not.toContain('do-not-send');
  expect((await deliveries(rule.id)).map((d: { status: string }) => d.status)).toEqual([
    'suppressed',
    'sent',
  ]);
  expect(await deliveries(rule.id, restrictedToken)).toEqual([]);
  const patched = await request('PATCH', path, { log_level: 'FATAL', log_match: null });
  expect(patched.statusCode).toBe(200);
  expect(await evaluate(rule)).toMatchObject({ observed_value: 1, breached: false });
  await admin.query(
    "UPDATE telemetry.telemetry_events SET received_at=now()-interval '2 minutes' WHERE kind='log'",
  );
  expect(await evaluate(rule)).toMatchObject({ observed_value: 0, breached: false });
});
it('compares eligible historical count windows, supports falling to zero and ignores missing history', async () => {
  const rule = await create({ ...base, kind: 'event_threshold', event_name: 'purchase', baseline });
  const path = 'rules/' + rule.id + '?environment=test';
  await samples('purchase', [8, 2]);
  expect(await evaluate(rule)).toMatchObject({ sample_count: 1, breached: false });
  await samples('purchase', [0, 0, 6]);
  expect(await evaluate(rule)).toMatchObject({
    baseline_mean: 4,
    effective_threshold: 8,
    sample_count: 2,
    observed_value: 8,
    breached: true,
  });
  await samples('purchase', [0, 0, 0, 10]);
  expect(await evaluate(rule)).toMatchObject({ baseline_mean: 6, breached: false });
  expect((await request('PATCH', path, { threshold_value: 1 })).statusCode).toBe(400);
  expect(
    (
      await request('PATCH', path, {
        event_name: 'drop',
        baseline: { ...baseline, direction: 'below' },
      })
    ).statusCode,
  ).toBe(200);
  await samples('drop', [0, 5, 3]);
  expect(await evaluate(rule)).toMatchObject({
    observed_value: 0,
    baseline_mean: 4,
    effective_threshold: 2,
    breached: true,
  });
  expect((await request('PATCH', path, { baseline: null, threshold_value: 1 })).statusCode).toBe(
    200,
  );
  expect((await evaluate(rule)).breached).toBe(false);
});
it('personal anomalies need enough individual samples and trusted identity, and never forward user identifiers', async () => {
  const body = {
    ...base,
    kind: 'behavior_anomaly',
    event_name: 'download',
    baseline,
    threshold_value: 1,
  };
  expect((await request('POST', 'rules', { ...body, source: 'all' })).statusCode).toBe(400);
  expect((await request('POST', 'rules', body, restrictedToken)).statusCode).toBe(403);
  const rule = await create(body);
  await samples('download', [4, 4, 5], 'normal');
  await samples('download', [16, 2], 'newcomer');
  await samples('download', [9, 1, 1], null);
  await samples('download', [9, 1, 1], 'browser', 'browser');
  expect(await evaluate(rule)).toMatchObject({ observed_value: 0, breached: false });
  await samples('download', [6, 2, 4], 'private-actor');
  expect(await evaluate(rule)).toMatchObject({ observed_value: 1, breached: true });
  expect(await worker.runOnce()).toMatchObject({ sent: 1 });
  expect(calls[0]!.body).not.toContain('private-actor');
  expect(JSON.stringify(await deliveries(rule.id))).not.toContain('private-actor');
});
it('channel correlation links suppressed deliveries only after success, keeps other destinations and retries failures', async () => {
  const shared = {
    ...base,
    kind: 'event_threshold',
    event_name: 'repeat',
    baseline,
    correlation: { group: 'degradation', seconds: 120 },
  };
  await samples('repeat', [8, 1, 2]);
  const first = await create(shared),
    second = await create({
      ...shared,
      channels: [channel, { ...channel, url: 'https://hooks.example.org/secondary' }],
    });
  await migrate(db.url);
  expect(await workerStore.readiness(op())).toEqual({ ready: true });
  failCount = 1;
  expect(await worker.runOnce()).toMatchObject({ sent: 2, suppressed: 1, failed: 0 });
  expect(calls).toHaveLength(3);
  const sent = (await deliveries(first.id))[0];
  expect(sent).toMatchObject({ attempts: 2, status: 'sent' });
  expect(await deliveries(second.id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        attempts: 0,
        status: 'suppressed',
        payload: expect.objectContaining({ reason: 'correlated', related_delivery_id: sent.id }),
      }),
    ]),
  );
});
it('failed delivery never silences the next matching rule', async () => {
  const body = {
    ...base,
    kind: 'event_threshold',
    event_name: 'retry',
    baseline,
    correlation: { group: 'retry', seconds: 90 },
  };
  await samples('retry', [8, 1, 2]);
  await create(body);
  await create(body);
  failCount = 3;
  expect(await worker.runOnce()).toMatchObject({ sent: 1, failed: 1, suppressed: 0 });
  expect(calls).toHaveLength(4);
});

it('property: baseline thresholds compare integral counts before rounding the historical mean', async () => {
  let index = 0;
  await forAllAsync(
    arb.record({ history: arb.array(arb.int(1, 7), 3, 3), factor: arb.int(2, 5) }),
    async ({ history, factor }) => {
      const sum = history.reduce((a, b) => a + b, 0);
      const boundary = Math.ceil((sum * factor) / history.length);
      for (const count of [boundary - 1, boundary]) {
        const event_name = 'mean_' + ++index;
        const rule = await create({
          ...base,
          kind: 'event_threshold',
          event_name,
          baseline: { ...baseline, factor },
        });
        await samples(event_name, [count, ...history]);
        expect(await evaluate(rule)).toMatchObject({
          observed_value: count,
          breached: count * history.length >= sum * factor,
        });
      }
    },
    { seed: 851, runs: 6 },
  );
});

it('a fractional historical mean must not miss a count exactly equal to its configured multiple', async () => {
  const rule = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'fractional',
    baseline: { ...baseline, factor: 3 },
  });
  await samples('fractional', [5, 1, 2, 2]);
  expect(await evaluate(rule)).toMatchObject({
    observed_value: 5,
    breached: true,
    effective_threshold: 5,
  });
});

it('dynamic log thresholds constrain source, tenant, retention and exact level', async () => {
  const rule = await create({
    ...base,
    kind: 'log_threshold',
    event_name: 'adaptive-log',
    log_level: 'WARN',
    baseline,
  });
  await admin.query(
    `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,level,properties,policy_version,retain_until)
 SELECT CASE WHEN n=7 THEN 'foreign' ELSE $1 END,'test',CASE WHEN n=6 THEN 'web' ELSE 'api' END,
 CASE WHEN n=5 THEN 'browser' ELSE 'server' END,now()-(CASE n WHEN 1 THEN 80 WHEN 2 THEN 140 ELSE 20 END)*interval '1 second',
 gen_random_uuid()::text,'log',now(),'r','b','adaptive-log',CASE WHEN n=8 THEN 'ERROR' ELSE 'WARN' END,'{}','1',
 CASE WHEN n=9 THEN now()-interval '1 second' ELSE now()+interval '1 day' END
 FROM generate_series(1,9) n`,
    [project.id],
  );
  expect(await evaluate(rule)).toMatchObject({
    observed_value: 2,
    sample_count: 2,
    baseline_mean: 1,
    effective_threshold: 2,
    breached: true,
  });
  expect(
    (
      await request('PATCH', 'rules/' + rule.id + '?environment=test', {
        baseline: { ...baseline, min_samples: 4 },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (
      await request('PATCH', 'rules/' + rule.id + '?environment=test', {
        baseline: null,
        threshold_value: 2,
        source: 'browser',
      })
    ).statusCode,
  ).toBe(200);
  expect(await evaluate(rule)).toMatchObject({ observed_value: 1, breached: false });
});
it('correlation expires independently of rule cooling and is isolated by service and source', async () => {
  await samples('separate', [4, 1, 1]);
  const common = {
    ...base,
    kind: 'event_threshold',
    event_name: 'separate',
    baseline,
    correlation: { group: 'group-a', seconds: 60 },
  };
  const one = await create(common),
    two = await create(common);
  await create({ ...common, source: 'all' });
  await create({ ...common, service: undefined });
  expect(await worker.runOnce()).toMatchObject({ sent: 3, suppressed: 1 });
  await admin.query(
    "UPDATE telemetry.alert_deliveries SET sent_at=now()-interval '61 seconds' WHERE rule_id=$1",
    [one.id],
  );
  expect(await worker.runOnce()).toMatchObject({ sent: 1, suppressed: 3 });
  expect((await deliveries(two.id))[0]).toMatchObject({ status: 'sent' });
});
it('legacy rule constraints upgrade without replacing existing rule ids, privileges stay scoped', async () => {
  const old = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'legacy',
    threshold_value: 2,
  });
  await admin.query(`ALTER TABLE telemetry.alert_rules DROP CONSTRAINT alert_rules_kind_check,
 ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('new_issue','issue_regression','error_threshold','trace_latency','event_threshold','event_drop','audience_change','data_quality')) NOT VALID`);
  await migrate(db.url);
  await migrate(db.url);
  expect((await request('GET', 'rules/' + old.id + '?environment=test')).json()).toMatchObject({
    id: old.id,
    event_name: 'legacy',
    threshold_value: 2,
  });
  expect(
    (
      await admin.query(`SELECT has_function_privilege('telemetry_query','telemetry.adaptive_alert_window(uuid)','EXECUTE') AS query,
 has_function_privilege('telemetry_collector','telemetry.adaptive_alert_window(uuid)','EXECUTE') AS collector,
 has_table_privilege('telemetry_worker','telemetry.telemetry_events','SELECT') AS raw`)
    ).rows[0],
  ).toEqual({ query: false, collector: false, raw: false });
});

it('changing or deleting a rule must not transfer earlier deliveries to another service', async () => {
  const rule = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'service_scope',
    threshold_value: 1,
  });
  const path = 'rules/' + rule.id;
  await samples('service_scope', [2]);
  expect(await worker.runOnce()).toMatchObject({ sent: 1 });
  expect((await request('POST', path + '/test?environment=test')).statusCode).toBe(200);
  expect(await worker.runOnce()).toMatchObject({ sent: 1, suppressed: 1 });
  const original = await deliveries(rule.id, apiToken);
  expect(original).toHaveLength(3);
  expect(await deliveries(rule.id, webToken)).toEqual([]);
  expect((await request('PATCH', path + '?environment=test', { service: 'web' })).statusCode).toBe(
    200,
  );
  expect.soft(await deliveries(rule.id, webToken)).toEqual([]);
  expect.soft(await deliveries(rule.id, apiToken)).toEqual(original);
  expect((await request('POST', path + '/test?environment=test')).statusCode).toBe(200);
  expect(await worker.runOnce()).toMatchObject({ sent: 1 });
  const moved = await deliveries(rule.id, webToken);
  expect.soft(moved).toHaveLength(1);
  expect((await request('DELETE', path + '?environment=test')).statusCode).toBe(200);
  expect.soft(await deliveries(rule.id, apiToken)).toEqual(original);
  expect.soft(await deliveries(rule.id, webToken)).toEqual(moved);
  expect(await deliveries(rule.id)).toHaveLength(4);
});
it('legacy delivery with no service evidence must not inherit the current rule scope', async () => {
  const rule = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'legacy_scope',
    threshold_value: 1,
  });
  await admin.query(
    `INSERT INTO telemetry.alert_deliveries
 (id,rule_id,project_id,environment,dedupe_key,channel_type,status,attempts,payload,created_at,cooldown_until,retain_until)
 VALUES(gen_random_uuid(),$1,$2,'test','old','webhook','sent',1,'{}',now(),now(),now()+interval '1 day')`,
    [rule.id, project.id],
  );
  await migrate(db.url);
  await migrate(db.url);
  expect(await deliveries(rule.id, apiToken)).toEqual([]);
  expect(await deliveries(rule.id, webToken)).toEqual([]);
  expect(await deliveries(rule.id)).toHaveLength(1);
});
it('one project failing threshold evaluation must not starve later projects or count as a webhook failure', async () => {
  const damaged = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'damaged',
    baseline,
  });
  await admin.query(
    `UPDATE telemetry.alert_rules SET project_id='another_project',baseline=jsonb_set(baseline,'{factor}','"invalid"'::jsonb) WHERE id=$1`,
    [damaged.id],
  );
  await samples('healthy', [9, 1, 2]);
  const healthy = await create({
    ...base,
    kind: 'event_threshold',
    event_name: 'healthy',
    baseline,
  });
  const app = worker.createHealthApp();
  try {
    expect(await worker.runOnce()).toMatchObject({
      thresholdFailed: 1,
      thresholdEvaluated: 1,
      sent: 1,
      failed: 0,
    });
    expect(await worker.runOnce()).toMatchObject({
      thresholdFailed: 1,
      thresholdEvaluated: 1,
      suppressed: 1,
      failed: 0,
    });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ rule_id: healthy.id });
    expect((await inject(app, { url: '/metrics' })).body).toContain(
      'telemetry_worker_threshold_failed_total 2\n',
    );
  } finally {
    await app.close();
  }
});
