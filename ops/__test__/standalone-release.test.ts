import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test, expect, vi } from 'vitest';
import { current, deploy, pending } from '../standalone/release.js';
import { credentials } from '../standalone/runtime.js';
const host = vi.hoisted(() => ({
  home: '/tmp/standalone-' + crypto.randomUUID(),
  running: '',
  timers: false,
  unavailable: new Set<string>(),
  exec: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFileSync: host.exec }));
vi.mock('../standalone/postgres.js', () => ({
  assertPostgres: vi.fn(),
  grantLogins: vi.fn(),
  preparePostgres: vi.fn(),
}));
vi.mock('../standalone/timers.js', () => ({
  home: host.home,
  manageTimers: () => {
    host.timers = true;
  },
}));
const old = join(host.home, 'A');
const next = join(host.home, 'B');
const manifest = {
  id: 'sha256:' + 'a'.repeat(64),
  schema: 'b'.repeat(64),
  image: 'oneaster-telemetry:standalone-ab',
};
const yaml = readFileSync('ops/production/telemetry.yaml', 'utf8');
beforeEach(() => {
  host.unavailable.clear();
  host.timers = false;
  host.running = old;
  mkdirSync(host.home, { mode: 0o700 });
  credentials(join(host.home, 'credentials.json'), true);
  writeFileSync(join(host.home, 'telemetry.yaml'), yaml);
  for (const dir of [old, next]) {
    mkdirSync(join(dir, 'env'), { recursive: true });
    writeFileSync(
      join(dir, 'deployment.json'),
      JSON.stringify({ dir, preset: 'small', previous: dir === next ? old : undefined }),
    );
    writeFileSync(join(dir, 'applied.yaml'), yaml);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  }
  symlinkSync(old, current);
  writeFileSync(pending, next);
  host.exec.mockImplementation((command: string, args: string[], options: { cwd?: string }) => {
    if (command === 'docker' && args[0] === 'image') return manifest.id + ' linux/amd64';
    if (command === 'docker' && args[0] === 'compose') {
      if (args.includes('stop')) {
        host.running = '';
        if (host.unavailable.has('stop:' + options.cwd)) throw new Error('stop failure');
      }
      if (args.includes('up')) host.running = options.cwd!;
    }
    if (command === 'runuser' && host.unavailable.has('migration'))
      throw new Error('migration failure');
    if (command.endsWith('/bun')) return 'telemetry_probe_success 1\n';
    return '';
  });
});
afterEach(() => rmSync(host.home, { recursive: true, force: true }));

test('a completed activation interrupted before clearing pending can finish with the same install', () => {
  writeFileSync(pending, old);
  host.running = '';
  deploy(old, 'install');
  expect(host.running).toBe(old);
  expect(host.timers).toBe(true);
  expect(existsSync(pending)).toBe(false);
});
test.each(['old', 'candidate'])(
  'partial %s stop failures still bring the compatible release back online',
  (phase) => {
    if (phase === 'old') host.unavailable.add('stop:' + old);
    else {
      host.unavailable.add('migration');
      host.unavailable.add('stop:' + next);
    }
    expect(() => deploy(next, 'upgrade')).toThrow(
      phase === 'old' ? 'stop failure' : 'migration failure',
    );
    expect(host.running).toBe(old);
    expect(readlinkSync(current)).toBe(old);
    expect(existsSync(pending)).toBe(false);
  },
);
test('an unverified schema never automatically starts the old application after migration failure', () => {
  writeFileSync(
    join(next, 'manifest.json'),
    JSON.stringify({ ...manifest, schema: 'c'.repeat(64) }),
  );
  host.unavailable.add('migration');
  expect(() => deploy(next, 'upgrade')).toThrow('migration failure');
  expect(host.running).toBe('');
  expect(existsSync(pending)).toBe(true);
  host.unavailable.clear();
  deploy(next, 'upgrade');
  expect(readlinkSync(current)).toBe(next);
  expect(() => deploy(next, 'rollback')).toThrow(/fingerprint/);
  expect(host.running).toBe(next);
});
