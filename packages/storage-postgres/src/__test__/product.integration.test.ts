import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Client } from 'pg';
import { createPostgresStore, maintain, migrate } from '../index.js';
import { arb, forAllAsync, samples } from '../../../../tests/support/property.js';
import type {
  CanonicalBatch,
  CanonicalSpans,
  ProductAccess,
  TelemetryStore,
} from '../../../storage-contract/src/index.js';

const connectionString = process.env.TELEMETRY_TEST_DATABASE_URL;
if (!connectionString)
  throw new Error('Use the integration runner with TELEMETRY_TEST_DATABASE_URL');

const stores: TelemetryStore[] = [];
const project = randomUUID();
const otherProject = randomUUID();
const operation = (ms = 5000) => ({
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + ms,
});

let instance = 0;
function makeStore(role: 'collector' | 'query' | 'worker') {
  const s = createPostgresStore({
    connectionString: connectionString!,
    profile: 'development',
    role,
    instanceId: `prod${++instance}`,
    nodeId: 'test-node',
  });
  stores.push(s);
  return s;
}

function sampleTrace(projectId: string): CanonicalSpans {
  return {
    projectId,
    environment: 'production',
    allowedServices: ['api'],
    policyVersion: '1',
    retentionDays: 30,
    receiptDays: 7,
    spans: [
      {
        service: 'api',
        digest: '4'.repeat(64),
        payload: {
          trace_id: '11111111111111111111111111111111',
          span_id: 'aaaaaaaaaaaaaaaa',
          parent_span_id: null,
          trace_state: '',
          name: 'POST /orders',
          kind: 2,
          flags: 1,
          status: { code: 1, message: '' },
          start_time_unix_nano: '1000000000',
          end_time_unix_nano: '1150000000',
          duration_ns: '150000000',
          attributes: [],
          events: [],
          links: [],
          dropped_attributes_count: 0,
          dropped_events_count: 0,
          dropped_links_count: 0,
          resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
          scope: {
            name: 'sdk',
            version: '1',
            attributes: [],
            dropped_attributes_count: 0,
            schema_url: '',
          },
          collector_dropped: {},
        },
      },
    ],
  };
}

function issueBatch(
  projectId: string,
  actor: string,
  keys: readonly string[],
  copies: number,
): CanonicalBatch {
  return {
    scope: {
      projectId,
      environment: 'production',
      service: 'api',
      source: 'browser',
      release: 'v1',
      buildId: 'b1',
      policyVersion: '1',
      retentionDays: 30,
      receiptDays: 7,
    },
    events: keys.flatMap((key) =>
      Array.from({ length: copies }, () => ({
        payload: {
          id: randomUUID(),
          occurred_at: new Date().toISOString(),
          kind: 'error' as const,
          name: 'error',
          properties: {},
          context: { [key]: actor },
          error: { type: 'Failure', handled: false, mechanism: 'manual' as const, frames: [] },
        },
        digest: '1'.repeat(64),
        fingerprint: 'v2:scope',
      })),
    ),
  };
}

function access(projectId: string = project, services = ['api', 'web']): ProductAccess {
  return {
    projectId,
    environment: 'production',
    allowedServices: services,
    actorKeyId: 'reader-key',
    requestId: randomUUID(),
    queryDigest: '0'.repeat(64),
    auditRetentionDays: 30,
  };
}

beforeAll(async () => {
  await migrate(connectionString!);
});

afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close(operation())));
});

