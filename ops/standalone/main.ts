import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { backupDatabase, restoreDatabase } from './backup.js';
import { assertPostgres } from './postgres.js';
import { capacity, choosePreset, parseSettings, type Settings } from './settings.js';
import { compose, current, deploy, installed, maintain, pending, start } from './release.js';
import { home, jobs, manageTimers, unitFiles } from './timers.js';

const usage =
  'telemetry install|start|stop|restart|status|logs|doctor|upgrade|backup|restore <archive-directory>|rollback|maintain';
function checkHost(config: Settings) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 0)
    throw new Error('Linux amd64 root required');
  const pg = config.database;
  for (const program of [
    'postgres',
    'initdb',
    'psql',
    'pg_ctl',
    'pg_controldata',
    'pg_isready',
    'pg_dump',
    'pg_dumpall',
    'pg_restore',
  ]) {
    execFileSync(join(pg.bin, program), ['--version'], { timeout: 5000 });
  }
  execFileSync('docker', ['info', '--format', '{{.OSType}}/{{.Architecture}}'], { timeout: 15000 });
  execFileSync('docker', ['compose', 'version'], { timeout: 15000 });
  execFileSync('systemctl', ['show', '--property=Version'], { timeout: 15000 });
  execFileSync('systemctl', ['is-enabled', '--quiet', 'docker.service'], { timeout: 15000 });
  const stat = statfsSync('/var');
  console.log({ ...capacity(), freeVarMiB: Math.floor((stat.bavail * stat.bsize) / 1048576) });
}
async function main() {
  const [action, archive] = process.argv.slice(2);
  if (action === '--help' || !action) {
    console.log(usage);
    return;
  }
  if (process.argv.length !== (action === 'restore' ? 4 : 3)) throw new Error(usage);
  const active = existsSync(current)
    ? installed()
    : existsSync(pending)
      ? installed(readFileSync(pending, 'utf8'))
      : undefined;
  if (
    action === 'install' ||
    action === 'upgrade' ||
    action === 'rollback' ||
    action === 'doctor'
  ) {
    const yaml = join(home, 'telemetry.yaml');
    const config =
      action === 'rollback' && active
        ? active.config
        : parseSettings(readFileSync(existsSync(yaml) ? yaml : 'telemetry.yaml', 'utf8'));
    checkHost(config);
    if (action !== 'doctor') {
      deploy(process.cwd(), action);
      return;
    }
    if (!active) {
      console.log('Pre-install checks passed', choosePreset(config.resources.preset, capacity()));
      return;
    }
    if (JSON.stringify(config) !== JSON.stringify(active.config))
      console.warn('Unapplied telemetry.yaml changes');
  }
  if (!active) throw new Error('Standalone deployment not installed');
  const { config } = active;
  if (existsSync(pending) && !['logs', 'status', 'restore', 'stop'].includes(action))
    throw new Error('Deployment interrupted. Retry with the same package.');
  switch (action) {
    case 'logs':
      compose(active, ['logs', '--tail', '100'], true);
      break;
    case 'status':
      console.log(active.dir, active.preset, existsSync(pending) ? 'deployment pending' : '');
      compose(active, ['ps', '--all'], true);
      execFileSync('systemctl', ['list-timers', '--all', 'oneaster-telemetry-*.timer'], {
        stdio: 'inherit',
      });
      break;
    case 'doctor':
      assertPostgres(config.database);
      for (const port of [
        config.server.collector_port,
        config.server.query_port,
        config.server.worker_port,
      ]) {
        const response = await fetch('http://127.0.0.1:' + port + '/ready', {
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('Service not ready on ' + port);
      }
      for (const job of jobs) {
        const unit = unitFiles(config, job);
        if (unit.enabled) {
          execFileSync('systemctl', ['is-active', '--quiet', unit.name + '.timer']);
          const state = execFileSync(
            'systemctl',
            ['show', '--value', '--property=Result', unit.name + '.service'],
            { encoding: 'utf8' },
          ).trim();
          if (state && state !== 'success') throw new Error(unit.name + ' failed: ' + state);
        }
      }
      console.log('Database, services and scheduled jobs ready');
      break;
    case 'stop':
      manageTimers(config, false);
      compose(active, ['stop'], true);
      break;
    case 'start':
    case 'restart':
      start(active, action === 'restart');
      manageTimers(config, true);
      break;
    case 'backup':
      assertPostgres(config.database);
      console.log(backupDatabase(config.database, config.backup));
      break;
    case 'restore':
      restoreDatabase(config.database, archive);
      break;
    case 'maintain':
      assertPostgres(config.database);
      maintain(active);
      break;
    default:
      throw new Error(usage);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown failure';
  console.error(message.split('\n')[0]);
  process.exitCode = 1;
}
