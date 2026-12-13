import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { current, deploy, pending, installed, start, maintain } from '../standalone/release.js';
import { nativeManifest } from '../standalone/bundle.js';
import { parseSettings } from '../standalone/settings.js';
import { unitFiles } from '../standalone/timers.js';

const host = vi.hoisted(() => ({
  home: '/tmp/native-host-' + crypto.randomUUID(),
  exec: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));
vi.mock('../standalone/bundle.js', async (get) => ({
  ...(await get<typeof import('../standalone/bundle.js')>()),
  nativeBuild: true,
}));
vi.mock('node:child_process', () => ({ execFileSync: host.exec }));
vi.mock('../standalone/postgres.js', () => ({
  assertPostgres: vi.fn(),
  grantLogins: vi.fn(),
  preparePostgres: vi.fn(),
}));
vi.mock('../standalone/backup.js', () => ({ backupDatabase: () => 'backup' }));
vi.mock('../standalone/native-services.js', () => ({
  checkNativeHost: vi.fn(),
  startNative: host.start,
  stopNative: host.stop,
  nativeLogs: vi.fn(),
  nativeStatus: vi.fn(),
  maintainNative: vi.fn(),
}));
vi.mock('../standalone/settings.js', async (get) => ({
  ...(await get<typeof import('../standalone/settings.js')>()),
  capacity: () => ({ cores: 2, availableMiB: 4096 }),
}));
vi.mock('../standalone/timers.js', async (get) => ({
  ...(await get<typeof import('../standalone/timers.js')>()),
  home: host.home,
  manageTimers: vi.fn(),
}));

const members = [
  'telemetry',
  'bin/bun',
  'dist/apps/admin/bundle.json',
  'dist/apps/collector/src/main.js',
  'dist/apps/query-api/src/main.js',
  'dist/apps/worker/src/main.js',
  'dist/scripts/migrate.js',
  'dist/scripts/maintain.js',
  'dist/ops/probe.js',
  'dist/ops/bootstrap.js',
  'dist/ops/console.js',
  'dist/ops/standalone/main.js',
];
const config = readFileSync('ops/production/telemetry.yaml', 'utf8');
let bundle: string;
function checksum() {
  const sums = members
    .map(
      (path) =>
        createHash('sha256')
          .update(readFileSync(join(bundle, path)))
          .digest('hex') +
        '  ' +
        path +
        '\n',
    )
    .join('');
  writeFileSync(join(bundle, 'SHA256SUMS'), sums);
}

beforeEach(() => {
  bundle = mkdtempSync(join(tmpdir(), 'telemetry-bundle-'));
  for (const member of members) {
    const path = join(bundle, member);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, member);
  }
  writeFileSync(join(bundle, 'telemetry.yaml'), config);
  checksum();
  host.stop.mockReset();
  host.start.mockReset();
  host.exec.mockReset().mockImplementation((file: string, args: string[]) => {
    if (file === 'runuser' && args.includes('--seed-stdin')) return '{"status":"initialized"}';
    if (file === 'runuser') return '';
    if (file.endsWith('/bin/bun') && args.some((arg) => arg.endsWith('/dist/ops/probe.js')))
      return 'telemetry_probe_success 1\n';
    throw new Error('Unexpected host program ' + file);
  });
});
afterEach(() => {
  rmSync(bundle, { recursive: true, force: true });
  rmSync(host.home, { recursive: true, force: true });
});

