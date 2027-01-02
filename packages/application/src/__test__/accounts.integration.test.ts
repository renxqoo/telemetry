import { randomUUID } from 'node:crypto';
import { createDeviceSync } from '../../../sdk/src/identity/server.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createPostgresStore, migrate, maintain } from '../../../storage-postgres/src/index.js';
import { createCollector, createConfigManager, createQueryApi } from '../index.js';
import { sha256Hex } from '../security.js';
import { inject } from './inject.js';
const f = createTestConfiguration();
const project = f.configuration.projects[0]!;
project.policy_mode = 'standard';
project.redact_keys = ['private_rate'];
project.events.purchase = { plan: { type: 'string', nullable: false } };
project.profile_rules = [
  { event: 'smoke_event', service: 'web', op: 'count', field: 'web_orders' },
  { service: 'api', event: 'purchase', op: 'count', field: 'orders' },
  { service: 'api', event: 'purchase', op: 'first', field: 'first_plan', property: 'plan' },
  { service: 'api', event: 'purchase', op: 'last', field: 'last_plan', property: 'plan' },
  { service: 'api', event: 'purchase', op: 'add', field: 'plans', property: 'plan' },
];
const admin = randomUUID();
const restricted = randomUUID();
project.service_accounts.push({
  ...project.service_accounts[1]!,
  key_id: 'limited',
  permissions: ['read:events', 'admin:control'],
  secret_sha256: sha256Hex(restricted),
  services: ['web'],
});
project.service_accounts[1]!.permissions.push('admin:control');
const other = randomUUID();
f.configuration.projects.push({ ...project, id: other, browser_keys: [], service_accounts: [] });
const config = createConfigManager(f.configuration);
let db: Awaited<ReturnType<typeof startPostgres>>;
let reader: ReturnType<typeof createPostgresStore>;
let writer: ReturnType<typeof createPostgresStore>;
let collector: ReturnType<typeof createCollector>;
let query: ReturnType<typeof createQueryApi>;
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
beforeAll(async () => {
  db = await startPostgres();
  await migrate(db.url);
  const base = { connectionString: db.url, profile: 'development' as const, nodeId: 'n' };
  reader = createPostgresStore({ ...base, role: 'query', instanceId: 'qr' });
  writer = createPostgresStore({ ...base, role: 'collector', instanceId: 'cw' });
  collector = createCollector({ config, store: writer });
  query = createQueryApi({
    config,
    store: reader,
    cursorKeys: [{ id: 'cur', secret: f.cursorSecret }],
    adminTokenSha256: sha256Hex(admin),
  });
});
afterAll(async () => {
  await Promise.all([query?.close(), collector?.close()]);
  await Promise.all([reader?.close(op()), writer?.close(op())]);
  await db?.stop();
});
const scope = { environment: 'test', service: 'api' };
const post = (payload: object, key: string, batch = false) =>
  inject(collector, {
    method: 'POST',
    url: '/v1/profiles/' + (batch ? 'batch' : 'server'),
    headers: { authorization: 'Bearer ' + f.writeToken, 'Idempotency-Key': key },
    payload,
  });
const get = (id: string) =>
  inject(query, {
    url: '/v1/users/' + id + '/profile?environment=test',
    headers: { authorization: 'Bearer ' + f.readToken },
  });
it('replaying one committed increment must not increment twice or accept a different payload', async () => {
  const key = randomUUID();
  const body = { ...scope, user_id: 'buyer', increment: { credits: 3 } };
  const first = await post(body, key);
  expect(first.statusCode).toBe(200);
  await Promise.all([post(body, key), post(body, key)]);
  expect((await get('buyer')).json().properties.credits).toBe(3);
  expect((await post({ ...body, increment: { credits: 4 } }, key)).statusCode).toBe(409);
});

const manage = (change: object, token = f.readToken, projects = [f.projectId]) =>
  inject(query, {
    method: 'POST',
    url: '/v1/accounts/manage',
    headers: { authorization: 'Bearer ' + token },
    payload: { environment: 'test', projects, change },
  });
