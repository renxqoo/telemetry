import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

test('regression: Compose mounts the named volume containing PostgreSQL 18 data', async () => {
  const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
  const compose = bun.YAML.parse(await readFile('docker-compose.yml', 'utf8')) as {
    services: { postgres: { volumes: string[] } };
    volumes: Record<string, unknown>;
  };
  expect(compose.volumes).toHaveProperty('telemetry_pgdata');
  expect(compose.services.postgres.volumes).toContain('telemetry_pgdata:/var/lib/postgresql');
  expect(compose.services.postgres.volumes).not.toContain(
    'telemetry_pgdata:/var/lib/postgresql/data',
  );
});
