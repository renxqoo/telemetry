import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { computeTotpCode } from '../../packages/application/src/auth-enterprise.js';
import { hashPassword } from '../../packages/application/src/staff.js';
import { allowedSqlRelations } from '../../packages/protocol/src/sql-schema.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { startPostgres } from '../support/postgres.js';

function cookieFrom(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('Phase 3 enterprise auth, onboarding truth, SQL schema parity, and health history invariants', () => {
  it('enforces TOTP/recovery/OIDC anti-replay, last-admin guard, onboarding truth, SQL allowlist bijection, and zero-delta health metrics snapshots', async () => {
    await using cleanup = new AsyncDisposableStack();
    const db = await startPostgres();
    cleanup.defer(db.stop);
    await migrate(db.url);
    const sql = new Client({ connectionString: db.url });
    await sql.connect();
    cleanup.defer(() => sql.end());

    const probeServer = http.createServer((req, res) => {
      if (req.url === '/live' || req.url === '/ready') {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      if (req.url === '/metrics') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(
          [
            'telemetry_config_revision 7',
            'telemetry_ingest_requests_total{source="server"} 42',
            'telemetry_storage_pending_cleanup 0',
          ].join('\n') + '\n',
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
    cleanup.defer(() => new Promise<void>((resolve) => probeServer.close(() => resolve())));
    const probeAddr = probeServer.address();
    if (!probeAddr || typeof probeAddr === 'string') throw new Error('missing probe port');
    const probeOrigin = `http://127.0.0.1:${probeAddr.port}`;

    const fixture = createCheckoutFixture('http://127.0.0.1:4317');
    const project = fixture.configuration.projects[0]!;
    project.policy_mode = 'standard';
    const config = createConfigManager(fixture.configuration);

    const writer = createPostgresStore({
      connectionString: db.url,
      role: 'collector',
      profile: 'development',
      instanceId: 'p3-writer',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const reader = createPostgresStore({
      connectionString: db.url,
      role: 'query',
      profile: 'development',
      instanceId: 'p3-reader',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      reader.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );

    const collector = createCollector({ store: writer, config });
    cleanup.defer(() => collector.close());
    const collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });

    const consoleOrigin = 'http://127.0.0.1:4399';
    let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const queryApi = createQueryApi({
      store: reader,
      config,
      cursorKeys: [{ id: 'k1', secret: 's'.repeat(32) }],
      now: () => nowMs,
      console: {
        origin: consoleOrigin,
        source: 'database',
        probes: [{ name: 'collector-1', role: 'collector', url: probeOrigin }],
        oidc: {
          provider: 'okta-test',
          authorizationUrl: 'https://idp.example.com/authorize',
          clientId: 'telemetry-client',
          redirectUri: consoleOrigin + '/admin/oidc/callback',
          async exchangeCode({ code, nonce }) {
            if (code !== 'valid-auth-code') throw new Error('bad_code');
            return { subject: 'oidc-sub-admin-1', nonce };
          },
        },
      },
    });
    cleanup.defer(() => queryApi.close());
    const queryUrl = await queryApi.listen({ host: '127.0.0.1', port: 0 });

    const adminPass = 'AdminStrongPassword2026!';
    const adminMember = await reader.console!.create(
      {
        login: 'admin',
        display_name: 'Platform Admin',
        platform: true,
        can_audit: true,
        disabled: false,
        grants: [
          {
            project_id: project.id,
            services: project.services,
            environments: project.environments,
            permissions: ['read:events', 'read:errors', 'read:traces', 'run:sql', 'admin:control'],
          },
        ],
        digest: await hashPassword(adminPass),
      },
      null,
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
    );

    const loginRes = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: adminPass }),
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = cookieFrom(loginRes);
    const adminSession = (await loginRes.json()) as { csrf: string };

    const authHeaders = (extra: Record<string, string> = {}) => ({
      origin: consoleOrigin,
      cookie: adminCookie,
      'x-csrf-token': adminSession.csrf,
      'x-project-id': project.id,
      ...extra,
    });

    const disableLast = await fetch(`${queryUrl}/v1/console/members/${adminMember.id}`, {
      method: 'PATCH',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        version: adminMember.version,
        display_name: adminMember.display_name,
        platform: true,
        can_audit: true,
        disabled: true,
        grants: adminMember.grants,
      }),
    });
    expect(disableLast.status).toBe(409);

    const setupRes = await fetch(queryUrl + '/v1/console/totp/setup', {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(setupRes.status).toBe(200);
    const totpSetup = (await setupRes.json()) as { secret: string; recovery_codes: string[] };
    expect(totpSetup.recovery_codes).toHaveLength(8);

    const codeStep0 = computeTotpCode(totpSetup.secret, nowMs);
    const enableRes = await fetch(queryUrl + '/v1/console/totp/enable', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ code: codeStep0 }),
    });
    expect(enableRes.status).toBe(200);

    const loginWithoutTotp = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: adminPass }),
    });
    expect(loginWithoutTotp.status).toBe(401);

    const replaySameStep = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: adminPass, totp_code: codeStep0 }),
    });
    expect(replaySameStep.status).toBe(401);

    nowMs += 30_000;
    const codeStep1 = computeTotpCode(totpSetup.secret, nowMs);
    const loginWithTotp = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password: adminPass, totp_code: codeStep1 }),
    });
    expect(loginWithTotp.status).toBe(200);

    const loginWithRecovery = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'admin',
        password: adminPass,
        recovery_code: totpSetup.recovery_codes[0],
      }),
    });
    expect(loginWithRecovery.status).toBe(200);

    const replayRecovery = await fetch(queryUrl + '/v1/console/session', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'admin',
        password: adminPass,
        recovery_code: totpSetup.recovery_codes[0],
      }),
    });
    expect(replayRecovery.status).toBe(401);

    const linkRes = await fetch(queryUrl + '/v1/console/identities', {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        provider: 'okta-test',
        subject: 'oidc-sub-admin-1',
        member_id: adminMember.id,
      }),
    });
    expect(linkRes.status).toBe(201);

    const oidcStartRes = await fetch(queryUrl + '/v1/console/oidc/start', {
      method: 'POST',
      headers: { origin: consoleOrigin },
    });
    expect(oidcStartRes.status).toBe(200);
    const oidcStart = (await oidcStartRes.json()) as {
      state: string;
      nonce: string;
      authorization_url: string;
    };
    expect(oidcStart.authorization_url).toContain('code_challenge_method=S256');

    const oidcCallbackOk = await fetch(queryUrl + '/v1/console/oidc/callback', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        state: oidcStart.state,
        nonce: oidcStart.nonce,
        code: 'valid-auth-code',
      }),
    });
    expect(oidcCallbackOk.status).toBe(200);
    expect(cookieFrom(oidcCallbackOk)).toContain('telemetry_local=');

    const oidcCallbackReplay = await fetch(queryUrl + '/v1/console/oidc/callback', {
      method: 'POST',
      headers: { origin: consoleOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        state: oidcStart.state,
        nonce: oidcStart.nonce,
        code: 'valid-auth-code',
      }),
    });
    expect(oidcCallbackReplay.status).toBe(401);

    const onboardBeforeRes = await fetch(
      `${queryUrl}/v1/projects/${project.id}/onboarding-status?environment=test`,
      { headers: authHeaders() },
    );
    expect(onboardBeforeRes.status).toBe(200);
    expect(await onboardBeforeRes.json()).toEqual({
      verified: false,
      first_signal_id: null,
      first_signal_kind: null,
      first_received_at: null,
    });

    const firstId = randomUUID();
    const ingestRes = await fetch(collectorUrl + '/v1/ingest/server', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        schema_version: '1',
        environment: 'test',
        service: 'api',
        release: '1',
        build_id: '1',
        events: [
          {
            id: firstId,
            name: 'onboarding_first',
            kind: 'event',
            occurred_at: new Date().toISOString(),
            properties: {},
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(200);

    const onboardAfterRes = await fetch(
      `${queryUrl}/v1/projects/${project.id}/onboarding-status?environment=test`,
      { headers: authHeaders() },
    );
    expect(onboardAfterRes.status).toBe(200);
    const onboardAfter = (await onboardAfterRes.json()) as Record<string, unknown>;
    expect(onboardAfter.verified).toBe(true);
    expect(onboardAfter.first_signal_id).toBe(firstId);
    expect(onboardAfter.first_signal_kind).toBe('event');

    const sqlSchemaRes = await fetch(queryUrl + '/v1/analytics/sql/schema', {
      headers: authHeaders(),
    });
    expect(sqlSchemaRes.status).toBe(200);
    const sqlSchema = (await sqlSchemaRes.json()) as { tables: { table: string }[] };
    const expectedTables = allowedSqlRelations({ allowErrors: true, allowTraces: true }).map(
      (r) => r.table,
    );
    expect(sqlSchema.tables.map((t) => t.table).sort()).toEqual(expectedTables.sort());

    const healthSnapRes = await fetch(queryUrl + '/v1/console/health?record=true', {
      headers: authHeaders(),
    });
    expect(healthSnapRes.status).toBe(200);

    const historyRes = await fetch(
      queryUrl + '/v1/console/health/history?probe_name=collector-1&limit=10',
      { headers: authHeaders() },
    );
    expect(historyRes.status).toBe(200);
    const history = (await historyRes.json()) as {
      items: {
        probe_name: string;
        live: boolean;
        ready: boolean;
        revision: number | null;
        metrics: { metric: string; labels: string; value: number }[];
      }[];
    };
    expect(history.items).toHaveLength(1);
    expect(history.items[0]!.live).toBe(true);
    expect(history.items[0]!.ready).toBe(true);
    expect(history.items[0]!.revision).toBe(7);
    const byName = new Map(history.items[0]!.metrics.map((m) => [m.metric, m.value]));
    expect(byName.get('telemetry_ingest_requests_total')).toBe(42);
    expect(byName.get('telemetry_storage_pending_cleanup')).toBe(0);
    expect(byName.get('telemetry_config_revision')).toBe(7);
  });
});
