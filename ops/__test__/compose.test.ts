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
    const source = await readFile(file, 'utf8');
    const label = arb.string('abcdefghijklmnopqrstuvwxyz', 4, 16);
    forAll(
      arb.record({ user: label, password: label, db: label, tag: label, dir: label }),
      ({ user, password, db, tag, dir }) => {
        const env: Record<string, string> = {
          POSTGRES_USER: user,
          POSTGRES_PASSWORD: password,
          POSTGRES_DB: db,
          TELEMETRY_IMAGE: 'telemetry:' + tag,
          TELEMETRY_CONFIG_DIR: '/etc/' + dir,
        };
        const rendered = source.replace(
          /\$\{(\w+)(?::[?-][^}]*)?\}/g,
          (token, name: string) => env[name] ?? token,
        );
        const {
          services: { maintainer },
        } = bun.YAML.parse(rendered) as {
          services: {
            maintainer: {
              command: string[];
              healthcheck?: { disable: boolean };
              environment: Record<string, string>;
              env_file: string[];
            };
          };
        };
        expect(maintainer.command.join(' ')).toContain('maintain');
        expect(maintainer.healthcheck?.disable).toBe(true);
        if (file === 'docker-compose.yml')
          expect(maintainer.environment.TELEMETRY_MAINTENANCE_DATABASE_URL).toBe(
            'postgres://' + user + ':' + password + '@postgres:5432/' + db,
          );
        else expect(maintainer.env_file).toContain('/etc/' + dir + '/maintainer.env');
      },
      { seed: 8123, runs: 14 },
    );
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
