import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createPostgresStore, migrate } from '../../../storage-postgres/src/index.js';
import { createCollector, createConfigManager, createQueryApi } from '../index.js';
import { sha256Hex } from '../security.js';
import { inject } from './inject.js';

const rules = {
  tags: [
    { name: 'trial', kind: 'profile', property: 'plan', value: 'trial' },
    { name: 'pilot', kind: 'profile', property: 'pilot', value: true },
    {
      name: 'used',
      kind: 'event',
      event_name: 'completed',
      service: 'api',
      source: 'server',
      properties: { ok: true },
      min: 1,
    },
    { name: 'never', kind: 'event', event_name: 'completed', properties: { ok: true }, max: 0 },
    {
      name: 'active',
      kind: 'event',
      event_name: 'completed',
      metric: 'active_days',
      min: 1,
    },
  ],
  segments: [
    { name: 'waiting', all: ['trial', 'never'], none: ['pilot'] },
    { name: 'adopted', any: ['used', 'pilot'] },
  ],
};

const operation = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });

describe('account activity, tags and segments', () => {
  it('keeps inactive accounts, filters by typed event properties and recalculates membership without a write job', async () => {
    const db = await startPostgres();
    const admin = new Client({ connectionString: db.url });
    const fixture = createTestConfiguration();
    const { configuration, projectId, readToken, writeToken, cursorSecret } = fixture;
    const project = configuration.projects[0]!;
    project.policy_mode = 'standard';
    project.environments.push('preview');
    project.service_accounts[0]!.environments.push('preview');
    const secret = randomUUID();
    project.service_accounts.push({
      ...project.service_accounts[1]!,
      key_id: 'scoped',
      secret_sha256: sha256Hex(secret),
      services: ['web'],
    });
    const adminSecret = randomUUID();
    const base = { connectionString: db.url, profile: 'development' as const, nodeId: 'n1' };
    const reader = createPostgresStore({ ...base, role: 'query', instanceId: 'audience-read' });
    const writer = createPostgresStore({
      ...base,
      role: 'collector',
      instanceId: 'audience-write',
    });
    const config = createConfigManager(configuration);
    const query = createQueryApi({
      store: reader,
      config,
      cursorKeys: [{ id: 'c1', secret: cursorSecret }],
      adminTokenSha256: sha256Hex(adminSecret),
    });
    const collector = createCollector({ store: writer, config });
    const mutate = (
      user_id: string,
      set: Record<string, unknown>,
      device_id?: string,
      environment = 'test',
    ) =>
      inject(collector, {
        method: 'POST',
        url: '/v1/profiles/server',
        headers: { authorization: 'Bearer ' + writeToken },
        payload: { schema_version: '1', environment, service: 'api', user_id, set, device_id },
      });
    const capture = async (
      user_id: string | undefined,
      device_id: string,
      ok: unknown,
      service = 'api',
      units?: number,
    ) => {
      const response = await inject(collector, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: { authorization: 'Bearer ' + writeToken },
        payload: {
          schema_version: '1',
          environment: 'test',
          service,
          release: 'v1',
          build_id: 'b1',
          events: [
            {
              id: randomUUID(),
              kind: 'event',
              name: 'completed',
              occurred_at: new Date().toISOString(),
              context: { user_id, device_id },
              properties: { ok, units },
            },
          ],
        },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    const evaluate = (options: Record<string, unknown> = {}, token = readToken) =>
      inject(query, {
        method: 'POST',
        url: '/v1/analytics/audience',
        headers: { authorization: 'Bearer ' + token },
        payload: { environment: 'test', ...options },
      });
    const configure = (audiences: unknown) =>
      inject(query, {
        method: 'PATCH',
        url: '/v1/admin/projects/' + projectId,
        headers: { authorization: 'Bearer ' + adminSecret },
        payload: { audiences },
      });
    try {
      await migrate(db.url);
      await admin.connect();
      await reader.control!.seedIfEmpty(configuration, 'bootstrap', operation());
      const saved = await configure(rules);
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await mutate('anna', { plan: 'trial', pilot: 'true' })).statusCode).toBe(200);
      expect((await mutate('bob', { plan: 'trial', pilot: true })).statusCode).toBe(200);
      expect((await mutate('hidden', { plan: 'trial' }, undefined, 'preview')).statusCode).toBe(
        200,
      );
      await capture(undefined, 'new-device', true);
      await capture(undefined, 'unbound', true);
      expect((await mutate('carol', { plan: 'trial' }, 'new-device')).statusCode).toBe(200);
      await capture('dan', 'd-device', 'true');
      await capture('dan', 'd-device', true, 'web');
      const first = await evaluate({ limit: 2 });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({
        total: 4,
        next_after_user_id: 'bob',
        items: [
          {
            user_id: 'anna',
            event_count: 0,
            active_days: 0,
            first_activity_at: null,
            last_activity_at: null,
            tags: ['trial', 'never'],
            segments: ['waiting'],
          },
          { user_id: 'bob', tags: ['trial', 'pilot', 'never'], segments: ['adopted'] },
        ],
      });
      const next = await evaluate({ ...first.json().range, after_user_id: 'bob', limit: 2 });
      expect(next.json()).toMatchObject({
        total: 4,
        next_after_user_id: null,
        items: [
          {
            user_id: 'carol',
            event_count: 1,
            active_days: 1,
            tags: ['trial', 'used', 'active'],
            segments: ['adopted'],
          },
          { user_id: 'dan', event_count: 2, tags: ['active'], segments: [] },
        ],
      });
      expect((await evaluate({ segment: 'waiting' })).json().total).toBe(1);
      expect((await evaluate({ tag: 'used', segment: 'adopted' })).json().items).toMatchObject([
        { user_id: 'carol' },
      ]);
      await capture('anna', 'a-device', true);
      expect((await evaluate({ segment: 'waiting' })).json()).toMatchObject({
        items: [],
        total: 0,
      });
      expect((await evaluate({ user_id: 'anna' })).json().items).toMatchObject([
        { event_count: 1, segments: ['adopted'] },
      ]);
      expect((await evaluate({}, 'scoped.' + secret)).statusCode).toBe(403);
      expect((await evaluate({}, writeToken)).statusCode).toBe(403);
      expect((await evaluate({ tag: 'unknown' })).statusCode).toBe(400);
      expect((await evaluate({ limit: 201 })).statusCode).toBe(400);
      const audit = await admin.query(
        'SELECT row_count FROM telemetry.query_audit WHERE project_id=$1 ORDER BY created_at',
        [projectId],
      );
      expect(audit.rows.map((r) => r.row_count)).toEqual([2, 2, 1, 1, 0, 1]);
      const metric = (options: Record<string, unknown>, token = readToken) =>
        inject(query, {
          method: 'POST',
          url: '/v1/analytics/query',
          headers: { authorization: 'Bearer ' + token },
          payload: { environment: 'test', segment: 'adopted', ...options },
        });
      const report = await metric({ tag: 'used', compare: 'previous_period' });
      expect(report.statusCode, report.body).toBe(200);
      expect(report.json()).toMatchObject({
        rows: [{ value: 2, unique_users: 2 }],
        previous_period: { rows: [{ value: 0, unique_users: 0 }] },
      });
      expect(
        (await metric({ metric: 'distinct_count', metric_property: 'ok' })).json().rows,
      ).toMatchObject([{ value: 1, event_count: 2 }]);
      expect((await metric({ tag: 'unknown' })).statusCode).toBe(400);
      expect((await metric({ kind: 'error' })).statusCode).toBe(400);
      expect((await metric({}, 'scoped.' + secret)).statusCode).toBe(403);
      expect((await evaluate({ time_zone: 'Moon/Unknown' })).statusCode).toBe(400);
      const dynamic = {
        tags: [
          { name: 'trial', kind: 'profile', property: 'plan', op: 'contains', value: 'ria' },
          { name: 'early', kind: 'list', environment: 'test', user_ids: ['carol', 'outsider'] },
          {
            name: 'sum',
            kind: 'event',
            event_name: 'completed',
            metric: 'sum',
            measure: 'units',
            min: 7,
            window_seconds: 3600,
          },
          {
            name: 'avg',
            kind: 'event',
            event_name: 'completed',
            metric: 'avg',
            measure: 'units',
            min: 3.5,
            max: 3.5,
          },
          {
            name: 'maximum',
            kind: 'event',
            event_name: 'completed',
            metric: 'max',
            measure: 'units',
            min: 5,
          },
          {
            name: 'positive',
            kind: 'event',
            event_name: 'completed',
            where: [{ property: 'units', op: 'between', value: [1, 4] }],
            min: 1,
          },
          {
            name: 'recent',
            kind: 'event',
            event_name: 'completed',
            metric: 'last_age_seconds',
            max: 600,
          },
          {
            name: 'ordered',
            kind: 'sequence',
            steps: ['completed', 'completed', 'completed'],
            window_seconds: 3600,
          },
          {
            name: 'expired',
            kind: 'profile',
            property: 'plan',
            value: 'trial',
            expires_at: '2020-01-01T00:00:00.000Z',
          },
        ],
        segments: [
          { name: 'selected', any: ['@qualified', 'early'], none: ['@outside'] },
          { name: 'outside', none: ['trial'] },
          {
            name: 'qualified',
            all: ['trial', 'avg', 'sum', 'positive', 'maximum', 'ordered', 'recent'],
          },
        ],
      };
      await capture('anna', 'a-device', true, 'api', 2);
      await capture('anna', 'a-device', true, 'api', 5);
      const receipt = await configure(dynamic);
      expect(receipt.statusCode, receipt.body).toBe(200);
      const selected = await evaluate({ segment: 'selected' });
      expect(selected.statusCode, selected.body).toBe(200);
      expect(selected.json()).toMatchObject({
        total: 2,
        items: [
          {
            user_id: 'anna',
            tags: ['trial', 'sum', 'avg', 'maximum', 'positive', 'recent', 'ordered'],
            segments: ['selected', 'qualified'],
          },
          { user_id: 'carol', tags: ['trial', 'early', 'recent'], segments: ['selected'] },
        ],
      });
      expect((await evaluate({ tag: 'early' })).json().total).toBe(2);
      expect(
        (
          await configure({
            tags: [
              {
                kind: 'list',
                environment: 'test',
                user_ids: ['phantom'],
                expires_at: '2020-04-01T00:00:00.000Z',
                name: 'closed',
              },
            ],
            segments: [],
          })
        ).statusCode,
      ).toBe(200);
      expect.soft((await evaluate({ user_id: 'phantom' })).json().items).toEqual([]);
      expect(
        (
          await configure({
            ...dynamic,
            segments: [
              { name: 'a', all: ['@b'] },
              { name: 'b', any: ['@a'] },
            ],
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await configure({
            tags: [{ name: 'missing', kind: 'event', event_name: 'a', metric: 'avg', min: 1 }],
            segments: [],
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await configure({
            tags: [{ name: 'slow', kind: 'trace', min_duration_ms: 100, min: 1 }],
            segments: [],
          })
        ).statusCode,
      ).toBe(200);
      expect((await evaluate({ tag: 'slow' })).statusCode).toBe(403);
      expect((await configure({ tags: [], segments: [] })).statusCode).toBe(200);
      expect((await evaluate({ user_id: 'anna' })).json().items).toMatchObject([
        { tags: [], segments: [] },
      ]);
    } finally {
      await query.close();
      await collector.close();
      await reader.close(operation());
      await writer.close(operation());
      await admin.end();
      await db.stop();
    }
  });
  it.each([
    { tags: [rules.tags[0], rules.tags[0]], segments: [] },
    { tags: [], segments: [{ name: 'bad', any: ['unknown'] }] },
    { tags: [], segments: [{ name: 'bad' }] },
    {
      tags: [{ name: 'bad', kind: 'event', event_name: 'finished', service: 'outside', min: 1 }],
      segments: [],
    },
    {
      tags: [{ name: 'bad', kind: 'event', event_name: 'finished', min: 3, max: 2 }],
      segments: [],
    },
  ])('rejects ambiguous or unusable definitions before activation: %j', (audiences) => {
    const { configuration } = createTestConfiguration();
    const project = configuration.projects[0]!;
    expect(() =>
      createConfigManager({ ...configuration, projects: [{ ...project, audiences }] }),
    ).toThrow();
  });
});
