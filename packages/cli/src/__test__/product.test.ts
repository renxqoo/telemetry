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
          '--include_identities',
          'true',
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
    expect(
      calls.find((c) => c.method === 'POST' && c.path === '/v1/analytics/query')?.body,
    ).toMatchObject({ include_identities: true });
    expect(calls.some((c) => c.path.startsWith('/v1/users/u-1/profile'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/v1/users/dev-1/timeline'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/v1/diagnostics/rejections'))).toBe(true);
  });

  it('supports P1 analytics sql/path/sessions/distribution/interval, CSV export, NDJSON import, business alerts, and schema updates', async () => {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const env = {
      TELEMETRY_TOKEN: `operator.${'c'.repeat(40)}`,
      TELEMETRY_ENDPOINTS: 'https://query.telemetry.example',
    };
    const sampleEvent = {
      project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
      environment: 'production',
      service: 'web',
      source: 'browser',
      id: '44bf94dc-17a7-4462-9528-dd16b4978cad',
      occurred_at: '2026-12-09T00:10:00.000Z',
      kind: 'event',
      name: 'order_paid',
      properties: { amount: 99, note: 'hello, "world"' },
      context: { user_id: 'u-1', platform: 'web', country: 'CN', region: 'GD', city: 'Shenzhen' },
      release: '1.0.0',
      build_id: 'b-1',
      received_at: '2026-12-09T00:10:01.000Z',
      retain_until: '2027-01-09T00:10:01.000Z',
      policy_version: '1',
      clock_skew_ms: 1000,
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

      if (url.pathname === '/v1/analytics/sql' && body?.format === 'csv') {
        return new Response('name,cnt\norder_paid,5\n', {
          status: 200,
          headers: { 'content-type': 'text/csv; charset=utf-8' },
        });
      }
      if (url.pathname === '/v1/events') {
        return new Response(
          JSON.stringify({
            items: [sampleEvent],
            next_cursor: null,
            query_id: 'q-csv',
            consistency: 'primary_committed',
            range: { from: '2026-12-09T00:00:00.000Z', to: '2026-12-09T01:00:00.000Z' },
            pagination: 'live-pagination',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/v1/ingest/server') {
        const events = Array.isArray(body?.events) ? (body.events as Array<{ id: string }>) : [];
        if (url.searchParams.get('dry_run') === 'true') {
          return new Response(
            JSON.stringify({
              dry_run: true,
              valid: true,
              request_id: '00000000-0000-4000-8000-000000000002',
              project_id: '00000000-0000-4000-8000-000000000001',
              environment: body?.environment ?? 'production',
              source: 'server',
              service: body?.service ?? 'api',
              accepted_count: events.length,
              rejected_count: 0,
              projected_events: events,
              errors: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            request_id: '00000000-0000-4000-8000-000000000002',
            project_id: '00000000-0000-4000-8000-000000000001',
            environment: body?.environment ?? 'production',
            source: 'server',
            service: body?.service ?? 'api',
            acknowledged: events.map((e) => ({
              id: e.id,
              status: 'stored',
              received_at: '2026-12-09T00:00:00.000Z',
              retain_until: '2027-01-08T00:00:00.000Z',
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, path: url.pathname }), {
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

    const sqlJson = await run([
      'analytics',
      'sql',
      '--environment',
      'production',
      '--sql',
      'SELECT name FROM telemetry_events',
      '--limit',
      '10',
    ]);
    expect(sqlJson.code).toBe(0);

    const sqlCsv = await run([
      'analytics',
      'sql',
      '--environment',
      'production',
      '--sql',
      'SELECT name, count(*) AS cnt FROM telemetry_events GROUP BY 1',
      '--format',
      'csv',
    ]);
    expect(sqlCsv.code).toBe(0);
    expect(sqlCsv.stdout).toBe('name,cnt\norder_paid,5\n');

    expect(
      (
        await run([
          'analytics',
          'path',
          '--environment',
          'production',
          '--anchor_event',
          'page_view',
          '--direction',
          'forward',
          '--mode',
          'route',
          '--max_steps',
          '4',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'sessions',
          '--environment',
          'production',
          '--group_by',
          'platform',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'distribution',
          '--environment',
          'production',
          '--event_name',
          'order_paid',
          '--mode',
          'property',
          '--property',
          'amount',
          '--buckets',
          '0,100,500',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await run([
          'analytics',
          'interval',
          '--environment',
          'production',
          '--start_event',
          'view_item',
          '--end_event',
          'order_paid',
          '--join_property',
          'order_id',
          '--window',
          '3600',
          '--buckets_ms',
          '0,1000,10000',
        ])
      ).code,
    ).toBe(0);

    expect(
      (
        await run([
          'alerts',
          'create',
          '--environment',
          'production',
          '--name',
          'Order Drop',
          '--kind',
          'event_drop',
          '--source',
          'server',
          '--event_name',
          'order_paid',
          '--threshold',
          '50',
          '--channel-type',
          'webhook',
          '--channel-url',
          'https://hooks.example.com/drop',
        ])
      ).code,
    ).toBe(0);

    const dir = await mkdtemp(join(tmpdir(), 'cli-p1-'));
    try {
      const csvOut = join(dir, 'events.csv');
      const expRes = await run([
        'export',
        '--environment',
        'production',
        '--from',
        '2026-12-09T00:00:00.000Z',
        '--to',
        '2026-12-09T01:00:00.000Z',
        '--format',
        'csv',
        '--out',
        csvOut,
      ]);
      expect(expRes.code).toBe(0);
      const csvText = await readFile(csvOut, 'utf8');
      expect(csvText.split('\n')[0]).toContain('id,kind,name,service');
      expect(csvText.split('\n')[0]).toContain('country,region,city');
      expect(csvText).toContain('CN,GD,Shenzhen');
      expect(csvText).toContain('order_paid');
      expect(csvText).toContain('"{""amount"":99,""note"":""hello, \\""world\\""""}"');
      const manifest = JSON.parse(await readFile(`${csvOut}.manifest.json`, 'utf8')) as {
        format: string;
        count: number;
      };
      expect(manifest.format).toBe('csv');
      expect(manifest.count).toBe(1);

      const ndjsonPath = join(dir, 'import.ndjson');
      await writeFile(
        ndjsonPath,
        [
          JSON.stringify({ name: 'signup', properties: { plan: 'free' } }),
          JSON.stringify({ name: 'order_paid', properties: { amount: 120 } }),
        ].join('\n') + '\n',
      );
      const dryImport = await run([
        'import',
        '--file',
        ndjsonPath,
        '--environment',
        'production',
        '--service',
        'api',
        '--dry_run',
        'true',
      ]);
      expect(dryImport.code).toBe(0);
      expect(JSON.parse(dryImport.stdout)).toMatchObject({
        dry_run: true,
        total_events: 2,
        accepted: 2,
        rejected: 0,
      });

      const realImport = await run([
        'import',
        '--file',
        ndjsonPath,
        '--environment',
        'production',
        '--service',
        'api',
        '--batch_size',
        '1',
      ]);
      expect(realImport.code).toBe(0);
      expect(JSON.parse(realImport.stdout)).toMatchObject({
        dry_run: false,
        total_events: 2,
        batches: 2,
        accepted: 2,
      });

      const eventsSchemaFile = join(dir, 'events.json');
      await writeFile(
        eventsSchemaFile,
        JSON.stringify({ order_paid: { amount: { type: 'number', minimum: 0 } } }),
      );
      const projUpdate = await run([
        'projects',
        'update',
        '--id',
        '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
        '--redact_keys',
        'secret_token,phone',
        '--browser_ip_quota',
        '{"events_per_second":20,"burst":40}',
        '--events_file',
        eventsSchemaFile,
        '--error_policy',
        '{"codes":["E_PAY"]}',
      ]);
      expect(projUpdate.code).toBe(0);
      expect(
        (
          await run([
            'projects',
            'update',
            '--id',
            '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
            '--browser_ip_quota',
            'invalid',
          ])
        ).code,
      ).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const alertCall = calls.find((c) => c.path === '/v1/alerts/rules');
    expect(alertCall?.body).toMatchObject({
      kind: 'event_drop',
      source: 'server',
      event_name: 'order_paid',
    });
    const patchProj = calls.find(
      (c) => c.method === 'PATCH' && c.path.includes('/v1/admin/projects/'),
    );
    expect(patchProj?.body).toMatchObject({
      redact_keys: ['secret_token', 'phone'],
      browser_ip_quota: { events_per_second: 20, burst: 40 },
      events: { order_paid: { amount: { type: 'number', minimum: 0 } } },
      error_policy: { codes: ['E_PAY'] },
    });

    expect(
      (
        await run([
          'events',
          'list',
          '--environment',
          'production',
          '--country',
          'CN',
          '--region',
          'GD',
          '--city',
          'Shenzhen',
        ])
      ).code,
    ).toBe(0);
    expect(
      calls.some(
        (c) =>
          c.path.startsWith('/v1/events?') &&
          c.path.includes('country=CN') &&
          c.path.includes('region=GD') &&
          c.path.includes('city=Shenzhen'),
      ),
    ).toBe(true);
  });
});
