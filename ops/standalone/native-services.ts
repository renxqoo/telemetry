import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { save } from './runtime.js';
import { resources, type Preset, type Settings } from './settings.js';

type NativeApp = { dir: string; config: Settings; preset: Preset };
const roles = ['collector', 'query-api', 'worker'] as const;
const units = roles.map((role) => {
  const name = 'oneaster-telemetry-' + role + '.service';
  return {
    role,
    name,
    path: '/etc/systemd/system/' + name,
    header: '[Unit]\nDescription=OneAster Telemetry ' + role + '\n',
  };
});
const names = units.map(({ name }) => name);

function ctl(...args: string[]) {
  execFileSync('systemctl', args, { stdio: 'inherit', timeout: 120000 });
}

function inspect(unit: (typeof units)[number]) {
  const { name, path, header } = unit;
  const property = (key: string) =>
    execFileSync('systemctl', ['show', '--value', '-p', key, name], {
      encoding: 'utf8',
      timeout: 15000,
    }).trim();
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const fragment = property('FragmentPath');
  if ((fragment && (!stat || fragment !== path)) || property('DropInPaths'))
    throw new Error('Unexpected unit or overrides: ' + name);
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid!() || stat.mode & 0o022)
    throw new Error('Unsafe unit: ' + name);
  const text = readFileSync(path, 'utf8');
  if (!text.startsWith(header)) throw new Error('Unmanaged unit: ' + name);
  return { text, loaded: fragment === path };
}

export function checkNativeHost() {
  for (const tool of ['systemd-run', 'journalctl'])
    execFileSync(tool, ['--version'], { timeout: 5000 });
  units.forEach(inspect);
}

function executable(dir: string) {
  if (!/^\/[a-zA-Z0-9_.+/-]+$/.test(dir) || resolve(dir) !== dir)
    throw new Error('Invalid native release directory');
  return dir + '/bin/bun';
}

function service(app: NativeApp, unit: (typeof units)[number]) {
  const { dir, config, preset } = app;
  const { role, header } = unit;
  const key = role === 'query-api' ? 'query' : role;
  const port = config.server[`${key}_port`];
  const { memory, cpu } = resources(preset);
  return `${header}After=network.target oneaster-telemetry-pg.service
Wants=oneaster-telemetry-pg.service

[Service]
Type=exec
DynamicUser=yes
NoNewPrivileges=yes
UMask=0077
WorkingDirectory=${dir}
EnvironmentFile=${dir}/env/${role}.env
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=${port}
Environment=TELEMETRY_CONFIG_SOURCE=database
Environment=TELEMETRY_PROFILE=development
Environment=TELEMETRY_ALLOW_PRIVATE_WEBHOOKS=false
ExecStart=${executable(dir)} --no-env-file --no-install ${dir}/dist/apps/${role}/src/main.js
Restart=always
RestartSec=5
TimeoutStopSec=25
TasksMax=128
MemoryMax=${memory[key]}M
CPUQuota=${cpu * 100}%

[Install]
WantedBy=multi-user.target
`;
}

function waitForReady({ dir, config: { server } }: NativeApp) {
  const ports = [server.collector_port, server.query_port, server.worker_port].map(String);
  const script = `
const ports = process.argv.slice(1);
const deadline = Date.now() + 90000;
while (Date.now() < deadline) {
  const ready = await Promise.all(ports.map(async port => {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/ready", {
        redirect: "error", signal: AbortSignal.timeout(3000)
      });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }));
  if (ready.length === 3 && ready.every(Boolean)) process.exit(0);
  await Bun.sleep(500);
}
process.exit(1);
`;
  try {
    execFileSync(executable(dir), ['--no-env-file', '--no-install', '--eval', script, ...ports], {
      cwd: '/',
      timeout: 95000,
    });
  } catch {
    throw new Error('Native services did not become ready. Inspect telemetry logs.');
  }
  for (const name of names) ctl('is-active', '--quiet', name);
}

export function startNative(app: NativeApp, force: boolean) {
  const changes = units
    .map((unit) => {
      const before = inspect(unit);
      const text = service(app, unit);
      return { unit, text, changed: before?.text !== text };
    })
    .filter(({ changed }) => changed);
  for (const { unit, text } of changes) save(unit.path, text, 0o644);
  ctl('daemon-reload');
  for (const unit of units)
    if (!inspect(unit)?.loaded) throw new Error('Unit not loaded: ' + unit.name);
  ctl(force || changes.length ? 'restart' : 'start', ...names);
  waitForReady(app);
  ctl('enable', ...names);
}

export function stopNative(_app: NativeApp) {
  const installed = units.filter(inspect).map(({ name }) => name);
  if (installed.length) ctl('disable', '--now', ...installed);
}

export function nativeStatus() {
  ctl('--no-pager', 'list-units', '--all', ...names);
}

export function nativeLogs() {
  execFileSync(
    'journalctl',
    ['--no-pager', '-n', '100', ...names.flatMap((name) => ['-u', name])],
    {
      stdio: 'inherit',
      timeout: 15000,
    },
  );
}

export function maintainNative({ dir, preset }: NativeApp) {
  return execFileSync(
    'systemd-run',
    [
      '--wait',
      '--collect',
      '--quiet',
      '--pipe',
      '--property=DynamicUser=yes',
      '--property=NoNewPrivileges=yes',
      '--property=RuntimeMaxSec=120',
      '--property=TasksMax=128',
      '--property=MemoryMax=256M',
      '--property=CPUQuota=' + resources(preset).cpu * 100 + '%',
      '--property=EnvironmentFile=' + dir + '/env/maintainer.env',
      '--setenv=NODE_ENV=production',
      '--',
      executable(dir),
      '--no-env-file',
      '--no-install',
      dir + '/dist/scripts/maintain.js',
    ],
    { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'inherit'] },
  );
}