const read = (input: object, token = f.readToken) =>
  inject(query, {
    method: 'POST',
    url: '/v1/accounts/query',
    headers: { authorization: 'Bearer ' + token },
    payload: { environment: 'test', query: input },
  });
const link = (
  namespace: string,
  external_id: string,
  account_id: string | null,
  expected_account_id: string | null = null,
) => ({ namespace, external_id, account_id, expected_account_id });
const capture = async (
  user_id: string,
  name = 'checkout',
  device_id?: string,
  traffic_type?: string,
) => {
  const id = randomUUID();
  const response = await inject(collector, {
    method: 'POST',
    url: '/v1/ingest/server',
    headers: { authorization: 'Bearer ' + f.writeToken },
    payload: {
      schema_version: '1',
      ...scope,
      release: 'r',
      build_id: 'b',
      events: [
        {
          id,
          kind: 'event',
          name,
          properties: { plan: 'p', traffic_type },
          occurred_at: new Date().toISOString(),
          context: { user_id, device_id },
        },
      ],
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  return id;
};
const timeRange = () => ({
  from: new Date(Date.now() - 60000).toISOString(),
  to: new Date(Date.now() + 60000).toISOString(),
});
async function activity(account_id: string) {
  const result = await read({ action: 'behavior', account_id, ...timeRange() });
  expect(result.statusCode, result.body).toBe(200);
  return result.json();
}
it.each(['automated', 'internal', 'test'])(
  'account preferences exclude %s traffic before ranking',
  async (type) => {
    const id = randomUUID();
    await capture(id);
    await capture(id, 'trial', undefined, type);
    expect(await activity(id)).toMatchObject({
      event_count: 1,
      preferences: [{ name: 'checkout', total: 1 }],
    });
  },
);
it('atomic batch receipts, field expiry, scalar and collection updates preserve historical versions', async () => {
  const uid = 'batch-user';
  const key = randomUUID();
  const at = new Date(Date.now() - 1000).toISOString();
  const entries = [
    {
      ...scope,
      user_id: uid,
      increment: { score: 2 },
      set: { status: 'member', temp: 'gone' },
      expires_at: { temp: at },
      add: { groups: ['a', 'b', 'b'] },
    },
    { ...scope, user_id: uid, remove: { groups: ['a'] }, increment: { score: 2 } },
  ];
  const initial = await post(entries, key, true);
  expect(initial.statusCode, initial.body).toBe(200);
  expect(initial.json().profiles[1]).toMatchObject({
    version: 2,
    properties: { score: 4 },
    collections: { groups: ['b'] },
  });
  expect(initial.json().profiles[0].properties).not.toHaveProperty('temp');
  expect((await post(entries, key, true)).json().profiles).toEqual(initial.json().profiles);
  const first = await read({ action: 'profile', user_id: uid, version: 1 });
  expect(first.json()).toMatchObject({
    actor: 'writer',
    version: 1,
    properties: { score: 2 },
    collections: { groups: ['a', 'b'] },
  });
  const snapshot = new Date().toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const update = await post(
    { ...scope, user_id: uid, set_once: { temp: 'returned' }, set: { status: 'paid' } },
    randomUUID(),
  );
  expect(update.json().profile.properties).toMatchObject({ temp: 'returned', score: 4 });
  const past = await read({ action: 'profile', user_id: uid, as_of: snapshot });
  expect(past.json()).toMatchObject({ version: 2, properties: { score: 4, status: 'member' } });
  expect(
    (
      await post(
        [
          { ...scope, user_id: uid, increment: { score: 9 } },
          { ...scope, user_id: uid, add: { score: ['bad'] } },
        ],
        randomUUID(),
        true,
      )
    ).statusCode,
  ).toBe(400);
  expect((await get(uid)).json()).toMatchObject({
    version: 3,
    properties: { score: 4 },
    collections: { groups: ['b'] },
  });
  expect(
    (
      await post(
        [
          { ...scope, user_id: uid, set: { plan: 'p' } },
          { ...scope, service: 'unauthorized', user_id: uid, set: { plan: 'q' } },
        ],
        randomUUID(),
        true,
      )
    ).statusCode,
  ).toBe(403);
});
it('cross-project links require global trust, project scopes and expected owner checks', async () => {
  const projects = [f.projectId, other];
  const bind = {
    action: 'bind',
    links: [
      link('crm', 'agent', 'tenant'),
      link('billing', 'agent', 'different'),
      { ...link('user', 'local-a', 'tenant'), project_id: f.projectId },
      { ...link('user', 'local-b', 'tenant'), project_id: other },
    ],
  };
  expect((await manage(bind, f.readToken, projects)).statusCode).toBe(403);
  const cross = await manage(bind, admin, projects);
  expect(cross.statusCode, cross.body).toBe(200);
  expect(cross.json().items).toHaveLength(2);
  expect(
    (await read({ action: 'resolve', namespace: 'user', external_id: 'local-b' })).statusCode,
  ).toBe(404);
  expect(
    (await read({ action: 'resolve', namespace: 'user', external_id: 'local-a' })).json()
      .account_id,
  ).toBe('tenant');
  const lookup = { action: 'resolve', namespace: 'crm', external_id: 'agent' };
  expect((await read(lookup)).json().account_id).toBe('tenant');
  expect((await read({ ...lookup, namespace: 'billing' })).json().account_id).toBe('different');
  expect((await read(lookup, 'limited.' + restricted)).statusCode).toBe(403);
  expect((await manage(bind)).statusCode).toBe(400);
  expect((await manage(bind, admin, projects)).statusCode).toBe(409);
  const transfer = await manage({
    action: 'bind',
    links: [link('crm', 'agent', 'transferred', 'tenant')],
  });
  expect(transfer.statusCode, transfer.body).toBe(200);
  expect(
    (await manage({ action: 'undo', change_id: cross.json().change_id }, admin, projects))
      .statusCode,
  ).toBe(409);
  expect((await read(lookup)).json().account_id).toBe('transferred');
  const undo = await manage({ action: 'undo', change_id: transfer.json().change_id });
  expect(undo.statusCode, undo.body).toBe(200);
  expect((await read(lookup)).json().account_id).toBe('tenant');
});
it('merging accounts retains source profiles and event history, splitting restores both owners', async () => {
  await capture('mobile', 'checkout');
  await capture('web', 'checkout');
  for (const user_id of ['mobile', 'web'])
    await post({ ...scope, user_id, set: { title: user_id } }, randomUUID());
  const merge = await manage({ action: 'merge', source: 'mobile', target: 'web' });
  expect(merge.statusCode, merge.body).toBe(200);
  expect((await manage({ action: 'forget', account_id: 'mobile' })).statusCode).toBe(409);
  expect(await activity('web')).toMatchObject({
    event_count: 2,
    preferences: [{ name: 'checkout', total: 2 }],
  });
  expect((await get('mobile')).json()).toMatchObject({
    user_id: 'web',
    properties: { title: 'web' },
  });
  const timeline = await inject(query, {
    url: '/v1/users/web/timeline?environment=test',
    headers: { authorization: 'Bearer ' + f.readToken },
  });
  expect(timeline.json().events).toHaveLength(2);
  const history = await read({ action: 'history', account_id: 'web' });
  expect(history.json().items[0]).toMatchObject({
    actor: 'reader',
    external_id: 'mobile',
    account_id: 'web',
  });
  expect(
    (await manage({ action: 'bind', links: [link('user', 'web', 'mobile')] })).statusCode,
  ).toBe(409);
  expect((await manage({ action: 'undo', change_id: merge.json().change_id })).statusCode).toBe(
    200,
  );
  expect((await activity('web')).event_count).toBe(1);
  expect((await get('mobile')).json().properties.title).toBe('mobile');
});
it('organization CAS, bounded erasure and maintenance do not expose deleted accounts or erase peers', async () => {
  const user_id = 'erase-me';
  const peer = 'keep-me';
  await capture(user_id, 'private', 'phone');
  await capture(peer, 'private', 'another');
  await post({ ...scope, user_id, set: { name: 'abc' } }, randomUUID());
  await post({ ...scope, user_id: peer, set: { plan: 'team' } }, randomUUID());
  const shared = [
    { ...scope, user_id, increment: { balance: 1 } },
    { ...scope, user_id: peer, increment: { balance: 1 } },
  ];
  const key = randomUUID();
  expect((await post(shared, key, true)).statusCode).toBe(200);
  const org = {
    action: 'organization',
    organization_id: 'corp',
    expected_version: 0,
    properties: { tier: 'pro', password: 'test' },
    members: [user_id, peer],
  };
  const created = await manage(org);
  expect(created.statusCode, created.body).toBe(200);
  expect((await manage(org)).statusCode).toBe(409);
  const group = { action: 'organization', organization_id: 'corp' };
  expect((await read(group)).json()).toMatchObject({
    version: 1,
    properties: { tier: 'pro', password: '[REDACTED]' },
    members: [user_id, peer],
  });
  const queued = await manage({ action: 'forget', account_id: user_id });
  expect(queued.statusCode, queued.body).toBe(202);
  const check = { action: 'erasure', job_id: queued.json().items[0].job_id };
  expect((await read(check)).json().status).toBe('queued');
  await maintain(db.url, { batchSize: 1 });
  expect((await read(check)).json().status).toBe('complete');
  expect((await get(user_id)).statusCode).toBe(404);
  expect((await read({ action: 'profile', user_id })).json().items).toEqual([]);
  expect((await activity(user_id)).event_count).toBe(0);
  expect((await activity(peer)).event_count).toBe(1);
  expect((await read(group)).json().members).toEqual([peer]);
  expect((await post(shared, key, true)).statusCode).toBe(410);
  expect((await get(peer)).json().properties.balance).toBe(1);
  await migrate(db.url);
  expect((await get(peer)).json().properties.plan).toBe('team');
});

it('single-project undo must not split a cross-project action even with an administrator token', async () => {
  const projects = [other, f.projectId];
  const bind = await manage(
    { action: 'bind', links: [link('external', 'cross-check', 'shared')] },
    admin,
    projects,
  );
  expect(bind.statusCode).toBe(200);
  const undo = { action: 'undo', change_id: bind.json().change_id };
  const resolve = { action: 'resolve', namespace: 'external', external_id: 'cross-check' };
  expect((await manage(undo)).statusCode).toBe(409);
  expect((await manage(undo, admin)).statusCode).toBe(409);
  expect((await read(resolve)).json().account_id).toBe('shared');
  expect((await manage(undo, admin, projects)).statusCode).toBe(200);
  expect((await read(resolve)).json().account_id).toBeNull();
});
async function forget(account_id: string) {
  const scheduled = await manage({ action: 'forget', account_id });
  expect(scheduled.statusCode).toBe(202);
  await maintain(db.url, { batchSize: 1 });
  expect(
    (await read({ action: 'erasure', job_id: scheduled.json().items[0].job_id })).json().status,
  ).toBe('complete');
}
it('forgetting the previous owner must not destroy the transferred alias or permit an undo to a forgotten account', async () => {
  const root = 'former';
  const current = 'successor';
  const local = 'transferred-local';
  await capture(local);
  const linked = await manage({
    action: 'bind',
    links: [link('crm', 'transferred', root), link('user', local, root)],
  });
  expect(linked.statusCode).toBe(200);
  const transfer = await manage({
    action: 'bind',
    links: [
      link('crm', 'transferred', current, root),
      link('user', local, current, root),
      link('crm', 'unrelated', 'untouched'),
    ],
  });
  expect(transfer.statusCode).toBe(200);
  await forget(root);
  const resolve = { action: 'resolve', namespace: 'crm', external_id: 'transferred' };
  expect((await read(resolve)).json()).toMatchObject({
    account_id: current,
    change_id: transfer.json().change_id,
  });
  expect((await read({ action: 'history', account_id: current })).json().items).toMatchObject([
    { previous_id: null },
    { previous_id: null },
  ]);
  expect((await read({ action: 'history', account_id: root })).json().items).toEqual([]);
  expect((await activity(current)).event_count).toBe(1);
  expect((await manage({ action: 'undo', change_id: transfer.json().change_id })).statusCode).toBe(
    409,
  );
  expect((await read({ ...resolve, external_id: 'unrelated' })).json().account_id).toBe(
    'untouched',
  );
});
it('erasing an active alias must not restore its previous mapping or leave a partially undoable batch', async () => {
  const resolve = { action: 'resolve', namespace: 'vendor', external_id: 'retired' };
  await manage({ action: 'bind', links: [link('vendor', 'retired', 'owner-before')] });
  const linked = await manage({
    action: 'bind',
    links: [
      link('vendor', 'retired', 'retired-owner', 'owner-before'),
      link('vendor', 'surviving', 'survivor'),
    ],
  });
  expect(linked.statusCode).toBe(200);
  await forget('retired-owner');
  expect.soft((await read(resolve)).statusCode).toBe(404);
  expect((await manage({ action: 'undo', change_id: linked.json().change_id })).statusCode).toBe(
    409,
  );
  expect((await read({ ...resolve, external_id: 'surviving' })).json().account_id).toBe('survivor');
  expect(
    (await manage({ action: 'bind', links: [link('vendor', 'retired', 'fresh-root')] })).statusCode,
  ).toBe(200);
  expect((await read(resolve)).json().account_id).toBe('fresh-root');
});
it('scalar increments must not expose or save a project-redacted value in dry-run or write mode', async () => {
  const user_id = 'secret-scope';
  const mutation = { ...scope, user_id, increment: { private_rate: 9020986 } };
  const dry = await inject(collector, {
    method: 'POST',
    url: '/v1/profiles/batch?dry_run=true',
    headers: { authorization: 'Bearer ' + f.writeToken, 'Idempotency-Key': randomUUID() },
    payload: [mutation],
  });
  expect.soft(dry.statusCode).toBe(400);
  expect.soft(dry.body).not.toContain('9020986');
  expect((await post(mutation, randomUUID())).statusCode).toBe(400);
  expect((await get(user_id)).statusCode).toBe(404);
  expect(
    (await post({ ...scope, user_id, increment: { input_tokens: 7 } }, randomUUID())).statusCode,
  ).toBe(200);
  expect((await get(user_id)).json().properties.input_tokens).toBe(7);
});

it('new account targets cannot be existing user aliases and a scoped administrator cannot change the directory', async () => {
  const bind = { action: 'bind', links: [link('user', 'tablet', 'directory-root')] };
  expect((await manage(bind, 'limited.' + restricted)).statusCode).toBe(403);
  const first = await manage(bind);
  expect(first.statusCode).toBe(200);
  const lookup = { action: 'resolve', namespace: 'user', external_id: 'tablet' };
  const at = (await read(lookup)).json().changed_at;
  const conflict = await manage({
    action: 'bind',
    links: [link('crm', 'company', 'tablet'), link('crm', 'other-company', 'unaffected-root')],
  });
  expect(conflict.statusCode).toBe(409);
  expect(
    (await read({ action: 'resolve', namespace: 'crm', external_id: 'other-company' })).statusCode,
  ).toBe(404);
  expect(
    (await manage({ action: 'merge', source: 'unaffected-root', target: 'tablet' })).statusCode,
  ).toBe(409);
  expect(
    (
      await manage({
        action: 'bind',
        links: [link('user', 'tablet', 'new-root', 'directory-root')],
      })
    ).statusCode,
  ).toBe(200);
  expect((await read(lookup)).json().account_id).toBe('new-root');
  expect((await read({ ...lookup, as_of: at })).json().account_id).toBe('directory-root');
});

it('automatic profiles count only fresh explicit server events, preserve receipt atomicity and rank property preferences', async () => {
  const user_id = 'auto-person';
  const item = (plan: string, context: object = { user_id }) => ({
    id: randomUUID(),
    kind: 'event',
    name: 'purchase',
    occurred_at: new Date().toISOString(),
    properties: { plan },
    context,
  });
  const ingest = (events: object[], service = 'api') =>
    inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: { authorization: 'Bearer ' + f.writeToken },
      payload: { schema_version: '1', ...scope, service, release: 'r', build_id: 'b', events },
    });
  const first = item('trial'),
    second = item('plus'),
    third = item('plus');
  const accepted = await ingest([first, second]);
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect((await get(user_id)).json()).toMatchObject({
    version: 1,
    properties: { orders: 2, first_plan: 'trial', last_plan: 'plus' },
    collections: { plans: ['plus', 'trial'] },
  });
  expect((await ingest([first, second])).statusCode).toBe(200);
  expect((await ingest([first, third])).statusCode).toBe(200);
  expect((await ingest([item('ignored', { device_id: 'anonymous' })])).statusCode).toBe(200);
  expect((await get(user_id)).json()).toMatchObject({
    version: 2,
    properties: { orders: 3, first_plan: 'trial', last_plan: 'plus' },
  });
  expect((await read({ action: 'profile', user_id, version: 2 })).json().actor).toBe('auto:writer');
  const preferences = { action: 'behavior', account_id: user_id, ...timeRange() };
  expect((await read({ ...preferences, property: 'plan' })).json().preferences).toEqual([
    { value: 'plus', total: 2 },
    { value: 'trial', total: 1 },
  ]);
  expect((await read({ ...preferences, property: 'private_rate' })).statusCode).toBe(400);
  expect((await ingest([item('ignored', { user_id: 'other-service' })], 'web')).statusCode).toBe(
    200,
  );
  expect((await get('other-service')).statusCode).toBe(404);
  const blocked = 'blocked-auto';
  await post({ ...scope, user_id: blocked, set: { plans: 'wrong-type' } }, randomUUID());
  const conflict = item('new', { user_id: blocked });
  expect((await ingest([conflict])).statusCode).toBe(400);
  expect((await activity(blocked)).event_count).toBe(0);
  await post({ ...scope, user_id: blocked, unset: ['plans'] }, randomUUID());
  expect((await ingest([conflict])).json().acknowledged[0].status).toBe('stored');
});

it('automatic profile configuration rejects unknown catalogs, duplicate destinations and sensitive keys', () => {
  const check = (rules: object[]) =>
    createConfigManager({ ...f.configuration, projects: [{ ...project, profile_rules: rules }] });
  const safe = {
    event: 'purchase',
    service: 'api',
    op: 'first',
    field: 'origin',
    property: 'plan',
  };
  expect(() => check([safe])).not.toThrow();
  for (const override of [
    { service: 'missing' },
    { event: 'missing' },
    { property: 'missing' },
    { field: 'private_rate' },
    { op: 'count' },
  ])
    expect(() => check([{ ...safe, ...override }])).toThrow();
  expect(() => check([safe, safe])).toThrow();
});
it('automatic profiles ignore browser-supplied identities, count concurrent retries once and keep users isolated', async () => {
  const item = (user_id: string) => ({
    id: randomUUID(),
    kind: 'event',
    name: 'smoke_event',
    properties: { action: 'click' },
    occurred_at: new Date().toISOString(),
    context: { user_id },
  });
  const body = {
    schema_version: '1',
    environment: 'test',
    service: 'web',
    release: 'r',
    build_id: 'test',
    events: [item('browser-submitter')],
  };
  const browser = await inject(collector, {
    method: 'POST',
    url: '/v1/ingest/browser',
    headers: { origin: f.configuration.endpoints[0]! },
    payload: { ...body, project_key: 'pub_smoke' },
  });
  expect(browser.statusCode, browser.body).toBe(200);
  expect((await get('browser-submitter')).statusCode).toBe(404);
  const payload = { ...body, events: [item('person-a'), item('person-b'), item('person-a')] };
  const results = await Promise.all(
    [1, 2, 3].map(() =>
      inject(collector, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: { authorization: 'Bearer ' + f.writeToken },
        payload,
      }),
    ),
  );
  expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
  expect((await get('person-a')).json()).toMatchObject({
    version: 1,
    properties: { web_orders: 2 },
  });
  expect((await get('person-b')).json()).toMatchObject({
    version: 1,
    properties: { web_orders: 1 },
  });
});

