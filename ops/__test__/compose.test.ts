import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';

const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
const compose = bun.YAML.parse(await readFile('docker-compose.yml', 'utf8')) as {
  services: {
    postgres: { volumes: { type: string; source: string }[] };
    maintainer: { healthcheck?: { disable: boolean } };
  };
  volumes: Record<string, unknown>;
};

test('regression: Compose persists PostgreSQL data in a named volume', () => {
  expect(compose.volumes).toHaveProperty('postgres_data');
  expect(compose.services.postgres.volumes).toContainEqual(
    expect.objectContaining({ type: 'volume', source: 'postgres_data' }),
  );
});

test('regression: Compose startup does not wait for an HTTP probe on the maintenance process', () => {
  expect(compose.services.maintainer.healthcheck?.disable).toBe(true);
});
