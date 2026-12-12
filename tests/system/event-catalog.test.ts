import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { runCli } from '../../packages/cli/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.policy_mode = 'standard';
project.redact_keys = ['form_value'];
project.browser_keys[0]!.allow_logs = true;
const admin = 'admin.' + randomBytes(32).toString('hex');
const config = createConfigManager(fixture.configuration);
let database: Awaited<ReturnType<typeof startPostgres>>;
let writer: ReturnType<typeof createPostgresStore>;
let reader: ReturnType<typeof createPostgresStore>;
let collector: ReturnType<typeof createCollector>;
let query: ReturnType<typeof createQueryApi>;
let collectorUrl: string;
let queryUrl: string;
const operation = () => ({ deadlineAtMs: Date.now() + 3000, signal: new AbortController().signal });

beforeAll(async () => {
  database = await startPostgres();
  await migrate(database.url);
  const store = (role: 'collector' | 'query') =>
    createPostgresStore({
      connectionString: database.url,
      role,
      profile: 'development',
      instanceId: 'cat-' + role,
      nodeId: 'local',
    });
  writer = store('collector');
  reader = store('query');
  await reader.control!.seedIfEmpty(fixture.configuration, 'bootstrap', operation());
  collector = createCollector({ store: writer, config });
  query = createQueryApi({
    store: reader,
    config,
    cursorKeys: [{ id: 'catalog', secret: fixture.cursorSecret }],
    adminTokenSha256: createHash('sha256').update(admin).digest('hex'),
  });
  collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });
  queryUrl = await query.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  try {
    await Promise.all([collector?.close(), query?.close()]);
    await Promise.all([writer?.close(operation()), reader?.close(operation())]);
  } finally {
    await database?.stop();
  }
});