it.each(['rejected', 'lost_ack', 'late_login', 'late_unavailable'])(
  'property: %s converges anonymous and signed-in UV, and a late callback cannot rebind a retired device',
  async (fault) => {
    const deviceId = randomUUID();
    const userId = randomUUID();
    const name = 'journey_' + fault;
    const sent = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: { origin: f.configuration.endpoints[0]! },
      payload: {
        schema_version: '1',
        environment: 'test',
        service: 'web',
        project_key: 'pub_smoke',
        release: 'r',
        build_id: 'b',
        events: [undefined, userId].map((user_id) => ({
          id: randomUUID(),
          kind: 'event',
          name,
          properties: {},
          occurred_at: new Date().toISOString(),
          context: { device_id: deviceId, user_id },
        })),
      },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    async function report() {
      const result = await inject(query, {
        method: 'POST',
        url: '/v1/analytics/query',
        headers: { authorization: 'Bearer ' + f.readToken },
        payload: {
          environment: 'test',
          kind: 'event',
          event_name: name,
          include_identities: true,
          metric: 'unique_users',
        },
      });
      expect(result.statusCode, result.body).toBe(200);
      return result.json().rows[0];
    }
    expect(await report()).toMatchObject({ event_count: 2, unique_users: 2 });
    const operation = {
      dsn: 'https://' + f.writeToken + '@collector.example/test/web',
      userId,
      deviceId,
      bindingId: randomUUID(),
    };
    async function run(unlink = false) {
      const callbacks: (() => Promise<void>)[] = [];
      const send = createDeviceSync((work) => callbacks.push(work), {
        retryBaseMs: 1,
        maxAttempts: 3,
      });
      send({ ...operation, unlink });
      await callbacks[0]!();
    }
    let calls = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls++;
      if (
        fault === 'late_unavailable' &&
        calls <= 3 &&
        url.endsWith('/server') &&
        typeof init.body === 'string' &&
        !JSON.parse(init.body).unlink
      )
        return new Response(null, { status: 503 });
      if (fault === 'rejected' && calls === 1) return new Response(null, { status: 503 });
      const response = await collector.fetch(new Request(url, init), {
        remoteAddress: '127.0.0.1',
      });
      if (fault === 'lost_ack' && calls === 1) {
        await response.body?.cancel();
        throw new TypeError('response lost');
      }
      return response;
    });
    try {
      if (!fault.startsWith('late_')) {
        await run();
        expect(calls).toBe(2);
        expect((await get(userId)).json().linked_device_ids).toEqual([deviceId]);
        expect(await report()).toMatchObject({ event_count: 2, unique_users: 1 });
      }
      await run(true);
      expect((await get(userId)).json().linked_device_ids).toEqual([]);
      await Promise.all([run(), run()]);
      expect((await get(userId)).json().linked_device_ids).toEqual([]);
      expect(await report()).toMatchObject({ event_count: 2, unique_users: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it('shared browser fingerprints count once in the estimate, never bind accounts, and leave the sample when both devices link', async () => {
  const devices = [randomUUID(), randomUUID()];
  const user_id = randomUUID();
  const fp = 'a'.repeat(64);
  const events = [
    ...devices.map((device_id) => ({ device_id, browser_fingerprint: fp })),
    { user_id },
    { device_id: randomUUID() },
    { device_type: 'bot', device_id: randomUUID() },
    ...['internal', 'test', 'automated'].map(() => ({
      device_id: randomUUID(),
      browser_fingerprint: 'b'.repeat(64),
    })),
  ].map((context, i) => ({
    id: randomUUID(),
    kind: 'event',
    name: 'page_viewed',
    occurred_at: new Date().toISOString(),
    properties: i < 5 ? {} : { traffic_type: ['internal', 'test', 'automated'][i - 5] },
    context: {
      ...context,
      browser_version: '131.0.2.8',
      screen: '1280x960',
      cpu_cores: 8,
      session_id: randomUUID(),
      page_view_id: randomUUID(),
    },
  }));
  const sent = await inject(collector, {
    method: 'POST',
    url: '/v1/ingest/browser',
    headers: { origin: f.configuration.endpoints[0]! },
    payload: {
      schema_version: '1',
      environment: 'test',
      service: 'web',
      project_key: 'pub_smoke',
      release: 'r',
      build_id: 'b',
      events,
    },
  });
  expect(sent.statusCode, sent.body).toBe(200);
  const range = { environment: 'test', service: 'web', ...timeRange() };
  async function analysis(path: string, extras: object = {}) {
    const r = await inject(query, {
      method: 'POST',
      url: '/v1/analytics/' + path,
      headers: { authorization: 'Bearer ' + f.readToken },
      payload: { ...range, ...extras },
    });
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  }
  const grouping = ['ctx.browser_version', 'ctx.screen', 'ctx.cpu_cores'];
  expect(
    (
      await analysis('query', {
        event_name: 'page_viewed',
        group_by: grouping,
        metric: 'unique_users',
      })
    ).rows,
  ).toMatchObject([
    {
      event_count: 4,
      unique_users: 4,
      group: { 'ctx.browser_version': '131.0.2.8', 'ctx.screen': '1280x960', 'ctx.cpu_cores': '8' },
    },
  ]);
  for (const remaining of [2, 1, 0]) {
    const report = await analysis('pages');
    expect(report.totals).toMatchObject({
      values: {
        views: 4,
        visitors: remaining + 2,
        accounts: 1,
        anonymous: remaining + 1,
        anonymous_visitor_estimate: remaining ? 1 : null,
      },
      quality: { anonymous_views: remaining + 1, fingerprinted_views: remaining },
    });
    expect(JSON.stringify(report)).not.toContain(fp);
    if (remaining) {
      const bound = await post(
        { ...scope, user_id, device_id: devices[remaining - 1] },
        randomUUID(),
      );
      expect(bound.statusCode, bound.body).toBe(200);
    }
  }
});

it('property: retiring a device rejects independent late binding keys without changing its history or a new owner', async () => {
  const user_id = randomUUID(),
    device_id = randomUUID(),
    other = randomUUID();
  const link = { ...scope, user_id, device_id };
  const bind = (owner: string) =>
    post({ ...link, user_id: owner, initial_binding: true }, randomUUID());
  expect((await bind(user_id)).statusCode).toBe(200);
  expect((await bind(other)).statusCode).toBe(409);
  expect((await get(user_id)).json().linked_device_ids).toEqual([device_id]);
  expect((await post({ ...link, unlink: true }, randomUUID())).statusCode).toBe(200);
  for (const owner of [user_id, other]) expect((await bind(owner)).statusCode).toBe(409);
  expect((await get(user_id)).json().linked_device_ids).toEqual([]);
  expect((await post({ ...link, user_id: other }, randomUUID())).statusCode).toBe(200);
  expect((await bind(user_id)).statusCode).toBe(409);
  expect((await get(other)).json().linked_device_ids).toEqual([device_id]);
});

it('property: initial binding rejects unrelated writes, missing devices and conflicting actions without creating a profile', async () => {
  const user_id = randomUUID();
  const owner = { ...scope, user_id, initial_binding: true };
  const link = { ...owner, device_id: randomUUID() };
  for (const mutation of [
    owner,
    { ...link, initial_binding: false },
    { ...link, unlink: true },
    { ...link, set: { plan: 'pro' } },
    { ...link, increment: { credits: 1 } },
  ]) {
    expect((await post(mutation, randomUUID())).statusCode).toBe(400);
  }
  expect((await get(user_id)).statusCode).toBe(404);
});
