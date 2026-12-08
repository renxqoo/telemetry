import { spawn } from 'node:child_process';
import { startPostgres } from '../tests/support/postgres.js';
const postgres = await startPostgres();
let child: ReturnType<typeof spawn> | undefined;
const forward = (signal: NodeJS.Signals) => {
  child?.kill(signal);
};
process.on('SIGINT', forward);
process.on('SIGTERM', forward);
try {
  const args = [
    'node_modules/vitest/vitest.mjs',
    'run',
    '--config',
    'vitest.integration.config.ts',
    '--coverage',
    ...process.argv.slice(2),
  ];
  child = spawn(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, TELEMETRY_TEST_DATABASE_URL: postgres.url },
  });
  const code = await new Promise<number>((resolve, reject) => {
    child!.once('error', reject);
    child!.once('exit', (status) => resolve(status ?? 1));
  });
  process.exitCode = code;
} finally {
  process.off('SIGINT', forward);
  process.off('SIGTERM', forward);
  await postgres.stop();
}
