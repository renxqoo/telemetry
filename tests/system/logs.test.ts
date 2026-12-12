import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';
import { createTelemetry } from '../../packages/sdk/src/server.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import type { EventPage, StoredEvent } from '../../packages/protocol/src/types.js';

const url = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!url) throw new Error('Run using bun run test:integration');
const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
fixture.configuration.retention.log_days = 3;
project.policy_mode = 'standard';
project.redact_keys = ['input_text'];
project.service_accounts[0]!.permissions.push('write:traces', 'write:logs');
project.service_accounts[1]!.permissions.push('read:traces', 'read:logs');
function credential(key: string, permission: 'read:events' | 'write:server' | 'read:logs') {
  const secret = randomBytes(32).toString('base64url');
  project.service_accounts.push({
    key_id: key,
    secret_sha256: createHash('sha256').update(secret).digest('hex'),
    environments: ['test'],
    services: ['api'],
    permissions: [permission],
  });
  return key + '.' + secret;
}
const eventReader = credential('isolated', 'read:events');
const eventWriter = credential('legacy', 'write:server');
const logReader = credential('logonly', 'read:logs');
const manager = createConfigManager(fixture.configuration);
const store = (role: 'query' | 'collector') =>
  createPostgresStore({
    connectionString: url!,
    role,
    profile: 'development',
    instanceId: 'log-' + role,
    nodeId: 'local',
  });
const writer = store('collector'),
  reader = store('query');
const collector = createCollector({ config: manager, store: writer });
const api = createQueryApi({
  config: manager,
  store: reader,
  cursorKeys: [{ id: 'log', secret: fixture.cursorSecret }],
});
let endpoint: string, queryUrl: string;
beforeAll(async () => {
  await migrate(url);
  endpoint = await collector.listen({ host: '127.0.0.1', port: 0 });
  queryUrl = await api.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await Promise.all([collector.close(), api.close()]);
  const op = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 3000 };
  await Promise.all([writer.close(op), reader.close(op)]);
});
async function get(path: string, token = fixture.readToken, status = 200) {
  const res = await fetch(queryUrl + '/v1/' + path, {
    headers: { authorization: 'Bearer ' + token },
  });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}