describe('PostgreSQL product storage capabilities', () => {
  it.each(['event', 'error', 'span'] as const)(
    'property: %s outside [from,to) cannot contribute to top, counts or UV even within one UTC hour',
    async (kind) => {
      const collector = makeStore('collector');
      const analytics = makeStore('query').analytics!;
      const projectId = randomUUID();
      const account = access(projectId);
      let received: number;
      if (kind === 'span') {
        const trace = sampleTrace(projectId);
        trace.spans[0]!.payload.status.code = 2;
        await collector.traces.appendSpans(trace, operation());
        const admin = new Client({ connectionString });
        await admin.connect();
        try {
          const result = await admin.query(
            'SELECT received_at FROM telemetry.trace_spans WHERE project_id=$1',
            [projectId],
          );
          received = result.rows[0].received_at.getTime();
        } finally {
          await admin.end();
        }
      } else {
        const receipt = await collector.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'production',
              service: 'api',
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
                  kind,
                  name: 'visit',
                  properties: {},
                  context: { user_id: 'actor' },
                  occurred_at: new Date().toISOString(),
                  ...(kind === 'error'
                    ? {
                        error: {
                          type: 'Error',
                          handled: true,
                          mechanism: 'manual' as const,
                          frames: [],
                        },
                      }
                    : {}),
                },
              },
            ],
          },
          operation(),
        );
        received = Date.parse(receipt.acknowledged[0]!.received_at);
      }
      const hour = 3600000;
      const start = Math.floor(received / hour) * hour;
      const otherHour = new Date(start).getUTCHours() === 0 ? start + hour : start - hour;
      for (const [lo, hi, expected] of [
        [received, received + 1, 1],
        [start, start + hour, 1],
        [start - 1, start + hour + 1, 1],
        [received - 1, received, 0],
        [received + 1, received + hour, 0],
        [otherHour, otherHour + hour, 0],
        ...samples(253, 8, (rng) => {
          const lo = received + rng.int(-hour, hour);
          const hi = lo + rng.int(1, hour * 2);
          return [lo, hi, Number(lo <= received && received < hi)] as const;
        }),
      ] as const) {
        const range = { from: new Date(lo).toISOString(), to: new Date(hi).toISOString() };
        const top = await analytics.top(
          {
            ...range,
            kind: kind === 'span' ? 'spans' : kind === 'error' ? 'errors' : 'events',
            limit: 10,
          },
          account,
          operation(),
        );
        expect
          .soft(
            top.map((row) => row.count),
            JSON.stringify(range),
          )
          .toEqual(expected ? [1] : []);
        for (const granularity of ['hour', 'day'] as const) {
          const { points } = await analytics.timeseries(
            { ...range, granularity },
            account,
            operation(),
          );
          expect.soft(points, JSON.stringify({ range, granularity })).toEqual(
            expected
              ? [
                  expect.objectContaining({
                    event_count: Number(kind === 'event'),
                    unique_users: Number(kind === 'event'),
                    error_count: Number(kind === 'error'),
                    span_count: Number(kind === 'span'),
                    span_error_count: Number(kind === 'span'),
                  }),
                ]
              : [],
          );
        }
      }
    },
  );

  it('property: mixed hourly rollups and raw boundaries agree with the event set, including repeated users', async () => {
    const analytics = makeStore('query').analytics!;
    const projectId = randomUUID();
    const start = new Date().setUTCHours(0, 0, 0, 0);
    const iso = (minute: number) => new Date(start + minute * 60_000).toISOString();
    const events = Array.from({ length: 24 }, (_, i) => ({
      minute: i * 10,
      service: i % 3 ? 'api' : 'web',
      name: i % 2 ? 'view' : 'visit',
      actor: String(i % 5),
    }));
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(
        `WITH inserted AS (
          INSERT INTO telemetry.telemetry_events
          (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
          SELECT $1,'production',service,'server',ts,gen_random_uuid()::text,'event',ts,'r1','b1',
            name,'{}',jsonb_build_object('user_id',actor),'1',ts + interval '30 days'
          FROM jsonb_to_recordset($2::jsonb) AS r(ts timestamptz, service text, name text, actor text)
          RETURNING *
        )
        SELECT telemetry.record_event_aggregates(project_id,environment,service,source,release,received_at,retain_until,
          ARRAY[event_id],ARRAY[kind],ARRAY[name],ARRAY[context],ARRAY[error],ARRAY[fingerprint])
        FROM inserted`,
        [projectId, JSON.stringify(events.map((e) => ({ ...e, ts: iso(e.minute) })))],
      );
    } finally {
      await admin.end();
    }
    await forAllAsync(
      arb.record({
        lo: arb.int(0, 59),
        hi: arb.int(180, 240),
        restrict: arb.boolean(),
        filter: arb.boolean(),
      }),
      async ({ lo, hi, restrict, filter }) => {
        const account = access(projectId, restrict ? ['api'] : ['web', 'api']);
        const range = { from: iso(lo), to: iso(hi) };
        const visible = events.filter(
          (e) => lo <= e.minute && e.minute < hi && (!restrict || e.service === 'api'),
        );
        const selected = visible.filter((e) => !filter || e.name === 'visit');
        const { points } = await analytics.timeseries(
          { ...range, granularity: 'day', ...(filter ? { event_name: 'visit' } : {}) },
          account,
          operation(),
        );
        expect(points).toMatchObject([
          {
            bucket: iso(0),
            event_count: selected.length,
            unique_users: new Set(selected.map((e) => e.actor)).size,
          },
        ]);
        const top = await analytics.top(
          { ...range, kind: 'events', limit: 10 },
          account,
          operation(),
        );
        const groups = new Map<string, number>();
        for (const e of visible) {
          const key = e.service + '/' + e.name;
          groups.set(key, (groups.get(key) ?? 0) + 1);
        }
        expect(top).toHaveLength(groups.size);
        expect(new Map(top.map((row) => [row.service + '/' + row.key, row.count]))).toEqual(groups);
      },
      { seed: 760, runs: 24 },
    );
  });

  it('property: a singleton trace cannot breach a threshold above its duration or inflate any displayed percentile', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const worker = makeStore('worker');
    for (const duration of [0, 1, 101, 150, 250, 10001, ...samples(7060, 6, arb.int(2, 60000))]) {
      const projectId = randomUUID();
      const account = access(projectId);
      const trace = sampleTrace(projectId);
      const payload = trace.spans[0]!.payload;
      payload.duration_ns = String(duration * 1e6);
      payload.end_time_unix_nano = String(1e9 + duration * 1e6);
      const from = new Date(Date.now() - 60000).toISOString();
      await collector.traces.appendSpans(trace, operation());
      const range = { from, to: new Date(Date.now() + 60000).toISOString() };
      const rule = await query.alerts!.createRule(
        {
          name: 'Latency',
          kind: 'trace_latency',
          service: 'api',
          enabled: true,
          threshold_value: duration + 1,
          window_seconds: 60,
          cooldown_seconds: 300,
          channels: [{ type: 'webhook', url: 'https://hooks.example.com/latency' }],
        },
        account,
        operation(),
      );
      const top = await query.analytics!.top(
        { ...range, kind: 'spans', limit: 10 },
        account,
        operation(),
      );
      const { points } = await query.analytics!.timeseries(
        { ...range, granularity: 'hour' },
        account,
        operation(),
      );
      expect
        .soft(await worker.alerts!.evaluateThresholdRule(rule, operation()))
        .toMatchObject({ observed_value: duration, breached: false });
      expect.soft(top.map((row) => row.p95_ms)).toEqual([duration]);
      expect
        .soft(points.map((row) => [row.p50_ms, row.p95_ms, row.p99_ms]))
        .toEqual([[duration, duration, duration]]);
    }
  });

  it('property: merged trace percentiles stay ordered and bounded by the largest observation in both query paths', async () => {
    const collector = makeStore('collector');
    const analytics = makeStore('query').analytics!;
    await forAllAsync(
      arb.array(arb.constantFrom(0, 1, 5, 6, 25, 26, 100, 101, 150, 501, 10001), 2, 24),
      async (durations) => {
        const projectId = randomUUID();
        const trace = sampleTrace(projectId);
        const account = access(projectId);
        trace.spans = durations.map((ms, index) => {
          const span = structuredClone(trace.spans[0]!);
          span.payload.span_id = (index + 1).toString(16).padStart(16, '0');
          span.payload.duration_ns = String(ms * 1e6);
          span.payload.end_time_unix_nano = String(1e9 + ms * 1e6);
          span.digest = createHash('sha256').update(JSON.stringify(span.payload)).digest('hex');
          return span;
        });
        const before = Date.now() - 1000;
        await collector.traces.appendSpans(trace, operation());
        const after = Date.now() + 1000;
        for (const [lo, hi] of [
          [before, after],
          [Math.floor(before / 3600000) * 3600000, Math.ceil(after / 3600000) * 3600000],
        ] as const) {
          const range = { from: new Date(lo).toISOString(), to: new Date(hi).toISOString() };
          const { points } = await analytics.timeseries(
            { ...range, granularity: 'hour' },
            account,
            operation(),
          );
          const top = await analytics.top(
            { ...range, kind: 'spans', limit: 10 },
            account,
            operation(),
          );
          expect(points).toHaveLength(1);
          const point = points[0]!;
          expect(point.span_count).toBe(durations.length);
          expect(point.p50_ms).toBeGreaterThanOrEqual(0);
          expect(point.p95_ms).toBeGreaterThanOrEqual(point.p50_ms!);
          expect(point.p99_ms).toBeGreaterThanOrEqual(point.p95_ms!);
          expect(point.p99_ms).toBeLessThanOrEqual(Math.max(...durations));
          expect(top).toMatchObject([{ count: durations.length, p95_ms: point.p95_ms }]);
        }
      },
      { seed: 761, runs: 20 },
    );
  });

  it('property: a finish preceding all starts cannot change joined funnel attribution', async () => {
    const collector = makeStore('collector');
    const analytics = makeStore('query').analytics!;
    await forAllAsync(
      arb.record({ delta: arb.int(1, 1000), reverse: arb.boolean() }),
      async ({ delta, reverse }) => {
        const projectId = randomUUID();
        const base = Date.now() - 10000;
        const scope: CanonicalBatch['scope'] = {
          projectId,
          environment: 'production',
          service: 'web',
          source: 'server',
          release: '1',
          buildId: '1',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        };
        function event(
          name: string,
          step: number,
          order: string,
          platform: string,
        ): CanonicalBatch['events'][number] {
          return {
            digest: 'e'.repeat(64),
            payload: {
              id: randomUUID(),
              kind: 'event',
              name,
              occurred_at: new Date(base + step * delta).toISOString(),
              properties: { order },
              context: { platform, user_id: 'actor' },
            },
          };
        }
        const [a, b] = reverse ? ['z', 'a'] : ['a', 'z'];
        await collector.writer.appendBatch(
          {
            scope,
            events: [
              event('start', 1, a, 'web'),
              event('start', 2, b, 'mobile_web'),
              event('finish', 3, a, 'web'),
            ],
          },
          operation(),
        );
        for (const prefix of [false, true]) {
          if (prefix)
            await collector.writer.appendBatch(
              { scope, events: [event('finish', 0, b, 'mobile_web')] },
              operation(),
            );
          const funnel = await analytics.funnel(
            {
              from: new Date(base).toISOString(),
              to: new Date(Date.now() + 60000).toISOString(),
              window_seconds: 60,
              steps: [{ name: 'start' }, { name: 'finish' }],
              join_property: 'order',
              group_by: 'ctx.platform',
            },
            access(projectId),
            operation(),
          );
          expect(funnel.steps.map((step) => step.users)).toEqual([1, 1]);
          expect(
            funnel.groups?.map((group) => [group.value, group.steps.map((step) => step.users)]),
          ).toEqual([['web', [1, 1]]]);
        }
      },
      { seed: 759, runs: 6 },
    );
  });

  it('property: bounded funnel, path and interval do not return partial results as complete', async () => {
    const query = makeStore('query');
    const projectId = randomUUID();
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(
        `INSERT INTO telemetry.telemetry_events
        (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
        SELECT $1,'production','web','server',statement_timestamp(),gen_random_uuid()::text,'event',
          statement_timestamp() + make_interval(secs => n / 1000.0),'r1','b1',
          CASE WHEN n%2=0 THEN 'start' ELSE 'finish' END,'{}','{"user_id":"actor"}','1',
          statement_timestamp() + interval '1 day'
        FROM generate_series(1,200001) AS n`,
        [projectId],
      );
      const range = {
        from: new Date(Date.now() - 60000).toISOString(),
        to: new Date(Date.now() + 60000).toISOString(),
      };
      const account = access(projectId);
      for (const { depth, limit, window } of [
        { depth: 3, limit: 10, window: 300 },
        ...samples(7069, 2, (rng) => ({
          depth: rng.int(2, 4),
          limit: rng.int(2, 10),
          window: rng.int(300, 800),
        })),
      ]) {
        await expect(
          query.analytics!.funnel(
            { ...range, window_seconds: window, steps: [{ name: 'start' }, { name: 'finish' }] },
            account,
            operation(),
          ),
        ).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(
          query.analytics!.path(
            {
              ...range,
              mode: 'event',
              direction: 'forward',
              anchor_event: 'start',
              max_steps: depth,
              session_gap_seconds: 1800,
              limit,
            },
            account,
            operation(),
          ),
        ).rejects.toMatchObject({ code: 'invalid_request' });
        await expect(
          query.analytics!.interval(
            { ...range, start_event: 'start', end_event: 'finish', window_seconds: window },
            account,
            operation(),
          ),
        ).rejects.toMatchObject({ code: 'invalid_request' });
      }
    } finally {
      await admin.end();
    }
  });

  it('property: alert thresholds exclude old and future rows from the cutoff hour', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const worker = makeStore('worker');
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      for (const kind of ['event', 'error'] as const)
        for (const offset of [30, ...samples(7070, 2, arb.int(8, 90))]) {
          const projectId = randomUUID();
          const older = randomUUID();
          const future = randomUUID();
          await collector.writer.appendBatch(
            {
              scope: {
                projectId,
                environment: 'production',
                service: 'web',
                source: 'server',
                release: '1',
                buildId: 'b1',
                policyVersion: '1',
                retentionDays: 30,
                receiptDays: 7,
              },
              events: [older, randomUUID(), future].map((id) => ({
                payload: {
                  id,
                  occurred_at: new Date().toISOString(),
                  kind,
                  name: 'measurement',
                  properties: {},
                  ...(kind === 'error'
                    ? {
                        error: {
                          type: 'Error',
                          handled: true,
                          mechanism: 'manual' as const,
                          frames: [],
                        },
                      }
                    : {}),
                },
                digest: 'a'.repeat(64),
              })),
            },
            operation(),
          );
          const rule = await query.alerts!.createRule(
            {
              name: 'Window threshold',
              enabled: true,
              kind: kind === 'error' ? 'error_threshold' : 'event_threshold',
              service: 'web',
              threshold_value: 2,
              window_seconds: 60,
              cooldown_seconds: 300,
              channels: [{ type: 'webhook', url: 'https://hooks.example.com/window' }],
            },
            access(projectId),
            operation(),
          );
          await admin.query(
            `UPDATE telemetry.telemetry_events
          SET received_at=GREATEST(date_trunc('day', statement_timestamp(), 'UTC') + interval '1 second', statement_timestamp() - interval '2 minutes')
          WHERE project_id=$1 AND event_id=$2`,
            [projectId, older],
          );
          await admin.query(
            `UPDATE telemetry.telemetry_events SET received_at=statement_timestamp() + make_interval(secs=>$3)
          WHERE project_id=$1 AND event_id=$2`,
            [projectId, future, offset],
          );
          const past = await admin.query(
            "SELECT received_at < statement_timestamp() - interval '1 minute' AS outside FROM telemetry.telemetry_events WHERE project_id=$1 AND event_id=$2",
            [projectId, older],
          );
          const result = await worker.alerts!.evaluateThresholdRule(rule, operation());
          const expected = past.rows[0].outside ? 1 : 2;
          expect(result).toMatchObject({ observed_value: expected, breached: expected === 2 });
          const changed = await query.alerts!.updateRule(
            rule.id,
            { threshold_value: 1, name: 'Updated window' },
            access(projectId),
            operation(),
          );
          expect(changed).not.toBeNull();
          expect(await worker.alerts!.evaluateThresholdRule(rule, operation())).toMatchObject({
            rule: { threshold_value: 1, name: 'Updated window' },
            observed_value: expected,
            breached: true,
          });
          await query.alerts!.updateRule(
            rule.id,
            { enabled: false },
            access(projectId),
            operation(),
          );
          expect(await worker.alerts!.evaluateThresholdRule(rule, operation())).toMatchObject({
            observed_value: 0,
            breached: false,
          });
        }
    } finally {
      await admin.end();
    }
  });

  it('property: errors do not contribute event UV or retention, including after the legacy aggregate rebuild', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const projectId = randomUUID();
    const from = new Date(Date.now() - 60000).toISOString();
    for (const source of ['browser', 'server'] as const) {
      await collector.writer.appendBatch(
        {
          scope: {
            projectId,
            environment: 'production',
            service: 'web',
            source,
            release: '1',
            buildId: 'b1',
            policyVersion: '1',
            retentionDays: 30,
            receiptDays: 7,
          },
          events: [
            { kind: 'event' as const, name: 'cohort', user_id: 'counted' },
            { kind: 'error' as const, name: 'cohort', user_id: 'error-only' },
            ...samples(7071, 7, (rng) => ({
              kind: 'error' as const,
              name: rng.pick(['cohort', 'returned']),
              user_id: 'err_' + arb.hex(10)(rng),
            })),
            { kind: 'error' as const, name: 'returned', user_id: 'counted' },
          ].map(({ kind, name, user_id }) => ({
            payload: {
              id: randomUUID(),
              occurred_at: new Date().toISOString(),
              kind,
              name,
              properties: {},
              context: { user_id },
              ...(kind === 'error'
                ? {
                    error: {
                      type: 'Error',
                      handled: true,
                      mechanism: 'manual' as const,
                      frames: [],
                    },
                  }
                : {}),
            },
            digest: 'a'.repeat(64),
          })),
        },
        operation(),
      );
    }
    const to = new Date(Date.now() + 60000).toISOString();
    const eventAccess = { ...access(projectId), allowedKinds: ['event'] as const };
    async function verify() {
      for (const granularity of ['hour', 'day'] as const) {
        const result = await query.analytics!.timeseries(
          { from, to, granularity, event_name: 'cohort' },
          eventAccess,
          operation(),
        );
        expect(result.points.map((point) => point.unique_users)).toEqual([1]);
      }
      const { cohorts } = await query.analytics!.retention(
        { from, to, cohort_event: 'cohort', return_event: 'returned', periods: 1 },
        eventAccess,
        operation(),
      );
      expect(cohorts).toEqual([expect.objectContaining({ cohort_size: 1, retained: [0, 0] })]);
      for (const table of ['daily_active_users', 'hourly_active_users']) {
        const result = await query.analytics!.sql(
          { sql: `SELECT count(*)::integer AS count FROM ${table}`, limit: 1, allowTraces: false },
          eventAccess,
          operation(),
        );
        expect(result.rows).toEqual([{ count: 1 }]);
      }
    }
    await verify();
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(`ALTER TABLE telemetry.daily_active_users DROP COLUMN kind;
        ALTER TABLE telemetry.hourly_active_users DROP COLUMN kind`);
      await admin.query(
        `INSERT INTO telemetry.daily_active_users
         SELECT project_id,environment,day,service,event_name,md5('legacy-error'),retain_until
         FROM telemetry.daily_active_users WHERE project_id=$1`,
        [projectId],
      );
      await admin.query(
        `INSERT INTO telemetry.hourly_active_users
         SELECT project_id,environment,bucket_hour,service,event_name,md5('legacy-error'),retain_until
         FROM telemetry.hourly_active_users WHERE project_id=$1`,
        [projectId],
      );
    } finally {
      await admin.end();
      await migrate(connectionString!);
    }
    await verify();
    await migrate(connectionString!);
    await verify();
  });

  it('property: analytics filters and maxima respect finite scientific-notation values', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    for (const [small, large] of [
      [1e-7, Number.MAX_SAFE_INTEGER],
      [1e-100, Number.MAX_SAFE_INTEGER - 2],
      [Number.MIN_VALUE, Number.MAX_SAFE_INTEGER - 7],
      ...samples(
        7072,
        5,
        (rng) => [10 ** -rng.int(9, 300), Number.MAX_SAFE_INTEGER - rng.int(8, 100000)] as const,
      ),
    ] as const) {
      const projectId = randomUUID();
      const start = Date.now() - 60000;
      await collector.writer.appendBatch(
        {
          scope: {
            projectId,
            environment: 'production',
            service: 'web',
            source: 'server',
            release: '1',
            buildId: 'b1',
            policyVersion: '1',
            retentionDays: 30,
            receiptDays: 7,
          },
          events: [0, small, large].map((value) => ({
            payload: {
              id: randomUUID(),
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: 'measurement',
              properties: { value },
            },
            digest: 'a'.repeat(64),
          })),
        },
        operation(),
      );
      const range = {
        from: new Date(start).toISOString(),
        to: new Date(Date.now() + 60000).toISOString(),
        limit: 5,
      };
      for (const [op, value, expected] of [
        ['eq', small, 1],
        ['neq', small, 2],
        ['in', [0, small], 2],
        ['gt', small, 1],
        ['lte', small, 2],
      ] as const) {
        const result = await query.analytics!.query(
          {
            ...range,
            metric: 'count',
            filters: [
              { field: 'prop.value', op, value: typeof value === 'number' ? value : [...value] },
            ],
          },
          access(projectId),
          operation(),
        );
        expect(result.rows[0]?.value).toBe(expected);
      }
      const max = await query.analytics!.query(
        { ...range, metric: 'max', metric_property: 'value' },
        access(projectId),
        operation(),
      );
      expect(max.rows[0]?.value).toBe(large);
      const filters = [{ field: 'prop.value', op: 'lte' as const, value: small }];
      const avg = await query.analytics!.query(
        { ...range, metric: 'avg', metric_property: 'value', filters },
        access(projectId),
        operation(),
      );
      const mean = small === Number.MIN_VALUE ? Number.MIN_VALUE : small / 2;
      expect(avg.rows[0]?.value).toBe(mean);
      const distribution = await query.analytics!.distribution(
        { ...range, event_name: 'measurement', mode: 'property', property: 'value', filters },
        access(projectId),
        operation(),
      );
      expect(distribution).toMatchObject({ total_samples: 2, avg: mean, p50: small / 2 });
      expect(distribution.buckets.reduce((count, bucket) => count + bucket.count, 0)).toBe(2);
    }
  });

  it.each([
    ['browser', 'server'],
    ['server', 'browser'],
  ] as const)(
    'property: %s then %s keeps only server device links, including repeated arrivals',
    async (first, second) => {
      const collector = makeStore('collector');
      const query = makeStore('query');
      const projectId = randomUUID();
      const userId = 'profile-user';
      await collector.profiles!.mutate(
        { projectId, environment: 'production', userId, set: { plan: 'pro' } },
        operation(),
      );
      let linked = false;
      for (const source of [
        first,
        second,
        first,
        second,
        ...samples(7061, 8, (rng) => rng.pick([first, second])),
      ]) {
        await collector.writer.appendBatch(
          {
            scope: {
              projectId,
              environment: 'production',
              service: 'web',
              source,
              release: '1',
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 30,
              receiptDays: 7,
            },
            events: [
              {
                payload: {
                  id: randomUUID(),
                  occurred_at: new Date().toISOString(),
                  kind: 'event',
                  name: 'session_started',
                  properties: {},
                  context: { user_id: userId, device_id: `${source}-device` },
                },
                digest: 'a'.repeat(64),
              },
            ],
          },
          operation(),
        );
        const profile = await query.profiles!.get(userId, access(projectId), operation());
        if (source === 'server') linked = true;
        expect(profile?.linked_device_ids).toEqual(linked ? ['server-device'] : []);
      }
    },
  );

  it('property: repeated SQL analytics preserves the query role for each subsequent audited read on the pooled connection', async () => {
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(`CREATE ROLE product_query_login LOGIN;
        GRANT telemetry_query TO product_query_login WITH INHERIT FALSE, SET TRUE`);
      const loginUrl = new URL(connectionString!);
      loginUrl.username = 'product_query_login';
      const reader = createPostgresStore({
        connectionString: loginUrl.href,
        cleanupConnectionString: connectionString!,
        profile: 'development',
        role: 'query',
        instanceId: 'sql-role',
        nodeId: 'test-node',
        maxConnections: 1,
      });
      try {
        expect(await reader.readiness(operation())).toEqual({ ready: true });
        const relations = [
          'telemetry_events',
          'event_rollups_hourly',
          'hourly_active_users',
          'daily_active_users',
          'telemetry_events',
        ];
        for (const table of [...relations, ...samples(7062, 9, (rng) => rng.pick(relations))]) {
          const scope = access(randomUUID());
          const result = await reader.analytics!.sql(
            {
              sql: `SELECT count(*)::integer AS event_count FROM ${table}`,
              limit: 1,
              allowTraces: false,
            },
            scope,
            operation(),
          );
          expect(result.rows).toEqual([{ event_count: 0 }]);
          const event = await reader.reader.getEvent(
            { environment: 'production', service: 'api', source: 'server', id: randomUUID() },
            { ...scope, queryKind: 'event', allowedKinds: ['event'] },
            operation(),
          );
          expect(event).toEqual({ status: 'absent' });
          const audit = await admin.query(
            'SELECT row_count FROM telemetry.query_audit WHERE request_id=$1',
            [scope.requestId],
          );
          expect(audit.rows).toEqual([{ row_count: 0 }]);
        }
      } finally {
        await reader.close(operation());
        await admin.query('DROP ROLE product_query_login');
      }
    } finally {
      await admin.end();
    }
  });

  it('property: readiness rejects missing migration dependencies for collectors and workers', async () => {
    const admin = new Client({ connectionString });
    await admin.connect();
    const cases = [
      {
        role: 'collector',
        remove:
          'ALTER FUNCTION telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]) RENAME TO test_aggregate_unavailable',
        restore:
          'ALTER FUNCTION telemetry.test_aggregate_unavailable(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[]) RENAME TO record_event_aggregates',
      },
      {
        role: 'worker',
        remove: 'ALTER TABLE telemetry.worker_leases RENAME TO test_worker_leases_unavailable',
        restore: 'ALTER TABLE telemetry.test_worker_leases_unavailable RENAME TO worker_leases',
      },
      {
        role: 'worker',
        remove:
          'ALTER TABLE telemetry.alert_outbox RENAME COLUMN claim_until TO test_claim_until_unavailable',
        restore:
          'ALTER TABLE telemetry.alert_outbox RENAME COLUMN test_claim_until_unavailable TO claim_until',
      },
      {
        role: 'worker',
        remove:
          'ALTER TABLE telemetry.alert_deliveries RENAME COLUMN outbox_channel TO test_outbox_channel_unavailable',
        restore:
          'ALTER TABLE telemetry.alert_deliveries RENAME COLUMN test_outbox_channel_unavailable TO outbox_channel',
      },
    ] as const;
    try {
      for (const { role, remove, restore } of [
        ...cases,
        ...samples(7082, 4, (rng) => rng.pick(cases)),
      ]) {
        const store = makeStore(role);
        expect(await store.readiness(operation())).toMatchObject({ ready: true });
        await admin.query(remove);
        try {
          expect(await store.readiness(operation())).toMatchObject({ ready: false });
        } finally {
          await admin.query(restore);
        }
        expect(await store.readiness(operation())).toMatchObject({ ready: true });
      }
    } finally {
      await admin.end();
    }
  });

  it('property: a second worker cannot evaluate thresholds while the leader is working', async () => {
    const a = makeStore('worker').alerts!;
    const b = makeStore('worker').alerts!;
    await forAllAsync(
      arb.string('abcdef0123456789', 4, 12),
      async (suffix) => {
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const lock = `threshold-run-${suffix}`;
        const first = a.withLeaderLease(
          lock,
          async () => {
            enter();
            await gate;
            return 'first';
          },
          operation(),
        );
        try {
          await Promise.race([entered, first]);
          const second = await b.withLeaderLease(
            lock,
            () => Promise.resolve('second'),
            operation(),
          );
          expect(second).toEqual({ acquired: false });
        } finally {
          release();
          await first;
        }
        const next = await b.withLeaderLease(lock, () => Promise.resolve('next'), operation());
        expect(next).toEqual({ acquired: true, result: 'next' });
      },
      { seed: 925, runs: 6 },
    );
  });

  it('property: claimed outbox work stays pending until the current owner completes it', async () => {
    const admin = new Client({ connectionString });
    await admin.connect();
    const a = makeStore('worker').alerts!;
    const b = makeStore('worker').alerts!;
    try {
      await forAllAsync(
        arb.constantFrom('new_issue', 'issue_regression', 'test'),
        async (kind) => {
          const id = randomUUID();
          await admin.query(
            `INSERT INTO telemetry.alert_outbox (id, project_id, environment, service, kind, payload, created_at)
           VALUES ($1, $2, 'production', 'web', $3, '{}', to_timestamp(1))`,
            [id, project, kind],
          );
          const [first] = await a.claimOutbox(1, operation());
          expect(first?.id).toBe(id);
          const pending = await admin.query(
            'SELECT processed_at FROM telemetry.alert_outbox WHERE id=$1',
            [id],
          );
          expect(pending.rows[0]?.processed_at).toBeNull();
          const busy = await b.claimOutbox(1, operation());
          expect(busy.some((entry) => entry.id === id)).toBe(false);
          expect(await a.renewOutbox(first!, operation(10000).deadlineAtMs, operation())).toBe(
            true,
          );
          const delivery = {
            rule_id: randomUUID(),
            project_id: project,
            environment: 'production',
            service: 'web',
            dedupe_key: 'test delivery',
            channel_type: 'webhook' as const,
            status: 'sent' as const,
            attempts: 1,
            payload: {},
            cooldown_seconds: 120,
            retention_days: 30,
            outbox: { id, channel: 'first recipient', token: first!.claim_token },
          };
          const recorded = await a.recordDelivery(delivery, operation());
          expect((await a.recordDelivery(delivery, operation())).id).toBe(recorded.id);
          await admin.query(
            'UPDATE telemetry.alert_outbox SET claim_until=clock_timestamp() WHERE id=$1',
            [id],
          );
          const [recovered] = await b.claimOutbox(1, operation());
          expect(recovered?.id).toBe(id);
          expect(
            await b.getDeliveryState(delivery.rule_id, delivery.dedupe_key, id, operation()),
          ).toEqual({ cooling: false, completedChannels: ['first recipient'] });
          expect(
            await b.getDeliveryState(
              delivery.rule_id,
              delivery.dedupe_key,
              randomUUID(),
              operation(),
            ),
          ).toEqual({ cooling: true, completedChannels: [] });
          expect(await a.renewOutbox(first!, operation(10000).deadlineAtMs, operation())).toBe(
            false,
          );
          await expect(a.recordDelivery(delivery, operation())).rejects.toMatchObject({
            code: 'storage_unavailable',
          });
          expect(await a.completeOutbox(first!, operation())).toBe(false);
          expect(await b.completeOutbox(recovered!, operation())).toBe(true);
          const complete = await admin.query(
            'SELECT processed_at FROM telemetry.alert_outbox WHERE id=$1',
            [id],
          );
          expect(complete.rows[0]?.processed_at).toBeInstanceOf(Date);
          expect((await a.claimOutbox(1, operation())).some((entry) => entry.id === id)).toBe(
            false,
          );
        },
        { seed: 771, runs: 6 },
      );
    } finally {
      await admin.end();
    }
  });

  it('repeated migrations recover collapsed issue identities from retained errors and keep older counts', async () => {
    const projectId = randomUUID();
    const writer = makeStore('collector');
    const reader = makeStore('query');
    const mixed = randomUUID();
    const identity = {
      projectId: mixed,
      environment: 'production',
      deviceId: 'shared',
      userId: 'old',
    };
    await writer.profiles!.mutate({ ...identity, set: { state: 'active' } }, operation());
    await writer.profiles!.mutate({ ...identity, unlink: true }, operation());
    await writer.writer.appendBatch(issueBatch(mixed, 'shared', ['device_id'], 1), operation());
    const batch = issueBatch(projectId, 'shared', ['device_id', 'session_id', 'user_id'], 1);
    await writer.writer.appendBatch(batch, operation());
    const admin = new Client({ connectionString });
    await admin.connect();
    try {
      await admin.query(
        'ALTER TABLE telemetry.issue_affected_users DROP CONSTRAINT IF EXISTS issue_actor_namespace',
      );
      await admin.query('DELETE FROM telemetry.issue_affected_users WHERE project_id=$1', [
        projectId,
      ]);
      await admin.query(
        `INSERT INTO telemetry.issue_affected_users(project_id,environment,fingerprint,service,user_hash,first_seen_at)
        SELECT e.project_id,e.environment,e.fingerprint,e.service,md5(actor),min(e.received_at)
        FROM telemetry.telemetry_events e CROSS JOIN (VALUES ('shared'),('expired')) t(actor)
        WHERE project_id=$1 GROUP BY 1,2,3,4,5`,
        [projectId],
      );
      await admin.query(
        `INSERT INTO telemetry.issue_affected_users(project_id,environment,fingerprint,service,user_hash,first_seen_at)
        SELECT project_id,environment,fingerprint,service,md5('shared'),first_seen_at-interval '31 days'
        FROM telemetry.issue_affected_users WHERE project_id=$1`,
        [mixed],
      );
    } finally {
      await admin.end();
    }
    expect.soft((await writer.readiness(operation())).ready).toBe(false);
    const issues = async (id: string) =>
      (await reader.issues!.findIssues({ sort: 'count', limit: 10 }, access(id), operation()))
        .items;
    const rounds = 2 + samples(7040, 1, arb.int(1, 3))[0]!;
    for (let attempt = 0; attempt < rounds; attempt++) {
      await migrate(connectionString!);
      expect((await writer.readiness(operation())).ready).toBe(true);
      expect(await issues(projectId)).toMatchObject([{ event_count: 3, affected_users: 4 }]);
      expect(await issues(mixed)).toMatchObject([{ affected_users: 2 }]);
    }
    await reader.accounts!.manage(
      [access(mixed)],
      'operator',
      { action: 'forget', account_id: 'shared' },
      operation(),
    );
    await maintain(connectionString!);
    expect(await issues(mixed)).toMatchObject([{ affected_users: 1 }]);
    await writer.writer.appendBatch(
      {
        ...batch,
        events: batch.events.map((e) => ({ ...e, payload: { ...e.payload, id: randomUUID() } })),
      },
      operation(),
    );
    expect(await issues(projectId)).toMatchObject([{ event_count: 6, affected_users: 4 }]);
  });

  it('property: same-named user, anonymous device and session do not collapse in affected users', async () => {
    const writer = makeStore('collector');
    const reader = makeStore('query');
    await forAllAsync(
      (rng) => ({
        keys: rng.shuffle(['device_id', 'user_id', 'session_id'] as const),
        copies: rng.int(1, 4),
        actor: 'actor' + rng.int(1, 512),
      }),
      async ({ keys, copies, actor }) => {
        const projectId = randomUUID();
        const batch = issueBatch(projectId, actor, keys, copies);
        const read = async () =>
          (
            await reader.issues!.findIssues(
              { sort: 'count', limit: 10 },
              access(projectId),
              operation(),
            )
          ).items;
        await writer.writer.appendBatch(batch, operation());
        await writer.writer.appendBatch(batch, operation());
        expect(await read()).toMatchObject([{ event_count: 3 * copies, affected_users: 3 }]);
        await reader.accounts!.manage(
          [access(projectId)],
          'operator',
          { action: 'forget', account_id: actor },
          operation(),
        );
        await maintain(connectionString!);
        expect(await read()).toMatchObject([{ event_count: 3 * copies, affected_users: 2 }]);
      },
      { seed: 755, runs: 4 },
    );
  });

  it('aggregates issues with sharded counts, affected users, regressions, and transactional alert outbox', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const worker = makeStore('worker');
    expect((await worker.readiness(operation())).ready).toBe(true);

    const fp = 'v1:fp_checkout_crash';
    const nowIso = new Date().toISOString();
    const errBatch: CanonicalBatch = {
      scope: {
        projectId: project,
        environment: 'production',
        service: 'api',
        source: 'server',
        release: '1.0.0',
        buildId: 'b1',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: [
        {
          payload: {
            id: randomUUID(),
            occurred_at: nowIso,
            kind: 'error',
            name: 'error',
            properties: {},
            context: { user_id: 'user-1' },
            error: {
              type: 'PaymentError',
              code: 'payment_failed',
              safe_message: 'gateway declined',
              handled: false,
              mechanism: 'manual',
              frames: [{ file: '/app/pay.js', line: 42, column: 3 }],
            },
          },
          digest: 'a'.repeat(64),
          fingerprint: fp,
        },
        {
          payload: {
            id: randomUUID(),
            occurred_at: nowIso,
            kind: 'error',
            name: 'error',
            properties: {},
            context: { user_id: 'user-2' },
            error: {
              type: 'PaymentError',
              code: 'payment_failed',
              safe_message: 'gateway declined',
              handled: false,
              mechanism: 'manual',
              frames: [{ file: '/app/pay.js', line: 42, column: 3 }],
            },
          },
          digest: 'b'.repeat(64),
          fingerprint: fp,
        },
      ],
    };

    await collector.writer.appendBatch(errBatch, operation());
    const list = await query.issues!.findIssues(
      { sort: 'count', limit: 20 },
      access(),
      operation(),
    );
    expect(list.items.length).toBe(1);
    expect(list.items[0]!.fingerprint).toBe(fp);
    expect(list.items[0]!.event_count).toBe(2);
    expect(list.items[0]!.affected_users).toBe(2);
    expect(list.items[0]!.status).toBe('open');

    const isolated = await query.issues!.findIssues(
      { sort: 'last_seen', limit: 20 },
      access(otherProject),
      operation(),
    );
    expect(isolated.items).toEqual([]);

    const outbox1 = await worker.alerts!.claimOutbox(10, operation());
    const newIssueTrigger = outbox1.find((o) => o.fingerprint === fp);
    expect(newIssueTrigger?.kind).toBe('new_issue');

    const resolved = await query.issues!.updateIssue(
      fp,
      { status: 'resolved', resolved_in_release: '1.0.1' },
      access(),
      operation(),
    );
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolved_in_release).toBe('1.0.1');

    await collector.writer.appendBatch(
      {
        ...errBatch,
        scope: { ...errBatch.scope, release: '1.0.2' },
        events: [
          {
            ...errBatch.events[0]!,
            payload: { ...errBatch.events[0]!.payload, id: randomUUID() },
            digest: 'c'.repeat(64),
          },
        ],
      },
      operation(),
    );

    const detail = await query.issues!.getIssue(fp, access(), operation());
    expect(detail?.issue.status).toBe('open');
    expect(detail?.issue.regression_count).toBe(1);
    expect(detail?.issue.event_count).toBe(3);
    expect(detail?.recent_events.length).toBe(3);

    const outbox2 = await worker.alerts!.claimOutbox(10, operation());
    const regTrigger = outbox2.find((o) => o.fingerprint === fp);
    expect(regTrigger?.kind).toBe('issue_regression');
  });

  it('supports alert rules, cooldowns, deliveries, analytics rollups, funnel, retention, sourcemaps, and control plane', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const worker = makeStore('worker');

    const now = new Date();
    const from = new Date(now.getTime() - 3600000).toISOString();
    const to = new Date(now.getTime() + 3600000).toISOString();

    await collector.writer.appendBatch(
      {
        scope: {
          projectId: project,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1.0.0',
          buildId: 'web-b1',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: now.toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: { user_id: 'u-1' },
            },
            digest: '1'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(now.getTime() + 500).toISOString(),
              kind: 'event',
              name: 'checkout_started',
              properties: {},
              context: { user_id: 'u-1' },
            },
            digest: '2'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: now.toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: { user_id: 'u-2' },
            },
            digest: '3'.repeat(64),
          },
        ],
      },
      operation(),
    );

    await collector.traces.appendSpans(sampleTrace(project), operation());

    const ts = await query.analytics!.timeseries(
      { from, to, granularity: 'hour' },
      access(),
      operation(),
    );
    expect(ts.points.length).toBeGreaterThanOrEqual(1);
    const totalEvents = ts.points.reduce((s, p) => s + p.event_count, 0);
    const totalSpans = ts.points.reduce((s, p) => s + p.span_count, 0);
    expect(totalEvents).toBeGreaterThanOrEqual(3);
    expect(totalSpans).toBeGreaterThanOrEqual(1);
    expect(ts.points.some((p) => p.p95_ms !== null && p.p95_ms >= 100 && p.p95_ms <= 250)).toBe(
      true,
    );

    const topEvents = await query.analytics!.top(
      { from, to, kind: 'events', limit: 10 },
      access(),
      operation(),
    );
    expect(topEvents[0]?.key).toBe('page_view');
    expect(topEvents[0]?.count).toBe(2);

    const funnel = await query.analytics!.funnel(
      {
        from,
        to,
        window_seconds: 3600,
        steps: [{ name: 'page_view' }, { name: 'checkout_started' }],
      },
      access(),
      operation(),
    );
    expect(funnel.steps[0]?.users).toBe(2);
    expect(funnel.steps[1]?.users).toBe(1);
    expect(funnel.steps[1]?.conversion_from_start).toBe(0.5);

    const retention = await query.analytics!.retention(
      {
        from,
        to,
        cohort_event: 'page_view',
        return_event: 'checkout_started',
        periods: 3,
      },
      access(),
      operation(),
    );
    expect(retention.cohorts.length).toBe(1);
    expect(retention.cohorts[0]?.cohort_size).toBe(2);
    expect(retention.cohorts[0]?.retained[0]).toBe(1);

    const rule = await query.alerts!.createRule(
      {
        name: 'High latency',
        enabled: true,
        kind: 'trace_latency',
        service: 'api',
        threshold_value: 50,
        window_seconds: 3600,
        cooldown_seconds: 300,
        channels: [{ type: 'webhook', url: 'https://hooks.example.com/alert' }],
      },
      access(),
      operation(),
    );
    const evalResult = await worker.alerts!.evaluateThresholdRule(rule, operation());
    expect(evalResult.breached).toBe(true);
    expect(
      (await worker.alerts!.getDeliveryState(rule.id, 'k1', undefined, operation())).cooling,
    ).toBe(false);
    await worker.alerts!.recordDelivery(
      {
        rule_id: rule.id,
        project_id: project,
        environment: 'production',
        service: rule.service ?? null,
        dedupe_key: 'k1',
        channel_type: 'webhook',
        status: 'sent',
        attempts: 1,
        last_http_status: 200,
        payload: { ok: true },
        cooldown_seconds: 300,
        retention_days: 30,
      },
      operation(),
    );
    expect(
      (await worker.alerts!.getDeliveryState(rule.id, 'k1', undefined, operation())).cooling,
    ).toBe(true);

    const mapBody = Buffer.from(
      JSON.stringify({ version: 3, sources: ['src/app.ts'], names: [], mappings: 'AAAA' }),
    );
    const mapGzip = gzipSync(mapBody);
    const sha256 = createHash('sha256').update(mapBody).digest('hex');
    const uploaded = await query.sourcemaps!.upsert(
      {
        service: 'web',
        release: '1.0.0',
        build_id: 'web-b1',
        file_path: '/app.js',
        content_gzip: mapGzip,
        byte_size: mapBody.byteLength,
        sha256,
        retention_days: 30,
      },
      access(),
      operation(),
    );
    expect(uploaded.sha256).toBe(sha256);
    const fetched = await query.sourcemaps!.getMapsForBuild(
      project,
      'web',
      '1.0.0',
      'web-b1',
      ['/app.js'],
      operation(),
    );
    expect(fetched.get('/app.js')?.byteLength).toBe(mapGzip.byteLength);

    const seeded = await query.control!.seedIfEmpty(
      { revision: 1, test: true },
      'bootstrap',
      operation(),
    );
    expect(seeded.revision).toBeGreaterThanOrEqual(1);
    const saved = await query.control!.saveConfig(
      { revision: seeded.revision, test: 'updated' },
      seeded.revision,
      'admin',
      'update',
      'settings',
      operation(),
    );
    expect(saved.revision).toBe(seeded.revision + 1);
    const loaded = await collector.control!.loadSnapshot(operation());
    expect(loaded?.revision).toBe(saved.revision);

    const maint = await maintain(connectionString!, { prebuildDays: 7 });
    expect(maint.acquired).toBe(true);
  });

  it('deduplicates anonymous actors by device_id across sessions, filters events by client context, and computes breakdown analytics', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const ctxProject = randomUUID();
    const baseMs = Date.now();
    const t1 = new Date(baseMs - 2000).toISOString();
    const t2 = new Date(baseMs - 1000).toISOString();
    const t3 = new Date(baseMs - 500).toISOString();

    await collector.writer.appendBatch(
      {
        scope: {
          projectId: ctxProject,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '3.0.0',
          buildId: 'b3',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: t1,
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: {
                device_id: 'dev-ios-1',
                session_id: 'sess-a',
                route: '/home',
                platform: 'mobile_web',
                device_type: 'mobile',
                os: 'iOS 18',
                browser: 'Safari 18',
              },
            },
            digest: 'a'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: t2,
              kind: 'event',
              name: 'checkout',
              properties: {},
              context: {
                device_id: 'dev-ios-1',
                session_id: 'sess-b',
                route: '/checkout',
                platform: 'mobile_web',
                device_type: 'mobile',
                os: 'iOS 18',
                browser: 'Safari 18',
              },
            },
            digest: 'b'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: t3,
              kind: 'error',
              name: 'runtime.error',
              properties: {},
              context: {
                device_id: 'dev-mac-1',
                session_id: 'sess-c',
                route: '/checkout',
                platform: 'web',
                device_type: 'desktop',
                os: 'macOS 15',
                browser: 'Chrome 134',
              },
              error: {
                type: 'TypeError',
                mechanism: 'window_error',
                handled: false,
                frames: [],
              },
            },
            digest: 'c'.repeat(64),
            fingerprint: 'v1:fp_ctx_test',
          },
        ],
      },
      operation(),
    );

    const from = new Date(baseMs - 60000).toISOString();
    const to = new Date(baseMs + 60000).toISOString();

    const filteredByFamily = await query.reader.findEvents(
      { from, to, limit: 20, os: 'iOS', browser: 'Safari', device_type: 'mobile' },
      {
        ...access(ctxProject, ['web']),
        allowedKinds: ['event', 'error'],
        queryKind: 'events',
      },
      operation(),
    );
    const familyItems = JSON.parse(filteredByFamily.itemsJson) as { name: string }[];
    expect(familyItems.length).toBe(2);

    const filteredByDevice = await query.reader.findEvents(
      { from, to, limit: 20, device_id: 'dev-mac-1', platform: 'web', browser: 'Chrome 134' },
      {
        ...access(ctxProject, ['web']),
        allowedKinds: ['event', 'error'],
        queryKind: 'events',
      },
      operation(),
    );
    const macItems = JSON.parse(filteredByDevice.itemsJson) as { kind: string }[];
    expect(macItems.length).toBe(1);
    expect(macItems[0]?.kind).toBe('error');

    const funnel = await query.analytics!.funnel(
      {
        from,
        to,
        window_seconds: 3600,
        steps: [{ name: 'page_view' }, { name: 'checkout' }],
      },
      access(ctxProject, ['web']),
      operation(),
    );
    expect(funnel.steps[0]?.users).toBe(1);
    expect(funnel.steps[1]?.users).toBe(1);

    const breakdown = await query.analytics!.breakdown(
      { from, to, dimension: 'browser', limit: 10 },
      access(ctxProject, ['web']),
      operation(),
    );
    expect(breakdown.items).toEqual([
      { value: 'Safari 18', event_count: 2, error_count: 0, unique_users: 1 },
      { value: 'Chrome 134', event_count: 0, error_count: 1, unique_users: 1 },
    ]);
  });

  it('links anonymous device_id to user_id via identity_links, mutates user profiles, computes generic property/user analytics, sliding re-anchored funnels, real hourly UV, user timeline, and rejection quarantine', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const p0Project = randomUUID();
    const baseMs = Date.now();
    const scope = {
      projectId: p0Project,
      environment: 'production',
      service: 'web',
      source: 'browser' as const,
      release: '4.0.0',
      buildId: 'b4',
      policyVersion: '1',
      retentionDays: 30,
      receiptDays: 7,
    };

    await collector.writer.appendBatch(
      {
        scope,
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 50000).toISOString(),
              kind: 'event',
              name: 'view_product',
              properties: { order_id: 'ord-expired', amount: 10, plan: 'free' },
              context: {
                device_id: 'dev-stitch-1',
                session_id: 'sess-1',
                platform: 'web',
                utm_source: 'google',
              },
            },
            digest: '1'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 5000).toISOString(),
              kind: 'event',
              name: 'view_product',
              properties: { order_id: 'ord-ok', amount: 100, plan: 'pro' },
              context: {
                device_id: 'dev-stitch-1',
                session_id: 'sess-1',
                platform: 'web',
                utm_source: 'google',
              },
            },
            digest: '2'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 2000).toISOString(),
              kind: 'event',
              name: 'pay_order',
              properties: { order_id: 'ord-ok', amount: 100, plan: 'pro' },
              context: {
                user_id: 'user-stitch-1',
                device_id: 'dev-stitch-1',
                session_id: 'sess-2',
                platform: 'web',
                utm_source: 'google',
              },
            },
            digest: '3'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 1000).toISOString(),
              kind: 'event',
              name: 'pay_order',
              properties: { order_id: 'ord-2', amount: 300, plan: 'pro' },
              context: {
                user_id: 'user-stitch-2',
                device_id: 'dev-stitch-2',
                session_id: 'sess-3',
                platform: 'mobile_web',
                utm_source: 'newsletter',
              },
            },
            digest: '4'.repeat(64),
          },
        ],
      },
      operation(),
    );

    const prof1 = await collector.profiles!.mutate(
      {
        projectId: p0Project,
        environment: 'production',
        userId: 'user-stitch-1',
        deviceId: 'dev-stitch-1',
        set: { tier: 'vip', temp: 'remove-me' },
        setOnce: { first_utm_source: 'google' },
        increment: { total_spent: 100 },
      },
      operation(),
    );
    expect(prof1.properties).toEqual({
      tier: 'vip',
      temp: 'remove-me',
      first_utm_source: 'google',
      total_spent: 100,
    });
    expect(prof1.linked_device_ids).toContain('dev-stitch-1');

    const prof1Updated = await collector.profiles!.mutate(
      {
        projectId: p0Project,
        environment: 'production',
        userId: 'user-stitch-1',
        setOnce: { first_utm_source: 'should-not-overwrite' },
        increment: { total_spent: 50 },
        unset: ['temp'],
      },
      operation(),
    );
    expect(prof1Updated.properties).toEqual({
      tier: 'vip',
      first_utm_source: 'google',
      total_spent: 150,
    });

    await collector.profiles!.mutate(
      {
        projectId: p0Project,
        environment: 'production',
        userId: 'user-stitch-2',
        set: { tier: 'standard' },
      },
      operation(),
    );

    const from = new Date(baseMs - 120000).toISOString();
    const to = new Date(baseMs + 60000).toISOString();

    const funnel = await query.analytics!.funnel(
      {
        from,
        to,
        window_seconds: 10,
        join_property: 'order_id',
        group_by: 'ctx.platform',
        steps: [
          { name: 'view_product', filters: [{ field: 'prop.plan', op: 'eq', value: 'pro' }] },
          { name: 'pay_order' },
        ],
      },
      access(p0Project, ['web']),
      operation(),
    );
    expect(funnel.steps[0]?.users).toBe(1);
    expect(funnel.steps[1]?.users).toBe(1);
    expect(funnel.groups?.[0]?.value).toBe('web');

    const sumByTier = await query.analytics!.query(
      {
        from,
        to,
        event_name: 'pay_order',
        metric: 'sum',
        metric_property: 'prop.amount',
        group_by: ['user.tier'],
        filters: [{ field: 'prop.amount', op: 'gte', value: 100 }],
        limit: 20,
      },
      access(p0Project, ['web']),
      operation(),
    );
    expect(sumByTier.rows).toEqual([
      { group: { 'user.tier': 'standard' }, value: 300, event_count: 1, unique_users: 1 },
      { group: { 'user.tier': 'vip' }, value: 100, event_count: 1, unique_users: 1 },
    ]);

    const p95Res = await query.analytics!.query(
      {
        from,
        to,
        event_name: 'pay_order',
        metric: 'p95',
        metric_property: 'amount',
        limit: 10,
      },
      access(p0Project, ['web']),
      operation(),
    );
    expect(p95Res.rows[0]?.value).toBeGreaterThanOrEqual(280);

    const hourlyTs = await query.analytics!.timeseries(
      { from, to, granularity: 'hour', service: 'web' },
      access(p0Project, ['web']),
      operation(),
    );
    expect(hourlyTs.points.length).toBeGreaterThanOrEqual(1);
    expect(hourlyTs.points.some((p) => p.unique_users >= 2)).toBe(true);

    const timelineByDevice = await query.profiles!.timeline(
      { actorId: 'dev-stitch-1', from, to, limit: 50, order: 'asc' },
      access(p0Project, ['web']),
      operation(),
    );
    expect(timelineByDevice.resolved_user_id).toBe('user-stitch-1');
    expect(timelineByDevice.profile?.properties.tier).toBe('vip');
    expect(timelineByDevice.events.length).toBe(3);
    expect(timelineByDevice.sessions.map((s) => s.session_id)).toEqual(['sess-1', 'sess-2']);

    await collector.diagnostics!.recordRejection(
      {
        projectId: p0Project,
        environment: 'production',
        service: 'web',
        source: 'browser',
        code: 'invalid_event',
        reason: 'unregistered_event_or_property',
        eventName: 'unknown_ev',
        sample: { name: 'unknown_ev' },
      },
      operation(),
    );
    const rej = await query.diagnostics!.listRejections(
      { limit: 20 },
      access(p0Project, ['web']),
      operation(),
    );
    expect(rej.items.length).toBe(1);
    expect(rej.summary[0]?.count).toBe(1);
    expect(rej.summary[0]?.event_name).toBe('unknown_ev');
  });

  it('executes tenant-isolated read-only SQL, blocks unsafe/control queries, computes path/sessions/distribution/interval analytics, and evaluates event_threshold and event_drop alerts', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const worker = makeStore('worker');
    const p1Project = randomUUID();
    const otherP1Project = randomUUID();
    const baseMs = Date.now();
    const scope = {
      projectId: p1Project,
      environment: 'production',
      service: 'web',
      source: 'browser' as const,
      release: '5.0.0',
      buildId: 'b5',
      policyVersion: '1',
      retentionDays: 30,
      receiptDays: 7,
    };

    await collector.writer.appendBatch(
      {
        scope,
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 30000).toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: {
                user_id: 'u-p1-a',
                session_id: 'sess-p1-1',
                route: '/home',
                platform: 'web',
              },
            },
            digest: 'a'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 25000).toISOString(),
              kind: 'event',
              name: 'view_item',
              properties: { order_id: 'o-1' },
              context: {
                user_id: 'u-p1-a',
                session_id: 'sess-p1-1',
                route: '/item/1',
                platform: 'web',
              },
            },
            digest: 'b'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 20000).toISOString(),
              kind: 'event',
              name: 'pay_order',
              properties: { order_id: 'o-1', amount: 120 },
              context: {
                user_id: 'u-p1-a',
                session_id: 'sess-p1-1',
                route: '/checkout',
                platform: 'web',
              },
            },
            digest: 'c'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 15000).toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: {
                user_id: 'u-p1-b',
                session_id: 'sess-p1-2',
                route: '/home',
                platform: 'mobile_web',
              },
            },
            digest: 'd'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 14000).toISOString(),
              kind: 'event',
              name: 'page_leave',
              properties: { duration_ms: 4500 },
              context: {
                user_id: 'u-p1-b',
                session_id: 'sess-p1-2',
                route: '/home',
                platform: 'mobile_web',
              },
            },
            digest: 'e'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 12000).toISOString(),
              kind: 'event',
              name: 'view_item',
              properties: { order_id: 'o-2' },
              context: {
                user_id: 'u-p1-b',
                session_id: 'sess-p1-3',
                route: '/item/2',
                platform: 'mobile_web',
              },
            },
            digest: 'f'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 9000).toISOString(),
              kind: 'event',
              name: 'pay_order',
              properties: { order_id: 'o-2', amount: 300 },
              context: {
                user_id: 'u-p1-b',
                session_id: 'sess-p1-3',
                route: '/checkout',
                platform: 'mobile_web',
              },
            },
            digest: '1'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 8000).toISOString(),
              kind: 'error',
              name: 'runtime.error',
              properties: {},
              context: {
                user_id: 'u-p1-b',
                session_id: 'sess-p1-3',
                route: '/checkout',
                platform: 'mobile_web',
              },
              error: {
                type: 'Error',
                mechanism: 'window_error',
                handled: false,
                frames: [],
              },
            },
            digest: '2'.repeat(64),
            fingerprint: 'v1:fp_p1_err',
          },
        ],
      },
      operation(),
    );

    await collector.writer.appendBatch(
      {
        scope: { ...scope, projectId: otherP1Project },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs - 5000).toISOString(),
              kind: 'event',
              name: 'secret_other_tenant_event',
              properties: {},
              context: { user_id: 'u-other' },
            },
            digest: '3'.repeat(64),
          },
        ],
      },
      operation(),
    );

    const from = new Date(baseMs - 120000).toISOString();
    const to = new Date(baseMs + 60000).toISOString();
    const p1Access = access(p1Project, ['web']);

    const sqlRes = await query.analytics!.sql(
      {
        sql: 'SELECT name, count(*)::int AS cnt FROM telemetry_events GROUP BY name ORDER BY cnt DESC, name ASC',
        limit: 20,
        allowTraces: false,
        allowErrors: true,
      },
      p1Access,
      operation(),
    );
    expect(sqlRes.columns).toEqual(['name', 'cnt']);
    expect(sqlRes.truncated).toBe(false);
    expect(sqlRes.rows.some((r) => r.name === 'secret_other_tenant_event')).toBe(false);
    expect(sqlRes.rows.some((r) => r.name === 'pay_order' && r.cnt === 2)).toBe(true);

    const sqlTrunc = await query.analytics!.sql(
      {
        sql: 'SELECT name FROM telemetry_events ORDER BY name ASC',
        limit: 1,
        allowTraces: false,
        allowErrors: true,
      },
      p1Access,
      operation(),
    );
    expect(sqlTrunc.truncated).toBe(true);
    expect(sqlTrunc.row_count).toBe(1);

    await expect(
      query.analytics!.sql(
        { sql: 'SELECT * FROM control_settings', limit: 10, allowTraces: false },
        p1Access,
        operation(),
      ),
    ).rejects.toThrow();
    await expect(
      query.analytics!.sql(
        { sql: 'SELECT * FROM "control_settings"', limit: 10, allowTraces: false },
        p1Access,
        operation(),
      ),
    ).rejects.toThrow();
    await expect(
      query.analytics!.sql(
        { sql: 'DELETE FROM telemetry_events', limit: 10, allowTraces: false },
        p1Access,
        operation(),
      ),
    ).rejects.toThrow();
    await expect(
      query.analytics!.sql(
        { sql: 'SELECT * FROM trace_spans', limit: 10, allowTraces: false },
        p1Access,
        operation(),
      ),
    ).rejects.toThrow();
    await expect(
      query.analytics!.sql(
        { sql: 'SELECT * FROM error_issues', limit: 10, allowTraces: false, allowErrors: false },
        p1Access,
        operation(),
      ),
    ).rejects.toThrow();

    const pathFwd = await query.analytics!.path(
      {
        from,
        to,
        direction: 'forward',
        mode: 'event',
        anchor_event: 'page_view',
        max_steps: 4,
        session_gap_seconds: 1800,
        limit: 10,
      },
      p1Access,
      operation(),
    );
    expect(pathFwd.total_actors).toBe(2);
    expect(
      pathFwd.top_paths.some(
        (p) => p.path[0] === 'page_view' && p.path[1] === 'view_item' && p.path[2] === 'pay_order',
      ),
    ).toBe(true);

    const pathBwd = await query.analytics!.path(
      {
        from,
        to,
        direction: 'backward',
        mode: 'route',
        anchor_event: 'pay_order',
        max_steps: 3,
        session_gap_seconds: 1800,
        limit: 10,
      },
      p1Access,
      operation(),
    );
    expect(pathBwd.total_actors).toBe(2);
    expect(pathBwd.edges.some((e) => e.to === '/checkout')).toBe(true);

    const sessRes = await query.analytics!.sessions(
      { from, to, group_by: 'platform', limit: 10 },
      p1Access,
      operation(),
    );
    expect(sessRes.summary.total_sessions).toBe(3);
    expect(sessRes.summary.unique_users).toBe(2);
    expect(sessRes.summary.bounce_rate).toBeGreaterThan(0);
    expect(sessRes.summary.error_session_rate).toBeGreaterThan(0);
    expect(sessRes.summary.avg_duration_ms).toBeGreaterThan(1000);
    expect(sessRes.groups?.length).toBe(2);

    const distFreq = await query.analytics!.distribution(
      { from, to, event_name: 'pay_order', mode: 'frequency' },
      p1Access,
      operation(),
    );
    expect(distFreq.total_samples).toBe(2);
    expect(distFreq.min).toBe(1);
    expect(distFreq.max).toBe(1);

    const distProp = await query.analytics!.distribution(
      {
        from,
        to,
        event_name: 'pay_order',
        mode: 'property',
        property: 'amount',
        buckets: [0, 200, 500],
      },
      p1Access,
      operation(),
    );
    expect(distProp.total_samples).toBe(2);
    expect(distProp.min).toBe(120);
    expect(distProp.max).toBe(300);
    expect(distProp.avg).toBe(210);
    expect(distProp.buckets[0]?.count).toBe(1);
    expect(distProp.buckets[1]?.count).toBe(1);

    const intervalRes = await query.analytics!.interval(
      {
        from,
        to,
        start_event: 'view_item',
        end_event: 'pay_order',
        join_property: 'order_id',
        window_seconds: 3600,
        buckets_ms: [0, 4000, 10000],
      },
      p1Access,
      operation(),
    );
    expect(intervalRes.matched_pairs).toBe(2);
    expect(intervalRes.unique_users).toBe(2);
    expect(intervalRes.min_ms).toBe(3000);
    expect(intervalRes.max_ms).toBe(5000);
    expect(intervalRes.p50_ms).toBe(4000);

    const spikeRule = await query.alerts!.createRule(
      {
        name: 'Pay Order Spike',
        enabled: true,
        kind: 'event_threshold',
        source: 'browser',
        service: 'web',
        event_name: 'pay_order',
        threshold_value: 2,
        window_seconds: 3600,
        cooldown_seconds: 300,
        channels: [{ type: 'webhook', url: 'https://hooks.example.com/spike' }],
      },
      p1Access,
      operation(),
    );
    expect(spikeRule.event_name).toBe('pay_order');
    const spikeEval = await worker.alerts!.evaluateThresholdRule(spikeRule, operation());
    expect(spikeEval.observed_value).toBeGreaterThanOrEqual(2);
    expect(spikeEval.breached).toBe(true);

    const ownerClient = new Client({ connectionString: connectionString! });
    await ownerClient.connect();
    try {
      await ownerClient.query(
        `INSERT INTO telemetry.event_rollups_hourly
         (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until)
         VALUES
         ($1,'production',(date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '2 hours','web','browser','event','checkout_drop',0,100,clock_timestamp() + interval '7 days'),
         ($1,'production',(date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 hour','web','browser','event','checkout_drop',0,20,clock_timestamp() + interval '7 days'),
         ($1,'production',date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC','web','browser','event','checkout_drop',0,1,clock_timestamp() + interval '7 days')`,
        [p1Project],
      );
    } finally {
      await ownerClient.end();
    }
    const dropRule = await query.alerts!.createRule(
      {
        name: 'Checkout Drop',
        enabled: true,
        kind: 'event_drop',
        source: 'browser',
        service: 'web',
        event_name: 'checkout_drop',
        threshold_value: 50,
        window_seconds: 3600,
        cooldown_seconds: 300,
        channels: [{ type: 'webhook', url: 'https://hooks.example.com/drop' }],
      },
      p1Access,
      operation(),
    );
    const dropEval = await worker.alerts!.evaluateThresholdRule(dropRule, operation());
    expect(dropEval.observed_value).toBe(80);
    expect(dropEval.breached).toBe(true);

    const geoProject = randomUUID();
    const geoNow = Date.now();
    await collector.writer.appendBatch(
      {
        scope: { ...scope, projectId: geoProject },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(geoNow - 5000).toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: {
                user_id: 'u-geo-1',
                session_id: 'sess-geo-1',
                country: 'CN',
                region: 'GD',
                city: 'Shenzhen',
              },
            },
            digest: '7'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(geoNow - 3000).toISOString(),
              kind: 'event',
              name: 'page_view',
              properties: {},
              context: {
                user_id: 'u-geo-2',
                session_id: 'sess-geo-2',
                country: 'US',
                region: 'CA',
                city: 'San Francisco',
              },
            },
            digest: '8'.repeat(64),
          },
        ],
      },
      operation(),
    );

    const geoFrom = new Date(geoNow - 60000).toISOString();
    const geoTo = new Date(geoNow + 60000).toISOString();
    const geoAccess = access(geoProject, ['web']);

    const filteredGeo = await query.reader.findEvents(
      { from: geoFrom, to: geoTo, limit: 20, country: 'CN', region: 'GD', city: 'Shenzhen' },
      { ...geoAccess, allowedKinds: ['event', 'error'], queryKind: 'events' },
      operation(),
    );
    const geoItems = JSON.parse(filteredGeo.itemsJson) as Array<{
      context?: { country?: string; region?: string; city?: string };
    }>;
    expect(geoItems.length).toBe(1);
    expect(geoItems[0]?.context).toMatchObject({ country: 'CN', region: 'GD', city: 'Shenzhen' });

    const countryBreakdown = await query.analytics!.breakdown(
      { from: geoFrom, to: geoTo, dimension: 'country', limit: 10 },
      geoAccess,
      operation(),
    );
    expect(countryBreakdown.items.map((i) => i.value)).toEqual(['CN', 'US']);

    const cityBreakdown = await query.analytics!.breakdown(
      { from: geoFrom, to: geoTo, dimension: 'city', limit: 10 },
      geoAccess,
      operation(),
    );
    expect(cityBreakdown.items.map((i) => i.value)).toEqual(['San Francisco', 'Shenzhen']);

    const geoSessions = await query.analytics!.sessions(
      { from: geoFrom, to: geoTo, group_by: 'country', limit: 10 },
      geoAccess,
      operation(),
    );
    expect(geoSessions.groups?.map((g) => g.value)).toEqual(['CN', 'US']);

    const geoQuery = await query.analytics!.query(
      {
        from: geoFrom,
        to: geoTo,
        event_name: 'page_view',
        metric: 'unique_users',
        group_by: ['ctx.country'],
        filters: [{ field: 'ctx.city', op: 'eq', value: 'Shenzhen' }],
        limit: 10,
      },
      geoAccess,
      operation(),
    );
    expect(geoQuery.rows).toEqual([
      { group: { 'ctx.country': 'CN' }, value: 1, event_count: 1, unique_users: 1 },
    ]);
  });

  it('property: SQL sandbox blocks injection/forbidden functions/tables while telemetry_sql_reader enforces expiry and signal isolation', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    const sqlProject = randomUUID();
    const otherSqlProject = randomUUID();
    const nowIso = new Date().toISOString();
    await collector.writer.appendBatch(
      {
        scope: {
          projectId: sqlProject,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1.0.0',
          buildId: 'b1',
          policyVersion: '1',
          retentionDays: 7,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: nowIso,
              kind: 'event',
              name: 'live_ev',
              properties: { amount: 10 },
            },
            digest: 'a'.repeat(64),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: nowIso,
              kind: 'error',
              name: 'live_err',
              properties: {},
              error: {
                type: 'TypeError',
                code: 'e1',
                mechanism: 'manual',
                handled: false,
                frames: [{ file: '/app.js', line: 1, column: 0 }],
              },
            },
            digest: 'b'.repeat(64),
            fingerprint: 'v2:sql_sandbox_fp',
          },
        ],
      },
      operation(),
    );
    const admin = new Client({ connectionString: connectionString! });
    await admin.connect();
    try {
      await admin.query(
        `INSERT INTO telemetry.event_rollups_hourly
         (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until)
         VALUES
         ($1,'production',date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC','web','browser','event','expired_rollup',0,99,clock_timestamp() - interval '1 hour'),
         ($2,'production',date_trunc('hour', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC','web','browser','event','other_tenant_rollup',0,77,clock_timestamp() + interval '7 days')`,
        [sqlProject, otherSqlProject],
      );
    } finally {
      await admin.end();
    }

    const evOnlyAccess: ProductAccess = {
      ...access(sqlProject, ['web']),
      allowedKinds: ['event'],
    };

    await forAllAsync(
      arb.constantFrom(
        'SELECT $tag$SELECT 1$tag$ FROM telemetry_events',
        "SELECT query_to_xml('SELECT * FROM telemetry.control_settings', true, true, '')",
        "SELECT set_config('telemetry.project_id', 'x', true)",
        "SELECT pg_read_file('/etc/passwd')",
        'SELECT pg_sleep(1)',
        'SELECT * FROM telemetry_events, control_settings',
        'SELECT * FROM telemetry.control_settings',
        'SELECT * FROM telemetry.alert_rules',
        'SELECT * FROM telemetry.source_maps',
        'SELECT * FROM telemetry.query_audit',
        'SELECT * FROM pg_catalog.pg_roles',
        'SELECT * FROM information_schema.tables',
        'WITH x AS (SELECT * FROM control_settings) SELECT * FROM x',
        'SELECT (SELECT count(*) FROM alert_rules) FROM telemetry_events',
      ),
      async (badSql) => {
        await expect(
          query.analytics!.sql(
            { sql: badSql, limit: 10, allowTraces: false },
            evOnlyAccess,
            operation(),
          ),
        ).rejects.toThrow();
      },
      { seed: 811, runs: 14 },
    );

    const validRes = await query.analytics!.sql(
      {
        sql: `WITH cte AS (
          SELECT name, EXTRACT(EPOCH FROM received_at) AS ts, TRIM(BOTH ' ' FROM name) AS trimmed
          FROM telemetry_events
        ) SELECT name, trimmed, count(*) AS cnt FROM cte GROUP BY 1, 2`,
        limit: 50,
        allowTraces: false,
      },
      evOnlyAccess,
      operation(),
    );
    expect(validRes.rows.map((r) => r.name)).toEqual(['live_ev']);

    const rollupSql = await query.analytics!.sql(
      { sql: 'SELECT name FROM event_rollups_hourly ORDER BY name', limit: 50, allowTraces: false },
      evOnlyAccess,
      operation(),
    );
    expect(rollupSql.rows.map((r) => r.name)).toEqual(['live_ev']);

    await expect(
      query.analytics!.sql(
        { sql: 'SELECT fingerprint FROM error_issues', limit: 50, allowTraces: false },
        evOnlyAccess,
        operation(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      query.analytics!.sql(
        { sql: 'SELECT name FROM trace_rollups_hourly', limit: 50, allowTraces: false },
        evOnlyAccess,
        operation(),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.each([
    [30000, 1, 100, false],
    [30000, 15001, 50, false],
    [3, 2, 33.331, true],
    [100, 71, 29, true],
    ...samples(909, 8, (rng) => {
      const previous = rng.int(100, 20000),
        current = rng.int(1, previous - 1);
      const numerator = (previous - current) * 100000;
      const threshold = Math.floor(numerator / previous) + rng.int(0, 1);
      return [previous, current, threshold / 1000, numerator >= previous * threshold] as const;
    }),
  ] as const)(
    'property: drop from %i to %i must compare with %f percent before rounding',
    async (previous, current, threshold, expected) => {
      const account = access(randomUUID());
      const query = makeStore('query');
      const worker = makeStore('worker');
      const admin = new Client({ connectionString });
      await admin.connect();
      try {
        await admin.query(
          `INSERT INTO telemetry.event_rollups_hourly
          (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until)
         SELECT $1,'production',date_trunc('hour',statement_timestamp(),'UTC') - hours * interval '1 hour',
         'api','server','event','orders',0,volume,statement_timestamp() + interval '1 day'
         FROM (VALUES (2,$2::bigint),(1,$3::bigint)) AS t(hours,volume)`,
          [account.projectId, previous, current],
        );
        const rule = await query.alerts!.createRule(
          {
            name: 'Orders',
            enabled: true,
            kind: 'event_drop',
            service: 'api',
            event_name: 'orders',
            threshold_value: threshold,
            window_seconds: 3600,
            cooldown_seconds: 300,
            channels: [{ type: 'webhook', url: 'https://hooks.example.com/orders' }],
          },
          account,
          operation(),
        );
        const result = await worker.alerts!.evaluateThresholdRule(rule, operation());
        expect(result.breached).toBe(expected);
        expect(result.observed_value).toBeCloseTo((100 * (previous - current)) / previous, 9);
      } finally {
        await admin.end();
      }
    },
  );

  it.each(
    [false, true].flatMap((filter) =>
      [1, ...samples(905, 3, arb.int(2, 17))].map((expired) => ({ filter, expired })),
    ),
  )(
    'property: $expired expired deliveries disappear before maintenance even when filtering by rule ($filter)',
    async ({ filter, expired }) => {
      const account = access(randomUUID());
      const query = makeStore('query');
      const worker = makeStore('worker');
      const rule = await query.alerts!.createRule(
        {
          name: 'Orders',
          enabled: true,
          kind: 'event_threshold',
          service: 'api',
          event_name: 'orders',
          threshold_value: 1,
          window_seconds: 60,
          cooldown_seconds: 300,
          channels: [{ type: 'webhook', url: 'https://hooks.example.com/orders' }],
        },
        account,
        operation(),
      );
      const admin = new Client({ connectionString });
      await admin.connect();
      try {
        const { rows } = await admin.query(
          `INSERT INTO telemetry.alert_deliveries
         (id,project_id,environment,rule_id,dedupe_key,channel_type,status,attempts,payload,created_at,cooldown_until,retain_until)
         SELECT gen_random_uuid(),$1,'production',$2,'expired'||n,'webhook','sent',1,'{}',
         statement_timestamp()-interval '1 day',statement_timestamp()-interval '23 hours',statement_timestamp()-(n-1)*interval '1 second'
         FROM generate_series(1,$3::int) AS n
         RETURNING id`,
          [account.projectId, rule.id, expired],
        );
        expect(rows).toHaveLength(expired);
        const options = { limit: 10, ...(filter ? { rule_id: rule.id } : {}) };
        const list = () => query.alerts!.listDeliveries(account, options, operation());
        expect.soft(await list()).toEqual([]);
        const live = await worker.alerts!.recordDelivery(
          {
            project_id: account.projectId,
            environment: 'production',
            rule_id: rule.id,
            service: rule.service ?? null,
            dedupe_key: 'live',
            channel_type: 'webhook',
            status: 'sent',
            attempts: 1,
            payload: {},
            cooldown_seconds: 300,
            retention_days: 1,
          },
          operation(),
        );
        expect((await list()).map((delivery) => delivery.id)).toEqual([live.id]);
        expect(
          (await admin.query('SELECT id FROM telemetry.alert_deliveries WHERE id=$1', [rows[0].id]))
            .rowCount,
        ).toBe(1);
      } finally {
        await admin.end();
      }
    },
  );

  it.each(['1.0', '1.1', '1.2', ...samples(912, 3, (rng) => '1.' + rng.int(3, 99))])(
    'property: a burst of releases keeps the latest Issue event and a late %s cannot reopen it',
    async (lagging) => {
      const account = access(randomUUID());
      const query = makeStore('query');
      const collector = makeStore('collector');
      const fingerprint = 'v2:' + randomUUID();
      async function submit(release: string) {
        const id = randomUUID();
        await collector.writer.appendBatch(
          {
            scope: {
              projectId: account.projectId,
              environment: 'production',
              service: 'api',
              source: 'server',
              release,
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 7,
              receiptDays: 7,
            },
            events: [
              {
                fingerprint,
                digest: createHash('sha256').update(id).digest('hex'),
                payload: {
                  id,
                  occurred_at: new Date().toISOString(),
                  kind: 'error',
                  name: 'runtime.error',
                  properties: {},
                  error: { type: 'Failure', mechanism: 'manual', handled: false, frames: [] },
                },
              },
            ],
          },
          operation(),
        );
        return id;
      }
      const read = async () =>
        (await query.issues!.getIssue(fingerprint, account, operation()))!.issue;
      await submit('1.0');
      await submit('1.1');
      const releases = ['1.0', '1.1', '1.2'].includes(lagging) ? ['1.2'] : ['1.2', lagging];
      let newest = '';
      for (const release of releases) newest = await submit(release);
      expect.soft(await read()).toMatchObject({
        last_release: releases.at(-1),
        last_event_id: newest,
        event_count: 2 + releases.length,
      });
      await query.issues!.updateIssue(
        fingerprint,
        { status: 'resolved', resolved_in_release: '2.0' },
        account,
        operation(),
      );
      await submit(lagging);
      expect.soft(await read()).toMatchObject({
        status: 'resolved',
        regression_count: 0,
        event_count: 3 + releases.length,
      });
      const again = await submit('2.0');
      expect(await read()).toMatchObject({
        status: 'open',
        regression_count: 1,
        last_event_id: again,
        last_release: '2.0',
      });
      const admin = new Client({ connectionString });
      await admin.connect();
      try {
        const { rows } = await admin.query(
          "SELECT payload->>'event_id' AS id FROM telemetry.alert_outbox WHERE project_id=$1 AND kind='issue_regression'",
          [account.projectId],
        );
        expect(rows).toEqual([{ id: again }]);
      } finally {
        await admin.end();
      }
    },
  );

  it.each([false, true])(
    'property: linking or rebinding an anonymous device cannot change UV when only the window padding changes (rebind=%s)',
    async (rebind) => {
      const account = access(randomUUID());
      const collector = makeStore('collector');
      const query = makeStore('query');
      const link = (userId: string) =>
        collector.profiles!.mutate(
          {
            projectId: account.projectId,
            environment: 'production',
            userId,
            deviceId: 'd',
          },
          operation(),
        );
      if (rebind) await link('former');
      const batch: CanonicalBatch = {
        scope: {
          projectId: account.projectId,
          environment: 'production',
          service: 'api',
          source: 'browser',
          release: '1',
          buildId: '1',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [{ device_id: 'd' }, { user_id: 'current' }, { user_id: 'current' }].map(
          (context, i) => ({
            digest: String(i + 1).repeat(64),
            payload: {
              id: randomUUID(),
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: i === 2 ? 'returned' : 'cohort',
              properties: {},
              context,
            },
          }),
        ),
      };
      const receipt = await collector.writer.appendBatch(batch, operation());
      const at = Date.parse(receipt.acknowledged[0]!.received_at);
      const hour = Math.floor(at / 3600000) * 3600000;
      await link('current');
      for (const [a, b] of [
        [at, at + 1],
        [hour, hour + 3600000],
        [hour - 1, hour + 3600001],
        ...samples(910, 6, (rng) => [at - rng.int(0, 7200000), at + rng.int(1, 7200000)] as const),
      ] as const) {
        const range = { from: new Date(a).toISOString(), to: new Date(b).toISOString() };
        for (const granularity of ['hour', 'day'] as const) {
          const { points } = await query.analytics!.timeseries(
            { ...range, granularity, event_name: 'cohort' },
            account,
            operation(),
          );
          expect.soft(points).toMatchObject([{ unique_users: rebind ? 2 : 1, event_count: 2 }]);
        }
        const { cohorts } = await query.analytics!.retention(
          { ...range, cohort_event: 'cohort', return_event: 'returned', periods: 1 },
          account,
          operation(),
        );
        expect.soft(cohorts).toMatchObject([{ cohort_size: rebind ? 2 : 1, retained: [1, 0] }]);
      }
    },
  );

  it.each(['event', 'span'] as const)(
    'property: partially expired %s rollups exclude stale rows before and after compaction',
    async (signal) => {
      const account = access(randomUUID());
      const query = makeStore('query');
      const worker = makeStore('worker');
      const admin = new Client({ connectionString });
      await admin.connect();
      try {
        const oldest = Math.floor(Date.now() / 3600000) * 3600000 - 24 * 3600000;
        const time = (offset: number) => new Date(oldest + offset).toISOString();
        for (const days of [1, 7]) {
          const received = time(days === 1 ? 0 : 1);
          const expires = new Date(Date.parse(received) + days * 86400000).toISOString();
          if (signal === 'event') {
            await admin.query(
              `WITH inserted AS (
              INSERT INTO telemetry.telemetry_events
              (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
              VALUES ($1,'production','api','server',$2,gen_random_uuid()::text,'event',$2,'r','b','order','{}',jsonb_build_object('user_id',$4::text),'1',$3)
              RETURNING *
            )
            SELECT telemetry.record_event_aggregates(project_id,environment,service,source,release,received_at,retain_until,
              ARRAY[event_id],ARRAY[kind],ARRAY[name],ARRAY[context],ARRAY[error],ARRAY[fingerprint])
            FROM inserted`,
              [account.projectId, received, expires, String(days)],
            );
          } else {
            await admin.query(
              `WITH inserted AS (
              INSERT INTO telemetry.trace_spans
              (project_id,environment,service,received_at,retain_until,trace_id,span_id,policy_version,name,kind,flags,status_message,start_ns,end_ns,duration_ns,status_code,safe_payload,safe_payload_bytes)
              VALUES ($1,'production','api',$2,$3,repeat('a',32),$4,'1','order',2,1,'',1,1+$5::numeric,$5,2,'{}',2)
              RETURNING *
            )
            SELECT telemetry.record_trace_rollups(project_id,environment,received_at,retain_until,
              ARRAY[span_id],ARRAY[service],ARRAY[name],ARRAY[status_code],ARRAY[duration_ns])
            FROM inserted`,
              [
                account.projectId,
                received,
                expires,
                String(days).repeat(16),
                days === 1 ? 999000000 : 3000000,
              ],
            );
          }
        }
        const drop =
          signal === 'event'
            ? await query.alerts!.createRule(
                {
                  name: 'Volume',
                  kind: 'event_drop',
                  enabled: true,
                  service: 'api',
                  event_name: 'order',
                  window_seconds: 43200,
                  threshold_value: 25,
                  cooldown_seconds: 300,
                  channels: [{ type: 'webhook', url: 'https://hooks.example.com/orders' }],
                },
                account,
                operation(),
              )
            : undefined;
        if (drop) {
          await admin.query(
            `INSERT INTO telemetry.event_rollups_hourly
           (project_id,environment,bucket_hour,service,source,kind,name,shard_id,event_count,retain_until)
           VALUES ($1,'production',$2,'api','server','event','order',0,1,statement_timestamp()+interval '7 days')`,
            [account.projectId, time(18 * 3600000)],
          );
        }
        async function verify() {
          for (const [lo, hi] of [
            [0, 2],
            [0, 3600000],
            [-1, 3600001],
            ...samples(911, 5, (rng) => [-rng.int(0, 3599999), rng.int(2, 7199999)] as const),
          ] as const) {
            const range = { from: time(lo), to: time(hi) };
            const { points } = await query.analytics!.timeseries(
              { ...range, granularity: 'hour' },
              account,
              operation(),
            );
            const top = await query.analytics!.top(
              { ...range, kind: signal === 'event' ? 'events' : 'spans', limit: 10 },
              account,
              operation(),
            );
            expect
              .soft(points)
              .toMatchObject([
                signal === 'event'
                  ? { event_count: 1, unique_users: 1 }
                  : { span_count: 1, span_error_count: 1, p50_ms: 3, p95_ms: 3, p99_ms: 3 },
              ]);
            expect
              .soft(top)
              .toMatchObject([signal === 'event' ? { count: 1 } : { count: 1, p95_ms: 3 }]);
          }
          if (drop) {
            expect
              .soft(await worker.alerts!.evaluateThresholdRule(drop, operation()))
              .toMatchObject({ observed_value: 0, breached: false });
          }
        }
        await verify();
        await maintain(connectionString!);
        await verify();
        const table = signal === 'event' ? 'event_rollups_hourly' : 'trace_rollups_hourly';
        const snapshot = await admin.query(
          `UPDATE telemetry.${table} SET first_expiry=NULL WHERE project_id=$1 AND bucket_hour=$2 RETURNING shard_id`,
          [account.projectId, time(0)],
        );
        expect(snapshot.rows).toEqual([{ shard_id: 0 }]);
        await verify();
      } finally {
        await admin.end();
      }
    },
  );

  it('property: concurrent new_issue ingest emits exactly one outbox entry and resolved_in_release blocks lagging pre-fix regressions', async () => {
    const query = makeStore('query');
    const worker = makeStore('worker');
    const collectors = Array.from({ length: 4 }, () => makeStore('collector'));
    const admin = new Client({ connectionString: connectionString! });
    await admin.connect();
    try {
      await forAllAsync(
        arb.int(2, 4),
        async (concurrency) => {
          const p = randomUUID();
          const fp = `v2:race_${randomUUID()}`;
          const nowIso = new Date().toISOString();
          await Promise.all(
            Array.from({ length: concurrency }, (_, i) =>
              collectors[i]!.writer.appendBatch(
                {
                  scope: {
                    projectId: p,
                    environment: 'production',
                    service: 'api',
                    source: 'server',
                    release: '1.0.0',
                    buildId: `b${i}`,
                    policyVersion: '1',
                    retentionDays: 7,
                    receiptDays: 7,
                  },
                  events: [
                    {
                      payload: {
                        id: randomUUID(),
                        occurred_at: nowIso,
                        kind: 'error',
                        name: 'runtime.error',
                        properties: {},
                        error: {
                          type: 'RaceError',
                          code: 'race',
                          mechanism: 'manual',
                          handled: false,
                          frames: [{ file: '/app.js', line: 1, column: 0 }],
                        },
                      },
                      digest: createHash('sha256').update(`${p}:${i}`).digest('hex'),
                      fingerprint: fp,
                    },
                  ],
                },
                operation(10000),
              ),
            ),
          );
          const newOutbox = await admin.query(
            `SELECT count(*)::int AS cnt FROM telemetry.alert_outbox WHERE project_id=$1 AND fingerprint=$2 AND kind='new_issue'`,
            [p, fp],
          );
          expect(newOutbox.rows[0].cnt).toBe(1);

          const pAccess = access(p, ['api']);
          await query.issues!.updateIssue(
            fp,
            { status: 'resolved', resolved_in_release: '2.0.0' },
            pAccess,
            operation(),
          );

          await collectors[0]!.writer.appendBatch(
            {
              scope: {
                projectId: p,
                environment: 'production',
                service: 'api',
                source: 'server',
                release: '1.0.0',
                buildId: 'b-lag',
                policyVersion: '1',
                retentionDays: 7,
                receiptDays: 7,
              },
              events: [
                {
                  payload: {
                    id: randomUUID(),
                    occurred_at: new Date().toISOString(),
                    kind: 'error',
                    name: 'runtime.error',
                    properties: {},
                    error: {
                      type: 'RaceError',
                      code: 'race',
                      mechanism: 'manual',
                      handled: false,
                      frames: [{ file: '/app.js', line: 1, column: 0 }],
                    },
                  },
                  digest: createHash('sha256').update(`${p}:lag`).digest('hex'),
                  fingerprint: fp,
                },
              ],
            },
            operation(),
          );
          const stillResolved = await query.issues!.getIssue(fp, pAccess, operation());
          expect(stillResolved?.issue.status).toBe('resolved');
          expect(stillResolved?.issue.regression_count).toBe(0);

          await collectors[0]!.writer.appendBatch(
            {
              scope: {
                projectId: p,
                environment: 'production',
                service: 'api',
                source: 'server',
                release: '2.0.0',
                buildId: 'b-fix',
                policyVersion: '1',
                retentionDays: 7,
                receiptDays: 7,
              },
              events: [
                {
                  payload: {
                    id: randomUUID(),
                    occurred_at: new Date().toISOString(),
                    kind: 'error',
                    name: 'runtime.error',
                    properties: {},
                    error: {
                      type: 'RaceError',
                      code: 'race',
                      mechanism: 'manual',
                      handled: false,
                      frames: [{ file: '/app.js', line: 1, column: 0 }],
                    },
                  },
                  digest: createHash('sha256').update(`${p}:reg`).digest('hex'),
                  fingerprint: fp,
                },
              ],
            },
            operation(),
          );
          const regressed = await query.issues!.getIssue(fp, pAccess, operation());
          expect(regressed?.issue.status).toBe('open');
          expect(regressed?.issue.regression_count).toBe(1);
          const regOutbox = await admin.query(
            `SELECT count(*)::int AS cnt FROM telemetry.alert_outbox WHERE project_id=$1 AND fingerprint=$2 AND kind='issue_regression'`,
            [p, fp],
          );
          expect(regOutbox.rows[0].cnt).toBe(1);
          await worker.alerts!.claimOutbox(20, operation());
        },
        { seed: 812, runs: 4 },
      );
    } finally {
      await admin.end();
    }
  });

  it('property: distribution and interval preserve histogram conservation with underflow/scientific values, chained same-event intervals, and null in-filters', async () => {
    const collector = makeStore('collector');
    const query = makeStore('query');
    await forAllAsync(
      arb.record({
        chainLen: arb.int(2, 5),
        stepMs: arb.int(100, 900),
      }),
      async ({ chainLen, stepMs }) => {
        const p = randomUUID();
        const pAccess = access(p, ['web']);
        const baseMs = Date.now() - 60_000;
        const rawVals: Array<number | string> = [-50, 0.0001, 1.5e4, 250, '1e400', '9e999'];
        const events = [
          ...rawVals.map((val, idx) => ({
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs + idx * 100).toISOString(),
              kind: 'event' as const,
              name: 'metric_sample',
              properties: {
                val,
                ...(idx === 0 ? { tag: 'vip' } : idx === 1 ? { tag: null } : {}),
              },
              context: { user_id: `u_${idx}` },
            },
            digest: createHash('sha256').update(`${p}:m:${idx}`).digest('hex'),
          })),
          ...Array.from({ length: chainLen }, (_, idx) => ({
            payload: {
              id: randomUUID(),
              occurred_at: new Date(baseMs + 5000 + idx * stepMs).toISOString(),
              kind: 'event' as const,
              name: 'heartbeat',
              properties: {},
              context: { user_id: 'u_chain' },
            },
            digest: createHash('sha256').update(`${p}:h:${idx}`).digest('hex'),
          })),
        ];
        await collector.writer.appendBatch(
          {
            scope: {
              projectId: p,
              environment: 'production',
              service: 'web',
              source: 'browser',
              release: '1.0.0',
              buildId: 'b1',
              policyVersion: '1',
              retentionDays: 7,
              receiptDays: 7,
            },
            events,
          },
          operation(),
        );
        const from = new Date(baseMs - 60_000).toISOString();
        const to = new Date(Date.now() + 60_000).toISOString();

        const distAuto = await query.analytics!.distribution(
          { from, to, event_name: 'metric_sample', mode: 'property', property: 'val' },
          pAccess,
          operation(),
        );
        expect(distAuto.total_samples).toBe(4);
        expect(distAuto.buckets.reduce((s, b) => s + b.count, 0)).toBe(distAuto.total_samples);
        expect(distAuto.min).toBe(-50);
        expect(distAuto.max).toBe(15000);

        const distCustom = await query.analytics!.distribution(
          {
            from,
            to,
            event_name: 'metric_sample',
            mode: 'property',
            property: 'val',
            buckets: [0, 100, 1000],
          },
          pAccess,
          operation(),
        );
        expect(distCustom.total_samples).toBe(4);
        expect(distCustom.buckets.reduce((s, b) => s + b.count, 0)).toBe(distCustom.total_samples);

        const iv = await query.analytics!.interval(
          {
            from,
            to,
            start_event: 'heartbeat',
            end_event: 'heartbeat',
            window_seconds: 60,
            buckets_ms: [1000, 5000],
          },
          pAccess,
          operation(),
        );
        expect(iv.matched_pairs).toBe(chainLen - 1);
        expect(iv.histogram.reduce((s, b) => s + b.count, 0)).toBe(iv.matched_pairs);

        const inNull = await query.analytics!.query(
          {
            from,
            to,
            event_name: 'metric_sample',
            metric: 'count',
            filters: [{ field: 'prop.tag', op: 'in', value: [null, 'vip'] }],
            limit: 10,
          },
          pAccess,
          operation(),
        );
        expect(inNull.rows[0]?.event_count).toBe(6);
      },
      { seed: 813, runs: 5 },
    );
  });

  it('property: UTC day bucketing is PG timezone-invariant, shared devices never leak cross-user timeline, and maintain compacts trace rollup shards', async () => {
    const collector = makeStore('collector');
    const p = randomUUID();
    const pAccess = access(p, ['web']);
    const tNow = Date.now();
    await collector.writer.appendBatch(
      {
        scope: {
          projectId: p,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1.0.0',
          buildId: 'b1',
          policyVersion: '1',
          retentionDays: 7,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(tNow - 4000).toISOString(),
              kind: 'event',
              name: 'user_a_private',
              properties: {},
              context: { user_id: 'user_A', device_id: 'shared_dev_1' },
            },
            digest: createHash('sha256').update(`${p}:a`).digest('hex'),
          },
        ],
      },
      operation(),
    );
    await collector.writer.appendBatch(
      {
        scope: {
          projectId: p,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1.0.0',
          buildId: 'b1',
          policyVersion: '1',
          retentionDays: 7,
          receiptDays: 7,
        },
        events: [
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(tNow - 3000).toISOString(),
              kind: 'event',
              name: 'anon_before_b',
              properties: {},
              context: { device_id: 'shared_dev_1' },
            },
            digest: createHash('sha256').update(`${p}:anon`).digest('hex'),
          },
          {
            payload: {
              id: randomUUID(),
              occurred_at: new Date(tNow - 2000).toISOString(),
              kind: 'event',
              name: 'user_b_event',
              properties: {},
              context: { user_id: 'user_B', device_id: 'shared_dev_1' },
            },
            digest: createHash('sha256').update(`${p}:b`).digest('hex'),
          },
        ],
      },
      operation(),
    );
    await collector.profiles!.mutate(
      {
        projectId: p,
        environment: 'production',
        userId: 'user_B',
        deviceId: 'shared_dev_1',
      },
      operation(),
    );

    const makeTzQuery = (tz: string) => {
      const url = new URL(connectionString!);
      url.searchParams.set('options', `-c timezone=${tz}`);
      const s = createPostgresStore({
        connectionString: url.href,
        profile: 'development',
        role: 'query',
        instanceId: `tz${++instance}`,
        nodeId: 'test-node',
      });
      stores.push(s);
      return s;
    };
    const qShanghai = makeTzQuery('Asia/Shanghai');
    const qNewYork = makeTzQuery('America/New_York');
    const from = new Date(tNow - 86_400_000).toISOString();
    const to = new Date(tNow + 86_400_000).toISOString();

    const tsSh = await qShanghai.analytics!.timeseries(
      { from, to, granularity: 'day' },
      pAccess,
      operation(),
    );
    const tsNy = await qNewYork.analytics!.timeseries(
      { from, to, granularity: 'day' },
      pAccess,
      operation(),
    );
    expect(tsSh.points).toEqual(tsNy.points);
    expect(tsSh.points.length).toBeGreaterThanOrEqual(1);
    for (const point of tsSh.points) {
      expect(point.bucket.endsWith('T00:00:00.000Z')).toBe(true);
    }

    const timelineB = await qShanghai.profiles!.timeline(
      { actorId: 'user_B', from, to, order: 'asc', limit: 50 },
      pAccess,
      operation(),
    );
    const namesB = timelineB.events.map((item) => item.name);
    expect(namesB).toContain('user_b_event');
    expect(namesB).toContain('anon_before_b');
    expect(namesB).not.toContain('user_a_private');

    const smMeta = await qNewYork.sourcemaps!.upsert(
      {
        service: 'web',
        release: '1.0.0',
        build_id: 'b-dst',
        file_path: '/dst.js',
        content_gzip: gzipSync(Buffer.from('{"version":3,"sources":[],"mappings":""}')),
        byte_size: 40,
        sha256: createHash('sha256').update('dst').digest('hex'),
        retention_days: 1,
      },
      pAccess,
      operation(),
    );
    expect(Date.parse(smMeta.retain_until) - Date.parse(smMeta.created_at)).toBe(86_400_000);

    const admin = new Client({ connectionString: connectionString! });
    await admin.connect();
    try {
      const oldHour = new Date(
        Math.floor((Date.now() - 4 * 3600_000) / 3600_000) * 3600_000,
      ).toISOString();
      await admin.query(
        `INSERT INTO telemetry.trace_rollups_hourly
         (project_id,environment,bucket_hour,service,name,status_code,shard_id,span_count,error_count,duration_sum_ns,duration_max_ns,hist_buckets,retain_until)
         VALUES
         ($1,'production',$2,'api','op.compact',1,1,10,0,50000,7000,ARRAY[2,3,5,0,0,0,0,0,0,0,0,0]::bigint[],clock_timestamp() + interval '7 days'),
         ($1,'production',$2,'api','op.compact',1,2,15,2,90000,9500,ARRAY[1,4,10,0,0,0,0,0,0,0,0,0]::bigint[],clock_timestamp() + interval '7 days'),
         ($1,'production',$2,'api','op.compact',1,3,5,1,20000,4000,ARRAY[0,1,4,0,0,0,0,0,0,0,0,0]::bigint[],clock_timestamp() + interval '7 days')`,
        [p, oldHour],
      );
      await maintain(connectionString!);
      const compacted = await admin.query(
        `SELECT shard_id, span_count::int, error_count::int, duration_sum_ns::bigint::text, duration_max_ns::bigint::text, hist_buckets::int[]
         FROM telemetry.trace_rollups_hourly
         WHERE project_id=$1 AND bucket_hour=$2 AND name='op.compact'`,
        [p, oldHour],
      );
      expect(compacted.rows).toEqual([
        {
          shard_id: 0,
          span_count: 30,
          error_count: 3,
          duration_sum_ns: '160000',
          duration_max_ns: '9500',
          hist_buckets: [3, 8, 19, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        },
      ]);

      await expect(
        admin.query(
          `SELECT telemetry.mutate_user_profile_tx($1,'production','u_ha',NULL,'{}'::jsonb,'{}'::jsonb,'{}'::jsonb,ARRAY[]::text[],now(),true,false)`,
          [p],
        ),
      ).rejects.toThrow(/storage_unsafe_session/);
    } finally {
      await admin.end();
    }
  });
});

