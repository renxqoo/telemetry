import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';

type Postgres = { bin: string; name: string; port: number };
const local = {
  user: 'telemetrypg',
  socket: '/run/oneaster-telemetry-pg',
  home: '/var/lib/oneaster-telemetry-pg',
};
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const manifest = z.strictObject({
  format: z.literal('oneaster-telemetry-1'),
  database: z.string(),
  system: z.string().regex(/^\d+$/),
  created: z.number().int().positive(),
  name: z.string(),
  control: digest,
  data: digest,
  roles: digest,
});
const files = ['database.dump', 'roles.sql', 'manifest.json'];
function descriptor<T>(path: string, flags: string, use: (fd: number) => T) {
  const fd = openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}
function checksum(path: string) {
  return descriptor(path, 'r', (fd) => {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = readSync(fd, chunk, 0, chunk.length, null)) > 0)
      hash.update(chunk.subarray(0, count));
    return hash.digest('hex');
  });
}

function command(pg: Postgres, host: typeof local) {
  const asRoot = process.getuid!() === 0;
  const run = (
    tool: string,
    args: string[],
    io: { input?: string; from?: number; to?: number | 'ignore' } = {},
  ) => {
    const executable = join(pg.bin, tool);
    return execFileSync(
      asRoot ? 'runuser' : executable,
      asRoot ? ['-u', host.user, '--', executable, ...args] : args,
      {
        cwd: '/',
        env: {
          PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
          LANG: 'C',
          PGCONNECT_TIMEOUT: '10',
          NODE_ENV: 'production',
        },
        stdio: [io.from ?? 'pipe', io.to ?? 'pipe', 'pipe'],
        encoding: 'utf8',
        input: io.input,
      },
    );
  };
  const connection = ['-h', host.socket, '-p', String(pg.port), '-U', host.user, '-w'];
  const sql = (query: string, database = pg.name) =>
    run('psql', [...connection, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', database, '-f', '-'], {
      input: query,
    }).trim();
  const control = () => {
    const value = sql(
      "SELECT encode(sha256(convert_to(revision::text || ':' || config_json::text, 'UTF8')), 'hex') FROM telemetry.control_settings WHERE singleton AND jsonb_array_length(config_json->'projects') > 0;",
    );
    return digest.parse(value);
  };
  return { run, connection, sql, control };
}

function verifyDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0)
    throw new Error('Backup directory must be owned by the operator and not writable by others');
}

function verifyArchive(path: string, database: string) {
  verifyDirectory(path);
  const entries = readdirSync(path, { withFileTypes: true });
  if (
    entries.length !== files.length ||
    entries.some((e) => {
      if (!e.isFile() || !files.includes(e.name)) return true;
      const stat = lstatSync(join(path, e.name));
      return stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0;
    })
  )
    throw new Error('Invalid backup contents');
  const meta = manifest.parse(JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')));
  if (
    meta.database !== database ||
    meta.data !== checksum(join(path, 'database.dump')) ||
    meta.roles !== checksum(join(path, 'roles.sql'))
  )
    throw new Error('Backup database or checksum mismatch');
  return meta;
}
function prune(directory: string, days: number, current: z.infer<typeof manifest>) {
  const cutoff = current.created - days * 86400000;
  const prefix = 'telemetry-' + current.database + '-' + current.system + '-';
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(prefix.length));
    if (!match || Number(match[1]) >= cutoff) continue;
    const path = join(directory, entry.name);
    try {
      const meta = verifyArchive(path, current.database);
      if (
        meta.created !== Number(match[1]) ||
        meta.name !== entry.name ||
        meta.system !== current.system
      )
        continue;
    } catch {
      continue;
    }
    for (const file of files) unlinkSync(join(path, file));
    rmdirSync(path);
  }
}
export function backupDatabase(
  pg: Postgres,
  backup: { directory: string; retention_days: number },
  host = local,
): string {
  const { run, connection, sql, control } = command(pg, host);
  const { directory } = backup;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  verifyDirectory(directory);
  const system = z
    .string()
    .regex(/^\d+$/)
    .parse(sql('SELECT system_identifier FROM pg_control_system();'));
  const before = control();
  const stage = mkdtempSync(join(directory, '.partial-'));
  const created = Date.now();
  const name = ['telemetry', pg.name, system, created, basename(stage).slice(-6)].join('-');
  const path = join(directory, name);
  try {
    const data = join(stage, 'database.dump');
    const roles = join(stage, 'roles.sql');
    descriptor(data, 'wx', (to) => {
      run('pg_dump', [...connection, '--format=custom', '--lock-wait-timeout=30s', pg.name], {
        to,
      });
      fsyncSync(to);
    });
    descriptor(data, 'r', (from) => run('pg_restore', ['--list'], { from, to: 'ignore' }));
    descriptor(roles, 'wx', (to) => {
      run('pg_dumpall', [...connection, '--roles-only', '--no-role-passwords'], { to });
      fsyncSync(to);
    });
    if (before !== control())
      throw new Error('Control snapshot changed during backup. Retry the backup.');
    const meta = manifest.parse({
      format: 'oneaster-telemetry-1',
      database: pg.name,
      system,
      created,
      name,
      control: before,
      data: checksum(data),
      roles: checksum(roles),
    });
    descriptor(join(stage, 'manifest.json'), 'wx', (fd) => {
      writeFileSync(fd, JSON.stringify(meta) + '\n');
      fsyncSync(fd);
    });
    descriptor(stage, 'r', fsyncSync);
    renameSync(stage, path);
    descriptor(directory, 'r', fsyncSync);
    prune(directory, backup.retention_days, meta);
    return path;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

export function restoreDatabase(pg: Postgres, archive: string, host = local): void {
  const meta = verifyArchive(archive, pg.name);
  const roles = readFileSync(join(archive, 'roles.sql'), 'utf8').split('\n');
  const admin = new Set([
    'CREATE ROLE ' + host.user + ';',
    'CREATE ROLE "' + host.user.replaceAll('"', '""') + '";',
  ]);
  if (roles.filter((line) => admin.has(line)).length !== 1)
    throw new Error('Missing PostgreSQL administrator in backup');
  const directory = mkdtempSync(join(host.home, 'restore-'));
  const data = join(directory, 'data');
  const { run, connection, sql, control } = command(pg, { ...host, socket: directory });
  let verified = false;
  try {
    if (process.getuid!() === 0) execFileSync('chown', [host.user, directory]);
    run('initdb', [
      '-D',
      data,
      '-U',
      host.user,
      '--auth-local=peer',
      '--auth-host=reject',
      '--encoding=UTF8',
    ]);
    const options = `-c listen_addresses='' -k ${directory} -p ${pg.port}`;
    run('pg_ctl', [
      '-D',
      data,
      '-l',
      join(directory, 'postgres.log'),
      '-o',
      options,
      '-w',
      'start',
    ]);
    sql(roles.filter((line) => !admin.has(line)).join('\n'), 'postgres');
    descriptor(join(archive, 'database.dump'), 'r', (from) =>
      run('pg_restore', [...connection, '--create', '--exit-on-error', '-d', 'postgres'], { from }),
    );
    if (control() !== meta.control)
      throw new Error('Restored control snapshot does not match backup');
    verified = true;
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) {
      try {
        run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
      } catch {
        run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
      }
    }
    if (!verified) rmSync(directory, { recursive: true, force: true });
  }
  console.log('Verified isolated restore (stopped): ' + data);
}
