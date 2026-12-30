import { mkdtempSync, statSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from 'vitest';
import { arb, forAll } from '../../tests/support/property.js';
import { choosePreset, parseSettings } from '../standalone/settings.js';
import { credentials, writeEnvironments } from '../standalone/runtime.js';
import { checkChange } from '../standalone/release.js';
import { unitFiles } from '../standalone/timers.js';

const source = readFileSync('ops/production/telemetry.yaml', 'utf8');
const config = parseSettings(source);

test('property: any two standalone services sharing a listener invalidate the deployment', () => {
  forAll(
    arb.int(1024, 65535),
    (port) => {
      const step = port > 65532 ? -1 : 1;
      const distinct = [port, port + step, port + 2 * step, port + 3 * step];
      function parse([collector_port, query_port, worker_port, databasePort]: number[]) {
        return parseSettings(
          JSON.stringify({
            ...config,
            database: { ...config.database, port: databasePort },
            server: { ...config.server, collector_port, query_port, worker_port },
          }),
        );
      }
      expect(() => parse(distinct)).not.toThrow();
      for (let i = 0; i < distinct.length; i++) {
        for (let j = i + 1; j < distinct.length; j++) {
          const collision = distinct.slice();
          collision[j] = collision[i]!;
          expect(() => parse(collision)).toThrow(/distinct/);
        }
      }
    },
    { seed: 4123, runs: 40 },
  );
});
test.each([
  ['02:00', '25:30'],
  ['1h', '0h'],
  ['127.0.0.1:3000', 'example.org'],
  ['retention_days: 7', 'retention_days: 0'],
  ['/var/backups', '../backups'],
  ['name: telemetry', 'name: postgres'],
])('rejects invalid standalone options %s → %s', (original, replacement) => {
  expect(() => parseSettings(source.replace(original, replacement))).toThrow();
});
test('the default collector port cannot leave newly issued DSNs pointing at the old listener', () => {
  const changed = { ...config, server: { ...config.server, collector_port: 5444 } };
  expect(() => checkChange(config, changed)).toThrow(/control plane/);
  const external = {
    ...config,
    server: { ...config.server, public_endpoint: 'https://events.example' },
  };
  expect(() =>
    checkChange(external, { ...external, server: { ...external.server, collector_port: 5444 } }),
  ).not.toThrow();
  expect(() =>
    checkChange(config, { ...config, database: { ...config.database, name: 'unrelated' } }),
  ).toThrow(/migration/);
});
test('auto budgets by both available RAM and CPU and rejects a preset that would starve PostgreSQL', () => {
  expect(choosePreset('auto', { cores: 2, availableMiB: 16384 })).toBe('small');
  expect(choosePreset('auto', { cores: 12, availableMiB: 3500 })).toBe('small');
  expect(choosePreset('auto', { cores: 4, availableMiB: 7168 })).toBe('standard');
  expect(choosePreset('auto', { cores: 8, availableMiB: 14000 })).toBe('large');
  expect(choosePreset('small', { cores: 8, availableMiB: 14000 })).toBe('small');
  expect(() => choosePreset('large', { cores: 4, availableMiB: 4096 })).toThrow(/memory/);
});
test('scheduled tasks respect custom intervals, backup opt-out and defer the first maintenance run until activation', () => {
  const settings = parseSettings(
    source
      .replace('1h', '35min')
      .replace('02:00', '04:25')
      .replace('enabled: true', 'enabled: false'),
  );
  const timer = unitFiles(settings, 'maintain');
  expect(timer.enabled).toBe(true);
  expect(timer.timer).toMatch(/^OnActiveSec=.+/m);
  expect(timer.timer).toContain('OnUnitInactiveSec=35min');
  const backup = unitFiles(settings, 'backup');
  expect(backup.enabled).toBe(false);
  expect(backup.timer).toContain('04:25:00');
});
test('rerendering keeps private credentials and separates roles without forwarding operator or admin tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlm-env-'));
  const keyPath = join(dir, 'credentials.json');
  try {
    expect(() => credentials(keyPath, false)).toThrow();
    const keys = credentials(keyPath, true);
    expect(statSync(keyPath).mode & 0o077).toBe(0);
    const target = join(dir, 'env');
    for (const preset of ['small', 'standard', 'large'] as const) {
      writeEnvironments(
        target,
        config,
        preset,
        credentials(keyPath, true),
        'oneaster-telemetry:local',
      );
      expect(credentials(keyPath, false)).toEqual(keys);
      for (const role of ['collector', 'query', 'worker', 'maintainer'] as const) {
        const path = join(target, (role === 'query' ? 'query-api' : role) + '.env');
        const content = readFileSync(path, 'utf8');
        expect(statSync(path).mode & 0o077).toBe(0);
        expect(content).toContain(keys.passwords[role]);
        expect(content.includes(keys.cursor)).toBe(role === 'query');
        for (const secret of [
          keys.seed.operatorSecret,
          keys.seed.adminSecret,
          keys.seed.writeSecret,
        ])
          expect(content.includes(secret)).toBe(false);
        for (const [name, password] of Object.entries(keys.passwords))
          if (name !== role && name !== 'cleanup') expect(content.includes(password)).toBe(false);
      }
    }
    writeFileSync(keyPath, '{}');
    expect(() => credentials(keyPath, true)).toThrow(/Invalid/);
    expect(readFileSync(keyPath, 'utf8')).toBe('{}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('console access and local instance probes are confined to an enabled query service', () => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-admin-env-'));
  try {
    const keys = credentials(join(dir, 'keys'), true);
    const enabled = parseSettings(
      source.replace('server:', 'server:\n  console_origin: https://ops.example.com'),
    );
    writeEnvironments(dir, enabled, 'small', keys);
    const value = (name: string) => readFileSync(join(dir, name + '.env'), 'utf8');
    expect(value('query-api')).toContain('TELEMETRY_CONSOLE_ORIGIN=https://ops.example.com');
    expect(value('query-api')).toContain('http://127.0.0.1:4322');
    expect(value('collector') + value('worker')).not.toContain('TELEMETRY_CONSOLE');
    writeEnvironments(dir, config, 'small', keys);
    expect(value('query-api')).not.toContain('TELEMETRY_CONSOLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the configured GeoIP file reaches only the collector and is mounted read-only in Docker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlm-geo-'));
  try {
    const keys = credentials(join(dir, 'credentials.json'), true);
    const path = '/etc/telemetry/City.mmdb';
    const settings = parseSettings(source.replace('server:', 'server:\n  geoip_db_path: ' + path));
    const env = (name: string) => readFileSync(join(dir, name + '.env'), 'utf8');
    writeEnvironments(dir, settings, 'small', keys);
    expect(env('collector')).toContain('TELEMETRY_GEOIP_DB_PATH=' + path + '\n');
    writeEnvironments(dir, settings, 'small', keys, 'test-image');
    const overlay = JSON.parse(readFileSync(join(dir, 'geoip.compose.json'), 'utf8'));
    expect(Object.keys(overlay.services)).toEqual(['collector']);
    const [volume] = overlay.services.collector.volumes;
    expect(volume).toMatchObject({
      source: path,
      read_only: true,
      bind: { create_host_path: false },
    });
    expect(env('collector')).toContain('TELEMETRY_GEOIP_DB_PATH=' + volume.target + '\n');
    for (const name of ['query-api', 'worker']) expect(env(name)).not.toContain('GEOIP');
    expect(() =>
      parseSettings(source.replace('server:', 'server:\n  geoip_db_path: /etc/../bad.mmdb')),
    ).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
