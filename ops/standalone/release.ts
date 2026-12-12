import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import {
  credentials,
  initialPoolWaitMs,
  save,
  writeEnvironments,
  type Secrets,
} from './runtime.js';
import {
  capacity,
  choosePreset,
  parseSettings,
  resources,
  type Settings,
  type Preset,
} from './settings.js';
import { home, manageTimers } from './timers.js';
import { assertPostgres, grantLogins, preparePostgres } from './postgres.js';
import { backupDatabase } from './backup.js';

const manifest = z.strictObject({
  image: z.string().regex(/^oneaster-telemetry:standalone-[a-f0-9-]+$/),
  id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  schema: z.string().regex(/^[a-f0-9]{64}$/),
});
export const current = join(home, 'current');
export const pending = join(home, 'pending');
const privateFile = join(home, 'credentials.json');
const yaml = join(home, 'telemetry.yaml');
const text = (path: string) => readFileSync(path, 'utf8');
const storedManifest = (path: string) =>
  manifest.parse(JSON.parse(text(join(path, 'manifest.json'))));
export type Deployment = {
  dir: string;
  config: Settings;
  preset: Preset;
  release: z.infer<typeof manifest>;
  previous?: string;
};
export function installed(path = current): Deployment {
  const { dir, preset, previous } = JSON.parse(text(join(path, 'deployment.json')));
  return {
    dir,
    preset,
    previous,
    release: storedManifest(dir),
    config: parseSettings(text(join(dir, 'applied.yaml'))),
  };
}
export function compose(app: Deployment, args: string[], print = false) {
  return execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      join(app.dir, 'env/release.env'),
      '-f',
      join(app.dir, 'compose.yml'),
      ...args,
    ],
    {
      cwd: app.dir,
      encoding: 'utf8',
      stdio: ['ignore', print ? 'inherit' : 'pipe', 'inherit'],
      timeout: 180000,
    },
  );
}
function verifyImage(app: Deployment) {
  const id = execFileSync(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', app.release.image],
    { encoding: 'utf8' },
  ).trim();
  if (id !== app.release.id + ' linux/amd64')
    throw new Error('Image identity or architecture mismatch');
}
export function probe(app: Deployment) {
  const { seed } = credentials(privateFile, false);
  const server = app.config.server;
  const file = join(app.dir, 'env/probe.json');
  save(
    file,
    JSON.stringify({
      collector_endpoints: ['http://127.0.0.1:' + server.collector_port],
      query_endpoints: ['http://127.0.0.1:' + server.query_port],
      project_id: seed.projectId,
      environment: 'production',
      service: 'api',
      release: 'standalone',
      build_id: app.release.id.slice(7, 19),
      event_name: 'deploy.probe',
    }),
  );
  const result = execFileSync(
    join(app.dir, 'bun'),
    ['--no-install', '--no-env-file', join(app.dir, 'probe.js'), file],
    {
      env: {
        NODE_ENV: 'production',
        TELEMETRY_PROBE_WRITE_TOKEN: 'writer.' + seed.writeSecret,
        TELEMETRY_PROBE_READ_TOKEN: 'operator.' + seed.operatorSecret,
      },
      timeout: 30000,
      encoding: 'utf8',
    },
  );
  if (!result.startsWith('telemetry_probe_success 1\n')) throw new Error('Read/write probe failed');
  console.log(result.trim());
}
export function start(app: Deployment, force = false) {
  assertPostgres(app.config.database);
  verifyImage(app);
  compose(
    app,
    [
      'up',
      '-d',
      '--no-build',
      '--pull',
      'never',
      '--wait',
      '--wait-timeout',
      '90',
      ...(force ? ['--force-recreate'] : []),
    ],
    true,
  );
}
export function maintain(app: Deployment) {
  const result = compose(app, ['run', '--rm', '--no-deps', '-T', 'maintainer']);
  if (JSON.parse(result).acquired !== true) throw new Error('Maintenance did not acquire its lock');
  console.log(result.trim());
}
export function checkChange(previous: Settings, config: Settings) {
  if (JSON.stringify(previous.database) !== JSON.stringify(config.database))
    throw new Error('Database instance changes require an explicit migration');
  if (
    !previous.server.public_endpoint &&
    previous.server.collector_port !== config.server.collector_port
  )
    throw new Error('Changing the default collector endpoint requires a control plane migration');
  for (const key of ['public_endpoint', 'query_endpoint', 'browser_origin'] as const)
    if (previous.server[key] !== config.server[key])
      throw new Error('Bootstrap origins are managed in the control plane after installation');
}
function migrate(app: Deployment, keys: Secrets, initial: boolean) {
  const { database: pg, server: s } = app.config;
  const url = `postgresql://telemetrypg@localhost:${pg.port}/${pg.name}?host=%2Frun%2Foneaster-telemetry-pg`;
  const file = join(app.dir, initial ? 'bootstrap.js' : 'migrate.js');
  const result = execFileSync(
    'runuser',
    [
      '-u',
      'telemetrypg',
      '--',
      join(app.dir, 'bun'),
      '--no-install',
      '--no-env-file',
      file,
      ...(initial ? ['--seed-stdin'] : []),
    ],
    {
      env: {
        NODE_ENV: 'production',
        PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
        TELEMETRY_MIGRATION_DATABASE_URL: url,
        TELEMETRY_INITIAL_POOL_WAIT_MS: String(initialPoolWaitMs),
        TELEMETRY_PUBLIC_ENDPOINT: s.public_endpoint ?? 'http://127.0.0.1:' + s.collector_port,
        TELEMETRY_QUERY_ENDPOINT: s.query_endpoint ?? 'http://127.0.0.1:' + s.query_port,
        TELEMETRY_BROWSER_ORIGIN: s.browser_origin,
      },
      input: initial ? JSON.stringify(keys.seed) : '',
      cwd: '/',
      encoding: 'utf8',
      timeout: 180000,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  if (initial && !['initialized', 'already_initialized'].includes(JSON.parse(result).status))
    throw new Error('Bootstrap failed');
}
function applicationDir(path: string) {
  if (!existsSync(path)) {
    mkdirSync(path);
    chmodSync(path, 0o755);
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.mode & 0o022)
    throw new Error('Unsafe application directory ' + path);
}
function stage(
  bundle: string,
  old: Deployment | undefined,
  config: Settings,
  source: string,
  release: Deployment['release'],
) {
  const preset = choosePreset(config.resources.preset, capacity());
  const releases = join(home, 'releases');
  applicationDir(releases);
  const dir = mkdtempSync(join(releases, 'standalone-'));
  try {
    chmodSync(dir, 0o755);
    for (const file of [
      'telemetry',
      'bun',
      'bootstrap.js',
      'migrate.js',
      'probe.js',
      'standalone.js',
      'compose.yml',
      'manifest.json',
    ]) {
      copyFileSync(join(bundle, file), join(dir, file));
      chmodSync(join(dir, file), ['bun', 'telemetry'].includes(file) ? 0o755 : 0o644);
    }
    const app: Deployment = { dir, config, preset, release, previous: old?.dir };
    save(join(dir, 'deployment.json'), JSON.stringify({ dir, preset, previous: old?.dir }));
    save(join(dir, 'applied.yaml'), source);
    if (old?.dir !== bundle)
      execFileSync('docker', ['load', '-i', join(bundle, 'image.tar.gz')], { stdio: 'inherit' });
    verifyImage(app);
    const keys = credentials(privateFile, !old);
    writeEnvironments(join(dir, 'env'), config, preset, keys, release.image);
    compose(app, ['--profile', 'jobs', 'config', '--quiet']);
    preparePostgres(config.database);
    if (old)
      console.log('Pre-upgrade backup', backupDatabase(old.config.database, old.config.backup));
    save(pending, dir);
    return app;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
function publish(app: Deployment) {
  const path = join(home, '.next');
  if (existsSync(path)) unlinkSync(path);
  symlinkSync(app.dir, path);
  renameSync(path, current);
}
export function deploy(bundle: string, action: 'install' | 'upgrade' | 'rollback') {
  const old = existsSync(current) ? installed() : undefined;
  if (!old && action !== 'install') throw new Error('Run install first');
  if (action === 'rollback') {
    if (!old?.previous || existsSync(pending))
      throw new Error('No completed deployment to roll back');
    const previous = installed(old.previous);
    if (previous.release.schema !== old.release.schema)
      throw new Error('Database migration fingerprint changed. Rollback blocked');
    verifyImage(previous);
    switchTo(previous, old, true);
    return;
  }
  if (old?.dir !== bundle)
    execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: bundle, stdio: 'inherit' });
  const release = storedManifest(bundle);
  applicationDir(home);
  const source = text(existsSync(yaml) ? yaml : join(bundle, 'telemetry.yaml'));
  const config = parseSettings(source);
  if (old) checkChange(old.config, config);
  if (!old && !existsSync(privateFile)) {
    if (
      existsSync('/var/lib/oneaster-telemetry-pg') ||
      existsSync(join(home, 'config')) ||
      existsSync(pending)
    )
      throw new Error('Existing installation detected. Cannot replace missing credentials.');
    if (
      execFileSync(
        'docker',
        ['ps', '-aq', '--filter', 'label=com.docker.compose.project=oneaster-telemetry'],
        { encoding: 'utf8' },
      ).trim()
    )
      throw new Error('Compose project already exists');
  }
  if (existsSync(pending)) {
    const state = installed(text(pending));
    if (state.release.id !== release.id || JSON.stringify(state.config) !== JSON.stringify(config))
      throw new Error(
        'Retry the incomplete deployment with the original package and configuration',
      );
    preparePostgres(config.database);
    if (old?.dir === state.dir) {
      start(old);
      probe(old);
      manageTimers(config, true);
      unlinkSync(pending);
      return;
    }
    switchTo(state, old, false);
    return;
  }
  if (old && action === 'install') {
    if (old.release.id !== release.id || JSON.stringify(config) !== JSON.stringify(old.config))
      throw new Error('Use upgrade to apply changes');
    preparePostgres(config.database);
    start(old);
    probe(old);
    manageTimers(config, true);
    return;
  }
  if (!existsSync(yaml)) save(yaml, source);
  const candidate = stage(bundle, old, config, source, release);
  switchTo(candidate, old, false);
}
function activate(app: Deployment, keys: Secrets) {
  grantLogins(app.config.database, keys.passwords, resources(app.preset).pools);
  start(app);
  probe(app);
  publish(app);
  manageTimers(app.config, true);
}
function switchTo(candidate: Deployment, old: Deployment | undefined, rollback: boolean) {
  const keys = credentials(privateFile, false);
  assertPostgres(candidate.config.database);
  let migrationStarted = false;
  try {
    if (old) compose(old, ['stop'], true);
    if (!rollback) {
      migrationStarted = true;
      migrate(candidate, keys, !old);
    }
    activate(candidate, keys);
  } catch (error) {
    try {
      compose(candidate, ['stop'], true);
    } catch {
      console.error('Candidate shutdown failed');
    }
    if (old && (!migrationStarted || old.release.schema === candidate.release.schema)) {
      try {
        activate(old, keys);
        if (!rollback) {
          unlinkSync(pending);
          if (
            candidate.dir.startsWith(join(home, 'releases', 'standalone-')) &&
            candidate.previous === old.dir &&
            candidate.dir !== old.dir
          )
            rmSync(candidate.dir, { recursive: true, force: true });
        }
        console.error('Previous release restored');
      } catch (recovery) {
        throw new AggregateError(
          [error, recovery],
          'Activation and recovery failed. Inspect status and logs before retrying.',
        );
      }
    }
    throw error;
  }
  if (!rollback) unlinkSync(pending);
  console.log('Active', candidate.dir, candidate.preset);
}
