import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createSeed, seedSchema } from '../credentials.js';
import { resources, type Preset, type Settings } from './settings.js';

export const initialPoolWaitMs = 2000;
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const secretSchema = z.strictObject({
  seed: seedSchema,
  cursor: hex,
  passwords: z.strictObject({
    collector: hex,
    query: hex,
    worker: hex,
    maintainer: hex,
    cleanup: hex,
  }),
});
export type Secrets = z.infer<typeof secretSchema>;
export function save(path: string, contents: string, mode = 0o600) {
  const tmp = path + '.' + randomBytes(8).toString('hex');
  writeFileSync(tmp, contents, { flag: 'wx', mode, flush: true });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}
export function credentials(path: string, firstInstall: boolean): Secrets {
  if (!existsSync(path) && firstInstall) {
    const secret = () => randomBytes(32).toString('hex');
    const values: Secrets = {
      seed: createSeed(),
      cursor: secret(),
      passwords: {
        collector: secret(),
        query: secret(),
        worker: secret(),
        maintainer: secret(),
        cleanup: secret(),
      },
    };
    save(path, JSON.stringify(values, null, 2) + '\n');
  }
  const result = secretSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!result.success) throw new Error('Invalid installation credentials');
  return result.data;
}

export function writeEnvironments(
  dir: string,
  config: Settings,
  preset: Preset,
  keys: Secrets,
  image?: string,
) {
  const { server: s, database: pg } = config;
  const geoip = image ? '/etc/telemetry-city.mmdb' : s.geoip_db_path;
  const { memory, pools, cpu } = resources(preset);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = (role: string, values: Record<string, string | number>) =>
    save(
      join(dir, role + '.env'),
      Object.entries(values)
        .map(([key, value]) => key + '=' + value + '\n')
        .join(''),
    );
  const url = (role: keyof Secrets['passwords']) =>
    `postgresql://telemetry_${role}_login:${keys.passwords[role]}@127.0.0.1:${pg.port}/${pg.name}`;
  for (const role of ['collector', 'query', 'worker'] as const) {
    env(role === 'query' ? 'query-api' : role, {
      DATABASE_URL: url(role),
      ...(role === 'collector' && s.geoip_db_path && geoip && { TELEMETRY_GEOIP_DB_PATH: geoip }),
      TELEMETRY_CLEANUP_DATABASE_URL: url('cleanup'),
      TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({
        instanceId: 'tlm-' + role,
        nodeId: 'telemetry-pg',
        maxConnections: pools[role],
        maxCleanupConnections: 2,
        initialPoolWaitMs,
      }),
      ...(role === 'query'
        ? {
            ...(s.console_origin && {
              TELEMETRY_CONSOLE_ORIGIN: s.console_origin,
              TELEMETRY_CONSOLE_PROBES: JSON.stringify(
                (['collector', 'query', 'worker'] as const).map((role) => ({
                  name: role,
                  role,
                  url:
                    'http://127.0.0.1:' +
                    s[(role + '_port') as 'collector_port' | 'query_port' | 'worker_port'],
                })),
              ),
            }),
            TELEMETRY_CURSOR_KEYS_JSON: JSON.stringify([{ id: 'k1', secret: keys.cursor }]),
            TELEMETRY_ADMIN_TOKEN_SHA256: createHash('sha256')
              .update(keys.seed.adminSecret)
              .digest('hex'),
          }
        : {}),
    });
  }
  env('maintainer', {
    TELEMETRY_MAINTENANCE_DATABASE_URL: url('maintainer'),
    TELEMETRY_INITIAL_POOL_WAIT_MS: initialPoolWaitMs,
  });
  if (!image) return;
  if (s.geoip_db_path)
    save(
      join(dir, 'geoip.compose.json'),
      JSON.stringify({
        services: {
          collector: {
            volumes: [
              {
                type: 'bind',
                source: s.geoip_db_path,
                target: geoip,
                read_only: true,
                bind: { create_host_path: false },
              },
            ],
          },
        },
      }),
    );
  env('release', {
    TELEMETRY_CONFIG_DIR: dir,
    TELEMETRY_IMAGE: image,
    TELEMETRY_COLLECTOR_PORT: s.collector_port,
    TELEMETRY_QUERY_PORT: s.query_port,
    TELEMETRY_WORKER_PORT: s.worker_port,
    TELEMETRY_COLLECTOR_MEMORY: memory.collector + 'm',
    TELEMETRY_QUERY_MEMORY: memory.query + 'm',
    TELEMETRY_WORKER_MEMORY: memory.worker + 'm',
    TELEMETRY_CONTAINER_CPUS: cpu,
  });
}
