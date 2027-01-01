import { expect, it } from 'vitest';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';
import type { OperationalFact as Fact } from '../../../storage-contract/src/index.js';
import { definitionHistory, type Definitions } from '../definitions.js';
import { operations } from '../operations.js';

const at = (ms: number) => new Date(ms).toISOString();
const project = createTestConfiguration().configuration.projects[0]!;
const scope = {
  environment: 'test',
  from: at(0),
  to: at(10000),
  group_by: 'template' as const,
  definition_version: 1,
  rules: { view: ['arrive'], leave: ['exit'] },
};
const goal = {
  key: 'orders',
  label: 'Order',
  owner: 'Team',
  registration: 'signup',
  entry: 'submit',
  success: 'paid',
  join_property: 'order',
  window_seconds: 60,
  service: 'api',
  amount_property: 'amount',
  currency_property: 'currency',
  ltv_days: 1,
};
function fact(
  name: string,
  time: number,
  actor = 'u:buyer',
  source: Fact['source'] = 'server',
): Fact {
  return {
    id: crypto.randomUUID(),
    kind: 'event',
    name,
    actor,
    epoch: null,
    source,
    context: {
      device_id: 'device',
      session_id: 'session',
      tab_id: 'tab',
      page_view_id: 'page',
      user_id: actor.startsWith('u:') ? actor.slice(2) : undefined,
    },
    properties: {},
    project_id: project.id,
    environment: scope.environment,
    service: source === 'server' ? 'api' : 'web',
    release: 'r',
    build_id: 'b',
    policy_version: '1',
    occurred_at: at(time),
    received_at: at(time),
    retain_until: at(100000000),
    clock_skew_ms: 0,
  };
}
function report(
  rows: Fact[],
  kind: 'pages' | 'visitors' | 'indicators',
  config: Partial<Definitions> = {},
  allowedServices = ['web', 'api'],
) {
  const definitions = definitionHistory.parse([
    {
      environment: 'test',
      rules: scope.rules,
      version: 1,
      author: 'editor',
      created_at: at(0),
      published_at: at(0),
      grace_seconds: 0,
      ...config,
    },
  ]);
  return operations(
    { facts: async () => rows },
    { ...project, definitions },
    {
      projectId: project.id,
      environment: scope.environment,
      allowedServices,
      actorKeyId: 'operator',
      requestId: 'r',
      queryDigest: 'q',
      auditRetentionDays: 1,
    },
    { deadlineAtMs: Date.now() + 10000, signal: new AbortController().signal },
    kind,
    scope,
    at(90000000),
    { secret: 'test', query: { ...scope, limit: 200 } },
  );
}
it('an unset registration or activation definition is not a measured zero', async () => {
  await forAllAsync(
    arb.int(0, 8),
    async (count) => {
      const rows = Array.from({ length: count }, (_, i) => fact('signup', i, 'u:' + i));
      expect(await report(rows, 'indicators')).toMatchObject({
        growth: { registered_accounts: null, activated_accounts: null },
      });
      expect(
        await report([], 'indicators', {
          actions: { signup: 'registration', ready: 'activation' },
        }),
      ).toMatchObject({ growth: { registered_accounts: 0, activated_accounts: 0 } });
      expect(await report([], 'indicators', { goals: [goal] }, ['web'])).toMatchObject({
        growth: { registered_accounts: null, activation: [] },
      });
    },
    { runs: 8 },
  );
});

it('goal registration and overall registration count the same server accounts exactly once', async () => {
  await forAllAsync(
    arb.int(1, 9),
    async (count, rng) => {
      const rows = Array.from({ length: count }, (_, i) => fact('signup', 100, 'u:account-' + i));
      const repeats = rows.map((row) => fact('signup', 100, row.actor!));
      const others = [
        fact('signup', 100, 'u:browser', 'browser'),
        { ...fact('signup', 100), service: 'other' },
      ];
      const goals = [goal, { ...goal, key: 'second' }];
      for (const config of [{ goals }, { goals, actions: { signup: 'registration' as const } }])
        expect(
          await report(rng.shuffle([...rows, ...repeats, ...others]), 'indicators', config, [
            'api',
            'web',
            'other',
          ]),
        ).toMatchObject({
          growth: {
            registered_accounts: count,
            activation: [{ registered: count }, { registered: count }],
            lifetime: [{ cohort: count }, { cohort: count }],
          },
        });
    },
    { runs: 12 },
  );
});