test('the installed runtime is executable by service identities and config edits preserve the native package identity', () => {
  const identity = nativeManifest(bundle);
  writeFileSync(join(bundle, 'telemetry.yaml'), config.replace('4322', '5444'));
  deploy(bundle, 'install');
  const release = readlinkSync(current);
  expect(nativeManifest(release)).toEqual(identity);
  expect(readFileSync(join(release, 'applied.yaml'), 'utf8')).toContain('5444');
  expect(existsSync(join(release, 'env/release.env'))).toBe(false);
  for (const path of ['bin/bun', 'telemetry', 'dist', 'dist/apps', 'dist/ops/standalone']) {
    expect(statSync(join(release, path)).mode & 0o777).toBe(0o755);
  }
  expect(statSync(join(release, 'env/collector.env')).mode & 0o077).toBe(0);
  expect(unitFiles(parseSettings(config), 'maintain').service).not.toContain('docker.service');
  const credentials = readFileSync(join(host.home, 'credentials.json'), 'utf8');
  deploy(bundle, 'install');
  expect(readlinkSync(current)).toBe(release);
  expect(readFileSync(join(host.home, 'credentials.json'), 'utf8')).toBe(credentials);
});

test('every executable and server module is covered by checksums before installation can create state', () => {
  for (const member of members) {
    const path = join(bundle, member);
    writeFileSync(path, 'damaged');
    expect(() => deploy(bundle, 'install')).toThrow(/checksum/);
    expect(existsSync(host.home)).toBe(false);
    writeFileSync(path, member);
  }
  writeFileSync(join(bundle, 'SHA256SUMS'), '');
  expect(() => deploy(bundle, 'install')).toThrow(/checksum/);
  expect(host.start).not.toHaveBeenCalled();
});

test('a symlink to matching content or a mixed Docker package cannot be used as a native release', () => {
  const bin = join(bundle, 'bin');
  renameSync(bin, bin + '-external');
  symlinkSync(bin + '-external', bin);
  expect(() => deploy(bundle, 'install')).toThrow(/Invalid directory/);
  writeFileSync(join(bundle, 'manifest.json'), '{}');
  expect(() => deploy(bundle, 'install')).toThrow(/type mismatch/);
  expect(existsSync(host.home)).toBe(false);
});

test('a failed native upgrade restores a compatible version and a changed migration blocks rollback', () => {
  deploy(bundle, 'install');
  const first = readlinkSync(current);
  writeFileSync(join(bundle, 'dist/apps/collector/src/main.js'), 'v2');
  checksum();
  host.start.mockImplementationOnce(() => {
    throw new Error('collector unavailable');
  });
  expect(() => deploy(bundle, 'upgrade')).toThrow(/collector unavailable/);
  expect(readlinkSync(current)).toBe(first);
  expect(existsSync(pending)).toBe(false);
  deploy(bundle, 'upgrade');
  expect(readlinkSync(current)).not.toBe(first);
  deploy(bundle, 'rollback');
  expect(readlinkSync(current)).toBe(first);
  writeFileSync(join(bundle, 'dist/scripts/migrate.js'), 'new schema');
  checksum();
  deploy(bundle, 'upgrade');
  const active = readlinkSync(current);
  expect(() => deploy(bundle, 'rollback')).toThrow(/fingerprint/);
  expect(readlinkSync(current)).toBe(active);
});

test('a damaged active module must not block status or recovery from another trusted release', () => {
  deploy(bundle, 'install');
  const previous = readlinkSync(current);
  writeFileSync(join(bundle, 'dist/apps/worker/src/main.js'), 'upgrade');
  checksum();
  deploy(bundle, 'upgrade');
  const dir = readlinkSync(current);
  writeFileSync(join(dir, 'dist/apps/worker/src/main.js'), 'damaged');
  const active = installed();
  expect(active.dir).toBe(dir);
  expect(() => start(active)).toThrow(/checksum/);
  expect(() => maintain(active)).toThrow(/checksum/);
  deploy(bundle, 'rollback');
  expect(readlinkSync(current)).toBe(previous);
});

test('a modified pending migration is rejected before retrying database changes', () => {
  host.start.mockImplementationOnce(() => {
    throw new Error('not ready');
  });
  expect(() => deploy(bundle, 'install')).toThrow('not ready');
  const dir = readFileSync(pending, 'utf8');
  writeFileSync(join(dir, 'dist/scripts/migrate.js'), 'damaged');
  host.exec.mockClear();
  expect(() => deploy(bundle, 'install')).toThrow(/checksum/);
  expect(host.exec).not.toHaveBeenCalled();
});
