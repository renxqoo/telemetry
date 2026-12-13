import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { adminFixture, seedTelemetry } from './admin.js';
const db = await adminFixture();
try {
  await seedTelemetry(db.client, db.projectId, 40);
  const child = spawn(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--config',
      'vitest.admin.config.ts',
      '--coverage',
      ...process.argv.slice(2),
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        TELEMETRY_TEST_ADMIN_URL: db.origin,
        TELEMETRY_TEST_ADMIN_LOGIN: db.login,
        TELEMETRY_TEST_ADMIN_PASSWORD: db.password,
      },
    },
  );
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => child.kill(signal));
  const [status] = await once(child, 'exit');
  process.exitCode = status ?? 1;
} finally {
  await db.close();
}
