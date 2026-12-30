import { defineConfig } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { freePort } from './tests/support/postgres.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.TELEMETRY_E2E_STATE_DIR) {
  const directory = mkdtempSync(join(tmpdir(), 'telemetry-e2e-'));
  process.env.TELEMETRY_E2E_STATE_DIR = directory;
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
}

const development = (process.env.TELEMETRY_E2E_DEV_PORT ??= String(await freePort()));
const production = (process.env.TELEMETRY_E2E_PROD_PORT ??= String(await freePort()));
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  timeout: 30000,
  use: { headless: true, browserName: 'chromium' },
  projects: [
    { name: 'development', use: { baseURL: 'http://127.0.0.1:' + development } },
    { name: 'production', use: { baseURL: 'http://127.0.0.1:' + production } },
  ],
  webServer: [
    {
      command: 'bun scripts/smoke-server.ts development',
      url: 'http://127.0.0.1:' + development,
      reuseExistingServer: false,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
      timeout: 120000,
    },
    {
      command: 'bun scripts/smoke-server.ts production',
      url: 'http://127.0.0.1:' + production,
      reuseExistingServer: false,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
      timeout: 120000,
    },
  ],
});
