import { readFileSync } from 'node:fs';
import { createPostgresStore } from '../packages/storage-postgres/src/index.js';
import { validateConfiguration } from '../packages/application/src/config.js';
import {
  hashPassword,
  loginName,
  password,
  staffPermissions,
} from '../packages/application/src/staff.js';
import { serviceSettings } from '../packages/application/src/runtime.js';

const login = loginName.parse(process.argv[2]);
if (process.stdin.isTTY) throw new Error('Pass the initial password via redirected input');
const settings = await serviceSettings({
  ...process.env,
  TELEMETRY_STORE_OPTIONS_JSON:
    process.env.TELEMETRY_STORE_OPTIONS_JSON ??
    JSON.stringify({ instanceId: 'console', nodeId: 'console' }),
});
const digest = await hashPassword(password.parse(readFileSync(0, 'utf8').replace(/\r?\n$/, '')));
const profile = process.env.TELEMETRY_PROFILE === 'ha' ? 'ha' : 'development';
const store = createPostgresStore({
  ...settings.store_options,
  connectionString: settings.database_url,
  cleanupConnectionString: settings.cleanup_database_url,
  profile,
  role: 'query',
  instanceId: 'console',
  requireTls:
    profile === 'ha' ||
    settings.store_options.requireTls ||
    process.env.TELEMETRY_REQUIRE_TLS === 'true',
});
const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10000 });
try {
  const config = validateConfiguration(
    process.env.TELEMETRY_CONFIG && process.env.TELEMETRY_CONFIG_SOURCE !== 'database'
      ? JSON.parse(readFileSync(process.env.TELEMETRY_CONFIG, 'utf8'))
      : (await store.control!.loadSnapshot(op()))?.config,
  );
  const grants = config.projects.map((p) => ({
    project_id: p.id,
    services: p.services,
    environments: p.environments,
    permissions: [...staffPermissions],
  }));
  const member = await store.console!.create(
    {
      login,
      digest,
      display_name: login,
      disabled: false,
      platform: true,
      can_audit: true,
      grants,
    },
    null,
    op(),
  );
  process.stdout.write(JSON.stringify({ login, id: member.id }) + '\n');
} finally {
  await store.close(op());
}