it('linked device identities alone cannot assert a server registration or activation', async () => {
  await forAllAsync(
    arb.int(1, 8),
    async (count) => {
      const rows = Array.from({ length: count }, (_, i) =>
        ['signup', 'ready'].map((name) => ({
          ...fact(name, i, 'u:linked-' + i),
          context: { device_id: 'd' + i },
        })),
      ).flat();
      rows.push(
        ...['signup', 'ready'].map((name) => ({
          ...fact(name, 10, 'u:real'),
          context: { device_id: 'r', user_id: 'alias' },
        })),
      );
      expect(
        await report(rows, 'indicators', {
          actions: { signup: 'registration', ready: 'activation' },
          goals: [goal],
        }),
      ).toMatchObject({
        growth: {
          registered_accounts: 1,
          activated_accounts: 1,
          unidentified_registrations: count,
          unidentified_activations: count,
          activation: [{ registered: 1 }],
          lifetime: [{ cohort: 1 }],
        },
      });
    },
    { runs: 8 },
  );
});

it('arrival order cannot hide a matched same-instant success or validate a success before its request', async () => {
  await forAllAsync(
    arb.int(1, 8),
    async (count) => {
      const rows = [fact('signup', 0)];
      const terminals = Array.from({ length: count }, () => ({
        ...fact('paid', 500),
        properties: { order: 'a' },
      }));
      const request = { ...fact('submit', 500), properties: { order: 'a' } };
      for (const order of [
        [...terminals, request],
        [request, ...terminals],
      ]) {
        expect(await report([...rows, ...order], 'indicators', { goals: [goal] })).toMatchObject({
          growth: { activation: [{ arrivals: 1, succeeded: 1, unmatched_requests: null }] },
        });
      }
      expect(
        await report([...rows, ...terminals, { ...request, occurred_at: at(501) }], 'indicators', {
          goals: [goal],
        }),
      ).toMatchObject({ growth: { activation: [{ arrivals: 1, succeeded: 0 }] } });
    },
    { runs: 6 },
  );
});

it('a login segment alone does not add a visitor and cannot move the first or last page entry', async () => {
  await forAllAsync(
    arb.int(1, 10),
    async (n) => {
      const rows = Array.from({ length: n }, (_, i) => ({
        ...fact('page_segment', i, 'u:segment-' + i, 'browser'),
        context: { user_id: 'segment-' + i },
      }));
      rows.push(
        ...['page_segment', 'arrive', 'page_segment'].map((name, i) => ({
          ...fact(name, 100 + i, 'u:customer', 'browser'),
          context: { user_id: 'customer' },
        })),
      );
      expect(await report(rows, 'pages')).toMatchObject({
        totals: { values: { views: 1, visitors: 1 } },
      });
      expect(await report(rows, 'visitors')).toMatchObject({
        rows: [{ first_at: at(101), last_at: at(101), values: { views: 1 } }],
      });
    },
    { runs: 10 },
  );
});

