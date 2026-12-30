import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startPostgres } from '../tests/support/postgres.js';
import { createTestConfiguration } from '../tests/support/config.js';
import {
  createConfigManager,
  createCollector,
  createQueryApi,
} from '../packages/application/src/index.js';
import { createPostgresStore, migrate } from '../packages/storage-postgres/src/index.js';
const mode = process.argv[2];
if (mode !== 'development' && mode !== 'production')
  throw new Error('Expected development or production');
const { TELEMETRY_E2E_STATE_DIR: stateDirectory, ...environment } = process.env;
if (!stateDirectory) throw new Error('Smoke servers must be started by Playwright');
const port = Number(
  mode === 'development' ? process.env.TELEMETRY_E2E_DEV_PORT : process.env.TELEMETRY_E2E_PROD_PORT,
);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid smoke port');
const origin = `http://127.0.0.1:${port}`;
const database = await startPostgres();
const fixture = createTestConfiguration(origin);
const config = createConfigManager(fixture.configuration);
const makeStore = (role: 'collector' | 'query') =>
  createPostgresStore({
    connectionString: database.url,
    profile: 'development',
    role,
    instanceId: `smk${randomUUID().slice(0, 8)}`,
    nodeId: 'local-smoke',
  });
await migrate(database.url);
const collectorStore = makeStore('collector');
const queryStore = makeStore('query');
const collector = createCollector({ store: collectorStore, config });
const query = createQueryApi({
  store: queryStore,
  config,
  cursorKeys: [{ id: 'smoke', secret: fixture.cursorSecret }],
});
let child: ReturnType<typeof spawn> | undefined;
let connectionFile: string | undefined;
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  child?.kill('SIGTERM');
  await Promise.allSettled([collector.close(), query.close()]);
  const options = { signal: new AbortController().signal, deadlineAtMs: Date.now() + 3000 };
  await Promise.allSettled([collectorStore.close(options), queryStore.close(options)]);
  try {
    await database.stop();
  } finally {
    if (connectionFile) await rm(connectionFile, { force: true });
  }
}
process.once('SIGTERM', () => {
  void stop().then(() => process.exit(0));
});
process.once('SIGINT', () => {
  void stop().then(() => process.exit(0));
});
try {
  const collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });
  const queryUrl = await query.listen({ host: '127.0.0.1', port: 0 });
  const stateFile = join(stateDirectory, `${mode}.json`);
  await writeFile(stateFile, JSON.stringify({ queryUrl, readToken: fixture.readToken }), {
    mode: 0o600,
    flag: 'wx',
  });
  connectionFile = stateFile;
  child = spawn(
    process.execPath,
    [
      'node_modules/next/dist/bin/next',
      mode === 'development' ? 'dev' : 'start',
      'apps/smoke',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      stdio: 'inherit',
      env: {
        ...environment,
        NEXT_TELEMETRY_DISABLED: '1',
        TELEMETRY_SMOKE_COLLECTOR: collectorUrl,
        TELEMETRY_SMOKE_WRITE_TOKEN: fixture.writeToken,
      },
    },
  );
  const code = await new Promise<number>((resolve, reject) => {
    child?.once('error', reject);
    child?.once('exit', (status) => resolve(status ?? 0));
  });
  await stop();
  process.exitCode = code;
} catch (error) {
  await stop();
  throw error;
}
