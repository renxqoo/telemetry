import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';

const origin = 'https://shop.example.com';
const path = '/v1/analytics/heatmap?environment=test&service=web&page_id=shop&columns=4&rows=2';
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 4000 });

it('groups normalized viewport clicks, clamps the far edge and applies per-project analytics and replay budgets', async () => {
  const f = createTestConfiguration(origin),
    g = createTestConfiguration(origin);
  for (const fixture of [f, g]) {
    const p = fixture.configuration.projects[0]!;
    p.policy_mode = 'standard';
    p.browser_keys[0]!.allow_replay = true;
    p.service_accounts[1]!.permissions.push('read:replays');
  }
  const p = f.configuration.projects[0]!,
    other = g.configuration.projects[0]!;
  other.browser_keys[0]!.key = 'pub_second';
  for (const account of other.service_accounts) account.key_id += '2';
  f.configuration.projects.push(other);
  const db = await startPostgres();
  const opts = { connectionString: db.url, profile: 'development' as const, nodeId: 'local' };
  const write = createPostgresStore({ ...opts, role: 'collector', instanceId: 'heat-write' });
  const read = createPostgresStore({ ...opts, role: 'query', instanceId: 'heat-read' });
  const config = createConfigManager(structuredClone(f.configuration));
  const site = createCollector({ config, store: write });
  const api = createQueryApi({
    config,
    store: read,
    cursorKeys: [{ id: 'test', secret: f.cursorSecret }],
  });
  const get = (url: string, token = f.readToken) =>
    api.request(url, { headers: { authorization: 'Bearer ' + token } });
  const envelope = {
    project_key: 'pub_smoke',
    environment: 'test',
    service: 'web',
    schema_version: '1',
  };
  const post = (path: string, payload: unknown) =>
    site.request('/v1/ingest/' + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const now = new Date().toISOString();
  const send = (project_key: string) =>
    post('browser', {
      ...envelope,
      project_key,
      release: '1',
      build_id: 'web',
      events: [
        [0, 0],
        [0.12, 0.4],
        [0.25, 0.5],
        [1, 1],
        [1.1, 0],
        [0, -1],
        ['0', 0],
        [null, 1],
        [0.25, 0.5, 'other'],
      ].map(([x_ratio, y_ratio, page_id = 'shop']) => ({
        id: randomUUID(),
        name: 'interaction_click',
        kind: 'event',
        occurred_at: now,
        properties: { x_ratio, y_ratio, page_id },
        context: {},
      })),
    });
  const replay = (key: string, large = false) =>
    post('replay', {
      ...envelope,
      project_key: key,
      chunk: {
        replay_id: randomUUID(),
        session_id: randomUUID(),
        seq: 0,
        frames: [
          ...Array.from({ length: large ? 3 : 1 }, () => ({
            type: 'layout',
            t: 0,
            width: 100,
            height: 100,
            scroll_x: 0,
            scroll_y: 0,
            boxes: large
              ? Array.from({ length: 150 }, () => ({ kind: 'button', x: 1, y: 2, w: 5, h: 15 }))
              : [],
          })),
          { type: 'end', t: 1 },
        ],
      },
    });
  try {
    await migrate(db.url);
    for (const key of ['pub_smoke', 'pub_second']) {
      const ack = await send(key);
      expect(ack.status, await ack.clone().text()).toBe(200);
    }
    const page = await get(path);
    expect(page.status, await page.clone().text()).toBe(200);
    expect(await page.json()).toMatchObject({
      total: 4,
      cells: [
        { x: 0, y: 0, clicks: 2 },
        { x: 1, y: 1, clicks: 1 },
        { x: 3, y: 1, clicks: 1 },
      ],
    });
    expect((await get(path, f.writeToken)).status).toBe(403);
    for (const suffix of ['&rows=2', '&unknown=yes', '&from=invalid'])
      expect((await get(path + suffix)).status).toBe(400);
    expect((await get(path.replace('rows=2', 'rows=101'))).status).toBe(400);
    expect(
      await (await get(path + '&from=2024-01-01T00:00:00.000Z&to=2024-01-02T00:00:00.000Z')).json(),
    ).toMatchObject({ total: 0, cells: [] });
    const server = await api.listen({ host: '127.0.0.1', port: 0 });
    let output = '';
    const code = await runCli(
      [
        'analytics',
        'heatmap',
        '--environment',
        'test',
        '--service',
        'web',
        '--page_id',
        'shop',
        '--columns',
        '4',
        '--rows',
        '2',
      ],
      {
        env: { NODE_ENV: 'test', TELEMETRY_TOKEN: f.readToken, TELEMETRY_ENDPOINTS: server },
        stdout: (s) => {
          output += s;
        },
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ total: 4 });
    const quota = { per_second: 0.01, burst: 1 };
    p.resource_quotas = other.resource_quotas = {
      analytics: quota,
      replay_chunks: quota,
      replay_reads: quota,
    };
    f.configuration.revision++;
    f.configuration.created_at = new Date().toISOString();
    f.configuration.not_before = f.configuration.created_at;
    config.update(f.configuration);
    const second = g.readToken.replace('reader.', 'reader2.');
    for (const [key, token] of [
      ['pub_smoke', f.readToken],
      ['pub_second', second],
    ]) {
      expect((await get(path, token)).status).toBe(200);
      expect((await get(path, token)).status).toBe(429);
      expect((await replay(key)).status).toBe(200);
      expect((await replay(key)).status).toBe(429);
      const list = '/v1/replays?environment=test&service=web';
      expect((await get(list, token)).status).toBe(200);
      expect((await get(list, token)).status).toBe(429);
      expect((await get('/v1/doctor', token)).status).toBe(200);
    }
    const next = structuredClone(f.configuration);
    next.revision++;
    next.created_at = next.not_before = new Date().toISOString();
    next.projects[0]!.resource_quotas = { replay_bytes: { burst: 32768, per_second: 32768 } };
    config.update(next);
    const accepted = await replay('pub_smoke', true);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const denied = await replay('pub_smoke', true);
    expect(denied.status).toBe(429);
    expect(Number(denied.headers.get('retry-after'))).toBeGreaterThan(0);
    await vi.waitFor(async () => expect((await replay('pub_smoke', true)).status).toBe(200), {
      timeout: 2000,
      interval: 100,
    });
  } finally {
    await Promise.all([api.close(), site.close()]);
    await Promise.all([read.close(op()), write.close(op())]);
    await db.stop();
  }
});