it.each([2, ...samples(644, 4, arb.int(3, 11))])(
  '漏斗能区分原始事件、可关联用户和按顺序到达用户，路径折叠不消耗步数 (%s)',
  async (repeats) => {
    const projectId = randomUUID();
    const analytics = makeStore('query').analytics!;
    const now = Date.now();
    const range = {
      from: new Date(now - 60000).toISOString(),
      to: new Date(now + 60000).toISOString(),
    };
    await makeStore('collector').writer.appendBatch(
      {
        scope: {
          projectId,
          environment: 'production',
          service: 'web',
          source: 'browser',
          release: '1',
          buildId: 'b',
          policyVersion: '1',
          retentionDays: 30,
          receiptDays: 7,
        },
        events: [
          ...Array.from({ length: repeats }, () => ['start', 'a']),
          ['pulse', 'a'],
          ['done', 'a'],
          ['done', 'b'],
          ['done', ''],
        ].map(([name, id], i) => ({
          payload: {
            id: randomUUID(),
            occurred_at: new Date(now - 6000 + i * 500).toISOString(),
            kind: 'event' as const,
            name: name!,
            properties: {},
            context: id ? { user_id: id, route: i === 0 ? '/first' : '/other' } : {},
          },
          digest: i.toString(16).repeat(64),
        })),
      },
      operation(),
    );
    const funnel = await analytics.funnel(
      {
        ...range,
        steps: [{ name: 'start' }, { name: 'done' }],
        window_seconds: 3600,
        group_by: 'service',
      },
      access(projectId),
      operation(),
    );
    expect.soft(funnel.steps).toMatchObject([
      { event_count: repeats, identifiable_users: 1, users: 1 },
      { event_count: 3, identifiable_users: 2, users: 1 },
    ]);
    expect(funnel.groups?.[0].steps[1]).not.toHaveProperty('event_count');
    const path = await analytics.path(
      {
        ...range,
        direction: 'forward',
        mode: 'event',
        anchor_event: 'start',
        max_steps: 2,
        session_gap_seconds: 1800,
        limit: 10,
        collapse_repeats: true,
        filters: [{ field: 'name', op: 'neq', value: 'pulse' }],
      },
      access(projectId),
      operation(),
    );
    expect(path.top_paths[0]?.path).toEqual(['start', 'done']);
    for (const collapsed of [true, false]) {
      const scoped = await analytics.path(
        {
          ...range,
          direction: 'forward',
          mode: 'event',
          anchor_event: 'start',
          anchor_route: '/first',
          max_steps: 2,
          session_gap_seconds: 1800,
          limit: 10,
          collapse_repeats: collapsed,
        },
        access(projectId),
        operation(),
      );
      expect
        .soft(scoped.top_paths)
        .toMatchObject([{ path: collapsed ? ['start', 'pulse'] : ['start', 'start'], count: 1 }]);
    }
  },
);

