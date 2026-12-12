import { runCli } from '../../packages/cli/src/index.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../support/config.js';
import { startPostgres } from '../support/postgres.js';

const fixture = createTestConfiguration();
const project = fixture.configuration.projects[0]!;
project.policy_mode = 'standard';
project.redact_keys = ['form_value'];
project.browser_keys[0]!.allow_logs = true;
const inspectorSecret = randomBytes(32).toString('hex');
project.service_accounts.push({
  key_id: 'inspector',
  secret_sha256: createHash('sha256').update(inspectorSecret).digest('hex'),
  permissions: ['read:events', 'admin:control'],
  environments: ['test'],
  services: ['web'],
});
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
      instanceId: 'gov-' + role,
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
async function post(items: unknown[], dryRun = false, source = 'browser', service = 'web') {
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
      service,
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
async function stored(id: string, status = 200) {
  const response = await fetch(
    queryUrl + '/v1/events/browser/' + id + '?environment=test&service=web',
    { headers: { authorization: 'Bearer ' + fixture.readToken } },
  );
  expect(response.status).toBe(status);
  return response.json();
}

const text = { type: 'string', nullable: false } as const;
const number = { type: 'number', nullable: false } as const;
const events = {
  legacy: {},
  order: { price: number, value: number, ref: text, note: text },
  paid: {},
  result: {},
  seen: {},
  read: {},
  buy: {},
};
const mapping = {
  source: 'browser',
  from: 'legacy',
  to: 'order',
  versions: [1],
  target_version: 2,
  transforms: [
    { from: 'cents', to: 'price', type: 'number', scale: 0.01 },
    { from: 'flag', to: 'ok', type: 'boolean' },
  ],
  compute: [{ to: 'value', left: 'price', op: 'multiply', right: 'count' }],
};
const governance = {
  common_properties: { product: 'shop' },
  virtual_events: [
    {
      name: 'paid',
      from: ['order'],
      match: { ok: true },
      compute: [{ to: 'double', left: 'value', op: 'multiply', right: 2 }],
    },
  ],
  deduplicate: [{ name: 'order', key: 'ref' }],
  quality: {
    missing_rate: 0.5,
    type_errors: 1,
    unknown_events: 1,
    unknown_properties: 1,
    deprecated_events: 1,
    invalid_rules: 1,
  },
};
const metadata = {
  legacy: { display_name: '旧订单', compatible_versions: [1], deprecated: true },
  order: { display_name: '订单', compatible_versions: [2] },
};
const legacy = { cents: '1250', count: 3, flag: 'true', event_version: 1, ref: 'shared' };

async function report(
  input: Record<string, unknown> = {},
  status = 200,
  token = fixture.readToken,
) {
  const response = await fetch(queryUrl + '/v1/analytics/governance', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      environment: 'test',
      service: 'web',
      from: new Date(Date.now() - 120000).toISOString(),
      to: new Date(Date.now() + 1000).toISOString(),
      ...input,
    }),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(status);
  return result;
}
it('does not accept unconfigured visual signals as dynamic events', async () => {
  const unconfigured = item('visual_signal', {
    rule_id: 'unconfigured',
    rule_version: 99,
    contents: 'private-form-input',
  });
  expect((await post([unconfigured])).status).toBe(422);
  await stored(unconfigured.id, 404);
});
it('applies versioned transformations safely and keeps the original receipt after a configuration change', async () => {
  await patch({
    events,
    event_metadata: metadata,
    event_mappings: [mapping],
    event_governance: governance,
  });
  const original = item('legacy', legacy);
  const preview = await (await post([original], true)).json();
  expect(preview).toMatchObject({
    valid: true,
    projected_events: [
      {
        name: 'order',
        properties: { price: 12.5, value: 37.5, product: 'shop', ok: true, event_version: 2 },
      },
    ],
  });
  expect(preview.projected_events[0].properties).not.toHaveProperty('cents');
  expect((await post([original])).status).toBe(200);
  await patch({ event_governance: { ...governance, common_properties: { product: 'other' } } });
  expect(await (await post([original])).json()).toMatchObject({
    acknowledged: [{ status: 'already_present' }],
  });
  expect(await stored(original.id)).toMatchObject({
    name: 'order',
    properties: { product: 'shop', value: 37.5 },
  });
  for (const invalid of [
    { cents: '1x' },
    { event_version: 3 },
    { price: 3 },
    { count: undefined },
    { flag: 'maybe' },
    { cents: 'user@example.com' },
  ]) {
    expect((await post([item('legacy', { ...legacy, ...invalid })])).status).toBe(422);
  }
  await patch(
    { event_mappings: [{ ...mapping, transforms: [{ from: 'form_value', to: 'x' }] }] },
    400,
  );
  await patch({ event_governance: { common_properties: { password: 'bad' } } }, 400);
  await patch({ event_metadata: { ...metadata, legacy: { ...metadata.legacy, retired: true } } });
  expect((await post([item('legacy', legacy)])).status).toBe(422);
  await patch({ event_metadata: metadata });
});
it('replays a candidate against committed history, derives virtual events after deduplication and reports quality', async () => {
  await patch({
    events,
    event_governance: governance,
    event_metadata: metadata,
    event_mappings: [],
  });
  const old = item('legacy', { ...legacy, ref: 'second' });
  const current = item('order', {
    price: 12.5,
    value: 37.5,
    ref: 'second',
    ok: true,
    event_version: 2,
  });
  expect((await post([old, item('unlisted', { unlisted_prop: true })])).status).toBe(200);
  expect((await post([current], false, 'server')).status).toBe(200);
  await report({ candidate: { event_mappings: [mapping] } }, 403);
  await report({ service: 'denied' }, 403);
  const input = { candidate: { event_mappings: [mapping] }, include_events: true };
  const result = await report(input, 200, 'inspector.' + inspectorSecret);
  expect(result.impact).toContainEqual(
    expect.objectContaining({ from: 'legacy', to: 'order', count: 1 }),
  );
  expect(result.deduplicated).toBe(1);
  expect(result.events).toContainEqual(
    expect.objectContaining({
      source: 'server',
      name: 'paid',
      properties: expect.objectContaining({ double: 75 }),
    }),
  );
  expect(result.events).not.toContainEqual(expect.objectContaining({ id: old.id }));
  expect(result.alerts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ metric: 'unknown_events' }),
      expect.objectContaining({ metric: 'unknown_properties' }),
      expect.objectContaining({ metric: 'deprecated_events' }),
      expect.objectContaining({ metric: 'missing_rate' }),
    ]),
  );
  expect(await stored(old.id)).toMatchObject({ name: 'legacy' });
  expect(config.current().value.projects[0]?.event_mappings).toEqual([]);
  await patch({ events: { ...events, legacy: { cents: number } } });
  expect((await report()).alerts).toContainEqual(
    expect.objectContaining({ metric: 'type_errors' }),
  );
});

