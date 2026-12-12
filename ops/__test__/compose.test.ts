import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { arb, forAll } from '../../tests/support/property.js';

const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
const template = await readFile('docker-compose.yml', 'utf8');
const compose = bun.YAML.parse(template) as {
  services: {
    postgres: { image: string; volumes: { type: string; source: string; target: string }[] };
    maintainer: { healthcheck?: { disable: boolean } };
  };
  volumes: Record<string, { name: string }>;
};

test('property: selecting a deployment keeps the PostgreSQL image, data mount and project volume together', () => {
  const label = arb.string('abcdefghijklmnopqrstuvwxyz', 4, 12);
  forAll(
    arb.record({ project: label, tag: label, mount: label, volume: label }),
    ({ project, tag, mount, volume }) => {
      const env: Record<string, string> = {
        COMPOSE_PROJECT_NAME: project,
        POSTGRES_IMAGE: 'postgres:' + tag,
        POSTGRES_DATA_MOUNT: '/var/lib/postgresql/' + mount,
        POSTGRES_DATA_VOLUME: volume,
      };
      const rendered = template.replace(
        /\$\{(\w+)(?::\?[^}]*)?\}/g,
        (token, name: string) => env[name] ?? token,
      );
      const { services, volumes } = bun.YAML.parse(rendered) as typeof compose;
      expect(services.postgres.image).toBe(env.POSTGRES_IMAGE);
      expect(services.postgres.volumes).toContainEqual(
        expect.objectContaining({
          type: 'volume',
          source: 'postgres_data',
          target: env.POSTGRES_DATA_MOUNT,
        }),
      );
      expect(volumes.postgres_data.name).toBe(project + '_' + volume);
    },
    { seed: 812, runs: 20 },
  );
});

test('regression: Compose persists PostgreSQL data in a named volume', () => {
  expect(compose.volumes).toHaveProperty('postgres_data');
  expect(compose.services.postgres.volumes).toContainEqual(
    expect.objectContaining({ type: 'volume', source: 'postgres_data' }),
  );
});

test.each(['docker-compose.yml', 'ops/production/compose.yml'])(
  'property: %s does not apply the image HTTP check to the maintenance loop',
  async (file) => {
    const { services } = bun.YAML.parse(await readFile(file, 'utf8')) as {
      services: { maintainer: { command: string[]; healthcheck?: { disable: boolean } } };
    };
    expect(services.maintainer.command.join(' ')).toContain('maintain');
    expect(services.maintainer.healthcheck?.disable).toBe(true);
  },
);

test('standalone keeps only three permanent services and exits after each scheduled maintenance run', async () => {
  const { services } = bun.YAML.parse(await readFile('ops/production/compose.yml', 'utf8')) as {
    services: Record<string, { profiles?: string[]; restart?: string; command: string[] }>;
  };
  expect(Object.keys(services).filter((name) => !services[name]!.profiles)).toEqual([
    'collector',
    'query-api',
    'worker',
  ]);
  expect(services.maintainer!.restart).toBe('no');
  expect(services.maintainer!.command.join(' ')).not.toMatch(/while|sleep/);
});
