import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { z } from 'zod';
import { validateEndpointUrl } from '../../packages/protocol/src/index.js';

const port = z.int().min(1024).max(65535);
const directory = z
  .string()
  .regex(/^\/[a-zA-Z0-9_.+/-]+$/)
  .refine((value) => value === resolve(value));
const origin = z
  .string()
  .transform((value) => new URL(validateEndpointUrl(value, { requireRootPath: true })).origin);
const settings = z
  .strictObject({
    deployment: z.literal('standalone'),
    server: z.strictObject({
      geoip_db_path: directory.refine((path) => path.endsWith('.mmdb')).optional(),
      collector_port: port,
      query_port: port,
      worker_port: port,
      browser_origin: origin.default('http://127.0.0.1:3000'),
      public_endpoint: origin.optional(),
      query_endpoint: origin.optional(),
      console_origin: origin
        .refine(
          (v) =>
            v.startsWith('https://') ||
            ['localhost', '127.0.0.1', '[::1]'].includes(new URL(v).hostname),
        )
        .optional(),
    }),
    database: z.strictObject({
      host: z.literal('127.0.0.1'),
      port,
      name: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,47}$/)
        .refine((name) => !['postgres', 'template0', 'template1'].includes(name)),
      bin: directory.default('/usr/lib/postgresql/17/bin'),
    }),
    resources: z.strictObject({ preset: z.enum(['auto', 'small', 'standard', 'large']) }),
    maintenance: z.strictObject({
      interval: z.string().regex(/^(?:[1-9]|1[0-9]|2[0-4])h$|^(?:[1-9]|[1-5][0-9])min$/),
    }),
    backup: z.strictObject({
      enabled: z.boolean(),
      schedule: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
      retention_days: z.int().min(1).max(3650),
      directory,
    }),
  })
  .refine(
    ({ server: s, database: d }) =>
      new Set([s.collector_port, s.query_port, s.worker_port, d.port]).size === 4,
    'Ports must be distinct',
  );

export type Settings = z.infer<typeof settings>;
export function parseSettings(text: string) {
  const bun = (globalThis as { Bun?: { YAML: { parse(text: string): unknown } } }).Bun!;
  return settings.parse(bun.YAML.parse(text));
}

export function capacity() {
  const info = readFileSync('/proc/meminfo', 'utf8');
  const availableMiB = Math.floor(Number(/^MemAvailable:\s+(\d+)/m.exec(info)?.[1]) / 1024);
  if (!Number.isFinite(availableMiB)) throw new Error('Cannot read Linux MemAvailable');
  return { cores: availableParallelism(), availableMiB };
}

const presets = {
  small: {
    memory: { collector: 384, query: 384, worker: 256 },
    pools: { collector: 4, query: 2, worker: 2 },
    cpu: 1,
  },
  standard: {
    memory: { collector: 768, query: 768, worker: 512 },
    pools: { collector: 8, query: 4, worker: 2 },
    cpu: 1,
  },
  large: {
    memory: { collector: 1536, query: 1536, worker: 1024 },
    pools: { collector: 16, query: 8, worker: 4 },
    cpu: 2,
  },
};
export type Preset = keyof typeof presets;
export function choosePreset(
  requested: Settings['resources']['preset'],
  host: ReturnType<typeof capacity>,
): Preset {
  const { cores, availableMiB } = host;
  const selected =
    cores >= 8 && availableMiB >= 12288
      ? 'large'
      : cores >= 4 && availableMiB >= 6144
        ? 'standard'
        : 'small';
  const name = requested === 'auto' ? selected : requested;
  const { memory } = presets[name];
  if (availableMiB < memory.collector + memory.query + memory.worker + 1024)
    throw new Error('Insufficient free memory for applications and PostgreSQL');
  return name;
}
export function resources(name: Preset) {
  return presets[name];
}