const versions = [
  { version: 1, rules: [] },
  {
    version: 2,
    rules: [
      { id: 'pay', kind: 'form_result', selector: '#pay', to: 'result' },
      { id: 'buy', kind: 'click', selector: '#buy', to: 'buy' },
      { id: 'scroll', kind: 'scroll_depth', selector: 'main', to: 'read', threshold: 75 },
      { id: 'seen', kind: 'visibility', selector: '.banner', to: 'seen', min_duration_ms: 1000 },
    ],
  },
];
async function rules(
  device_id: string,
  version?: number,
  origin = 'http://127.0.0.1:4317',
  status = 200,
) {
  const response = await fetch(collectorUrl + '/v1/browser/rules', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ project_key: 'pub_smoke', device_id, version }),
  });
  expect(response.status).toBe(status);
  if (status === 200) expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  return response.json();
}
it('serves scoped immutable releases, rolls back and never persists form contents', async () => {
  const visual_rules = { active_version: 1, candidate_version: 2, rollout_percent: 100, versions };
  await patch({ events, event_governance: governance, visual_rules });
  await rules('test', 1, 'https://untrusted.example', 403);
  const release = await rules('test', 1);
  expect(release).toMatchObject({
    version: 2,
    changed: true,
    rules: [
      { id: 'pay', selector: '#pay' },
      { id: 'buy' },
      { id: 'scroll', threshold: 75 },
      { id: 'seen', min_duration_ms: 1000 },
    ],
  });
  expect(release.rules[0]).not.toHaveProperty('to');
  expect(await rules('test', 2)).toEqual({ version: 2, changed: false });
  const signal = (rule_id: string, attrs: Record<string, unknown> = {}) =>
    item('visual_signal', { rule_id, rule_version: 2, ...attrs });
  const valid = signal('pay', { success: false });
  expect(
    (
      await post([
        valid,
        signal('buy'),
        signal('scroll', { depth: 80 }),
        signal('seen', { duration_ms: 1100 }),
        signal('buy', { status: 'selector_missing' }),
      ])
    ).status,
  ).toBe(200);
  expect(await stored(valid.id)).toMatchObject({ name: 'result', properties: { success: false } });
  for (const bad of [
    signal('pay', { success: true, content: 'private-form-input' }),
    signal('seen', { duration_ms: 999 }),
    signal('scroll', { depth: 74 }),
    signal('unknown'),
  ]) {
    expect((await post([bad])).status).toBe(422);
  }
  expect((await post([signal('buy')], false, 'server')).status).toBe(422);
  const diagnostics = await reader.diagnostics!.listRejections(
    { limit: 100 },
    {
      projectId: fixture.projectId,
      environment: 'test',
      allowedServices: ['web'],
      allowedKinds: ['event'],
      actorKeyId: 'reader',
      requestId: randomUUID(),
      queryDigest: '0'.repeat(64),
      auditRetentionDays: 1,
      allowWildcardService: false,
    },
    operation(),
  );
  expect(JSON.stringify(diagnostics)).not.toContain('private-form-input');
  expect((await report()).alerts).toContainEqual(
    expect.objectContaining({ metric: 'invalid_rules' }),
  );
  await patch(
    { visual_rules: { ...visual_rules, versions: [versions[0], { version: 2, rules: [] }] } },
    400,
  );
  await patch({ visual_rules: { ...visual_rules, rollout_percent: 50 } });
  const selected = await rules('stable');
  expect(await rules('stable')).toEqual(selected);
  await patch({ visual_rules: { active_version: 1, versions, retained_versions: [2] } });
  expect(await rules('test', 2)).toEqual({ version: 1, changed: true, rules: [] });
  expect(await (await post([valid])).json()).toMatchObject({
    acknowledged: [{ status: 'already_present' }],
  });
});

