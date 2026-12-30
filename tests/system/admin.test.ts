import { runAnalysisJob } from '../../packages/application/src/analytics-jobs.js';
import { it, expect } from 'vitest';
import { adminFixture, seedTelemetry } from '../support/admin.js';
it('keeps member grants, session lifetime, monitor totals and dashboard versions consistent', async () => {
  const { origin, member, login, password, client, projectId, reader, config, close } =
    await adminFixture();
  try {
    await seedTelemetry(client, projectId, 40);
    const headers: Record<string, string> = {
      origin,
      'content-type': 'application/json',
      'x-project-id': projectId,
    };
    async function call(path: string, method = 'GET', body?: unknown, status = 200) {
      const res = await fetch(origin + '/v1/' + path, {
        headers,
        method,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      expect(res.status, path + ' ' + text.slice(0, 200)).toBe(status);
      if (res.headers.has('set-cookie'))
        headers.cookie = res.headers.get('set-cookie')!.split(';')[0]!;
      return text ? JSON.parse(text) : undefined;
    }
    await call('console/session', 'GET', undefined, 401);
    const session = await call('console/session', 'POST', { login, password });
    expect(session.id).toBe(member.id);
    await call('console/session', 'DELETE', undefined, 403);
    headers['x-csrf-token'] = session.csrf;
    expect((await call('console/members')).items).toHaveLength(1);
    const time =
      'from=' + new Date(Date.now() - 7200000).toISOString() + '&to=' + new Date().toISOString();
    const query = '?environment=test&' + time;
    const report = await call(
      'monitoring/overview' + query + '&signals=event,error,span&compare=previous_period',
    );
    expect(report.totals).toMatchObject({
      event_count: 16,
      error_count: 8,
      span_count: 80,
      span_error_count: 4,
      affected_users: 7,
    });
    expect(report.previous.event_count).toBe(0);
    expect(report.series).toHaveLength(24);
    const issues = (await call('monitoring/issues' + query)).items;
    expect(issues).toHaveLength(2);
    for (const issue of issues) {
      expect(issue.error_type).toBeTruthy();
      expect(issue.regression_count).toBe(0);
      expect(Date.parse(issue.first_seen_at)).toBeLessThanOrEqual(Date.parse(issue.last_seen_at));
    }
    expect((await call('monitoring/logs' + query)).totals.log_count).toBe(16);
    expect((await call('monitoring/dependencies' + query)).items).toMatchObject([
      { caller: 'web', callee: 'api', span_count: 40 },
    ]);
    expect((await call('monitoring/operations' + query)).items).toHaveLength(2);
    expect((await call('monitoring/facets' + query + '&field=event_name')).items[0].count).toBe(16);
    expect((await call('monitoring/deliveries' + query + '&is_test=true')).totals).toMatchObject({
      sent: 3,
      failed: 1,
      completed: 4,
      success_rate: 0.75,
    });
    expect(
      (await call('monitoring/deliveries' + query + '&is_test=false')).totals.success_rate,
    ).toBeNull();
    const first = await call('alerts/deliveries' + query + '&limit=2');
    expect(first.items[0].is_test).toBe(true);
    const second = await call('alerts/deliveries' + query + '&limit=2&cursor=' + first.next_cursor);
    expect(new Set([...first.items, ...second.items].map((r) => r.id)).size).toBe(4);
    await call(
      'alerts/deliveries' + query + '&limit=2&status=sent&cursor=' + first.next_cursor,
      'GET',
      undefined,
      400,
    );
    const minutes = await call('analytics/query', 'POST', {
      environment: 'test',
      kind: 'event',
      granularity: 'minute',
      metric: 'count',
      group_by: ['service'],
      time_zone: 'Asia/Singapore',
      limit: 200,
      from: new Date(Date.now() - 7200000).toISOString(),
      to: new Date().toISOString(),
    });
    expect(minutes.granularity).toBe('minute');
    const yearly = await call('analytics/query', 'POST', {
      environment: 'test',
      kind: 'event',
      metric: 'count',
      compare: 'previous_year',
      time_zone: 'Asia/Singapore',
      from: new Date(Date.now() - 7200000).toISOString(),
      to: new Date().toISOString(),
    });
    expect(yearly.partial).toBeFalsy();
    expect(yearly.previous_period.partial).toBe(true);
    const expired = {
      environment: 'test',
      from: new Date(Date.now() - 50 * 86400000).toISOString(),
      to: new Date(Date.now() - 49 * 86400000).toISOString(),
    };
    const oldMetric = await call('analytics/model', 'POST', {
      ...expired,
      model: 'metric',
      operation: 'add',
      terms: [{ metric: 'count', events: ['smoke_event'] }],
    });
    expect(oldMetric.partial).toBe(true);
    expect(new Set(minutes.rows.map((r: { bucket: string }) => r.bucket)).size).toBeGreaterThan(5);
    expect(
      minutes.rows
        .filter((r: { group: { service: string } }) => r.group.service === 'web')
        .reduce((sum: number, r: { value: number }) => sum + r.value, 0),
    ).toBe(6);
    expect(minutes.rows.reduce((sum: number, r: { value: number }) => sum + r.value, 0)).toBe(16);
    await call(
      'analytics/query',
      'POST',
      { environment: 'test', kind: 'event', granularity: 'second' },
      400,
    );
    const job = await call(
      'analytics/query?async=true',
      'POST',
      { environment: 'test', kind: 'event', metric: 'count' },
      202,
    );
    expect(await runAnalysisJob(reader, config, new AbortController().signal)).toBe(true);
    expect((await call('analytics/jobs/' + job.id + '?environment=test')).state).toBe('completed');
    expect((await call('analytics/jobs?environment=test')).items[0].id).toBe(job.id);
    for (const [path, fields] of [
      ['query', { kind: 'event', metric: 'count' }],
      ['model', { model: 'metric', terms: [{ events: ['smoke_event'], metric: 'count' }] }],
    ] as const) {
      const task = await call(
        'analytics/' + path + '?async=true',
        'POST',
        { ...expired, ...fields },
        202,
      );
      expect(await runAnalysisJob(reader, config, new AbortController().signal)).toBe(true);
      const archived = await call('analytics/jobs/' + task.id + '?environment=test');
      expect(archived).toMatchObject({ state: 'completed', result: { partial: true } });
    }
    const qualityWindow = {
      environment: 'test',
      from: new Date(Date.now() - 7200000).toISOString(),
      to: new Date().toISOString(),
    };
    const clean = await call('analytics/governance', 'POST', qualityWindow);
    expect(clean.geography).toMatchObject({ browser_events: 0, attempted: 0, success_rate: null });
    expect(clean.compliance).toEqual({ inspected: 16, conforming: 16, score: 100 });
    await call(
      'analytics/query?async=true&interval_seconds=2592000',
      'POST',
      { environment: 'test', kind: 'event', metric: 'count' },
      400,
    );
    const retired = await call('analytics/governance', 'POST', {
      ...qualityWindow,
      candidate: { event_metadata: { smoke_event: { display_name: '接入验证', retired: true } } },
    });
    expect(retired.compliance).toEqual({ inspected: 16, conforming: 0, score: 0 });
    expect(retired.metrics.deprecated_events).toBe(16);
    const check = await call('analytics/governance', 'POST', {
      ...qualityWindow,
      candidate: {
        events: {
          smoke_event: {
            amount: { type: 'number', required: true, nullable: false },
            category: { type: 'string', required: true, nullable: false },
          },
        },
      },
    });
    expect(check.compliance).toEqual({ inspected: 16, conforming: 0, score: 0 });
    const delivery = await call(
      'analytics/query?async=true&interval_seconds=3600&save_as=hourly',
      'POST',
      { environment: 'test', kind: 'event', metric: 'count' },
      202,
    );
    const inbox = async () => (await call('analytics/jobs?environment=test&inbox=unread')).items;
    expect(await inbox()).toEqual([]);
    await runAnalysisJob(reader, config, new AbortController().signal);
    expect(await inbox()).toMatchObject([
      { id: delivery.id, version: 1, unread: true, name: 'hourly' },
    ]);
    await call(
      'analytics/jobs/' + delivery.id + '/read?environment=test',
      'POST',
      { version: 2 },
      409,
    );
    await call('analytics/jobs/' + delivery.id + '/read?environment=test', 'POST', { version: 1 });
    expect(await inbox()).toEqual([]);
    await call('analytics/jobs/' + delivery.id + '/refresh?environment=test', 'POST', {}, 200);
    await runAnalysisJob(reader, config, new AbortController().signal);
    await call('analytics/jobs/' + delivery.id + '/read?environment=test', 'POST', { version: 1 });
    expect(await inbox()).toMatchObject([{ id: delivery.id, version: 2, unread: true }]);
    expect((await call('console/health')).instances[0]).toMatchObject({
      live: true,
      ready: true,
      revision: 1,
    });
    await call('console/audit?' + time);
    await call('analytics/jobs?environment=test');
    const catalog = await call('analytics/catalog?environment=test');
    expect(catalog.event_labels).toEqual({ smoke_event: '接入验证' });
    await call('admin/projects/' + projectId);
    const board = {
      name: 'Monitor',
      visibility: 'private',
      panels: [{ metric: 'event_count', style: 'line', width: 1 }],
      minutes: 30,
    };
    const rules = {
      cohort_event: 'smoke_event',
      return_event: 'smoke_event',
      granularity: 'week',
      time_zone: 'Asia/Singapore',
      periods: 2,
    };
    const retained = await call(
      'analytics/retention' + query + '&' + new URLSearchParams({ ...rules, periods: '2' }),
    );
    expect(Date.parse(retained.observed_at) - Date.parse(retained.available_from)).toBe(
      config.current().value.retention.event_days * 86400000,
    );
    expect(retained.cohorts[0].rates[0]).toBe(1);
    const weekly = await call(
      'analytics/retention?async=true&interval_seconds=3600',
      'POST',
      { ...rules, environment: 'test' },
      202,
    );
    expect(await runAnalysisJob(reader, config, new AbortController().signal)).toBe(true);
    expect(await call('analytics/jobs/' + weekly.id + '?environment=test')).toMatchObject({
      state: 'scheduled',
      result: {
        granularity: 'week',
        time_zone: 'Asia/Singapore',
        cohort_mode: 'every',
        range: { from: expect.any(String), to: expect.any(String) },
        cohorts: expect.any(Array),
        observed_at: expect.any(String),
      },
    });
    const frozen = await call(
      'analytics/funnel?async=true&save_as=first_visit',
      'POST',
      {
        environment: 'test',
        steps: [{ name: 'smoke_event' }, { name: 'smoke_event' }],
        drilldown: { step: 1, status: 'converted' },
      },
      202,
    );
    expect(await runAnalysisJob(reader, config, new AbortController().signal)).toBe(true);
    expect(
      (await call('analytics/jobs?environment=test&snapshots=true')).items.map(
        (v: { id: string }) => v.id,
      ),
    ).toEqual([frozen.id]);
    const subscriptions = await call('analytics/jobs?environment=test&subscriptions=true&limit=1');
    expect(subscriptions.items).toMatchObject([{ id: weekly.id, interval_seconds: 3600 }]);
    const users = await call('analytics/query', 'POST', {
      environment: 'test',
      kind: 'event',
      snapshot_id: frozen.id,
      snapshot_version: 1,
      metric: 'unique_users',
    });
    expect(users.rows[0].unique_users).toBe(7);
    const grid = {
      ...board,
      environment: 'test',
      panels: [
        { metric: 'retention', analysis: rules, style: 'line', width: 2, title: '回访明细' },
        { metric: 'path', analysis: { anchor_event: 'smoke_event' }, style: 'line', width: 1 },
      ],
    };
    const added = await call('boards', 'POST', grid, 201);
    expect((await call('boards?reports=test&q=' + encodeURIComponent('回访'))).items).toMatchObject(
      [{ id: added.id, definition: { panels: grid.panels } }],
    );
    for (const extra of [
      { drilldown: { period: 1 } },
      { environment: 'other' },
      { snapshot_id: frozen.id },
    ])
      await call(
        'boards',
        'POST',
        { ...grid, panels: [{ ...grid.panels[0], analysis: { ...rules, ...extra } }] },
        400,
      );
    const created = await call('boards', 'POST', board, 201);
    expect((await call('boards/' + created.id)).definition).toEqual(board);
    headers['if-match'] = '"1"';
    await call('boards/' + created.id, 'PATCH', { ...board, name: 'Traffic' });
    await call('boards/' + created.id, 'DELETE', undefined, 409);
    headers['if-match'] = '"2"';
    await call('boards/' + created.id, 'DELETE', undefined, 204);
    await call('console/session', 'DELETE', undefined, 204);
    await call('console/session', 'GET', undefined, 401);
  } finally {
    await close();
  }
});
it('excludes missing parents from dependency pagination and retains the missing count', async () => {
  const { origin, login, password, client, projectId, close } = await adminFixture();
  try {
    await seedTelemetry(client, projectId, 8);
    await client.query(
      "UPDATE telemetry.trace_spans SET parent_span_id=repeat('3',16) WHERE service='web' OR trace_id<>repeat('0',31)||'1'",
    );
    const response = await fetch(origin + '/v1/console/session', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ login, password }),
    });
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { cookie, 'x-project-id': projectId };
    const q = new URLSearchParams({
      from: new Date(Date.now() - 7200000).toISOString(),
      to: new Date().toISOString(),
      environment: 'test',
      limit: '1',
    });
    const view = await fetch(origin + '/v1/monitoring/dependencies?' + q, { headers });
    expect(await view.json()).toMatchObject({
      items: [{ caller: 'web', callee: 'api', span_count: 1 }],
      missing_parents: 15,
    });
  } finally {
    await close();
  }
});
it('requires a password change, rechecks grants, rejects stale config writes and terminates disabled sessions', async () => {
  const { origin, member, login, password, projectId, close } = await adminFixture();
  try {
    async function sign(login: string, password: string) {
      const response = await fetch(origin + '/v1/console/session', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login, password }),
      });
      expect(response.status).toBe(200);
      const data = await response.json();
      return {
        headers: {
          origin,
          'content-type': 'application/json',
          'x-project-id': projectId,
          cookie: response.headers.get('set-cookie')!.split(';')[0]!,
          'x-csrf-token': data.csrf,
        },
        data,
      };
    }
    const admin = await sign(login, password);
    const url = origin + '/v1/admin/projects/' + projectId;
    const detail = await fetch(url, { headers: admin.headers });
    expect(detail.headers.get('etag')).toBe('"1"');
    const project = await detail.json();
    expect(project.revision).toBe(1);
    const change = () =>
      fetch(url, {
        method: 'PATCH',
        headers: { ...admin.headers, 'if-match': '"' + project.revision + '"' },
        body: JSON.stringify({ name: 'New workspace' }),
      });
    expect((await change()).status).toBe(200);
    expect((await change()).status).toBe(409);
    const current = await fetch(url, { headers: admin.headers });
    expect(await current.json()).toMatchObject({ name: 'New workspace', revision: 2 });
    for (const path of ['settings', 'projects']) {
      const result = await fetch(origin + '/v1/admin/' + path, { headers: admin.headers });
      expect((await result.json()).revision).toBe(2);
    }
    const data = {
      grants: [
        {
          project_id: projectId,
          services: ['api'],
          environments: ['test'],
          permissions: ['read:events'],
        },
      ],
      platform: false,
      display_name: 'Data analyst',
      disabled: false,
    };
    const members = origin + '/v1/console/members';
    const create = await fetch(members, {
      method: 'POST',
      headers: admin.headers,
      body: JSON.stringify({ ...data, login: 'analyst' }),
    });
    expect(create.status).toBe(201);
    const { temporary_password, member: analyst } = await create.json();
    const initial = await sign('analyst', temporary_password);
    expect(initial.data.projects).toEqual([]);
    const get = (user: typeof admin, path: string) =>
      fetch(origin + '/v1/' + path, { headers: user.headers });
    expect((await get(initial, 'events?environment=test')).status).toBe(403);
    const next = crypto.randomUUID();
    const updated = await fetch(origin + '/v1/console/password', {
      method: 'POST',
      headers: initial.headers,
      body: JSON.stringify({ current: temporary_password, password: next }),
    });
    expect(updated.status).toBe(204);
    expect((await get(initial, 'console/session')).status).toBe(401);
    const analystSession = await sign('analyst', next);
    expect(analystSession.data.projects[0].services).toEqual(['api']);
    expect(analystSession.data.projects[0].can_analyze_audiences).toBe(false);
    expect(admin.data.projects[0].can_analyze_audiences).toBe(true);
    expect((await get(analystSession, 'events?environment=test&kind=event')).status).toBe(200);
    expect((await get(analystSession, 'events?environment=test&service=web')).status).toBe(403);
    expect((await get(analystSession, 'console/members')).status).toBe(403);
    expect((await get(analystSession, 'admin/projects')).status).toBe(403);
    const makeReport = async (visibility: string, service: string) => {
      const res = await fetch(origin + '/v1/boards', {
        method: 'POST',
        headers: admin.headers,
        body: JSON.stringify({
          name: '小时成交',
          visibility,
          service,
          minutes: 60,
          environment: 'test',
          panels: [
            {
              metric: 'analysis',
              title: '订单',
              style: 'line',
              width: 2,
              height: 320,
              query: { metric: 'count', kind: 'event', event_name: 'smoke_event' },
            },
            {
              metric: 'formula',
              title: '次均',
              style: 'bar',
              width: 1,
              description: '次数除人数',
              unit: '次',
              formula: {
                operation: 'divide',
                terms: [
                  { events: ['smoke_event'], metric: 'count' },
                  { events: ['smoke_event'], metric: 'unique_users' },
                ],
              },
            },
          ],
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).id;
    };
    const shared = await makeReport('project', 'api'),
      restricted = await makeReport('project', 'web'),
      privateId = await makeReport('private', 'api');
    const star = (id: string, favorite: boolean) =>
      fetch(origin + '/v1/boards/' + id + '/favorite', {
        method: 'POST',
        headers: analystSession.headers,
        body: JSON.stringify({ favorite }),
      });
    const scopedFunnel = (user: typeof admin) =>
      fetch(origin + '/v1/boards', {
        method: 'POST',
        headers: user.headers,
        body: JSON.stringify({
          name: '混合服务转化',
          visibility: 'project',
          minutes: 60,
          environment: 'test',
          panels: [
            {
              metric: 'funnel',
              style: 'line',
              width: 2,
              analysis: {
                steps: [{ service: 'web', name: 'smoke_event' }, { name: 'smoke_event' }],
              },
            },
          ],
        }),
      });
    expect((await scopedFunnel(analystSession)).status).toBe(403);
    const byStep = await scopedFunnel(admin);
    expect(byStep.status).toBe(201);
    const funnelId = (await byStep.json()).id;
    expect((await get(analystSession, 'boards/' + funnelId)).status).toBe(404);
    expect((await star(funnelId, true)).status).toBe(404);
    expect((await get(analystSession, 'boards/' + restricted)).status).toBe(404);
    expect((await star(privateId, true)).status).toBe(404);
    expect((await star(restricted, true)).status).toBe(404);
    expect((await star(shared, true)).status).toBe(200);
    expect((await star(shared, true)).status).toBe(200);
    const saved = async (user: typeof admin) =>
      (await (await get(user, 'boards?favorite=true&q=' + encodeURIComponent('成交'))).json())
        .items;
    expect(await saved(admin)).toEqual([]);
    expect(await saved(analystSession)).toMatchObject([{ id: shared, version: 1, favorite: true }]);
    expect((await star(shared, false)).status).toBe(200);
    expect(await saved(analystSession)).toEqual([]);
    const t =
      '?environment=test&from=' +
      new Date(Date.now() - 60000).toISOString() +
      '&to=' +
      new Date().toISOString();
    expect(
      (await get(analystSession, 'monitoring/overview' + t + '&signals=event,error')).status,
    ).toBe(403);
    expect((await get(analystSession, 'monitoring/overview' + t + '&signals=event')).status).toBe(
      200,
    );
    const patch = (id: string, version: number) =>
      fetch(members + '/' + id, {
        headers: admin.headers,
        method: 'PATCH',
        body: JSON.stringify({ ...data, version, disabled: true }),
      });
    expect((await patch(analyst.id, 1)).status).toBe(409);
    expect((await patch(analyst.id, 2)).status).toBe(200);
    expect((await get(analystSession, 'console/session')).status).toBe(401);
    expect((await patch(member.id, 1)).status).toBe(400);
    expect((await get(admin, 'console/session')).status).toBe(200);
  } finally {
    await close();
  }
});
