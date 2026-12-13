import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { it, expect } from 'vitest';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from '../../tests/support/config.js';
import { startPostgres } from '../../tests/support/postgres.js';

it('initializes exactly one console owner through separate restricted query and cleanup logins', async () => {
  const database = await startPostgres({ passwordAuthentication: true });
  const admin = new Client({ connectionString: database.url });
  const store = createPostgresStore({
    connectionString: database.url,
    instanceId: 'seed',
    nodeId: 'local',
    role: 'query',
    profile: 'development',
  });
  const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 });
  try {
    await migrate(database.url);
    await admin.connect();
    const { configuration, projectId } = createTestConfiguration();
    await store.control!.seedIfEmpty({ ...configuration }, 'seed', op());
    async function issue(role: 'query' | 'cleanup') {
      const password = randomBytes(32).toString('hex');
      await admin.query(
        `CREATE ROLE operator_${role} LOGIN PASSWORD '${password}' IN ROLE telemetry_${role}`,
      );
      const address = new URL(database.url);
      address.username = 'operator_' + role;
      address.password = password;
      return String(address);
    }
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      DATABASE_URL: await issue('query'),
      TELEMETRY_CLEANUP_DATABASE_URL: await issue('cleanup'),
      TELEMETRY_CONFIG_SOURCE: 'database',
      TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({
        instanceId: 'console-test',
        nodeId: 'local',
        initialPoolWaitMs: 2500,
      }),
    };
    const input = randomBytes(24).toString('hex');
    const run = () =>
      spawnSync(process.execPath, ['--no-env-file', 'ops/console.ts', 'ops'], {
        env,
        input,
        encoding: 'utf8',
        timeout: 8000,
      });
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(input);
    expect(JSON.parse(result.stdout)).toMatchObject({ login: 'ops' });
    expect(run().status).not.toBe(0);
    const list = await store.console!.members({ limit: 10, offset: 0 }, op());
    expect(list).toMatchObject([
      {
        login: 'ops',
        platform: true,
        can_audit: true,
        must_change: false,
        grants: [{ project_id: projectId }],
      },
    ]);
  } finally {
    await store.close(op());
    await admin.end();
    await database.stop();
  }
});