it('alerts on exact missing-rate and type drift boundaries and surfaces strict rejection shapes', async () => {
  const eventsWithProbe = { ...events, probe: { note: text } };
  await patch({
    policy_mode: 'standard',
    events: eventsWithProbe,
    event_metadata: {},
    event_mappings: [],
    event_governance: {
      quality: { drift_rate: 0.2, missing_rate: 0.2, type_errors: 1, unknown_events: 1 },
    },
  });
  expect(
    (await post(Array.from({ length: 5 }, () => item('probe', { note: 'baseline', variant: 1 }))))
      .status,
  ).toBe(200);
  const start = Date.now() + 10;
  await new Promise((resolve) => setTimeout(resolve, 15));
  const probe = Array.from({ length: 5 }, (_, i) =>
    item('probe', i === 4 ? { variant: 'changed' } : { note: 'value', variant: 1 }),
  );
  expect((await post(probe)).status).toBe(200);
  const range = { from: new Date(start).toISOString(), to: new Date(start + 30000).toISOString() };
  const current = await report(range);
  expect(current.alerts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: 'probe',
        property: 'note',
        metric: 'missing_rate',
        value: 0.2,
      }),
      expect.objectContaining({
        event: 'probe',
        property: 'variant',
        metric: 'drift_rate',
        value: 0.2,
      }),
    ]),
  );
  await patch({
    policy_mode: 'strict',
    events: { ...events, probe: { note: { ...text, required: true } } },
  });
  for (const invalid of [
    item('probe', { note: 10 }),
    item('probe', {}),
    item('probe', { note: 'value', extra: 'secret-input' }),
    item('unknown', {}),
  ])
    expect((await post([invalid])).status).toBe(422);
  const strict = await report(range);
  expect(strict.rejection_samples).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'probe', missing: ['note'] }),
      expect.objectContaining({ name: 'probe', invalid: ['note'] }),
      expect.objectContaining({ name: 'probe', unknown: ['extra'] }),
      expect.objectContaining({ name: 'unknown' }),
    ]),
  );
  expect(JSON.stringify(strict)).not.toContain('secret-input');
  expect(strict.alerts).toContainEqual(expect.objectContaining({ metric: 'type_errors' }));
  await patch({ policy_mode: 'standard' });
});
it('prevents same-version reuse after rollback and rejects invalid selectors', async () => {
  const next = { active_version: 1, versions };
  await patch({ events, visual_rules: next });
  await patch({ visual_rules: { active_version: 1, versions: [versions[0]] } }, 400);
  await patch(
    {
      visual_rules: {
        active_version: 3,
        versions: [
          ...versions,
          {
            version: 3,
            rules: [{ id: 'field', kind: 'click', selector: 'input[value=hidden]', to: 'buy' }],
          },
        ],
      },
    },
    400,
  );
  await patch({
    visual_rules: {
      active_version: 1,
      versions: [
        ...versions,
        {
          version: 3,
          rules: [
            {
              id: 'hero',
              kind: 'exposure',
              selector: '.hero',
              threshold: 0.6,
              min_duration_ms: 600,
              to: 'seen',
            },
          ],
        },
      ],
    },
  });
  const signal = (visible_ratio: number) =>
    item('visual_signal', { rule_id: 'hero', rule_version: 3, duration_ms: 800, visible_ratio });
  expect((await post([signal(0.5)])).status).toBe(422);
  expect((await post([signal(0.7)])).status).toBe(422);
  await patch({
    visual_rules: {
      active_version: 3,
      versions: config.current().value.projects[0]!.visual_rules!.versions,
    },
  });
  expect((await post([signal(0.5)])).status).toBe(422);
  expect((await post([signal(0.7)])).status).toBe(200);
});
it('transforms older versions of the same event once and fails closed on unsafe calculations', async () => {
  const migrate = { ...mapping, from: 'order' };
  await patch({
    events,
    event_metadata: { order: { display_name: '订单', compatible_versions: [1, 2] } },
    event_mappings: [migrate],
    event_governance: {},
  });
  const old = item('order', legacy);
  expect((await post([old])).status).toBe(200);
  expect(await stored(old.id)).toMatchObject({
    name: 'order',
    properties: { price: 12.5, value: 37.5, event_version: 2 },
  });
  const replay = await report({ include_events: true });
  expect(replay.events).toContainEqual(
    expect.objectContaining({
      id: old.id,
      properties: expect.objectContaining({ price: 12.5, value: 37.5 }),
    }),
  );
  await patch({ event_mappings: [{ ...migrate, target_version: 1 }] }, 400);
  await patch({
    event_mappings: [
      { ...migrate, compute: [{ left: 'price', right: 0, to: 'value', op: 'divide' }] },
    ],
  });
  expect((await post([item('order', legacy)])).status).toBe(422);
  await patch({
    event_mappings: [
      { ...migrate, compute: [{ left: 'price', right: 1e300, to: 'value', op: 'multiply' }] },
    ],
  });
  expect((await post([item('order', legacy)])).status).toBe(422);
});
it('uses project CLI JSON and audits all pages of the selected service', async () => {
  async function cli(token: string, args: string[]) {
    let response = '',
      error = '';
    const status = await runCli(args, {
      env: { TELEMETRY_TOKEN: token, TELEMETRY_ENDPOINTS: queryUrl },
      stdout(s) {
        response += s;
      },
      stderr(s) {
        error += s;
      },
    });
    expect(status, error).toBe(0);
    return JSON.parse(response);
  }
  const body = await cli(admin, [
    'projects',
    'update',
    '--id',
    fixture.projectId,
    '--event_governance',
    '{"quality":{"unknown_events":1}}',
    '--event_mappings',
    '[]',
    '--event_metadata',
    '{}',
  ]);
  expect(body.event_governance.quality.unknown_events).toBe(1);
  const from = new Date(Date.now() - 1000).toISOString();
  for (let batch = 0; batch < 26; batch++)
    expect(
      (
        await post(
          Array.from({ length: 20 }, () => item('paged', {})),
          false,
          'server',
          'api',
        )
      ).status,
    ).toBe(200);
  const result = await cli(fixture.readToken, [
    'analytics',
    'governance',
    '--environment',
    'test',
    '--service',
    'api',
    '--from',
    from,
    '--to',
    new Date(Date.now() + 100).toISOString(),
    '--include_events',
    'true',
  ]);
  expect(result.counts).toEqual({ paged: 520 });
  expect(result.total).toBe(520);
  expect(result.events).toHaveLength(500);
  expect(result.events_truncated).toBe(true);
  expect(result.alerts).toContainEqual(
    expect.objectContaining({ metric: 'unknown_events', value: 520 }),
  );
});

