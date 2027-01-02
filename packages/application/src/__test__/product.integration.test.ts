import { inject } from './inject.js';
import { arb, forAllAsync, samples } from '../../../../tests/support/property.js';
import { startPostgres } from '../../../../tests/support/postgres.js';
import { createHmac, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createAlertWorker,
  createCollector,
  createConfigManager,
  createQueryApi,
  formatAlertPayload,
  validateAlertChannelUrl,
} from '../index.js';
import { sha256Hex } from '../security.js';
import { createPostgresStore, migrate } from '../../../storage-postgres/src/index.js';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';

let database: Awaited<ReturnType<typeof startPostgres>>;

const stores: TelemetryStore[] = [];
const apps: ReturnType<typeof createCollector>[] = [];
const projectId = randomUUID();
const writeSecret = '0123456789abcdef0123456789abcdef';
const readSecret = 'fedcba9876543210fedcba9876543210';
const adminSecret = 'adminsecret0123456789abcdef0123456789';
const cursorKeys = [{ id: 'k1', secret: 'cursor-secret-0123456789abcdef0123456789' }];

const operation = () => ({
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 5000,
});

function makeConfig() {
  const now = new Date().toISOString();
  return {
    schema_version: '2' as const,
    revision: 1,
    created_at: now,
    not_before: now,
    profile: 'development' as const,
    endpoints: ['http://127.0.0.1:4320'],
    trusted_proxies: [],
    limits: {
      max_concurrent: 20,
      request_timeout_ms: 5000,
      body_timeout_ms: 2000,
      shutdown_timeout_ms: 5000,
      latency_buckets_ms: [10, 50, 100, 500, 1000],
      traces: {
        body_bytes: 1048576,
        max_spans: 256,
        max_safe_span_bytes: 262144,
        max_concurrent: 10,
      },
      trace_queries: { page_bytes: 4194304 },
    },
    retention: { event_days: 30, receipt_days: 7, audit_days: 90, trace_days: 30 },
    projects: [
      {
        id: projectId,
        name: 'Standard Demo',
        policy_mode: 'standard' as const,
        redact_keys: ['custom_secret'],
        environments: ['production'],
        services: ['web', 'api'],
        events: {},
        error_policy: { properties: {}, codes: [], safe_messages: [] },
        browser_keys: [
          {
            key: 'pub_demo',
            environment: 'production',
            service: 'web',
            origins: ['https://app.example.com'],
          },
        ],
        service_accounts: [
          {
            key_id: 'writer',
            secret_sha256: sha256Hex(writeSecret),
            environments: ['production'],
            services: ['web', 'api'],
            permissions: ['write:server', 'write:traces'],
          },
          {
            key_id: 'operator',
            secret_sha256: sha256Hex(readSecret),
            environments: ['production'],
            services: ['web', 'api'],
            permissions: [
              'read:events',
              'read:errors',
              'read:traces',
              'manage:issues',
              'manage:alerts',
              'manage:sourcemaps',
              'admin:control',
            ],
          },
        ],
        trace_policy: {
          span_names: [],
          event_names: [],
          scope_names: [],
          scope_versions: [],
          service_versions: [],
          schema_urls: [],
          safe_messages: [],
          resource: {},
          scope: {},
          span: {},
          event: {},
          link: {},
          tracestate_rules: {},
        },
        quota: { events_per_second: 1000, burst: 2000 },
        trace_quota: { spans_per_second: 2000, burst: 4000 },
        query_quota: { requests_per_second: 500, burst: 1000 },
      },
    ],
  };
}

let seq = 0;
function makeStore(role: 'collector' | 'query' | 'worker') {
  const s = createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role,
    instanceId: `app${++seq}`,
    nodeId: 'n1',
  });
  stores.push(s);
  return s;
}

beforeAll(async () => {
  database = await startPostgres();
  await migrate(database.url);
});

afterEach(async () => {
  try {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  } finally {
    await Promise.all(stores.splice(0).map((store) => store.close(operation())));
  }
});
afterAll(async () => {
  await database?.stop();
});

