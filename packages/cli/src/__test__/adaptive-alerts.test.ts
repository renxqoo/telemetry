import { expect, it } from 'vitest';
import { runCli } from '../index.js';

it('creates and updates filtered log alerts, rejecting malformed JSON before a request', async () => {
  const calls: { method?: string; url: string; body: unknown }[] = [];
  const run = (...args: string[]) =>
    runCli(['alerts', ...args, '--environment', 'production'], {
      env: {
        TELEMETRY_TOKEN: 'operator.0123456789abcdef0123456789abcdef',
        TELEMETRY_ENDPOINTS: 'http://127.0.0.1:4321',
      },
      fetch: async (url, init) => {
        calls.push({
          url: url instanceof Request ? url.url : url.toString(),
          method: init?.method,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true });
      },
      stdout: () => {},
      stderr: () => {},
    });
  const create = [
    'create',
    '--kind',
    'log_threshold',
    '--name',
    'retry',
    '--channel-type',
    'webhook',
    '--channel-url',
    'https://notify.example.org/retry',
  ];
  expect(
    await run(
      ...create,
      '--log_level',
      'WARN',
      '--log_match',
      '{"attempt":2}',
      '--baseline',
      '{"windows":4,"min_samples":2,"direction":"above","factor":3,"min_delta":5}',
      '--correlation',
      '{"group":"retry","seconds":60}',
    ),
  ).toBe(0);
  expect(calls[0]).toMatchObject({
    method: 'POST',
    body: {
      kind: 'log_threshold',
      log_level: 'WARN',
      log_match: { attempt: 2 },
      baseline: { windows: 4, min_samples: 2, direction: 'above', factor: 3, min_delta: 5 },
      correlation: { group: 'retry', seconds: 60 },
    },
  });
  const id = 'c9d10420-6781-4d15-9a27-ac738c77df38';
  expect(await run('update', '--id', id, '--patch', '{"baseline":null,"threshold_value":5}')).toBe(
    0,
  );
  expect(calls[1]).toMatchObject({
    method: 'PATCH',
    url: 'http://127.0.0.1:4321/v1/alerts/rules/' + id + '?environment=production',
    body: { baseline: null, threshold_value: 5 },
  });
  expect(await run('update', '--id', id, '--patch', '[]')).toBe(2);
  expect(await run(...create, '--baseline', '{')).toBe(2);
  expect(calls).toHaveLength(2);
});
