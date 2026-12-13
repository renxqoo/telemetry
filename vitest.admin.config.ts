import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
const target = process.env.TELEMETRY_TEST_ADMIN_URL!;
export default defineConfig({
  server: { proxy: { '/v1': { target, headers: { origin: target } } } },
  test: {
    provide: {
      operator: {
        login: process.env.TELEMETRY_TEST_ADMIN_LOGIN!,
        password: process.env.TELEMETRY_TEST_ADMIN_PASSWORD!,
      },
    },
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: 'chromium' }],
      screenshotFailures: false,
      viewport: { width: 1400, height: 920 },
    },
    include: ['apps/admin/src/**/__test__/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      include: ['apps/admin/src/**/*.{ts,tsx}'],
      exclude: ['apps/admin/src/**/__test__/**'],
      reportsDirectory: 'coverage/admin',
      reporter: ['text', 'json-summary', 'html'],
    },
  },
});
