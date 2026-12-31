import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { it, expect } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createPostgresStore, migrate } from '../../../storage-postgres/src/index.js';
import { createCollector, createConfigManager, createQueryApi } from '../index.js';
import { sha256Hex } from '../security.js';
import { inject } from './inject.js';

const origin = 'https://app.example.org';
const endpoint = '/v1/ingest/replay';
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
const first = {
  type: 'layout',
  t: 0,
  width: 800,
  height: 600,
  scroll_x: 0,
  scroll_y: 0,
  boxes: [{ kind: 'button', x: 20, y: 15, w: 100, h: 30 }],
};
const base = { project_key: 'pub_smoke', schema_version: '1', environment: 'test', service: 'web' };
const chunk = {
  replay_id: randomUUID(),
  session_id: randomUUID(),
  device_id: randomUUID(),
  user_id: 'buyer_1',
  seq: 0,
  frames: [first],
};

it('keeps replay opt-in at key creation and separates consented browser writes, audited reads, and deletion', async () => {
  const fixture = createTestConfiguration(origin);
  const project = fixture.configuration.projects[0]!;
  const admin = randomUUID();
  function issue(key_id: string, permission: 'read:replays' | 'delete:replays', service = 'web') {
    const secret = randomUUID();
    project.service_accounts.push({
      key_id,
      permissions: [permission],
      environments: ['test'],
      services: [service],
      secret_sha256: sha256Hex(secret),
    });
    return key_id + '.' + secret;
  }
  const read = issue('viewer', 'read:replays'),
    remove = issue('remover', 'delete:replays'),
    limited = issue('narrow', 'read:replays', 'api');
  const config = createConfigManager(fixture.configuration);
  const db = await startPostgres();
  const connection = { connectionString: db.url, profile: 'development' as const, nodeId: 'local' };
  const writer = createPostgresStore({
    ...connection,
    role: 'collector',
    instanceId: 'replay-write',
  });
  const reader = createPostgresStore({ ...connection, role: 'query', instanceId: 'replay-read' });
  const collector = createCollector({ store: writer, config });
  const api = createQueryApi({
    store: reader,
    config,
    adminTokenSha256: sha256Hex(admin),
    cursorKeys: [{ id: 'cur', secret: fixture.cursorSecret }],
  });
  const upload = (payload: unknown, headers: Record<string, string> = {}, url = endpoint) =>
    inject(collector, { method: 'POST', url, headers: { origin, ...headers }, payload });
  const list = '/v1/replays?environment=test&service=web',
    item = '/v1/replays/' + chunk.replay_id + '?environment=test&service=web';
  const query = (url: string, token = read, method = 'GET') =>
    inject(api, { url, method, headers: { authorization: 'Bearer ' + token } });
  try {
    await migrate(db.url);
    await reader.control!.seedIfEmpty(fixture.configuration, 'bootstrap', op());
    expect((await upload({ ...base, chunk })).statusCode).toBe(403);
    const created = await inject(api, {
      method: 'POST',
      url: '/v1/admin/projects/' + project.id + '/browser-keys',
      headers: { authorization: 'Bearer ' + admin },
      payload: { environment: 'test', service: 'web', origins: [origin], allow_replay: true },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ allow_replay: true });
    const body = { ...base, project_key: created.json().key, chunk };
    const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    const visual = { ...body, chunk: { ...chunk, frames: [{ ...first, boxes: [], webp }] } };
    expect((await upload(visual)).statusCode).toBe(403);
    const tooLarge = Buffer.from(webp, 'base64');
    tooLarge.writeUInt16LE(4000, 26);
    for (const invalid of ['data:text/html,hello', tooLarge.toString('base64'), webp + 'AAAA']) {
      const bad = await upload({
        ...body,
        chunk: { ...chunk, frames: [{ ...first, webp: invalid }] },
      });
      expect(bad.statusCode).toBe(400);
    }
    expect(
      (await inject(collector, { method: 'OPTIONS', url: endpoint, headers: { origin } })).headers[
        'access-control-allow-origin'
      ],
    ).toBe(origin);
    const disallowedHeaders: Record<string, string>[] = [
      { origin: 'https://unrelated.example' },
      { cookie: 'x=y' },
      { authorization: 'Bearer ignored' },
    ];
    for (const headers of disallowedHeaders) {
      const response = await upload(body, headers);
      expect(response.statusCode).toBe(403);
      expect(response.headers).not.toHaveProperty('access-control-allow-origin');
    }
    expect((await upload({ ...body, service: 'api' })).statusCode).toBe(403);
    expect((await upload({ ...body, environment: 'production' })).statusCode).toBe(403);
    expect((await upload({ ...body, project_key: 'unknown' })).statusCode).toBe(401);
    expect((await upload(body, {}, endpoint + '?dry_run=true')).statusCode).toBe(400);
    for (const invalid of [
      { user_id: 'someone@example.com' },
      { user_id: 'secret-token' },
      { device_id: 'business-credential' },
      { device_id: 'a'.repeat(63) },
      { device_id: 'z'.repeat(64) },
      { frames: [{ ...first, url: 'private' }] },
      { frames: [{ ...first, boxes: [{ ...first.boxes[0], text: 'private' }] }] },
      { frames: [first, { type: 'input', t: 1, value: 'private' }] },
      { frames: [first, { type: 'end', t: 2 }, { type: 'move', t: 3, x: 0, y: 0 }] },
      { frames: [{ type: 'click', t: 1, x: 0, y: 0 }] },
      { frames: [first, { type: 'hidden', t: 10 }, { type: 'visible', t: 9 }] },
    ]) {
      const bad = await upload({ ...body, chunk: { ...chunk, ...invalid } });
      expect(bad.statusCode, bad.body).toBe(400);
      expect(bad.body).not.toContain('private');
    }
    const zipped = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
    expect((await upload(gzipSync(' '.repeat(32769)), zipped)).statusCode).toBe(413);
    expect((await query(list)).json().items).toEqual([]);
    const stored = await upload(gzipSync(JSON.stringify(body)), zipped);
    expect(stored.statusCode, stored.body).toBe(200);
    expect(stored.headers['access-control-allow-origin']).toBe(origin);
    expect(stored.json()).toMatchObject({ replay_id: chunk.replay_id, status: 'stored', seq: 0 });
    expect((await upload(body)).json().status).toBe('already_present');
    expect((await upload({ ...body, chunk: { ...chunk, seq: 2 } })).statusCode).toBe(409);
    expect((await query(list, fixture.readToken)).statusCode).toBe(403);
    expect((await query(item, limited)).statusCode).toBe(403);
    expect((await query(item, remove)).statusCode).toBe(403);
    expect((await query(item, read, 'DELETE')).statusCode).toBe(403);
    for (const suffix of ['&limit=0', '&service=api', '&session_id=invalid', '&foo=1'])
      expect((await query(list + suffix)).statusCode).toBe(400);
    expect((await query(item + '&after_seq=-1')).statusCode).toBe(400);
    expect((await query(item.replace('test', 'other'))).statusCode).toBe(403);
    expect(
      (await query(list + '&user_id=buyer_1&session_id=' + chunk.session_id)).json().items,
    ).toMatchObject([{ replay_id: chunk.replay_id }]);
    expect((await query(item)).json()).toMatchObject({
      summary: { user_id: 'buyer_1', chunk_count: 1 },
      chunks: [{ seq: 0, frames: [first] }],
    });
    expect((await query(item, remove, 'DELETE')).json()).toMatchObject({
      deleted: true,
      replay_id: chunk.replay_id,
    });
    expect((await query(item)).statusCode).toBe(404);
    expect((await upload(body)).statusCode).toBe(410);
    const shared = { ...chunk, replay_id: randomUUID(), device_id: sha256Hex(randomUUID()) };
    const withDevice = await upload({ ...body, chunk: shared });
    expect(withDevice.statusCode, 'shared device replay rejected despite a matching digest').toBe(
      200,
    );
    const sharedItem = item.replace(chunk.replay_id, shared.replay_id);
    expect((await query(sharedItem)).json().summary.device_id).toBe(shared.device_id);
    expect((await query(sharedItem, remove, 'DELETE')).statusCode).toBe(200);
    const configure = (flags: Record<string, boolean>) =>
      inject(api, {
        method: 'PATCH',
        url: '/v1/admin/projects/' + project.id + '/browser-keys/' + created.json().key,
        headers: { authorization: 'Bearer ' + admin },
        payload: flags,
      });
    expect((await configure({ allow_replay: false, allow_visual_replay: true })).statusCode).toBe(
      400,
    );
    expect((await configure({ allow_replay: true, allow_visual_replay: true })).statusCode).toBe(
      200,
    );
    expect(
      (await upload({ ...visual, chunk: { ...visual.chunk, replay_id: randomUUID() } })).statusCode,
    ).toBe(200);
    expect((await configure({ allow_replay: false, allow_visual_replay: false })).statusCode).toBe(
      200,
    );
    expect((await upload(visual)).statusCode).toBe(403);
    expect((await configure({ allow_replay: true, allow_visual_replay: false })).statusCode).toBe(
      200,
    );
  } finally {
    await Promise.all([collector.close(), api.close()]);
    await Promise.all([reader.close(op()), writer.close(op())]);
    await db.stop();
  }
});

it('bounds replay uploads per browser origin before a bad request can consume storage', async () => {
  const f = createTestConfiguration(origin);
  f.configuration.projects[0]!.browser_ip_quota = { events_per_second: 0.01, burst: 1 };
  const config = createConfigManager(f.configuration);
  const db = await startPostgres();
  const store = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    nodeId: 'local',
    role: 'collector',
    instanceId: 'quota',
  });
  const collector = createCollector({ config, store });
  try {
    const send = () =>
      inject(collector, { method: 'POST', url: endpoint, headers: { origin }, payload: {} });
    expect((await send()).statusCode).toBe(400);
    const limited = await send();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeTruthy();
  } finally {
    await collector.close();
    await store.close(op());
    await db.stop();
  }
});