const text = { type: 'string', nullable: false, required: true };
const click = {
  source: 'browser',
  from: 'element_click',
  match: { element_id: 'checkout' },
  to: 'checkout_click',
};
const events = {
  checkout_click: { element_id: text },
  checkout_seen: {
    element_id: text,
    visible_ratio: { type: 'number', nullable: false, required: true, min: 0, max: 1 },
  },
  fallback: {},
};
const metadata = {
  checkout_click: { display_name: '点击结账', owner: '支付组', trigger: '结账按钮', version: 2 },
};
function item(name: string, properties: Record<string, unknown>) {
  return {
    name,
    kind: 'event',
    id: randomUUID(),
    occurred_at: new Date().toISOString(),
    properties,
    context: { session_id: 'abc' },
  };
}
async function post(items: unknown[], dryRun = false, source = 'browser') {
  return fetch(collectorUrl + '/v1/ingest/' + source + (dryRun ? '?dry_run=true' : ''), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(source === 'browser'
        ? { origin: 'http://127.0.0.1:4317' }
        : { authorization: 'Bearer ' + fixture.writeToken }),
    },
    body: JSON.stringify({
      schema_version: '1',
      environment: 'test',
      service: 'web',
      release: 'v1',
      build_id: 'build',
      events: items,
      ...(source === 'browser' ? { project_key: 'pub_smoke' } : {}),
    }),
  });
}
async function patch(body: unknown, status = 200) {
  const response = await fetch(queryUrl + '/v1/admin/projects/' + fixture.projectId, {
    method: 'PATCH',
    headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(status);
  return result;
}
async function cli(...args: string[]) {
  let out = '',
    err = '';
  const code = await runCli(['projects', ...args], {
    env: { TELEMETRY_TOKEN: admin, TELEMETRY_ENDPOINTS: queryUrl },
    stdout(s) {
      out += s;
    },
    stderr(s) {
      err += s;
    },
  });
  expect(code, err).toBe(0);
  return JSON.parse(out);
}
async function stored(id: string, status = 200) {
  const response = await fetch(
    queryUrl + '/v1/events/browser/' + id + '?environment=test&service=web',
    { headers: { authorization: 'Bearer ' + fixture.readToken } },
  );
  expect(response.status).toBe(status);
  return response.json();
}

it('manages Chinese event definitions and rejects orphaned references without advancing the control revision', async () => {
  const added = await cli(
    'create',
    '--name',
    '支付',
    '--events',
    JSON.stringify(events),
    '--event_metadata',
    JSON.stringify(metadata),
    '--event_mappings',
    JSON.stringify([click]),
  );
  const id = added.project.id;
  expect(await cli('get', '--id', id)).toMatchObject({
    event_metadata: metadata,
    event_mappings: [click],
  });
  const previous = config.status().active_revision;
  await patch({ events, event_metadata: { missing: metadata.checkout_click } }, 400);
  await patch({ events, event_mappings: [{ ...click, to: 'missing' }] }, 400);
  await patch({ events, event_mappings: [{ ...click, match: { form_value: 'value' } }] }, 400);
  await patch({ events, event_mappings: [{ ...click, match: { password: 'value' } }] }, 400);
  await patch(
    { events, event_mappings: [{ ...click, match: { email: 'human@example.com' } }] },
    400,
  );
  await patch({ events, event_mappings: [{ ...click, match: {} }] }, 400);
  await patch({ events, event_mappings: [{ ...click, from: 'checkout_click' }] }, 400);
  await patch({ events, policy_mode: 'strict', event_mappings: [click] }, 400);
  expect(config.status().active_revision).toBe(previous);
  expect((await reader.control!.loadSnapshot(operation()))?.revision).toBe(previous);
});

it('previews one ordered match per original event without crossing signals or changing browser authority', async () => {
  await patch({
    events,
    policy_mode: 'standard',
    event_mappings: [
      click,
      { source: 'browser', from: 'element_click', to: 'fallback' },
      { source: 'browser', from: 'checkout_click', to: 'fallback' },
      {
        source: 'browser',
        from: 'element_expose',
        to: 'checkout_seen',
        match: { element_id: 'checkout', tag: 'button' },
      },
    ],
  });
  const first = item('element_click', {
    element_id: 'checkout',
    tag: 'button',
    form_value: 'private',
  });
  const second = item('element_click', { element_id: 'other' });
  const exposed = item('element_expose', {
    element_id: 'checkout',
    tag: 'button',
    visible_ratio: 0.75,
    duration_ms: 300,
  });
  const unmatched = item('element_expose', { element_id: 'checkout', tag: 'a' });
  const log = { ...first, id: randomUUID(), kind: 'log', level: 'INFO' };
  const error = {
    ...first,
    id: randomUUID(),
    kind: 'error',
    error: { type: 'Error', handled: true, mechanism: 'manual', frames: [] },
  };
  const preview = await (await post([first, second, exposed, unmatched, error], true)).json();
  expect(preview).toMatchObject({
    valid: true,
    source: 'browser',
    accepted_count: 5,
    projected_events: [
      {
        id: first.id,
        name: 'checkout_click',
        properties: { form_value: '[REDACTED]' },
        context: { session_id: 'abc' },
      },
      { name: 'fallback' },
      { name: 'checkout_seen' },
      { name: 'element_expose' },
      { name: 'element_click', kind: 'error' },
    ],
  });
  expect(JSON.stringify(preview)).not.toContain('private');
  await stored(first.id, 404);
  expect(await (await post([log], true)).json()).toMatchObject({
    projected_events: [{ name: 'element_click', kind: 'log' }],
  });
  expect(await (await post([first], true, 'server')).json()).toMatchObject({
    source: 'server',
    projected_events: [{ name: 'element_click' }],
  });
  const invalid = item('element_expose', {
    element_id: 'checkout',
    tag: 'button',
    visible_ratio: 2,
  });
  const rejected = await post([first, invalid]);
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toMatchObject({ error: { items: [{ index: 1, id: invalid.id }] } });
  await stored(first.id, 404);
});

it('matches exact values on server events and distinguishes missing keys from null', async () => {
  await patch({
    policy_mode: 'standard',
    events,
    event_mappings: [
      {
        source: 'server',
        from: 'legacy_checkout',
        match: { flag: false, step: 2, note: null },
        to: 'checkout_click',
      },
    ],
  });
  const properties = { element_id: 'checkout', flag: false, step: 2 };
  const matched = item('legacy_checkout', { ...properties, note: null });
  const missing = item('legacy_checkout', properties);
  const wrongType = item('legacy_checkout', { ...properties, step: '2', note: null });
  expect(await (await post([matched, missing, wrongType], true, 'server')).json()).toMatchObject({
    valid: true,
    source: 'server',
    projected_events: [
      { name: 'checkout_click' },
      { name: 'legacy_checkout' },
      { name: 'legacy_checkout' },
    ],
  });
  expect(await (await post([matched], true)).json()).toMatchObject({
    source: 'browser',
    projected_events: [{ name: 'legacy_checkout' }],
  });
});

it('checks the original type even when a sensitive value would project to a string', async () => {
  await patch({
    policy_mode: 'standard',
    events: { ...events, checkout_click: { element_id: text, form_value: text } },
    event_mappings: [click],
  });
  const invalid = item('element_click', { element_id: 'checkout', form_value: 1 });
  expect(await (await post([invalid], true)).json()).toMatchObject({
    valid: false,
    errors: [{ reason: 'unregistered_event_or_property' }],
    projected_events: [],
  });
  expect((await post([invalid])).status).toBe(422);
  await stored(invalid.id, 404);
  await patch({
    events: {
      ...events,
      checkout_click: { element_id: text, form_value: { type: 'number', nullable: false } },
    },
  });
  expect((await post([invalid])).status).toBe(422);
  await stored(invalid.id, 404);
});

it('preserves the first committed name and raw-payload conflict checks after changing mappings', async () => {
  const identity = fixture.projectId;
  await cli(
    'update',
    '--id',
    identity,
    '--policy_mode',
    'standard',
    '--events',
    JSON.stringify(events),
    '--event_metadata',
    JSON.stringify(metadata),
    '--event_mappings',
    JSON.stringify([click]),
  );
  const revision = String(config.status().active_revision);
  const original = item('element_click', { element_id: 'checkout', form_value: 'private' });
  expect(await (await post([original])).json()).toMatchObject({
    source: 'browser',
    acknowledged: [{ id: original.id, status: 'stored' }],
  });
  await patch({ event_mappings: [{ ...click, to: 'fallback' }] });
  expect(await (await post([original], true)).json()).toMatchObject({
    projected_events: [{ name: 'fallback' }],
  });
  expect(await (await post([original])).json()).toMatchObject({
    acknowledged: [{ id: original.id, status: 'already_present' }],
  });
  expect(await stored(original.id)).toMatchObject({
    name: 'checkout_click',
    source: 'browser',
    policy_version: revision,
    properties: { form_value: '[REDACTED]' },
  });
  expect(
    (await post([{ ...original, properties: { ...original.properties, form_value: 'changed' } }]))
      .status,
  ).toBe(409);
  const next = { ...original, id: randomUUID() };
  expect((await post([next])).status).toBe(200);
  expect(await stored(next.id)).toMatchObject({ name: 'fallback' });
  await patch({ event_mappings: [], event_metadata: {} });
  expect(await (await post([original], true)).json()).toMatchObject({
    projected_events: [{ name: 'element_click' }],
  });
});

it('keeps source checks in strict mode and enforces required target fields for matched events', async () => {
  await patch({
    event_metadata: {},
    policy_mode: 'strict',
    events: {
      element_click: {
        element_id: text,
        flag: { type: 'boolean', nullable: true },
        source_only: { type: 'number', nullable: false },
      },
      checkout_click: {
        element_id: text,
        flag: { type: 'boolean', nullable: true, required: true },
        target_only: { type: 'number', nullable: false },
      },
    },
    event_mappings: [click],
  });
  const missing = item('element_click', { element_id: 'checkout' });
  const preview = await (await post([missing], true)).json();
  expect(preview).toMatchObject({
    valid: false,
    errors: [{ reason: 'missing_required_property' }],
    projected_events: [],
  });
  for (const key of ['source_only', 'target_only']) {
    const extra = item('element_click', { element_id: 'checkout', flag: true, [key]: 0 });
    expect((await post([extra])).status).toBe(422);
  }
  const valid = item('element_click', { element_id: 'checkout', flag: null });
  expect((await post([valid])).status).toBe(200);
  expect(await stored(valid.id)).toMatchObject({ name: 'checkout_click' });
});