it('duplicate and unkeyed orphan leaves never inflate either page or orphan duration', async () => {
  await forAllAsync(
    arb.int(2, 12),
    async (n, rng) => {
      const leave = (ms: number) => ({
        ...fact('exit', ms, 'u:visitor', 'browser'),
        properties: { duration_ms: ms },
      });
      const orphan = [
        ...Array.from({ length: n }, (_, i) => leave(i + 1)),
        { ...leave(200), context: { session_id: 'session' } },
        { ...leave(300), context: { session_id: 's', tab_id: 't', page_view_id: 'v' } },
      ];
      expect(await report(rng.shuffle(orphan), 'pages')).toMatchObject({
        orphan_leaves: { count: 1, unkeyed: 1, conflicting: n, visible_sum_ms: 300 },
      });
      expect(
        await report([fact('arrive', 0, 'u:visitor', 'browser'), ...orphan], 'pages'),
      ).toMatchObject({ totals: { values: { visible_sum_ms: null }, quality: { conflict: 1 } } });
    },
    { runs: 8 },
  );
});

it('known missing starts, outcomes or keys block definitive goal success rates until both ends arrive', async () => {
  await forAllAsync(
    arb.int(1, 6),
    async (count) => {
      const signup = fact('signup', 0);
      const entry = { ...fact('submit', 500), properties: { order: 'a' } };
      const outcomes = Array.from({ length: count }, () => ({
        ...fact('paid', 600),
        properties: { order: 'a' },
      }));
      const goals = [{ ...goal, failure: 'failed' }];
      for (const rows of [
        [signup, ...outcomes],
        [signup, entry],
        [signup, fact('submit', 500)],
      ])
        expect(await report(rows, 'indicators', { goals })).toMatchObject({
          growth: { activation: [{ success_rate: null }] },
        });
      expect(await report([signup, entry, ...outcomes], 'indicators', { goals })).toMatchObject({
        growth: { activation: [{ success_rate: 1 }] },
      });
      expect(
        await report([signup, entry, { ...outcomes[0]!, name: 'failed' }], 'indicators', { goals }),
      ).toMatchObject({ growth: { activation: [{ success_rate: 0 }] } });
    },
    { runs: 6 },
  );
});

it('independent devices with colliding page identifiers keep separate visitors and durations', async () => {
  await forAllAsync(
    arb.int(2, 6),
    async (count, rng) => {
      const rows = Array.from({ length: count }, (_, i) => {
        const device = 'd' + i;
        const view = fact('arrive', 0, 'd:' + device, 'browser');
        const context = { ...view.context, device_id: device };
        return [
          { ...view, context },
          {
            ...fact('exit', 500, 'd:' + device, 'browser'),
            context,
            properties: { duration_ms: 500 },
          },
        ];
      }).flat();
      expect(await report(rng.shuffle(rows), 'pages')).toMatchObject({
        totals: {
          values: { views: count, visitors: count, anonymous: count, visible_sum_ms: 500 * count },
          quality: { complete: count, conflict: 0 },
        },
      });
    },
    { runs: 8 },
  );
});

it('one shared anonymous session is one visitor even across different services', async () => {
  await forAllAsync(
    arb.int(2, 8),
    async (n) => {
      const services = Array.from({ length: n }, (_, i) => 'web' + i);
      const rows = services.map((service, i) => ({
        ...fact('arrive', i, 's:shared', 'browser'),
        service,
        context: { session_id: 'shared', page_view_id: 'view' + i, tab_id: 'tab' },
      }));
      expect(await report(rows, 'pages', {}, services)).toMatchObject({
        totals: { values: { views: n, visitors: 1 } },
      });
      expect(await report(rows, 'visitors', {}, services)).toMatchObject({
        rows: [{ values: { views: n } }],
      });
    },
    { runs: 6 },
  );
});
it('resolved server actions remain active without turning a linked registration into proof', async () => {
  await forAllAsync(
    arb.int(1, 8),
    async (n) => {
      const rows = Array.from({ length: n }, (_, i) =>
        ['download', 'signup'].map((name) => ({
          ...fact(name, i, 'u:member' + i),
          context: { device_id: 'd' + i },
        })),
      ).flat();
      expect(
        await report(rows, 'indicators', {
          actions: { download: 'action', signup: 'registration' },
        }),
      ).toMatchObject({
        growth: { registered_accounts: 0, unidentified_registrations: n, active_accounts: n },
      });
    },
    { runs: 6 },
  );
});
