import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
const compose = bun.YAML.parse(await readFile('docker-compose.yml', 'utf8')) as {
  services: {
    postgres: { image: string; volumes: string[] };
    maintainer: { healthcheck?: { disable: boolean } };
  };
  volumes: Record<string, unknown>;
};

test('Compose uses PostgreSQL 17.11 with a dedicated data volume', () => {
  expect(compose.services.postgres.image).toMatch(/^postgres:17\.11-alpine@sha256:[0-9a-f]{64}$/);
  expect(compose.volumes).toHaveProperty('telemetry_pg17data');
  expect(compose.services.postgres.volumes).toEqual([
    'telemetry_pg17data:/var/lib/postgresql/data',
  ]);
});

test('regression: Compose startup does not wait for an HTTP probe on the maintenance process', () => {
  expect(compose.services.maintainer.healthcheck?.disable).toBe(true);
});
