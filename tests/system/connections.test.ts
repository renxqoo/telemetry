import { it, expect } from 'vitest';
import { adminFixture } from '../support/admin.js';
import { createCollector } from '../../packages/application/src/index.js';
import { createPostgresStore } from '../../packages/storage-postgres/src/index.js';

it('isolates new connection receipts and stops writes without dropping history when a key or environment is paused', async () => {
  const { fixture, client, origin, login, password, projectId, config, close, databaseUrl } =
    await adminFixture();
  const collector = createCollector({
    config,
    store: createPostgresStore({
      role: 'collector',
      profile: 'development',
      connectionString: databaseUrl,
      instanceId: 'ingest',
      nodeId: 'local',
    }),
  });
  try {
    const host = await collector.listen({ host: '127.0.0.1', port: 0 });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      origin,
      'x-project-id': projectId,
    };
    let rev = 1;
    async function api(path: string, method = 'GET', body?: unknown, status = 200) {
      const res = await fetch(origin + '/v1/' + path, {
        headers: { ...headers, 'if-match': '"' + rev + '"' },
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.status, path).toBe(status);
      if (res.headers.get('set-cookie'))
        headers.cookie = res.headers.get('set-cookie')!.split(';')[0]!;
      if (res.ok && res.headers.get('etag'))
        rev = Number(res.headers.get('etag')!.replaceAll('"', ''));
      return res.json();
    }
    headers['x-csrf-token'] = (await api('console/session', 'POST', { login, password })).csrf;
    const base = 'admin/projects/' + projectId,
      accounts = base + '/service-accounts',
      activity = 'console/connections?environment=test';
    const account = {
      services: ['api'],
      environments: ['test'],
      permissions: ['write:server'],
      display_name: '订单服务',
    };
    const a = await api(accounts, 'POST', account, 201);
    const b = await api(accounts, 'POST', account, 201);
    expect(a.dsn).toBeTruthy();
    const event = {
      name: 'smoke_event',
      properties: { action: 'order' },
      kind: 'event',
      id: crypto.randomUUID(),
      occurred_at: new Date().toISOString(),
      context: {},
    };
    async function send(token: string, id: string, status: number) {
      const r = await fetch(host + '/v1/ingest/server', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({
          schema_version: '1',
          environment: 'test',
          service: 'api',
          release: '1',
          build_id: 'b',
          events: [{ ...event, id }],
        }),
      });
      expect(r.status).toBe(status);
    }
    await send(a.token, event.id, 200);
    await send(b.token, event.id, 200);
    const usage = await api(activity);
    expect(usage.receipts).toMatchObject([
      { credential: a.key_id, source: 'server', service: 'api', count: 1 },
    ]);
    const createReader = () =>
      api(accounts, 'POST', { ...account, key_id: 'history', permissions: ['read:events'] }, 201);
    const inspect = async (token: string) => {
      const res = await fetch(origin + '/v1/events?environment=test&service=api', {
        headers: { authorization: 'Bearer ' + token },
      });
      expect(res.status).toBe(200);
    };
    await inspect((await createReader()).token);
    await api(accounts + '/history', 'DELETE');
    await inspect((await createReader()).token);
    expect
      .soft(
        (await api(activity)).queries.find(
          (q: { credential: string }) => q.credential === 'history',
        )?.count,
      )
      .toBe(1);
    await inspect(fixture.readToken);
    await client.query('UPDATE telemetry.console_members SET platform=false WHERE login=$1', [
      login,
    ]);
    expect.soft((await api(activity)).queries).toEqual([]);
    await client.query('UPDATE telemetry.console_members SET platform=true WHERE login=$1', [
      login,
    ]);
    const path = accounts + '/' + a.key_id;
    await api(path, 'PATCH', { disabled: true, display_name: '已停用' });
    await send(a.token, crypto.randomUUID(), 401);
    await api(path, 'PATCH', { disabled: false });
    await send(a.token, crypto.randomUUID(), 200);
    await api(base, 'PATCH', { service_settings: [{ id: 'api', name: '业务', disabled: true }] });
    await send(b.token, crypto.randomUUID(), 403);
    await api(base, 'PATCH', { service_settings: [] });
    const patch = {
      environments: ['test', 'preview'],
      environment_settings: [{ id: 'test', name: '测试环境', disabled: true }],
    };
    const updated = await api(base, 'PATCH', patch);
    expect(JSON.stringify(updated)).not.toContain(a.token);
    expect(
      updated.service_accounts.find((r: { key_id: string }) => r.key_id === a.key_id),
    ).toMatchObject({ display_name: '已停用', disabled: false });
    await send(b.token, crypto.randomUUID(), 403);
    expect((await api(activity)).receipts[0].count).toBe(2);
    await api('console/connections?environment=preview', 'GET', undefined, 403);
    await api(base, 'PATCH', { environment_settings: [{ id: 'other', name: '未知' }] }, 400);
    await api(base, 'PATCH', { environment_settings: [], services: ['web', 'api', 'worker'] });
    await send(b.token, crypto.randomUUID(), 200);
    await api(base, 'PATCH', { services: ['web', 'api'] });
    for (const id of ['mapped', 'rejected']) {
      await api(base, 'PATCH', {
        services: ['web', 'api', 'mapped', ...(id === 'rejected' ? ['rejected'] : [])],
      });
      if (id === 'mapped')
        await client.query(
          "INSERT INTO telemetry.source_maps VALUES ($1,'mapped','1','1','main.js','x',1,repeat('a',64),now(),now()+interval '1 day')",
          [projectId],
        );
      else
        await client.query(
          "INSERT INTO telemetry.ingest_rejections VALUES (gen_random_uuid(),$1,'test','rejected','server','invalid_request','unknown',NULL,NULL,now(),now()+interval '1 day')",
          [projectId],
        );
      await api(
        base,
        'PATCH',
        { services: ['web', 'api', ...(id === 'rejected' ? ['mapped'] : [])] },
        409,
      );
    }
    async function browserPost(status: number) {
      const res = await fetch(host + '/v1/ingest/browser', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:4317', 'content-type': 'application/json' },
        body: JSON.stringify({
          schema_version: '1',
          environment: 'test',
          service: 'web',
          release: '1',
          build_id: 'b',
          project_key: 'pub_smoke',
          events: [{ ...event, id: crypto.randomUUID() }],
        }),
      });
      expect(res.status).toBe(status);
    }
    await browserPost(200);
    expect((await api(activity)).receipts).toContainEqual(
      expect.objectContaining({
        credential: 'pub_smoke',
        service: 'web',
        source: 'browser',
        count: 1,
      }),
    );
    await api(base + '/browser-keys/pub_smoke', 'PATCH', { disabled: true });
    await browserPost(403);
    await api(base + '/browser-keys/pub_smoke', 'DELETE');
    await api(accounts + '/writer', 'DELETE');
    await api(accounts + '/reader', 'DELETE');
    await api(base, 'PATCH', { services: ['api'] }, 409);
  } finally {
    await collector.close();
    await close();
  }
});

it('rejects member grants validated against a scope revision that has already changed', async () => {
  const { reader, member, close } = await adminFixture();
  try {
    const op = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 };
    const actor = { actor: 'member:' + member.id, days: 7, scopeRevision: 2 };
    await expect(
      reader.console!.update(member.id, member.version, member, actor, op),
    ).rejects.toMatchObject({ code: 'config_conflict' });
  } finally {
    await close();
  }
});
