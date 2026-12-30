import { it, expect } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Client } from 'pg';
import {
  createQueryApi,
  createAlertWorker,
  createConfigManager,
} from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { startPostgres } from '../support/postgres.js';
import { createTestConfiguration } from '../support/config.js';

it('publishes only committed task counters with the query scope through the actual worker', async () => {
  const db = await startPostgres();
  const fixture = createTestConfiguration();
  const project = fixture.configuration.projects[0]!;
  project.service_accounts[1]!.permissions.push('manage:alerts');
  const secret = randomUUID();
  const digest = createHash('sha256').update(secret).digest('hex');
  project.service_accounts.push(
    {
      key_id: 'limited',
      secret_sha256: digest,
      services: ['web'],
      environments: ['test'],
      permissions: ['admin:control'],
    },
    {
      key_id: 'errors',
      secret_sha256: digest,
      services: ['web', 'api'],
      environments: ['test'],
      permissions: ['read:errors'],
    },
  );
  const config = createConfigManager(fixture.configuration);
  const sink: unknown[] = [];
  const callback = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      sink.push(JSON.parse(body));
      res.writeHead(200);
      res.end('ok');
    });
  });
  const client = new Client({ connectionString: db.url });
  const store = (role: 'query' | 'worker') =>
    createPostgresStore({
      role,
      connectionString: db.url,
      profile: 'development',
      instanceId: 'nt-' + role,
      nodeId: 'local',
    });
  const query = store('query'),
    sender = store('worker');
  const api = createQueryApi({
    config,
    store: query,
    cursorKeys: [{ id: 'notice', secret: fixture.cursorSecret }],
    allowPrivateWebhooks: true,
  });
  const worker = createAlertWorker({ store: sender, config, allowPrivateWebhooks: true });
  try {
    await migrate(db.url);
    await migrate(db.url);
    await client.connect();
    await new Promise<void>((r) => callback.listen(0, '127.0.0.1', r));
    const address = callback.address();
    if (!address || typeof address === 'string') throw new Error('Missing webhook address');
    const url = await api.listen({ host: '127.0.0.1', port: 0 });
    const rule = async (kind: string, overrides = {}, status = 201, token = fixture.readToken) => {
      const response = await fetch(url + '/v1/alerts/rules', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          environment: 'test',
          kind,
          name: 'rule',
          cooldown_seconds: 0,
          channels: [{ type: 'webhook', url: 'http://127.0.0.1:' + address.port }],
          ...overrides,
        }),
      });
      expect(response.status).toBe(status);
      return response.json();
    };
    expect(await rule('audience_change')).toMatchObject({ source: 'all' });
    const dataRule = await rule('data_quality');
    await rule('data_quality', {}, 403, 'limited.' + secret);
    const ruleUrl = url + '/v1/alerts/rules/' + dataRule.id;
    const limited = await fetch(ruleUrl + '/test?environment=test', {
      method: 'POST',
      headers: { authorization: 'Bearer limited.' + secret },
    });
    expect([403, 404]).toContain(limited.status);
    await rule('data_quality', { source: 'server' }, 400);
    await rule('audience_change', { service: 'web' }, 400);
    await rule('data_quality', { enabled: false });
    const { enqueueAnalysisAlert } =
      await import('../../packages/storage-postgres/src/analysis-alerts.js');
    const scope = { projectId: fixture.projectId, environment: 'test', jobScope: 'analysis-token' };
    const execute = (sql: string, params?: unknown[]) => client.query(sql, params);
    async function begin() {
      await execute('BEGIN');
      await execute('SET LOCAL ROLE telemetry_query');
      await execute(
        "SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.analytics_scope',$3,true)",
        [scope.projectId, scope.environment, scope.jobScope],
      );
    }
    const change = {
      kind: 'audience_change' as const,
      job_id: randomUUID(),
      version: 1,
      joined: 4,
      departed: 2,
      members: ['private-user'],
    };
    const quality = {
      kind: 'data_quality' as const,
      job_id: randomUUID(),
      version: 3,
      alerts: 2,
      details: 'private-input',
    };
    await begin();
    await expect(
      enqueueAnalysisAlert(execute, { ...scope, jobScope: 'other' }, change),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      enqueueAnalysisAlert(execute, { ...scope, projectId: randomUUID() }, change),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await enqueueAnalysisAlert(execute, scope, change);
    await execute('ROLLBACK');
    expect((await worker.runOnce()).sent).toBe(0);
    await begin();
    await enqueueAnalysisAlert(execute, scope, change);
    await enqueueAnalysisAlert(execute, scope, change);
    await enqueueAnalysisAlert(execute, scope, quality);
    await enqueueAnalysisAlert(execute, scope, { ...quality, version: 4, alerts: 0 });
    await enqueueAnalysisAlert(execute, scope, { ...change, version: 2, joined: 0, departed: 0 });
    await execute('COMMIT');
    expect(await worker.runOnce()).toMatchObject({ sent: 2, outboxClaimed: 2, failed: 0 });
    expect(sink).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'audience_change',
          details: expect.objectContaining({
            job_id: change.job_id,
            version: 1,
            joined: 4,
            departed: 2,
          }),
        }),
        expect.objectContaining({
          event: 'data_quality',
          details: expect.objectContaining({ job_id: quality.job_id, version: 3, alerts: 2 }),
        }),
      ]),
    );
    expect(JSON.stringify(sink)).not.toContain('private-');
    expect((await worker.runOnce()).outboxClaimed).toBe(0);
    const hidden = await fetch(url + '/v1/alerts/deliveries?environment=test', {
      headers: { authorization: 'Bearer errors.' + secret },
    });
    expect(await hidden.json()).toEqual({ items: [] });
    await begin();
    await enqueueAnalysisAlert(execute, scope, {
      ...quality,
      version: 4,
      alerts: 0,
      recovered: true,
    });
    await execute('COMMIT');
    expect(await worker.runOnce()).toMatchObject({ sent: 1, failed: 0 });
    expect(sink.at(-1)).toMatchObject({
      event: 'data_quality',
      details: { alerts: 0, recovered: true, version: 4 },
    });
    await begin();
    await enqueueAnalysisAlert(execute, scope, { ...quality, version: 5 });
    await execute('COMMIT');
    const paused = await fetch(ruleUrl + '?environment=test', {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + fixture.readToken, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(paused.status).toBe(200);
    expect(await worker.runOnce()).toMatchObject({ outboxClaimed: 1, sent: 0 });
    expect(sink).toHaveLength(3);
  } finally {
    const op = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 3000 };
    try {
      await worker.stop();
      await api.close();
      await Promise.all([client.end(), sender.close(op), query.close(op)]);
      callback.closeAllConnections();
      callback.close();
    } finally {
      await db.stop();
    }
  }
});