it('does not cascade mappings in current-revision reports and forbids virtual event injection', async () => {
  await patch({
    events: { ...events, start: {}, middle: {}, end: {} },
    policy_mode: 'standard',
    event_metadata: {},
    event_mappings: [
      { source: 'browser', from: 'start', to: 'middle' },
      { source: 'browser', from: 'middle', to: 'end' },
    ],
    event_governance: { virtual_events: [{ name: 'paid', from: ['middle'] }] },
  });
  expect((await post([item('paid', {})])).status).toBe(422);
  const first = item('start', {});
  expect((await post([first])).status).toBe(200);
  expect(await stored(first.id)).toMatchObject({ name: 'middle' });
  const result = await report({ include_events: true });
  expect(result.events).toContainEqual(expect.objectContaining({ id: first.id, name: 'middle' }));
  expect(result.events).toContainEqual(expect.objectContaining({ id: first.id, name: 'paid' }));
});
it('validates visual releases on configuration reload as well as HTTP and keeps active revision unchanged', () => {
  const channel = { active_version: 1, versions };
  const original = structuredClone(fixture.configuration);
  original.projects[0]!.events = events;
  original.projects[0]!.visual_rules = channel as NonNullable<typeof project.visual_rules>;
  const manager = createConfigManager(original);
  const updated = structuredClone(original);
  updated.revision++;
  updated.projects[0]!.visual_rules!.versions[1]!.rules = [];
  expect(() => manager.update(updated)).toThrow();
  expect(manager.status().active_revision).toBe(original.revision);
});
