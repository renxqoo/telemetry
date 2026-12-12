import { readFileSync } from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import { parseSettings } from '../standalone/settings.js';
import {
  checkNativeHost,
  maintainNative,
  nativeLogs,
  nativeStatus,
  startNative,
  stopNative,
} from '../standalone/native-services.js';

const host = vi.hoisted(() => ({
  files: new Map<string, string>(),
  exec: vi.fn(),
  overrides: new Map<string, string>(),
  unavailable: false,
  hiddenOverride: false,
}));
vi.mock('node:child_process', () => ({ execFileSync: host.exec }));
vi.mock('../standalone/runtime.js', () => ({
  save: (path: string, text: string) => host.files.set(path, text),
}));
vi.mock('node:fs', async (get) => {
  const fs = await get<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: (path: string) =>
      host.files.has(path)
        ? { isFile: () => true, uid: process.getuid!(), mode: 0o644 }
        : undefined,
    readFileSync: (path: string, encoding: BufferEncoding) =>
      host.files.get(path) ?? fs.readFileSync(path, encoding),
  };
});

const app = {
  dir: '/opt/oneaster-telemetry/releases/standalone-abcd',
  config: parseSettings(
    readFileSync('ops/production/telemetry.yaml', 'utf8')
      .replace('4320', '5000')
      .replace('4321', '5001')
      .replace('4322', '5002'),
  ),
  preset: 'large' as const,
};
const unitDir = '/etc/systemd/system/';
const roles = ['collector', 'query-api', 'worker'];
const names = roles.map((role) => 'oneaster-telemetry-' + role + '.service');
function commands(command: string) {
  return host.exec.mock.calls
    .filter(([file]) => file === command)
    .map(([, args]) => args as string[]);
}
beforeEach(() => {
  host.files.clear();
  host.overrides.clear();
  host.unavailable = false;
  host.hiddenOverride = false;
  host.exec.mockReset().mockImplementation((file: string, args: string[]) => {
    if (file.endsWith('/bin/bun') && host.unavailable) throw new Error('not ready');
    if (file === 'systemd-run' && args.includes('--wait')) return '{"acquired":true}\n';
    if (file === 'systemctl' && args.includes('daemon-reload') && host.hiddenOverride)
      host.overrides.set(names[1], '/etc/systemd/system/override.conf');
    if (file === 'systemctl' && args.includes('show')) {
      const name = args.at(-1)!;
      if (args.includes('DropInPaths')) return host.overrides.get(name) ?? '';
      if (args.includes('FragmentPath') && host.files.has(unitDir + name)) return unitDir + name;
    }
    return '';
  });
});

test('systemd launches each bundled application privately with its own environment, ports and budget', () => {
  checkNativeHost();
  startNative(app, false);
  expect(host.files.size).toBe(3);
  for (const [index, role] of roles.entries()) {
    const text = host.files.get(unitDir + names[index])!;
    expect(text).toContain('DynamicUser=yes');
    expect(text).toContain('Environment=HOST=127.0.0.1');
    expect(text).toContain('Environment=PORT=' + (5000 + index));
    expect(text).toContain('Environment=TELEMETRY_CONFIG_SOURCE=database');
    expect(text).toContain('EnvironmentFile=' + app.dir + '/env/' + role + '.env');
    expect(text).toContain(
      'ExecStart=' +
        app.dir +
        '/bin/bun --no-env-file --no-install ' +
        app.dir +
        '/dist/apps/' +
        role +
        '/src/main.js',
    );
    expect(text).toContain('MemoryMax=' + (role === 'worker' ? 1024 : 1536) + 'M');
    expect(text).toContain('CPUQuota=200%');
    expect(text).not.toMatch(/docker|DATABASE_URL|TOKEN|SECRET/i);
  }
  expect(commands('systemctl')).toContainEqual(['enable', ...names]);
  expect(commands('docker')).toEqual([]);
});

test('ordinary starts preserve running daemons and upgrades put all services on the candidate', () => {
  startNative(app, false);
  host.exec.mockClear();
  startNative(app, false);
  expect(commands('systemctl')).toContainEqual(['start', ...names]);
  expect(commands('systemctl')).not.toContainEqual(['restart', ...names]);
  startNative(app, true);
  expect(commands('systemctl')).toContainEqual(['restart', ...names]);
  stopNative(app);
  expect(commands('systemctl')).toContainEqual(['disable', '--now', ...names]);
  const next = { ...app, dir: app.dir + '2' };
  startNative(next, false);
  for (const text of host.files.values()) {
    expect(text).toContain(next.dir + '/bin/bun');
    expect(text).not.toContain(app.dir + '/');
  }
});

test('an unrelated unit or drop-in blocks all writes and stops before affecting the host', () => {
  const path = unitDir + names[2];
  host.files.set(path, '[Unit]\nDescription=External service\n');
  expect(() => checkNativeHost()).toThrow(/Unmanaged/);
  expect(() => startNative(app, true)).toThrow(/Unmanaged/);
  expect(() => stopNative(app)).toThrow(/Unmanaged/);
  expect(host.files.size).toBe(1);
  host.files.clear();
  host.overrides.set(names[2], '/etc/systemd/system/unexpected.conf');
  expect(() => checkNativeHost()).toThrow(/overrides/);
  expect(() => startNative(app, false)).toThrow(/overrides/);
  expect(host.files.size).toBe(0);
  expect(commands('systemctl').every((args) => args.includes('show'))).toBe(true);
});

test('an override discovered on reload blocks activation before service credentials are loaded', () => {
  host.hiddenOverride = true;
  expect(() => startNative(app, false)).toThrow(/overrides/);
  expect(
    commands('systemctl').some((args) => args.includes('start') || args.includes('restart')),
  ).toBe(false);
});

test('stopping before install never invokes systemctl on unowned applications', () => {
  stopNative(app);
  expect(commands('systemctl').every((args) => args.includes('show'))).toBe(true);
});

test('readiness failure never enables a candidate at boot and it can be stopped', () => {
  host.unavailable = true;
  expect(() => startNative(app, false)).toThrow(/ready/);
  expect(commands('systemctl')).not.toContainEqual(['enable', ...names]);
  stopNative(app);
  expect(commands('systemctl')).toContainEqual(['disable', '--now', ...names]);
});

test('maintenance is a short-lived unprivileged service without credentials on its command line', () => {
  expect(JSON.parse(maintainNative(app))).toEqual({ acquired: true });
  const [args] = commands('systemd-run');
  expect(args).toContain('--property=DynamicUser=yes');
  expect(args).toContain('--property=EnvironmentFile=' + app.dir + '/env/maintainer.env');
  expect(args).toContain(app.dir + '/dist/scripts/maintain.js');
  expect(args.join(' ')).not.toContain('DATABASE_URL');
});

test('status and journal output are restricted to the application units', () => {
  nativeStatus();
  nativeLogs();
  expect(commands('systemctl')[0]).toEqual(expect.arrayContaining(['list-units', ...names]));
  expect(commands('journalctl')[0]).toEqual(expect.arrayContaining(names));
});
