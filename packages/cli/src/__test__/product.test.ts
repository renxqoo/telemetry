import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../index.js';

function envWithAuth() {
  return {
    TELEMETRY_TOKEN: 'operator.0123456789abcdef0123456789abcdef',
    TELEMETRY_ENDPOINTS: 'http://127.0.0.1:4321',
  };
}

describe('CLI product commands', () => {
  it('routes issues, alerts, analytics, sourcemaps, projects, and keys commands cleanly', async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(urlStr);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? 'GET', path: `${url.pathname}${url.search}`, body });
      return new Response(JSON.stringify({ ok: true, path: url.pathname }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const run = async (argv: string[]) => {
      let out = '';
      let err = '';
      const code = await runCli(argv, {
        env: envWithAuth(),
        fetch: mockFetch,
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
      });
      return { code, out, err };
    };

    const projectId = '0fcff045-b764-4f86-a82d-5b999b4b8a4f';
    const ruleId = '44bf94dc-17a7-4462-9528-dd16b4978cad';

    expect(
      (await run(['issues', 'list', '--environment', 'production', '--status', 'open'])).code,
    ).toBe(0);
    expect(
      (
        await run([
          'issues',
          'get',
          '--environment',
          'production',
          '--fingerprint',
          'v1:abc',
          '--symbolicate',
          'true',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'issues',
          'resolve',
          '--environment',
          'production',
          '--fingerprint',
          'v1:abc',
          '--release',
          '2.0.1',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['issues', 'ignore', '--environment', 'production', '--fingerprint', 'v1:abc']))
        .code,
    ).toBe(0);
    expect(
      (await run(['issues', 'reopen', '--environment', 'production', '--fingerprint', 'v1:abc']))
        .code,
    ).toBe(0);

    expect((await run(['alerts', 'list', '--environment', 'production'])).code).toBe(0);
    expect(
      (
        await run([
          'alerts',
          'create',
          '--environment',
          'production',
          '--name',
          'Crash',
          '--kind',
          'new_issue',
          '--channel-type',
          'feishu',
          '--channel-url',
          'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
          '--channel-secret',
          'sec',
          '--cooldown',
          '300',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['alerts', 'test', '--environment', 'production', '--id', ruleId])).code,
    ).toBe(0);
    expect(
      (await run(['alerts', 'deliveries', '--environment', 'production', '--rule_id', ruleId]))
        .code,
    ).toBe(0);
    expect(
      (await run(['alerts', 'delete', '--environment', 'production', '--id', ruleId])).code,
    ).toBe(0);

    expect(
      (
        await run([
          'analytics',
          'timeseries',
          '--environment',
          'production',
          '--granularity',
          'day',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['analytics', 'top', '--environment', 'production', '--kind', 'spans'])).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'funnel',
          '--environment',
          'production',
          '--steps',
          'page_view,checkout_started',
          '--window',
          '3600',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'retention',
          '--environment',
          'production',
          '--cohort_event',
          'signup',
          '--periods',
          '7',
        ])
      ).code,
    ).toBe(0);

    const dir = await mkdtemp(join(tmpdir(), 'cli-map-'));
    try {
      const mapFile = join(dir, 'app.js.map');
      await writeFile(
        mapFile,
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }),
      );
      expect(
        (
          await run([
            'sourcemaps',
            'upload',
            '--service',
            'web',
            '--release',
            '1.0.0',
            '--build_id',
            'b1',
            '--file_path',
            '/app.js',
            '--map',
            mapFile,
          ])
        ).code,
      ).toBe(0);
      expect((await run(['sourcemaps', 'list', '--service', 'web'])).code).toBe(0);
      expect(
        (
          await run([
            'sourcemaps',
            'delete',
            '--service',
            'web',
            '--release',
            '1.0.0',
            '--build_id',
            'b1',
            '--file_path',
            '/app.js',
          ])
        ).code,
      ).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    expect((await run(['projects', 'list'])).code).toBe(0);
    expect(
      (
        await run([
          'projects',
          'create',
          '--name',
          'App',
          '--policy_mode',
          'standard',
          '--environments',
          'production',
          '--services',
          'web,api',
        ])
      ).code,
    ).toBe(0);
    expect((await run(['projects', 'get', '--id', projectId])).code).toBe(0);
    expect(
      (await run(['projects', 'update', '--id', projectId, '--policy_mode', 'strict'])).code,
    ).toBe(0);
    expect((await run(['projects', 'delete', '--id', projectId])).code).toBe(0);

    expect(
      (
        await run([
          'keys',
          'create-browser',
          '--project',
          projectId,
          '--environment',
          'production',
          '--service',
          'web',
          '--origins',
          'https://app.example.com',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['keys', 'revoke-browser', '--project', projectId, '--key', 'pub_1'])).code,
    ).toBe(0);
    expect(
      (
        await run([
          'keys',
          'create-account',
          '--project',
          projectId,
          '--environments',
          'production',
          '--services',
          'api',
          '--permissions',
          'write:server,write:traces',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['keys', 'revoke-account', '--project', projectId, '--key_id', 'sa_1'])).code,
    ).toBe(0);

    expect(
      (await run(['analytics', 'funnel', '--environment', 'production', '--steps', 'only_one']))
        .code,
    ).toBe(2);
    expect((await run(['projects', 'get', '--id', 'not-a-uuid'])).code).toBe(2);
    expect(
      (await run(['alerts', 'delete', '--environment', 'production', '--id', 'bad-id'])).code,
    ).toBe(2);

    expect(
      calls.some((c) => c.method === 'PATCH' && c.path.startsWith('/v1/issues/v1%3Aabc')),
    ).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/alerts/rules')).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/analytics/funnel')).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/sourcemaps')).toBe(true);
    expect(
      calls.some(
        (c) => c.method === 'POST' && c.path === `/v1/admin/projects/${projectId}/service-accounts`,
      ),
    ).toBe(true);
  });

  it('supports context filters on events/errors, analytics breakdown, and sourcemaps upload-dir with post-upload cleanup', async () => {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const env = {
      TELEMETRY_TOKEN: `operator.${'b'.repeat(40)}`,
      TELEMETRY_ENDPOINTS: 'https://query.telemetry.example',
    };
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl);
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      calls.push({ method: init?.method ?? 'GET', path: url.pathname + url.search, body });
      if (url.pathname === '/v1/events') {
        return new Response(
          JSON.stringify({
            items: [],
            next_cursor: null,
            query_id: 'q1',
            consistency: 'primary_committed',
            range: { from: '2026-12-09T00:00:00.000Z', to: '2026-12-09T01:00:00.000Z' },
            pagination: 'live-pagination',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    async function run(argv: string[]) {
      let stdout = '';
      let stderr = '';
      const code = await runCli(argv, {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
        env,
        fetch: fetchMock,
      });
      return { code, stdout, stderr };
    }

    expect(
      (
        await run([
          'events',
          'list',
          '--environment',
          'production',
          '--platform',
          'mobile_web',
          '--device_type',
          'mobile',
          '--os',
          'iOS',
          '--browser',
          'Safari',
          '--device_id',
          'dev-99',
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await run([
          'analytics',
          'breakdown',
          '--environment',
          'production',
          '--dimension',
          'browser',
          '--kind',
          'error',
          '--limit',
          '10',
        ])
      ).code,
    ).toBe(0);

    const dir = await mkdtemp(join(tmpdir(), 'telemetry-maps-dir-'));
    try {
      await mkdir(join(dir, 'chunks'), { recursive: true });
      const mapA = join(dir, 'chunks', 'app.js.map');
      const mapB = join(dir, 'main.js.map');
      const mapPayload = JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [],
        mappings: 'AAAA',
      });
      await writeFile(mapA, mapPayload);
      await writeFile(mapB, mapPayload);
      await writeFile(join(dir, 'chunks', 'app.js'), 'console.log(1);');

      const res = await run([
        'sourcemaps',
        'upload-dir',
        '--service',
        'web',
        '--release',
        '2.0.0',
        '--build_id',
        'b-2',
        '--dir',
        dir,
        '--url_prefix',
        '/_next/static',
        '--delete_after_upload',
        'true',
      ]);
      expect(res.code).toBe(0);
      const summary = JSON.parse(res.stdout) as {
        uploaded: number;
        deleted: number;
        files: { file_path: string }[];
      };
      expect(summary.uploaded).toBe(2);
      expect(summary.deleted).toBe(2);
      expect(summary.files.map((f) => f.file_path)).toEqual([
        '/_next/static/chunks/app.js',
        '/_next/static/main.js',
      ]);
      await expect(readFile(mapA, 'utf8')).rejects.toThrow();
      await expect(readFile(mapB, 'utf8')).rejects.toThrow();
      expect(await readFile(join(dir, 'chunks', 'app.js'), 'utf8')).toBe('console.log(1);');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const eventsCall = calls.find((c) => c.path.startsWith('/v1/events?'))!;
    expect(eventsCall.path).toContain('platform=mobile_web');
    expect(eventsCall.path).toContain('device_type=mobile');
    expect(eventsCall.path).toContain('os=iOS');
    expect(eventsCall.path).toContain('browser=Safari');
    expect(eventsCall.path).toContain('device_id=dev-99');

    const breakdownCall = calls.find((c) => c.path.startsWith('/v1/analytics/breakdown?'))!;
    expect(breakdownCall.path).toContain('dimension=browser');
    expect(breakdownCall.path).toContain('kind=error');

    expect(
      (await run(['events', 'list', '--environment', 'production', '--session_id', 'sess-123']))
        .code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'query',
          '--environment',
          'production',
          '--metric',
          'p95',
          '--metric_property',
          'amount',
          '--group_by',
          'prop.plan,user.tier',
          '--filters',
          '[{"field":"prop.plan","op":"eq","value":"pro"}]',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'funnel',
          '--environment',
          'production',
          '--steps',
          'view,pay',
          '--join_property',
          'order_id',
          '--group_by',
          'ctx.platform',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['users', 'profile', '--environment', 'production', '--id', 'u-1'])).code,
    ).toBe(0);
    expect(
      (
        await run([
          'users',
          'timeline',
          '--environment',
          'production',
          '--id',
          'dev-1',
          '--order',
          'asc',
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(['diagnostics', 'rejections', '--environment', 'production', '--limit', '20']))
        .code,
    ).toBe(0);
    expect(calls.some((c) => c.path.includes('session_id=sess-123'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/analytics/query')).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/v1/users/u-1/profile'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/v1/users/dev-1/timeline'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/v1/diagnostics/rejections'))).toBe(true);
  });
});
