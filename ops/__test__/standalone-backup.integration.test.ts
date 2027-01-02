import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
  cpSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { startPostgres } from '../../tests/support/postgres.js';
import { backupDatabase, restoreDatabase } from '../standalone/backup.js';

let cluster: Awaited<ReturnType<typeof startPostgres>>;
const host = { user: userInfo().username, socket: '', home: '' };
const pg = { bin: '', port: 0, name: 'telemetry' };
function sql(statement: string, socket = host.socket, database = pg.name, admin = host.user) {
  return execFileSync(
    join(pg.bin, 'psql'),
    [
      '-h',
      socket,
      '-p',
      String(pg.port),
      '-U',
      admin,
      '-X',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      database,
      '-c',
      statement,
    ],
    { encoding: 'utf8' },
  ).trim();
}
let projectId: string;
beforeAll(async () => {
  cluster = await startPostgres();
  host.home = mkdtempSync(join(tmpdir(), 'telemetry-archive-'));
  host.socket = cluster.directory;
  pg.bin = cluster.bin;
  const endpoint = new URL(cluster.url);
  pg.port = Number(endpoint.port);
  const seed = (statement: string) => sql(statement, host.socket, 'postgres', endpoint.username);
  seed('CREATE ROLE setup_helper LOGIN SUPERUSER');
  sql(
    `ALTER ROLE "${endpoint.username}" RENAME TO "${host.user.replaceAll('"', '""')}"`,
    host.socket,
    'postgres',
    'setup_helper',
  );
  endpoint.username = host.user;
  seed('DROP ROLE setup_helper');
  seed('CREATE DATABASE telemetry');
  endpoint.pathname = '/telemetry';
  const init = execFileSync(process.execPath, ['--no-env-file', 'ops/bootstrap.ts'], {
    env: { ...process.env, TELEMETRY_MIGRATION_DATABASE_URL: endpoint.href },
    encoding: 'utf8',
  });
  projectId = JSON.parse(init).project_id;
  sql(
    "CREATE ROLE backup_reader LOGIN PASSWORD 'temporary-test'; GRANT telemetry_query TO backup_reader",
  );
});
afterAll(async () => {
  if (cluster) await cluster.stop();
  if (host.home) rmSync(host.home, { recursive: true, force: true });
});

test('restore recovers the original project and role memberships without passwords, remains stopped, and leaves the live instance untouched', () => {
  const directory = join(host.home, 'live');
  const archive = backupDatabase(pg, { directory, retention_days: 7 }, host);
  expect(statSync(archive).mode & 0o077).toBe(0);
  expect(readFileSync(join(archive, 'roles.sql'), 'utf8')).not.toMatch(
    /SCRAM-SHA-256|temporary-test/,
  );
  const snapshot = "SELECT config_json #>> '{projects,0,id}' FROM telemetry.control_settings";
  sql(
    "UPDATE telemetry.control_settings SET config_json=jsonb_set(config_json,'{projects,0,id}','\"updated\"')",
  );
  try {
    restoreDatabase(pg, archive, host);
    expect(sql(snapshot)).toBe('updated');
    const restored = readdirSync(host.home).filter((name) => name.startsWith('restore-'));
    expect(restored).toHaveLength(1);
    const socket = join(host.home, restored[0]!);
    const data = join(socket, 'data');
    expect(existsSync(join(data, 'postmaster.pid'))).toBe(false);
    const ctl = (args: string[]) =>
      execFileSync(join(pg.bin, 'pg_ctl'), ['-D', data, '-w', ...args]);
    ctl([
      '-l',
      join(socket, 'postgres.log'),
      '-o',
      `-c listen_addresses='' -k ${socket} -p ${pg.port}`,
      'start',
    ]);
    try {
      expect(sql(snapshot, socket)).toBe(projectId);
      expect(
        sql(
          "SELECT rolpassword IS NULL AND pg_has_role('backup_reader','telemetry_query','member') FROM pg_authid WHERE rolname='backup_reader'",
          socket,
        ),
      ).toBe('t');
    } finally {
      ctl(['-m', 'fast', 'stop']);
    }
  } finally {
    sql(
      `UPDATE telemetry.control_settings SET config_json=jsonb_set(config_json,'{projects,0,id}','"${projectId}"')`,
    );
  }
});

test('tampered dumps and mismatched project snapshots fail restoration without leaving temporary clusters', () => {
  const archive = backupDatabase(
    pg,
    { directory: join(host.home, 'tamper'), retention_days: 7 },
    host,
  );
  const before = readdirSync(host.home);
  const manifest = join(archive, 'manifest.json');
  const original = readFileSync(manifest, 'utf8');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), control: '0'.repeat(64) }));
  expect(() => restoreDatabase(pg, archive, host)).toThrow(/snapshot/);
  writeFileSync(manifest, original);
  for (const item of ['database.dump', 'roles.sql']) {
    const file = join(archive, item);
    const content = readFileSync(file);
    appendFileSync(file, 'changed');
    expect(() => restoreDatabase(pg, archive, host)).toThrow(/checksum/);
    writeFileSync(file, content);
  }
  expect(readdirSync(host.home)).toEqual(before);
});

test('expiry follows a successful backup only, preserves unrelated archives, corrupt files, and symlink targets', () => {
  const directory = join(host.home, 'expiry');
  const backup = { directory, retention_days: 7 };
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 8 * 86400000);
  let expired: string;
  let corrupt: string;
  let keep: string;
  try {
    expired = backupDatabase(pg, backup, host);
    corrupt = backupDatabase(pg, backup, host);
    appendFileSync(join(corrupt, 'roles.sql'), 'corrupt');
    clock.mockReturnValue(now - 6 * 86400000);
    keep = backupDatabase(pg, backup, host);
  } finally {
    clock.mockRestore();
  }
  const foreign = expired + '-copy';
  cpSync(expired, foreign, { recursive: true });
  symlinkSync(foreign, expired + '-link');
  const archives = readdirSync(directory);
  const bad = join(host.home, 'missing');
  mkdirSync(bad);
  for (const name of ['pg_dump', 'pg_restore', 'psql'])
    symlinkSync(join(pg.bin, name), join(bad, name));
  expect(() => backupDatabase({ ...pg, bin: bad }, backup, host)).toThrow(/pg_dumpall/);
  expect(readdirSync(directory)).toEqual(archives);
  const current = backupDatabase(pg, backup, host);
  expect(existsSync(expired)).toBe(false);
  for (const path of [corrupt, keep, foreign, expired + '-link', current])
    expect(existsSync(join(path, 'roles.sql'))).toBe(true);
});