it('漏斗诊断区分身份缺失、关联值缺失、身份不重合和顺序不符', async () => {
  const projectId = randomUUID();
  const now = Date.now();
  const samples = [
    ['request', 'a', 'k'],
    ['register', 'a', 'k'],
    ['register', 'b', 'm'],
    ['create', 'b', 'm'],
    ['request', 'b', 'other'],
    ['request', 'c', 'k'],
    ['request', '', 'k'],
    ['request', 'd', ''],
    ['credit', 'z', 'm'],
  ] as const;
  await makeStore('collector').writer.appendBatch(
    {
      scope: {
        projectId,
        environment: 'production',
        service: 'web',
        source: 'browser',
        release: '1',
        buildId: 'b',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: samples.map(([name, id, key], i) => ({
        payload: {
          id: randomUUID(),
          occurred_at: new Date(now - 12000 + i * 500).toISOString(),
          kind: 'event' as const,
          name,
          properties: { key },
          context: id ? { user_id: id } : {},
        },
        digest: String(i).repeat(64),
      })),
    },
    operation(),
  );
  const db = makeStore('query').analytics!;
  const range = {
    from: new Date(now - 60000).toISOString(),
    to: new Date(now + 60000).toISOString(),
  };
  const run = (events: string[], join_property?: string) =>
    db.funnel(
      { ...range, steps: events.map((name) => ({ name })), window_seconds: 3600, join_property },
      access(projectId),
      operation(),
    );
  const all = await run(['register', 'request']);
  expect(all.steps[0]).not.toHaveProperty('previous_step_overlap');
  expect(all.steps[1]).toMatchObject({
    event_count: 5,
    identifiable_users: 4,
    users: 1,
    missing_identity_events: 1,
    missing_join_events: 0,
    previous_step_overlap: 2,
  });
  const linked = await run(['register', 'create', 'request'], 'key');
  expect(linked.steps[2]).toMatchObject({
    identifiable_users: 3,
    users: 0,
    missing_identity_events: 1,
    missing_join_events: 1,
    previous_step_overlap: 1,
  });
  expect((await run(['register', 'credit'])).steps[1]).toMatchObject({
    event_count: 1,
    users: 0,
    previous_step_overlap: 0,
  });
});

it('地域来源按浏览器普通事件分组并保留历史未标记记录', async () => {
  const projectId = randomUUID();
  const now = Date.now();
  await makeStore('collector').writer.appendBatch(
    {
      scope: {
        projectId,
        environment: 'production',
        service: 'web',
        source: 'browser',
        release: '1',
        buildId: 'b',
        policyVersion: '1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: (['mmdb', 'mmdb', 'missing_ip', undefined] as const).map((geo_resolution, i) => ({
        payload: {
          id: randomUUID(),
          occurred_at: new Date(now - 5000 + i * 250).toISOString(),
          kind: 'event' as const,
          name: 'visit',
          properties: {},
          context: { user_id: 'visitor' + i, geo_resolution },
        },
        digest: String(i).repeat(64),
      })),
    },
    operation(),
  );
  const result = await makeStore('query').analytics!.query(
    {
      from: new Date(now - 60000).toISOString(),
      to: new Date(now + 60000).toISOString(),
      kind: 'event',
      metric: 'count',
      filters: [{ field: 'source', op: 'eq', value: 'browser' }],
      group_by: ['ctx.geo_resolution'],
      limit: 200,
    },
    access(projectId),
    operation(),
  );
  expect(
    Object.fromEntries(
      result.rows.map((row) => [row.group['ctx.geo_resolution'], row.event_count]),
    ),
  ).toEqual({ mmdb: 2, missing_ip: 1, unknown: 1 });
});