describe('Product HTTP APIs, standard redaction, sourcemaps, control plane, and HA alert worker', () => {
  it.each(samples(4621, 3, (rng) => rng.int(2, 8)))(
    'property: business traffic excludes automation, probes and internal identities before counting %i devices',
    async (n) => {
      const settings = makeConfig();
      settings.projects[0]!.id = randomUUID();
      const blocked = randomUUID(),
        staffDevice = randomUUID(),
        testDevice = randomUUID(),
        qaDevice = randomUUID();
      const config = createConfigManager({
        ...settings,
        projects: settings.projects.map((project) => ({
          ...project,
          traffic_exclusions: {
            production: {
              user_ids: ['operator'],
              device_ids: [blocked],
              test_user_ids: ['qa'],
              test_device_ids: [testDevice],
            },
          },
        })),
      });
      const collector = createCollector({ store: makeStore('collector'), config });
      const query = createQueryApi({ store: makeStore('query'), config, cursorKeys });
      apps.push(collector, query);
      const now = new Date().toISOString();
      const browser = Array.from({ length: n }, () => ({
        user_id: 'unknown',
        device_id: randomUUID(),
      }));
      const send = async (
        source: 'browser' | 'server',
        events: {
          context?: Record<string, string | number>;
          properties?: Record<string, string | number>;
          name?: string;
        }[],
      ) => {
        const r = await inject(collector, {
          method: 'POST',
          url: '/v1/ingest/' + source,
          headers: {
            'content-type': 'application/json',
            ...(source === 'browser'
              ? { origin: 'https://app.example.com' }
              : { authorization: `Bearer writer.${writeSecret}` }),
          },
          payload: {
            schema_version: '1',
            ...(source === 'browser' ? { project_key: 'pub_demo' } : {}),
            environment: 'production',
            service: 'web',
            release: '1',
            build_id: '1',
            events: events.map((e) => ({
              id: randomUUID(),
              occurred_at: now,
              kind: 'event',
              name: 'visit',
              properties: {},
              ...e,
            })),
          },
        });
        expect(r.statusCode).toBe(200);
      };
      await send('browser', [
        { context: { device_id: blocked } },
        { context: { device_id: staffDevice } },
        { context: { device_id: qaDevice } },
        { context: { device_id: testDevice } },
        { context: { user_id: 'qa' } },
        { context: { user_id: 'operator' } },
        ...browser.map((context, i) => ({
          context: {
            ...context,
            user_agent:
              i % 2
                ? 'Mozilla/5.0 (Linux; Android 14; CUBOT/1.0) Mobile Chrome/133'
                : 'Mozilla/5.0 Robot/2.0 Chrome/132',
            page_url: 'https://app.example.com/',
            page_title: 'Product',
            tab_seq: 1,
          },
          properties: { channel: 'internal', amount: n / 1000000 },
        })),
        { context: { device_id: randomUUID() } },
        { context: { session_id: randomUUID() } },
        {
          context: {
            device_id: randomUUID(),
            device_type: 'bot',
            user_id: 'unknown',
            page_url: 'https://app.example.com/',
            page_title: 'Automation',
            tab_seq: 2,
          },
        },
        { properties: { traffic_type: 'test' }, context: { user_id: 'tester' } },
      ]);
      await send('server', [
        {},
        { context: { user_id: 'operator', device_id: staffDevice } },
        { context: { user_id: 'qa', device_id: qaDevice } },
        { name: 'deploy.probe' },
        { properties: { traffic_type: 'internal' }, context: { user_id: 'staff' } },
      ]);
      const historical = [
        'Googlebot/2.1',
        'Mozilla/5.0 HEADLESSCHROME/132',
        'Chrome-Lighthouse',
        'GPTBot/1.1',
        'ClaudeBot/1.0',
        'PerplexityBot/1.0',
        'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)',
        'Baiduspider/2.0',
      ];
      await makeStore('collector').writer.appendBatch(
        {
          scope: {
            projectId: settings.projects[0]!.id,
            environment: 'production',
            service: 'web',
            source: 'browser',
            release: '1',
            buildId: '1',
            policyVersion: '1',
            retentionDays: 30,
            receiptDays: 7,
          },
          events: historical.map((user_agent) => ({
            digest: sha256Hex(user_agent),
            payload: {
              id: randomUUID(),
              kind: 'event',
              name: 'visit',
              occurred_at: now,
              properties: {},
              context: { device_id: randomUUID(), user_agent, device_type: 'desktop' },
            },
          })),
        },
        operation(),
      );
      const read = async (body: Record<string, unknown>) => {
        const r = await inject(query, {
          method: 'POST',
          url: '/v1/analytics/query',
          headers: {
            authorization: `Bearer operator.${readSecret}`,
            'content-type': 'application/json',
          },
          payload: {
            environment: 'production',
            kind: 'event',
            include_identities: true,
            metric: 'avg_per_user',
            ...body,
          },
        });
        expect(r.statusCode).toBe(200);
        return r.json().rows;
      };
      const range = {
        from: new Date(Date.parse(now) - 10000).toISOString(),
        to: new Date(Date.now() + 1).toISOString(),
      };
      const inspect = async (route: string, input: Record<string, unknown> = {}) => {
        const r = await inject(query, {
          method: 'POST',
          url: '/v1/analytics/' + route,
          headers: { authorization: `Bearer operator.${readSecret}` },
          payload: { environment: 'production', ...range, ...input },
        });
        expect.soft(r.statusCode, r.body).toBe(200);
        return r.json();
      };
      const [total] = await read({});
      expect
        .soft(await read({ group_by: ['page_url'] }))
        .toContainEqual(expect.objectContaining({ page_title: 'Product' }));
      expect.soft(total.event_count).toBe(n + 3);
      expect.soft((await inspect('governance')).collection).toMatchObject({
        events: n + 15 + historical.length,
        internal: 5,
        test: 6,
        automated: 1 + historical.length,
        included: n + 3,
      });
      expect.soft(JSON.stringify(await inspect('inventory'))).toContain('deploy.probe');
      expect
        .soft((await read({ metric: 'avg', metric_property: 'amount' }))[0].value)
        .toBeCloseTo(n / 1000000, 9);
      const formula = await inspect('model', {
        model: 'metric',
        operation: 'divide',
        terms: [
          { events: ['visit'], metric: 'identified_count' },
          { events: ['visit'], metric: 'unique_users' },
        ],
      });
      expect.soft(formula).toMatchObject({ terms: [n + 2, 3] });
      expect(total.unique_users).toBe(3);
      expect(total.value).toBeCloseTo((n + 2) / 3);
      expect(total.identities).toEqual({
        accounts: 1,
        anonymous_devices: 1,
        sessions: 1,
        unidentified_events: 1,
      });
      for (const metric of ['distinct_count', 'p50', 'p95', 'p99']) {
        const [row] = await read({ metric, metric_property: 'amount' });
        expect(row.identities).toEqual({
          accounts: 1,
          anonymous_devices: 1,
          sessions: 1,
          unidentified_events: 1,
        });
        expect(row.unique_users).toBe(3);
        expect(row.event_count).toBe(n + 3);
      }
      expect(await read({ group_by: ['account_id'] })).toMatchObject([
        { group: { account_id: 'unknown' }, event_count: n },
      ]);
    },
  );
  it.each([
    ['browser', 'server', 1, 1],
    ['server', 'browser', 1, 1],
    ...samples(806, 3, (rng) =>
      rng.bool()
        ? (['browser', 'server', rng.int(2, 12), rng.int(2, 12)] as const)
        : (['server', 'browser', rng.int(2, 12), rng.int(2, 12)] as const),
    ),
  ] as const)(
    'property: default alert rules exclude browser signals with arrival order %s then %s (%i browser, %i server)',
    async (first, second, browserCount, serverCount) => {
      const settings = makeConfig();
      settings.projects[0]!.id = randomUUID();
      const config = createConfigManager(settings);
      const collector = createCollector({ store: makeStore('collector'), config });
      const query = createQueryApi({ store: makeStore('query'), config, cursorKeys });
      apps.push(collector, query);
      const operator = {
        authorization: `Bearer operator.${readSecret}`,
        'content-type': 'application/json',
      };
      const rules = new Map<string, string>();
      for (const [name, kind, source] of [
        ['trusted_issue', 'new_issue', undefined],
        ['browser_issue', 'new_issue', 'browser'],
        ['trusted_threshold', 'event_threshold', undefined],
      ] as const) {
        const response = await inject(query, {
          method: 'POST',
          url: '/v1/alerts/rules',
          headers: operator,
          payload: {
            name,
            kind,
            environment: 'production',
            service: 'web',
            ...(source ? { source } : {}),
            ...(kind === 'event_threshold' ? { event_name: 'checkout', threshold_value: 1 } : {}),
            channels: [{ type: 'webhook', url: `https://alerts.example.com/${name}` }],
          },
        });
        expect(response.statusCode).toBe(201);
        expect(response.json().source).toBe(source ?? 'server');
        rules.set(name, response.json().id);
      }
      const sent: string[] = [];
      const worker = createAlertWorker({
        store: makeStore('worker'),
        config,
        resolveHost: async () => ['93.184.216.34'],
        fetch: async (target) => {
          sent.push(new URL(target instanceof Request ? target.url : target).pathname);
          return new Response(null, { status: 204 });
        },
      });
      try {
        const expectedDeliveries: string[] = [];
        for (const source of [first, second]) {
          const response = await inject(collector, {
            method: 'POST',
            url: `/v1/ingest/${source}`,
            headers: {
              'content-type': 'application/json',
              ...(source === 'browser'
                ? { origin: 'https://app.example.com' }
                : { authorization: `Bearer writer.${writeSecret}` }),
            },
            payload: {
              schema_version: '1',
              ...(source === 'browser' ? { project_key: 'pub_demo' } : {}),
              environment: 'production',
              service: 'web',
              release: '1',
              build_id: '1',
              events: [
                ...Array.from(
                  { length: source === 'browser' ? browserCount : serverCount },
                  () => ({
                    id: randomUUID(),
                    occurred_at: new Date().toISOString(),
                    kind: 'event',
                    name: 'checkout',
                    properties: {},
                  }),
                ),
                {
                  id: randomUUID(),
                  occurred_at: new Date().toISOString(),
                  kind: 'error',
                  name: 'error',
                  properties: {},
                  error: { type: 'Error', handled: true, mechanism: 'manual', frames: [] },
                },
              ],
            },
          });
          expect(response.statusCode).toBe(200);
          await worker.runOnce();
          if (source === 'browser') expectedDeliveries.push('/browser_issue');
          else expectedDeliveries.push('/trusted_issue', '/trusted_threshold');
          expect(sent).toEqual(expectedDeliveries);
        }

        const result = await inject(query, {
          method: 'POST',
          url: '/v1/analytics/query',
          headers: operator,
          payload: {
            environment: 'production',
            service: 'web',
            event_name: 'checkout',
            metric: 'count',
            filters: [{ field: 'source', op: 'eq', value: 'server' }],
          },
        });
        expect(result.statusCode).toBe(200);
        expect(result.json().rows).toEqual([expect.objectContaining({ value: serverCount })]);

        const changedRule = await inject(query, {
          method: 'PATCH',
          headers: operator,
          url: `/v1/alerts/rules/${rules.get('browser_issue')}?environment=production`,
          payload: { source: 'all' },
        });
        expect(changedRule.statusCode).toBe(200);
        expect(changedRule.json().source).toBe('all');

        const databaseClient = new Client({ connectionString: database.url });
        await databaseClient.connect();
        try {
          await databaseClient.query(
            `INSERT INTO telemetry.alert_outbox
          (id,project_id,environment,service,kind,payload,created_at)
         VALUES ($1::uuid,$2,'production','web','new_issue','{}'::jsonb,clock_timestamp())`,
            [randomUUID(), settings.projects[0]!.id],
          );
        } finally {
          await databaseClient.end();
        }
        sent.length = 0;
        await worker.runOnce();
        expect(sent).toEqual(['/browser_issue']);

        for (const id of rules.values()) {
          const response = await inject(query, {
            method: 'DELETE',
            headers: operator,
            url: `/v1/alerts/rules/${id}?environment=production`,
          });
          expect(response.statusCode).toBe(200);
        }
      } finally {
        await worker.stop();
      }
    },
  );

  it.each([60, 120, 300, ...samples(807, 3, arb.int(61, 580))])(
    'property: crossing a %i second evaluation window cannot cancel an active threshold cooldown',
    async (windowSeconds) => {
      const settings = makeConfig();
      const projectId = randomUUID();
      settings.projects[0]!.id = projectId;
      const config = createConfigManager(settings);
      const store = makeStore('query');
      const access = {
        projectId,
        environment: 'production',
        allowedServices: ['web'],
        actorKeyId: 'operator',
        requestId: randomUUID(),
        queryDigest: '0'.repeat(64),
        auditRetentionDays: 30,
      };
      const rule = await store.alerts!.createRule(
        {
          name: 'Checkout',
          enabled: true,
          kind: 'event_threshold',
          event_name: 'checkout',
          service: 'web',
          threshold_value: 1,
          window_seconds: windowSeconds,
          cooldown_seconds: 600,
          channels: [{ type: 'webhook', url: 'https://hooks.example.com/checkout' }],
        },
        access,
        operation(),
      );
      const boundary = (Math.floor(Date.now() / (windowSeconds * 1000)) + 2) * windowSeconds * 1000;
      let now = boundary - 1;
      let calls = 0;
      const worker = createAlertWorker({
        store: makeStore('worker'),
        config,
        now: () => now,
        resolveHost: async () => ['93.184.216.34'],
        fetch: async () => {
          calls++;
          return new Response(null, { status: 204 });
        },
      });
      const admin = new Client({ connectionString: database.url });
      await admin.connect();
      try {
        await makeStore('collector').writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'production',
              service: 'web',
              source: 'server',
              release: '1',
              buildId: '1',
              policyVersion: '1',
              retentionDays: 30,
              receiptDays: 7,
            },
            events: [
              {
                digest: 'a'.repeat(64),
                payload: {
                  id: randomUUID(),
                  kind: 'event',
                  name: 'checkout',
                  occurred_at: new Date().toISOString(),
                  properties: {},
                },
              },
            ],
          },
          operation(),
        );
        expect((await worker.runOnce()).sent).toBe(1);
        if (windowSeconds === 60) {
          await admin.query(
            "UPDATE telemetry.alert_deliveries SET dedupe_key=$2 WHERE rule_id=$1 AND status='sent'",
            [rule.id, `${rule.kind}:${rule.id}:${Math.floor(now / 60000)}`],
          );
        }
        now = boundary;
        expect((await worker.runOnce()).suppressed).toBe(1);
        expect(calls).toBe(1);
        await admin.query(
          "UPDATE telemetry.alert_deliveries SET cooldown_until=statement_timestamp() WHERE rule_id=$1 AND status='sent'",
          [rule.id],
        );
        expect((await worker.runOnce()).sent).toBe(1);
        expect(calls).toBe(2);
      } finally {
        await worker.stop();
        await admin.end();
        await store.alerts!.deleteRule(rule.id, access, operation());
      }
    },
  );

  it('validates webhook SSRF protection and formats webhook/feishu/dingtalk/slack payloads', () => {
    expect(() => validateAlertChannelUrl('http://127.0.0.1:8080/hook', false)).toThrow();
    expect(() => validateAlertChannelUrl('https://169.254.169.254/latest', false)).toThrow();
    expect(() => validateAlertChannelUrl('https://10.0.0.5/hook', false)).toThrow();
    expect(validateAlertChannelUrl('http://127.0.0.1:8080/hook', true)).toBe(
      'http://127.0.0.1:8080/hook',
    );
    const rule = {
      id: randomUUID(),
      project_id: projectId,
      environment: 'production',
      name: 'Crash Alert',
      enabled: true,
      kind: 'new_issue' as const,
      source: 'server' as const,
      window_seconds: 300,
      cooldown_seconds: 300,
      channels: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const nowMs = 1762000000000;
    const wh = formatAlertPayload(
      { type: 'webhook', url: 'https://hooks.example.com/wh', secret: 'my-secret' },
      rule,
      'Title',
      'Body',
      { k: 1 },
      nowMs,
    );
    const expectedSig = createHmac('sha256', 'my-secret').update(wh.body).digest('hex');
    expect(wh.headers['x-telemetry-signature-256']).toBe(`sha256=${expectedSig}`);

    const feishu = formatAlertPayload(
      { type: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', secret: 'fs' },
      rule,
      'Title',
      'Body',
      {},
      nowMs,
    );
    const feishuJson = JSON.parse(feishu.body) as Record<string, unknown>;
    expect(feishuJson.msg_type).toBe('interactive');
    expect(typeof feishuJson.sign).toBe('string');

    const ding = formatAlertPayload(
      {
        type: 'dingtalk',
        url: 'https://oapi.dingtalk.com/robot/send?access_token=t',
        secret: 'dt',
      },
      rule,
      'Title',
      'Body',
      {},
      nowMs,
    );
    expect(ding.url).toContain('&timestamp=');
    expect(ding.url).toContain('&sign=');

    const slack = formatAlertPayload(
      { type: 'slack', url: 'https://hooks.slack.com/services/T/B/X' },
      rule,
      'Title',
      'Body',
      {},
      nowMs,
    );
    expect(JSON.parse(slack.body).blocks).toHaveLength(2);
  });

  it('completes end-to-end standard ingest, redaction, sourcemap symbolication, issues, analytics, alerts, and admin control plane', async () => {
    const collectorStore = makeStore('collector');
    const queryStore = makeStore('query');
    const workerStore = makeStore('worker');
    const initial = makeConfig();
    await queryStore.control!.seedIfEmpty(initial, 'bootstrap', operation());
    const config = createConfigManager(initial);

    const collector = createCollector({ store: collectorStore, config });
    const queryApi = createQueryApi({
      store: queryStore,
      config,
      cursorKeys,
      adminTokenSha256: sha256Hex(adminSecret),
    });
    apps.push(collector, queryApi);

    const operatorAuth = `Bearer operator.${readSecret}`;
    const writerAuth = `Bearer writer.${writeSecret}`;

    const mapJson = JSON.stringify({
      version: 3,
      sources: ['src/checkout.ts'],
      names: ['submitOrder'],
      mappings: 'AAAAA',
    });
    const uploadRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/sourcemaps',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        service: 'web',
        release: '2.0.0',
        build_id: 'web-build-2',
        file_path: '/assets/app.js',
        map: mapJson,
      },
    });
    expect(uploadRes.statusCode).toBe(200);

    const ruleRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/alerts/rules',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        name: 'New Frontend Crash',
        enabled: true,
        kind: 'new_issue',
        source: 'browser',
        service: 'web',
        window_seconds: 300,
        cooldown_seconds: 600,
        channels: [{ type: 'webhook', url: 'https://alerts.example.com/hook', secret: 's3cr3t' }],
      },
    });
    expect(ruleRes.statusCode).toBe(201);
    const rule = ruleRes.json() as { id: string };

    const errId = randomUUID();
    const nowIso = new Date().toISOString();
    const ingestRes = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: { origin: 'https://app.example.com', 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.0.0',
        build_id: 'web-build-2',
        events: [
          {
            id: randomUUID(),
            occurred_at: nowIso,
            kind: 'event',
            name: 'checkout_clicked',
            properties: {
              plan: 'pro',
              password: 'leaked-password',
              custom_secret: 'my-secret',
              note: 'email alice@example.com',
            },
            context: { user_id: 'u-100' },
          },
          {
            id: errId,
            occurred_at: nowIso,
            kind: 'error',
            name: 'error',
            properties: { step: 'confirm' },
            context: { user_id: 'u-100', route: '/checkout' },
            error: {
              type: 'TypeError',
              code: 'checkout_crash',
              safe_message: 'failed for bob@example.com with sk-1234567890abcdef',
              handled: false,
              mechanism: 'window_error',
              frames: [
                {
                  file: 'https://app.example.com/assets/app.js?token=abc',
                  line: 1,
                  column: 0,
                },
              ],
            },
          },
        ],
      },
    });
    expect(ingestRes.statusCode).toBe(200);

    const errDetailRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/errors/browser/${errId}?environment=production&service=web&symbolicate=true`,
      headers: { authorization: operatorAuth },
    });
    expect(errDetailRes.statusCode).toBe(200);
    const errDetail = errDetailRes.json();
    expect(errDetail.error.safe_message).toBe('failed for [REDACTED_EMAIL] with [REDACTED_KEY]');
    expect(errDetail.error.frames[0]).toEqual({
      file: 'src/checkout.ts',
      function: 'submitOrder',
      line: 1,
      column: 0,
    });

    const eventsRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&name=checkout_clicked',
      headers: { authorization: operatorAuth },
    });
    expect(eventsRes.statusCode).toBe(200);
    const ev = eventsRes.json().items[0];
    expect(ev.properties.password).toBe('[REDACTED]');
    expect(ev.properties.custom_secret).toBe('[REDACTED]');
    expect(ev.properties.note).toBe('email [REDACTED_EMAIL]');

    const issuesRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/issues?environment=production',
      headers: { authorization: operatorAuth },
    });
    expect(issuesRes.statusCode).toBe(200);
    const issuesBody = issuesRes.json();
    expect(issuesBody.items.length).toBe(1);
    const fp = issuesBody.items[0].fingerprint as string;

    const patchRes = await inject(queryApi, {
      method: 'PATCH',
      url: `/v1/issues/${encodeURIComponent(fp)}?environment=production`,
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: { status: 'resolved', resolved_in_release: '2.0.1' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().status).toBe('resolved');

    const deliveredRequests: { url: string; body: string; sig: string | null }[] = [];
    const worker = createAlertWorker({
      store: workerStore,
      config,
      resolveHost: async () => ['93.184.216.34'],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const bodyStr = typeof init?.body === 'string' ? init.body : '';
        deliveredRequests.push({
          url: urlStr,
          body: bodyStr,
          sig: headers.get('x-telemetry-signature-256'),
        });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });
    const runSummary = await worker.runOnce();
    expect(runSummary.sent).toBeGreaterThanOrEqual(1);
    expect(deliveredRequests[0]?.url).toBe('https://93.184.216.34/hook');
    expect(deliveredRequests[0]?.sig).toMatch(/^sha256=[a-f0-9]{64}$/);

    const deliveriesRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/alerts/deliveries?environment=production&rule_id=${rule.id}`,
      headers: { authorization: operatorAuth },
    });
    expect(deliveriesRes.statusCode).toBe(200);
    expect(deliveriesRes.json().items[0].status).toBe('sent');

    const tsRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/timeseries?environment=production&granularity=hour',
      headers: { authorization: operatorAuth },
    });
    expect(tsRes.statusCode).toBe(200);
    expect(tsRes.json().points.length).toBeGreaterThanOrEqual(1);

    const createProjRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/admin/projects',
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        name: 'Billing App',
        environments: ['production'],
        services: ['billing-api'],
      },
    });
    expect(createProjRes.statusCode).toBe(201);
    const createdProj = createProjRes.json().project as { id: string; policy_mode: string };
    expect(createdProj.policy_mode).toBe('standard');

    const saRes = await inject(queryApi, {
      method: 'POST',
      url: `/v1/admin/projects/${createdProj.id}/service-accounts`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        environments: ['production'],
        services: ['billing-api'],
        permissions: ['write:server', 'write:traces'],
      },
    });
    expect(saRes.statusCode).toBe(201);
    const sa = saRes.json() as { token: string; dsn: string };
    expect(sa.token).toContain('.');
    expect(sa.dsn).toContain('production/billing-api');

    const badSaRes = await inject(queryApi, {
      method: 'POST',
      url: `/v1/admin/projects/${createdProj.id}/service-accounts`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        environments: ['production'],
        services: ['billing-api'],
        permissions: ['write:server', 'read:events'],
      },
    });
    expect(badSaRes.statusCode).toBe(400);

    const serverIngestWithNewKey = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: { authorization: `Bearer ${sa.token}`, 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'billing-api',
        release: '1.0.0',
        build_id: 'b1',
        events: [
          {
            id: randomUUID(),
            occurred_at: nowIso,
            kind: 'event',
            name: 'invoice_paid',
            properties: { amount: 99 },
          },
        ],
      },
    });
    expect(serverIngestWithNewKey.statusCode).toBe(200);
    expect(writerAuth).toBeTruthy();

    const issueDetailRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/issues/${encodeURIComponent(fp)}?environment=production&symbolicate=true`,
      headers: { authorization: operatorAuth },
    });
    expect(issueDetailRes.statusCode).toBe(200);
    expect(issueDetailRes.json().recent_events[0].error.frames[0].file).toBe('src/checkout.ts');

    const mapListRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/sourcemaps?service=web&release=2.0.0&build_id=web-build-2',
      headers: { authorization: operatorAuth },
    });
    expect(mapListRes.statusCode).toBe(200);
    expect(mapListRes.json().items.length).toBe(1);

    const mapDelRes = await inject(queryApi, {
      method: 'DELETE',
      url: '/v1/sourcemaps?service=web&release=2.0.0&build_id=web-build-2&file_path=%2Fassets%2Fapp.js',
      headers: { authorization: operatorAuth },
    });
    expect(mapDelRes.statusCode).toBe(200);

    const topRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/top?environment=production&kind=events&limit=10',
      headers: { authorization: operatorAuth },
    });
    expect(topRes.statusCode).toBe(200);
    expect(topRes.json().items[0].key).toBe('checkout_clicked');

    const funnelRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/funnel',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        window_seconds: 3600,
        steps: [{ name: 'checkout_clicked' }, { name: 'error' }],
      },
    });
    expect(funnelRes.statusCode).toBe(200);
    expect(funnelRes.json().steps).toHaveLength(2);

    const retentionRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/retention?environment=production&cohort_event=checkout_clicked&periods=3',
      headers: { authorization: operatorAuth },
    });
    expect(retentionRes.statusCode).toBe(200);
    expect(retentionRes.json().cohorts.length).toBeGreaterThanOrEqual(1);

    const listRulesRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/alerts/rules?environment=production',
      headers: { authorization: operatorAuth },
    });
    expect(listRulesRes.statusCode).toBe(200);
    expect(listRulesRes.json().items.length).toBe(1);

    const getRuleRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/alerts/rules/${rule.id}?environment=production`,
      headers: { authorization: operatorAuth },
    });
    expect(getRuleRes.statusCode).toBe(200);

    const patchRuleRes = await inject(queryApi, {
      method: 'PATCH',
      url: `/v1/alerts/rules/${rule.id}?environment=production`,
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: { name: 'Renamed Crash Rule', cooldown_seconds: 120 },
    });
    expect(patchRuleRes.statusCode).toBe(200);
    expect(patchRuleRes.json().name).toBe('Renamed Crash Rule');

    const testTriggerRes = await inject(queryApi, {
      method: 'POST',
      url: `/v1/alerts/rules/${rule.id}/test?environment=production`,
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {},
    });
    expect(testTriggerRes.statusCode).toBe(200);

    const thresholdRuleRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/alerts/rules',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        name: 'Error Spike',
        enabled: true,
        kind: 'error_threshold',
        source: 'all',
        threshold_value: 1,
        window_seconds: 3600,
        cooldown_seconds: 600,
        channels: [{ type: 'slack', url: 'https://hooks.slack.com/services/T/B/X' }],
      },
    });
    expect(thresholdRuleRes.statusCode).toBe(201);
    const thresholdRule = thresholdRuleRes.json() as { id: string };

    const run2 = await worker.runOnce();
    expect(run2.sent).toBeGreaterThanOrEqual(2);
    const run3 = await worker.runOnce();
    expect(run3.suppressed).toBeGreaterThanOrEqual(1);

    const workerHealth = worker.createHealthApp();
    apps.push(workerHealth);
    expect((await inject(workerHealth, { method: 'GET', url: '/live' })).statusCode).toBe(200);
    expect((await inject(workerHealth, { method: 'GET', url: '/ready' })).statusCode).toBe(200);
    expect((await inject(workerHealth, { method: 'GET', url: '/metrics' })).body).toContain(
      'telemetry_worker_alerts_sent_total',
    );
    worker.start();
    await worker.stop();

    expect(
      (
        await inject(queryApi, {
          method: 'DELETE',
          url: `/v1/alerts/rules/${thresholdRule.id}?environment=production`,
          headers: { authorization: operatorAuth },
        })
      ).statusCode,
    ).toBe(200);

    const getSettingsRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/admin/settings',
      headers: { authorization: `Bearer ${adminSecret}` },
    });
    expect(getSettingsRes.statusCode).toBe(200);
    const patchSettingsRes = await inject(queryApi, {
      method: 'PATCH',
      url: '/v1/admin/settings',
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: { trusted_proxies: ['loopback'] },
    });
    expect(patchSettingsRes.statusCode).toBe(200);

    const listProjRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/admin/projects',
      headers: { authorization: `Bearer ${adminSecret}` },
    });
    expect(listProjRes.statusCode).toBe(200);
    expect(listProjRes.json().items.length).toBe(2);

    const getProjRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/admin/projects/${createdProj.id}`,
      headers: { authorization: `Bearer ${adminSecret}` },
    });
    expect(getProjRes.statusCode).toBe(200);

    const patchProjRes = await inject(queryApi, {
      method: 'PATCH',
      url: `/v1/admin/projects/${createdProj.id}`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: { name: 'Billing Renamed' },
    });
    expect(patchProjRes.statusCode).toBe(200);

    const bkRes = await inject(queryApi, {
      method: 'POST',
      url: `/v1/admin/projects/${createdProj.id}/browser-keys`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        service: 'billing-api',
        origins: ['https://billing.example.com'],
      },
    });
    expect(bkRes.statusCode).toBe(201);
    const bkKey = bkRes.json().key as string;
    expect(
      (
        await inject(queryApi, {
          method: 'DELETE',
          url: `/v1/admin/projects/${createdProj.id}/browser-keys/${encodeURIComponent(bkKey)}`,
          headers: { authorization: `Bearer ${adminSecret}` },
        })
      ).statusCode,
    ).toBe(200);

    const saKeyId = (saRes.json() as { key_id: string }).key_id;
    expect(
      (
        await inject(queryApi, {
          method: 'DELETE',
          url: `/v1/admin/projects/${createdProj.id}/service-accounts/${saKeyId}`,
          headers: { authorization: `Bearer ${adminSecret}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await inject(queryApi, {
          method: 'DELETE',
          url: `/v1/admin/projects/${createdProj.id}`,
          headers: { authorization: `Bearer ${adminSecret}` },
        })
      ).statusCode,
    ).toBe(200);

    const mobileEventId = randomUUID();
    const desktopErrId = randomUUID();
    const ctxNowIso = new Date().toISOString();

    const ctxIngestRes = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://app.example.com',
        'content-type': 'application/json',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.1.0',
        build_id: 'b210',
        events: [
          {
            id: mobileEventId,
            occurred_at: ctxNowIso,
            kind: 'event',
            name: 'page_view',
            properties: {},
            context: {
              device_id: 'dev-http-ios',
              session_id: 'sess-http-1',
              route: '/pricing',
              platform: 'mobile_web',
              device_type: 'mobile',
              os: 'iOS 18',
              browser: 'Safari 18',
              locale: 'zh-CN',
              viewport: '390x844',
            },
          },
          {
            id: desktopErrId,
            occurred_at: ctxNowIso,
            kind: 'error',
            name: 'runtime.error',
            properties: {},
            context: {
              device_id: 'dev-http-mac',
              session_id: 'sess-http-2',
              route: '/pricing',
              platform: 'web',
              device_type: 'desktop',
              os: 'macOS 15',
              browser: 'Chrome 134',
            },
            error: {
              type: 'ReferenceError',
              mechanism: 'window_error',
              handled: false,
              frames: [],
            },
          },
        ],
      },
    });
    expect(ctxIngestRes.statusCode).toBe(200);

    const mobileQuery = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&platform=mobile_web&device_type=mobile&os=iOS&browser=Safari&device_id=dev-http-ios',
      headers: { authorization: operatorAuth },
    });
    expect(mobileQuery.statusCode).toBe(200);
    expect(mobileQuery.json().items.map((i: { id: string }) => i.id)).toEqual([mobileEventId]);

    const badDeviceType = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&device_type=fridge',
      headers: { authorization: operatorAuth },
    });
    expect(badDeviceType.statusCode).toBe(400);

    const errQuery = await inject(queryApi, {
      method: 'GET',
      url: '/v1/errors?environment=production&browser=Chrome&device_id=dev-http-mac',
      headers: { authorization: operatorAuth },
    });
    expect(errQuery.statusCode).toBe(200);
    expect(errQuery.json().items.map((i: { id: string }) => i.id)).toEqual([desktopErrId]);

    const breakdownRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/breakdown?environment=production&dimension=platform&service=web',
      headers: { authorization: operatorAuth },
    });
    expect(breakdownRes.statusCode).toBe(200);
    const breakdownBody = breakdownRes.json() as {
      dimension: string;
      items: { value: string; event_count: number; error_count: number; unique_users: number }[];
    };
    expect(breakdownBody.dimension).toBe('platform');
    expect(breakdownBody.items.some((i) => i.value === 'mobile_web' && i.event_count >= 1)).toBe(
      true,
    );
    expect(breakdownBody.items.some((i) => i.value === 'web' && i.error_count >= 1)).toBe(true);

    const dryRunRes = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/browser?dry_run=true',
      headers: { origin: 'https://app.example.com', 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.1.0',
        build_id: 'b210',
        events: [
          {
            id: randomUUID(),
            occurred_at: ctxNowIso,
            kind: 'event',
            name: 'dry_run_only_event',
            properties: { password: 'should-redact', plan: 'pro' },
          },
        ],
      },
    });
    expect(dryRunRes.statusCode).toBe(200);
    expect(dryRunRes.json().dry_run).toBe(true);
    expect(dryRunRes.json().valid).toBe(true);
    expect(dryRunRes.json().projected_events[0].properties.password).toBe('[REDACTED]');

    const verifyNotStored = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&name=dry_run_only_event',
      headers: { authorization: operatorAuth },
    });
    expect(verifyNotStored.json().items.length).toBe(0);

    const profRes = await inject(collector, {
      method: 'POST',
      url: '/v1/profiles/server',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'web',
        user_id: 'u-http-linked',
        device_id: 'dev-http-ios',
        set: { tier: 'enterprise', password: 'secret' },
        set_once: { first_utm_source: 'google' },
        increment: { score: 10 },
      },
    });
    expect(profRes.statusCode).toBe(200);
    expect(profRes.json().profile.properties.password).toBe('[REDACTED]');
    expect(profRes.json().profile.properties.tier).toBe('enterprise');

    const getProfRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/users/u-http-linked/profile?environment=production',
      headers: { authorization: operatorAuth },
    });
    expect(getProfRes.statusCode).toBe(200);
    expect(getProfRes.json().linked_device_ids).toContain('dev-http-ios');

    const timelineRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/users/dev-http-ios/timeline?environment=production&order=asc',
      headers: { authorization: operatorAuth },
    });
    expect(timelineRes.statusCode).toBe(200);
    expect(timelineRes.json().resolved_user_id).toBe('u-http-linked');
    expect(timelineRes.json().events.some((e: { id: string }) => e.id === mobileEventId)).toBe(
      true,
    );

    const sessQuery = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&session_id=sess-http-1',
      headers: { authorization: operatorAuth },
    });
    expect(sessQuery.statusCode).toBe(200);
    expect(sessQuery.json().items.map((i: { id: string }) => i.id)).toEqual([mobileEventId]);

    const genericQueryRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/query',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        event_name: 'page_view',
        metric: 'unique_users',
        group_by: ['user.tier'],
        filters: [{ field: 'ctx.platform', op: 'eq', value: 'mobile_web' }],
      },
    });
    expect(genericQueryRes.statusCode).toBe(200);
    expect(genericQueryRes.json().rows[0]).toMatchObject({
      group: { 'user.tier': 'enterprise' },
      value: 1,
    });

    const diagRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/diagnostics/rejections?environment=production',
      headers: { authorization: operatorAuth },
    });
    expect(diagRes.statusCode).toBe(200);
    expect(Array.isArray(diagRes.json().items)).toBe(true);

    const p1Now = Date.now();
    const p1Ingest = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: { origin: 'https://app.example.com', 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.2.0',
        build_id: 'web-build-4',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date(p1Now - 8000).toISOString(),
            kind: 'event',
            name: 'view_cart',
            properties: { order_id: 'http-o-1' },
            context: {
              user_id: 'u-p1-http',
              session_id: 'sess-p1-http',
              route: '/cart',
              platform: 'web',
            },
          },
          {
            id: randomUUID(),
            occurred_at: new Date(p1Now - 3000).toISOString(),
            kind: 'event',
            name: 'order_paid',
            properties: { order_id: 'http-o-1', amount: 180 },
            context: {
              user_id: 'u-p1-http',
              session_id: 'sess-p1-http',
              route: '/paid',
              platform: 'web',
            },
          },
        ],
      },
    });
    expect(p1Ingest.statusCode).toBe(200);

    const sqlJsonRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/sql',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        sql: "SELECT name, count(*)::int AS cnt FROM telemetry_events WHERE name='order_paid' GROUP BY 1",
        format: 'json',
      },
    });
    expect(sqlJsonRes.statusCode).toBe(200);
    expect(sqlJsonRes.json().rows[0]).toEqual({ name: 'order_paid', cnt: 1 });

    const sqlCsvRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/sql',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        sql: "SELECT name, count(*)::int AS cnt FROM telemetry_events WHERE name='order_paid' GROUP BY 1",
        format: 'csv',
      },
    });
    expect(sqlCsvRes.statusCode).toBe(200);
    expect(sqlCsvRes.headers['content-type']).toContain('text/csv');
    expect(sqlCsvRes.body).toBe('name,cnt\norder_paid,1\n');

    const sqlBlocked = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/sql',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        sql: 'SELECT * FROM "control_settings"',
      },
    });
    expect(sqlBlocked.statusCode).toBe(400);

    const pathRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/path',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        direction: 'forward',
        mode: 'event',
        anchor_event: 'view_cart',
      },
    });
    expect(pathRes.statusCode).toBe(200);
    expect(pathRes.json().edges[0]).toMatchObject({ from: 'view_cart', to: 'order_paid' });

    const sessionsRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/sessions?environment=production&group_by=platform',
      headers: { authorization: operatorAuth },
    });
    expect(sessionsRes.statusCode).toBe(200);
    expect(sessionsRes.json().summary.total_sessions).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(sessionsRes.json().groups)).toBe(true);

    const distRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/distribution',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        event_name: 'order_paid',
        mode: 'property',
        property: 'amount',
      },
    });
    expect(distRes.statusCode).toBe(200);
    expect(distRes.json().max).toBe(180);
    const accountDist = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/distribution',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        event_name: 'order_paid',
        mode: 'property',
        property: 'amount',
        filters: [{ field: 'account_id', op: 'exists' }],
      },
    });
    expect(accountDist.statusCode, accountDist.body).toBe(200);
    expect(accountDist.json().max).toBe(180);

    const intervalRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/interval',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        start_event: 'view_cart',
        end_event: 'order_paid',
        join_property: 'order_id',
        window_seconds: 3600,
      },
    });
    expect(intervalRes.statusCode).toBe(200);
    expect(intervalRes.json().matched_pairs).toBe(1);
    expect(intervalRes.json().p50_ms).toBe(5000);

    const badDropRule = await inject(queryApi, {
      method: 'POST',
      url: '/v1/alerts/rules',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        name: 'Bad Drop',
        kind: 'event_drop',
        event_name: 'order_paid',
        threshold_value: 150,
        channels: [{ type: 'webhook', url: 'https://alerts.example.com/drop' }],
      },
    });
    expect(badDropRule.statusCode).toBe(400);

    const bizRuleRes = await inject(queryApi, {
      method: 'POST',
      url: '/v1/alerts/rules',
      headers: { authorization: operatorAuth, 'content-type': 'application/json' },
      payload: {
        environment: 'production',
        name: 'Order Paid Spike',
        enabled: true,
        kind: 'event_threshold',
        source: 'all',
        service: 'web',
        event_name: 'order_paid',
        threshold_value: 1,
        window_seconds: 3600,
        cooldown_seconds: 600,
        channels: [{ type: 'webhook', url: 'https://alerts.example.com/biz' }],
      },
    });
    expect(bizRuleRes.statusCode).toBe(201);
    expect(bizRuleRes.json().event_name).toBe('order_paid');

    const bizSent: { url: string; body: Record<string, unknown> }[] = [];
    const bizWorker = createAlertWorker({
      store: workerStore,
      config,
      resolveHost: async () => ['93.184.216.34'],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        bizSent.push({
          url: urlStr,
          body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
            string,
            unknown
          >,
        });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    });
    await bizWorker.runOnce();
    const spikeMsg = bizSent.find((m) => m.url === 'https://93.184.216.34/biz');
    expect(spikeMsg?.body.title).toBe('[Event Spike] Order Paid Spike');
    expect((spikeMsg?.body.details as Record<string, unknown>)?.event_name).toBe('order_paid');

    const geoConfig = createConfigManager({
      ...config.current().value,
      revision: config.current().value.revision + 10,
      trusted_proxies: ['loopback'],
    });
    const geoCollector = createCollector({
      store: collectorStore,
      config: geoConfig,
      geoResolver: () => ({ country: 'SG', region: '01', city: 'Singapore' }),
    });
    apps.push(geoCollector);

    const geoDryRun = await inject(geoCollector, {
      method: 'POST',
      url: '/v1/ingest/browser?dry_run=true',
      headers: {
        origin: 'https://app.example.com',
        'content-type': 'application/json',
        'cf-ipcountry': 'cn',
        'cf-region-code': 'GD',
        'cf-ipcity': 'Shenzhen',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.3.0',
        build_id: 'web-build-5',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'geo_dry_probe',
            properties: {},
          },
        ],
      },
    });
    expect(geoDryRun.statusCode).toBe(200);
    expect(geoDryRun.json().projected_events[0].context).toEqual({
      country: 'CN',
      region: 'GD',
      city: 'Shenzhen',
    });

    const geoFrom = new Date().toISOString();
    const geoEventId = randomUUID();
    const geoIngest = await inject(geoCollector, {
      method: 'POST',
      url: '/v1/ingest/browser',
      headers: {
        origin: 'https://app.example.com',
        'content-type': 'application/json',
        'cf-ipcountry': 'cn',
        'cf-region-code': 'GD',
        'cf-ipcity': 'Shenzhen',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.3.0',
        build_id: 'web-build-5',
        events: [
          {
            id: geoEventId,
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'geo_landing',
            properties: {},
            context: { session_id: 'sess-geo-http-1', user_id: 'u-geo-http' },
          },
        ],
      },
    });
    expect(geoIngest.statusCode).toBe(200);

    const untrustedConfig = createConfigManager({
      ...config.current().value,
      revision: config.current().value.revision + 11,
      trusted_proxies: [],
    });
    const untrustedCollector = createCollector({
      store: collectorStore,
      config: untrustedConfig,
    });
    apps.push(untrustedCollector);

    const spoofBlockedDryRun = await inject(untrustedCollector, {
      method: 'POST',
      url: '/v1/ingest/browser?dry_run=true',
      headers: {
        origin: 'https://app.example.com',
        'content-type': 'application/json',
        'cf-ipcountry': 'US',
        'cf-ipcity': 'SpoofCity',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.3.0',
        build_id: 'web-build-5',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'spoof_probe',
            properties: {},
          },
        ],
      },
    });
    expect(spoofBlockedDryRun.statusCode).toBe(200);
    expect(spoofBlockedDryRun.json().projected_events[0].context).toBeUndefined();

    const resolverDryRun = await inject(geoCollector, {
      method: 'POST',
      url: '/v1/ingest/browser?dry_run=true',
      headers: {
        'x-forwarded-for': '203.0.113.9',
        origin: 'https://app.example.com',
        'content-type': 'application/json',
      },
      payload: {
        schema_version: '1',
        project_key: 'pub_demo',
        environment: 'production',
        service: 'web',
        release: '2.3.0',
        build_id: 'web-build-5',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'resolver_probe',
            properties: {},
          },
        ],
      },
    });
    expect(resolverDryRun.statusCode).toBe(200);
    expect(resolverDryRun.json().projected_events[0].context).toEqual({
      country: 'SG',
      region: '01',
      city: 'Singapore',
    });

    const serverNoAutoGeo = await inject(geoCollector, {
      method: 'POST',
      url: '/v1/ingest/server?dry_run=true',
      headers: {
        authorization: writerAuth,
        'content-type': 'application/json',
        'cf-ipcountry': 'CN',
      },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'web',
        release: '2.3.0',
        build_id: 'web-build-5',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'server_probe',
            properties: {},
          },
        ],
      },
    });
    expect(serverNoAutoGeo.statusCode).toBe(200);
    expect(serverNoAutoGeo.json().projected_events[0].context).toBeUndefined();

    const geoQueryList = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&country=cn&region=GD&city=Shenzhen',
      headers: { authorization: operatorAuth },
    });
    expect(geoQueryList.statusCode).toBe(200);
    expect(geoQueryList.json().items.map((i: { id: string }) => i.id)).toEqual([geoEventId]);

    expect(geoQueryList.json().items[0].context.geo_resolution).toBe('proxy');
    const geoBatch = (contexts: object[], forwarded?: string) =>
      inject(geoCollector, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: {
          origin: 'https://app.example.com',
          'content-type': 'application/json',
          ...(forwarded ? { 'x-forwarded-for': forwarded } : {}),
        },
        payload: {
          schema_version: '1',
          project_key: 'pub_demo',
          environment: 'production',
          service: 'web',
          release: '2.3.0',
          build_id: 'web-build-5',
          events: contexts.map((context) => ({
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'geo_resolved',
            properties: {},
            context,
          })),
        },
      });
    expect((await geoBatch([{ geo_resolution: 'mmdb' }])).statusCode).toBe(400);
    expect(
      (
        await geoBatch(
          [{ city: '203.0.113.9' }, { country: 'US', region: 'CA' }, { city: 'Shanghai' }],
          '203.0.113.9',
        )
      ).statusCode,
    ).toBe(200);
    expect((await geoBatch([{}])).statusCode).toBe(200);
    const locations = await inject(queryApi, {
      method: 'GET',
      url: '/v1/events?environment=production&name=geo_resolved',
      headers: { authorization: operatorAuth },
    });
    expect(locations.statusCode).toBe(200);
    expect(locations.json().items.map((row: { context: object }) => row.context)).toEqual(
      expect.arrayContaining([
        { country: 'SG', region: '01', city: 'Singapore', geo_resolution: 'mmdb' },
        { country: 'US', region: 'CA', geo_resolution: 'reported' },
        { geo_resolution: 'missing_ip' },
        { city: 'Shanghai', geo_resolution: 'conflict' },
      ]),
    );
    expect(JSON.stringify(locations.json())).not.toContain('203.0.113.9');
    const inspection = await inject(queryApi, {
      method: 'POST',
      url: '/v1/analytics/governance',
      headers: { authorization: operatorAuth },
      payload: {
        environment: 'production',
        service: 'web',
        from: geoFrom,
        to: new Date(Date.now() + 1).toISOString(),
      },
    });
    expect(inspection.statusCode).toBe(200);
    expect(inspection.json().geography).toMatchObject({
      browser_events: 5,
      country: 3,
      region: 3,
      city: 3,
      attempted: 4,
      resolved: 2,
      success_rate: 1 / 2,
      sources: { proxy: 1, mmdb: 1, reported: 1, missing_ip: 1, conflict: 1 },
    });
    const geoBreakdownRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/breakdown?environment=production&dimension=country&event_name=geo_landing',
      headers: { authorization: operatorAuth },
    });
    expect(geoBreakdownRes.statusCode).toBe(200);
    expect(geoBreakdownRes.json().items[0]).toMatchObject({ value: 'CN', event_count: 1 });

    const geoSessionsRes = await inject(queryApi, {
      method: 'GET',
      url: '/v1/analytics/sessions?environment=production&group_by=country',
      headers: { authorization: operatorAuth },
    });
    expect(geoSessionsRes.statusCode).toBe(200);
    expect(geoSessionsRes.json().groups.some((g: { value: string }) => g.value === 'CN')).toBe(
      true,
    );

    const patchRequiredRes = await inject(queryApi, {
      method: 'PATCH',
      url: `/v1/admin/projects/${projectId}`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        events: {
          api_request_finalized: {
            api_key_id: { type: 'string', nullable: false, required: true },
            final_status: {
              type: 'string',
              nullable: false,
              required: true,
              values: ['success', 'failed', 'cancelled'],
            },
            input_tokens: { type: 'number', nullable: true, min: 0 },
          },
        },
      },
    });
    expect(patchRequiredRes.statusCode).toBe(200);
    expect(patchRequiredRes.json().events.api_request_finalized.api_key_id.required).toBe(true);

    const missingRequiredId = randomUUID();
    const missingRequiredDryRun = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server?dry_run=true',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'api',
        release: '2.4.0',
        build_id: 'api-build-1',
        events: [
          {
            id: missingRequiredId,
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'api_request_finalized',
            properties: { api_key_id: 'kid_01hxyz' },
          },
        ],
      },
    });
    expect(missingRequiredDryRun.statusCode).toBe(200);
    expect(missingRequiredDryRun.json().valid).toBe(false);
    expect(missingRequiredDryRun.json().errors).toEqual([
      { index: 0, id: missingRequiredId, reason: 'missing_required_property' },
    ]);

    const missingRequiredIngest = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'api',
        release: '2.4.0',
        build_id: 'api-build-1',
        events: [
          {
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'api_request_finalized',
            properties: { api_key_id: 'kid_01hxyz' },
          },
        ],
      },
    });
    expect(missingRequiredIngest.statusCode).toBe(422);

    const rejCheck = await inject(queryApi, {
      method: 'GET',
      url: '/v1/diagnostics/rejections?environment=production',
      headers: { authorization: operatorAuth },
    });
    expect(rejCheck.statusCode).toBe(200);
    expect(
      rejCheck
        .json()
        .items.some(
          (i: { reason: string; event_name?: string }) =>
            i.reason === 'missing_required_property' && i.event_name === 'api_request_finalized',
        ),
    ).toBe(true);

    const billingEventId = randomUUID();
    const customOccurredAt = new Date(Date.now() - 45_000).toISOString();
    const billingPayload = {
      schema_version: '1',
      environment: 'production',
      service: 'api',
      release: '2.4.0',
      build_id: 'api-build-1',
      events: [
        {
          id: billingEventId,
          occurred_at: customOccurredAt,
          kind: 'event',
          name: 'api_request_finalized',
          properties: {
            api_key_id: 'kid_01hxyz',
            final_status: 'success',
            input_tokens: 1520,
            output_tokens: 340,
            api_key: 'sk-live-secret-999999',
          },
          context: { request_id: 'req-finalized-1' },
        },
      ],
    };

    const firstBillingIngest = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: billingPayload,
    });
    expect(firstBillingIngest.statusCode).toBe(200);
    expect(firstBillingIngest.json().acknowledged[0].status).toBe('stored');

    const retryBillingIngest = await inject(collector, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: billingPayload,
    });
    expect(retryBillingIngest.statusCode).toBe(200);
    expect(retryBillingIngest.json().acknowledged[0].status).toBe('already_present');

    const storedBillingRes = await inject(queryApi, {
      method: 'GET',
      url: `/v1/events/server/${billingEventId}?environment=production&service=api`,
      headers: { authorization: operatorAuth },
    });
    expect(storedBillingRes.statusCode).toBe(200);
    expect(storedBillingRes.json().occurred_at).toBe(customOccurredAt);
    expect(storedBillingRes.json().properties).toEqual({
      api_key_id: 'kid_01hxyz',
      final_status: 'success',
      input_tokens: 1520,
      output_tokens: 340,
      api_key: '[REDACTED]',
    });

    const patchHardeningRes = await inject(queryApi, {
      method: 'PATCH',
      url: `/v1/admin/projects/${projectId}`,
      headers: { authorization: `Bearer ${adminSecret}`, 'content-type': 'application/json' },
      payload: {
        browser_ip_quota: { events_per_second: 0.001, burst: 2 },
      },
    });
    expect(patchHardeningRes.statusCode).toBe(200);
    expect(patchHardeningRes.json().browser_ip_quota).toEqual({
      events_per_second: 0.001,
      burst: 2,
    });

    const serverProfileAllowed = await inject(collector, {
      method: 'POST',
      url: '/v1/profiles/server',
      headers: { authorization: writerAuth, 'content-type': 'application/json' },
      payload: {
        schema_version: '1',
        environment: 'production',
        service: 'api',
        user_id: 'u-victim',
        set: { tier: 'verified_server' },
      },
    });
    expect(serverProfileAllowed.statusCode).toBe(200);
    expect(serverProfileAllowed.json().profile.properties.tier).toBe('verified_server');

    const ipLimitedConfig = createConfigManager({
      ...config.current().value,
      revision: config.current().value.revision + 20,
      trusted_proxies: ['loopback'],
    });
    const ipLimitedCollector = createCollector({
      store: collectorStore,
      config: ipLimitedConfig,
    });
    apps.push(ipLimitedCollector);

    const browserBatchForIp = (ipHeader: string, count: number) =>
      inject(ipLimitedCollector, {
        method: 'POST',
        url: '/v1/ingest/browser',
        headers: {
          origin: 'https://app.example.com',
          'content-type': 'application/json',
          'x-forwarded-for': ipHeader,
        },
        payload: {
          schema_version: '1',
          project_key: 'pub_demo',
          environment: 'production',
          service: 'web',
          release: '2.4.0',
          build_id: 'web-build-6',
          events: Array.from({ length: count }, () => ({
            id: randomUUID(),
            occurred_at: new Date().toISOString(),
            kind: 'event',
            name: 'page_viewed',
            properties: {},
          })),
        },
      });

    expect((await browserBatchForIp('203.0.113.10', 2)).statusCode).toBe(200);
    const ipAThrottled = await browserBatchForIp('198.51.100.1, 203.0.113.10', 1);
    expect(ipAThrottled.statusCode).toBe(429);
    expect(ipAThrottled.json().error.code).toBe('quota_exceeded');
    expect((await browserBatchForIp('203.0.113.20', 1)).statusCode).toBe(200);
  });
  it('changing log retention alone preserves a non-default trace lifetime', async () => {
    const store = makeStore('query');
    const initial = await store.control!.seedIfEmpty(makeConfig(), 'bootstrap', operation());
    const config = createConfigManager(initial.config);
    const api = createQueryApi({
      store,
      config,
      cursorKeys,
      adminTokenSha256: sha256Hex(adminSecret),
    });
    apps.push(api);
    const patch = (retention: Record<string, number>) =>
      inject(api, {
        method: 'PATCH',
        url: '/v1/admin/settings',
        headers: { authorization: `Bearer ${adminSecret}` },
        payload: { retention },
      });
    const previous = config.current().value.retention;
    expect((await patch({ ...previous, trace_days: 19 })).statusCode).toBe(200);
    const current = { ...previous, trace_days: 19, log_days: 5 };
    expect((await patch({ log_days: 5 })).statusCode).toBe(200);
    expect((await patch({})).statusCode).toBe(400);
    expect((await store.control!.loadSnapshot(operation()))!.config).toMatchObject({
      retention: current,
    });
    await forAllAsync(
      arb.record({
        days: arb.int(1, 3660),
        field: arb.constantFrom('trace_days' as const, 'log_days' as const),
      }),
      async ({ days, field }) => {
        expect((await patch({ [field]: days })).statusCode).toBe(200);
        current[field] = days;
        const saved = await store.control!.loadSnapshot(operation());
        expect(saved!.config).toMatchObject({ retention: current });
      },
      { seed: 853, runs: 12 },
    );
  });

  it('property: a stale admin snapshot cannot overwrite a newer committed configuration', async () => {
    const queryStore = makeStore('query');
    const initial = await queryStore.control!.seedIfEmpty(makeConfig(), 'bootstrap', operation());
    const config = createConfigManager(initial.config);
    const queryApi = createQueryApi({
      store: queryStore,
      config,
      cursorKeys,
      adminTokenSha256: sha256Hex(adminSecret),
    });
    apps.push(queryApi);
    const staleStore = makeStore('query');
    const staleConfig = createConfigManager(config.current().value);
    const staleApi = createQueryApi({
      store: staleStore,
      config: staleConfig,
      cursorKeys,
      adminTokenSha256: sha256Hex(adminSecret),
    });
    apps.push(staleApi);
    const adminHeaders = { authorization: `Bearer ${adminSecret}` };
    await forAllAsync(
      arb.record({ revisionMarker: arb.int(1, 999), eventDays: arb.int(31, 60) }),
      async ({ revisionMarker, eventDays }) => {
        const before = config.current().value;
        const project = before.projects[0]!;
        const name = `Project at revision ${before.revision}, sample ${revisionMarker}`;
        const change = await inject(queryApi, {
          method: 'PATCH',
          url: `/v1/admin/projects/${project.id}`,
          headers: adminHeaders,
          payload: { name },
        });
        expect(change.statusCode).toBe(200);
        const oldWrite = await inject(staleApi, {
          method: 'PATCH',
          url: '/v1/admin/settings',
          headers: adminHeaders,
          payload: { retention: { ...before.retention, event_days: eventDays } },
        });
        expect(oldWrite.statusCode).toBe(409);
        expect(oldWrite.json().error.code).toBe('config_conflict');
        const latest = (await staleStore.control!.loadSnapshot(operation()))!;
        expect(latest.revision).toBe(before.revision + 1);
        expect(latest.config).toMatchObject({
          projects: [
            expect.objectContaining({ id: project.id, name }),
            ...before.projects.slice(1),
          ],
          retention: before.retention,
        });
        staleConfig.update(latest.config);
        const retry = await inject(staleApi, {
          method: 'PATCH',
          url: '/v1/admin/settings',
          headers: adminHeaders,
          payload: { retention: { ...before.retention, event_days: eventDays } },
        });
        expect(retry.statusCode).toBe(200);
        const saved = (await queryStore.control!.loadSnapshot(operation()))!;
        expect(saved.revision).toBe(before.revision + 2);
        expect(saved.config).toMatchObject({
          projects: [
            expect.objectContaining({ id: project.id, name }),
            ...before.projects.slice(1),
          ],
          retention: { event_days: eventDays },
        });
        config.update(saved.config);
      },
      { seed: 447, runs: 4 },
    );
  });
});