function log(level = 'INFO', name = 'stream.read') {
  return {
    kind: 'log',
    id: randomUUID(),
    occurred_at: new Date().toISOString(),
    level,
    name,
    properties: { input_text: 'private', bytes: 25 },
  };
}
async function post(item: ReturnType<typeof log>, token = fixture.writeToken, browser = false) {
  const payload = {
    schema_version: '1',
    environment: 'test',
    service: browser ? 'web' : 'api',
    release: 'v1',
    build_id: 'test',
    events: [item],
    ...(browser ? { project_key: 'pub_smoke' } : {}),
  };
  return fetch(endpoint + '/v1/ingest/' + (browser ? 'browser' : 'server'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(browser ? { origin: 'http://127.0.0.1:4317' } : { authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(payload),
  });
}
async function cli(argv: string[], token = logReader, base = queryUrl) {
  let output = '',
    errors = '';
  const code = await runCli(argv, {
    env: { TELEMETRY_ENDPOINTS: base, TELEMETRY_TOKEN: token },
    stdout: (s) => {
      output += s;
    },
    stderr: (s) => {
      errors += s;
    },
  });
  expect({ code, errors }).toEqual({ code: 0, errors: '' });
  return output;
}
it('keeps one trace across a streamed response, structured logs, an exception and an event', async () => {
  const client = createTelemetry({
    endpoint,
    writeToken: fixture.writeToken,
    environment: 'test',
    service: 'api',
    projectId: fixture.projectId,
    release: 'v1',
    buildId: 'test',
  });
  const requestId = randomUUID();
  const ids: string[] = [];
  let trace = '',
    span = '';
  try {
    const response = await client.withStreamSpan({ name: 'stream.open' }, (handle) => {
      trace = handle.context.traceId;
      span = handle.context.spanId;
      ids.push(client.info('stream.read', { bytes: 2, input_text: 'private' }, { requestId })!);
      ids.push(client.error('upstream.retry', { attempt: 1 }, { requestId })!);
      ids.push(client.track('stream.started', { ok: true }, { requestId })!);
      ids.push(client.captureError(new Error('controlled'), { requestId })!);
      return new Response('ok');
    });
    expect(await response.text()).toBe('ok');
    const completed = await client.flush({ timeoutMs: 5000 });
    expect(completed.events.acknowledgedIds.sort()).toEqual([...ids].sort());
    expect(completed.traces?.confirmedSpans).toBe(1);
  } finally {
    await client.close();
  }
  const filter = 'environment=test&trace_id=' + trace + '&span_id=' + span;
  const logs: EventPage = await get('logs?' + filter, logReader);
  expect(logs.items.map((x) => x.id).sort()).toEqual(ids.slice(0, 2).sort());
  expect(logs.items.find((x) => x.level === 'INFO')).toMatchObject({
    properties: { bytes: 2, input_text: '[REDACTED]' },
    context: { trace_id: trace, span_id: span, request_id: requestId },
  });
  const errors: EventPage = await get('errors?' + filter);
  expect(errors.items.map((x) => x.id)).toEqual([ids[3]]);
  const events: EventPage = await get('events?' + filter, eventReader);
  expect(events.items.map((x) => x.id)).toEqual([ids[2]]);
  const page = await get('traces/' + trace + '?environment=test');
  expect(page.items).toMatchObject([{ name: 'stream.open', span_id: span }]);
  expect(page.items[0].attributes).toContainEqual({
    key: 'stream.end_reason',
    value: { type: 'string', value: 'completed' },
  });
  const result = JSON.parse(
    await cli([
      'logs',
      'list',
      '--environment',
      'test',
      '--level',
      'ERROR',
      '--request_id',
      requestId,
    ]),
  ) as EventPage;
  expect(result.items.map((x) => x.id)).toEqual([ids[1]]);
  const single = JSON.parse(
    await cli([
      'logs',
      'get',
      '--environment',
      'test',
      '--service',
      'api',
      '--source',
      'server',
      '--id',
      ids[0]!,
    ]),
  ) as StoredEvent;
  expect(single.level).toBe('INFO');
});
it('scopes log reads, replay identity, retention and pagination independently of business events', async () => {
  const first = log('WARN'),
    second = log('WARN');
  expect((await post(first, eventWriter)).status).toBe(403);
  expect((await post(first, fixture.writeToken, true)).status).toBe(403);
  const created = await post(first);
  expect(created.status).toBe(200);
  const receipt = (await created.json()).acknowledged[0];
  expect(Date.parse(receipt.retain_until) - Date.parse(receipt.received_at)).toBe(3 * 86400000);
  expect((await (await post(first)).json()).acknowledged[0]).toEqual({
    ...receipt,
    status: 'already_present',
  });
  expect((await post({ ...first, level: 'ERROR' })).status).toBe(409);
  expect((await post(second)).status).toBe(200);
  const path = 'logs?environment=test&level=WARN&limit=1';
  await get(path, eventReader, 403);
  await get('events?environment=test', logReader, 403);
  await get('logs?environment=test&level=UNKNOWN', logReader, 400);
  await get('events/server/' + first.id + '?environment=test&service=api', eventReader, 404);
  const head: EventPage = await get(path, logReader);
  expect(head.next_cursor).toBeTruthy();
  const cursor = '&cursor=' + encodeURIComponent(head.next_cursor!);
  const tail: EventPage = await get(path + cursor, logReader);
  expect([...head.items, ...tail.items].map((x) => x.id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  expect(tail.next_cursor).toBeNull();
  await get(path.replace('WARN', 'INFO') + cursor, logReader, 400);
});
it('imports mixed NDJSON as separate signal batches and exports correlated log CSV', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-logs-'));
  try {
    const name = 'job.finished',
      rid = randomUUID(),
      item = { ...log('FATAL', name), context: { request_id: rid } };
    const ordinary = {
      id: randomUUID(),
      occurred_at: item.occurred_at,
      kind: 'event',
      name,
      properties: {},
    };
    const source = join(dir, 'input.ndjson'),
      target = join(dir, 'logs.csv');
    await writeFile(source, [item, ordinary].map((x) => JSON.stringify(x)).join('\n'));
    await cli(
      ['import', '--file', source, '--environment', 'test', '--service', 'api'],
      fixture.writeToken,
      endpoint,
    );
    await cli([
      'export',
      '--kind',
      'logs',
      '--format',
      'csv',
      '--environment',
      'test',
      '--request_id',
      rid,
      '--from',
      new Date(Date.now() - 60000).toISOString(),
      '--to',
      new Date(Date.now() + 10).toISOString(),
      '--out',
      target,
    ]);
    const csv = await readFile(target, 'utf8');
    expect(csv).toContain(item.id);
    expect(csv).toContain('FATAL');
    expect(csv).toContain(rid);
    expect(csv).not.toContain(ordinary.id);
    expect(csv).not.toContain('private');
    expect(JSON.parse(await readFile(target + '.manifest.json', 'utf8'))).toMatchObject({
      count: 1,
      complete: true,
      kind: 'logs',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('keeps rejected log fields out of business diagnostics, with opt-in browser logging and isolated strict rules', async () => {
  const strict = structuredClone(fixture.configuration);
  strict.revision++;
  const config = strict.projects[0]!;
  config.policy_mode = 'strict';
  config.browser_keys[0]!.allow_logs = true;
  config.logs = {
    'stream.read': {
      bytes: { type: 'number', nullable: false },
      input_text: { type: 'string', nullable: false },
    },
  };
  manager.update(strict);
  try {
    const invalid = {
      ...log('INFO', 'smoke_event'),
      properties: { bytes: 25, input_text: 'private', private_field: 'x' },
    };
    expect((await post(invalid)).status).toBe(422);
    const diagnostics = await get('diagnostics/rejections?environment=test', eventReader);
    expect(JSON.stringify(diagnostics)).not.toContain('private_field');
    expect(await (await fetch(endpoint + '/metrics')).text()).toContain(
      'telemetry_logs_total{outcome="policy_rejected"} 1\n',
    );
    const browser = log();
    expect((await post(browser, fixture.writeToken, true)).status).toBe(200);
    const stored = await get('logs/browser/' + browser.id + '?environment=test&service=web');
    expect(stored.properties).toEqual({ bytes: 25, input_text: '[REDACTED]' });
  } finally {
    manager.update({ ...fixture.configuration, revision: strict.revision + 1 });
  }
});
