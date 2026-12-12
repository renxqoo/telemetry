import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export type PgSettings = { bin: string; port: number; name: string };
const roles = ['collector', 'query', 'worker', 'maintainer', 'cleanup'] as const;
type Passwords = Record<(typeof roles)[number], string>;
type Pools = Record<'collector' | 'query' | 'worker', number>;

export interface PgHost {
  directory: string;
  socket: string;
  unit: string;
  user: string;
  preflight(): void;
  provision(data: string): void;
  start(): void;
  execute(file: string, args: string[], input?: string): string;
}

const user = 'telemetrypg';
const directory = '/var/lib/oneaster-telemetry-pg';
const service = 'oneaster-telemetry-pg.service';
const unit = '/etc/systemd/system/' + service;

function command(file: string, args: string[], input?: string, missing?: number) {
  const result = spawnSync(file, args, {
    cwd: '/',
    env: { NODE_ENV: 'production', PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' },
    input,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.status === missing && missing !== undefined) return '';
  if (result.status !== 0)
    throw new Error(
      `PostgreSQL ${file} failed (${result.error?.message ?? result.status ?? result.signal})`,
    );
  return result.stdout.trim();
}

const linux: PgHost = {
  directory,
  user,
  unit,
  socket: '/run/oneaster-telemetry-pg',
  preflight() {
    if (
      command('getent', ['passwd', user], undefined, 2) ||
      command('systemctl', ['show', '--value', '-p', 'LoadState', service]) !== 'not-found'
    )
      throw new Error(
        'Existing system user or PostgreSQL unit is not managed by this installation',
      );
  },
  provision(data) {
    if (!command('getent', ['passwd', user], undefined, 2))
      command('useradd', [
        '--system',
        '--user-group',
        '--no-create-home',
        '--home-dir',
        directory,
        '--shell',
        '/usr/sbin/nologin',
        user,
      ]);
    const account = command('getent', ['passwd', user]).split(':');
    if (account[2] === '0' || account[5] !== directory || account[6] !== '/usr/sbin/nologin')
      throw new Error('Unexpected PostgreSQL service account');
    command('chown', [user + ':' + user, data]);
  },
  start() {
    command('systemctl', ['daemon-reload']);
    if (
      command('systemctl', ['show', '--value', '-p', 'FragmentPath', service]) !== unit ||
      command('systemctl', ['show', '--value', '-p', 'DropInPaths', service])
    )
      throw new Error('Unexpected PostgreSQL unit or overrides');
    command('systemctl', ['enable', '--now', service]);
  },
  execute(file, args, input) {
    return command('runuser', ['-u', user, '--', file, ...args], input);
  },
};

function settings(pg: PgSettings) {
  if (
    !/^\/[a-zA-Z0-9_.+/-]+$/.test(pg.bin) ||
    pg.bin.includes('..') ||
    !/^[a-z][a-z0-9_]{0,47}$/.test(pg.name) ||
    ['postgres', 'template0', 'template1'].includes(pg.name) ||
    !Number.isInteger(pg.port) ||
    pg.port < 1 ||
    pg.port > 65535
  )
    throw new Error('Invalid standalone PostgreSQL settings');
  return JSON.stringify({ bin: pg.bin, name: pg.name, port: pg.port });
}

function ensureFile(path: string, value: string) {
  if (!existsSync(path)) {
    writeFileSync(path, value, { flag: 'wx', mode: 0o644 });
    chmodSync(path, 0o644);
  } else if (!lstatSync(path).isFile() || readFileSync(path, 'utf8') !== value) {
    throw new Error('Refusing to replace unmanaged PostgreSQL file: ' + path);
  }
}

function unitText(pg: PgSettings, host: PgHost) {
  return `[Unit]
Description=OneAster Telemetry PostgreSQL
After=network.target

[Service]
Type=exec
User=${host.user}
RuntimeDirectory=oneaster-telemetry-pg
RuntimeDirectoryMode=0700
ExecStart=${pg.bin}/postgres -D ${host.directory}/data -h 127.0.0.1 -p ${pg.port} -k ${host.socket} -c hba_file=${host.directory}/pg_hba.conf -c password_encryption=scram-sha-256 -c max_connections=40
KillSignal=SIGINT
TimeoutStopSec=60
Restart=on-failure

[Install]
WantedBy=multi-user.target
`;
}

function psql(pg: PgSettings, host: PgHost, database: string, sql: string) {
  return host.execute(
    join(pg.bin, 'psql'),
    [
      '-X',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      host.socket,
      '-p',
      String(pg.port),
      '-U',
      host.user,
      '-d',
      database,
      '-f',
      '-',
    ],
    sql + '\n',
  );
}

function verifyCluster(pg: PgSettings, host: PgHost, database: string) {
  const expected = settings(pg);
  if (
    readFileSync(join(host.directory, 'settings.json'), 'utf8') !== expected ||
    !lstatSync(host.directory).isDirectory()
  )
    throw new Error('PostgreSQL installation settings do not match');
  const systemId = readFileSync(join(host.directory, 'system-id'), 'utf8');
  const actual = psql(
    pg,
    host,
    database,
    `SELECT current_setting('data_directory'),current_setting('port'),system_identifier,current_database(),session_user FROM pg_control_system();`,
  );
  if (actual !== [join(host.directory, 'data'), pg.port, systemId, database, host.user].join('|'))
    throw new Error('PostgreSQL instance identity mismatch');
}

function applicationId(pg: PgSettings, host: PgHost) {
  const oid = psql(
    pg,
    host,
    'postgres',
    `SELECT oid FROM pg_database WHERE datname='${pg.name}' AND datallowconn AND datdba=(SELECT oid FROM pg_roles WHERE rolname=session_user);`,
  );
  if (!/^[0-9]+$/.test(oid))
    throw new Error('Managed PostgreSQL database missing or owner changed');
  return oid;
}

export function assertPostgres(pg: PgSettings, host: PgHost = linux) {
  verifyCluster(pg, host, 'postgres');
  if (applicationId(pg, host) !== readFileSync(join(host.directory, 'database-oid'), 'utf8'))
    throw new Error('PostgreSQL database identity mismatch');
}

export function preparePostgres(pg: PgSettings, host: PgHost = linux) {
  const expected = settings(pg);
  const base = host.directory;
  const marker = join(base, 'settings.json');
  const data = join(base, 'data');
  const id = join(base, 'system-id');
  if (!existsSync(base)) {
    if (existsSync(host.unit)) throw new Error('PostgreSQL service already exists');
    host.preflight();
    mkdirSync(base, { mode: 0o711 });
    chmodSync(base, 0o711);
    writeFileSync(marker, expected, { flag: 'wx', mode: 0o600 });
  }
  if (
    !lstatSync(base).isDirectory() ||
    !existsSync(marker) ||
    readFileSync(marker, 'utf8') !== expected
  )
    throw new Error('Refusing to adopt existing PostgreSQL directory or changed configuration');
  if (!existsSync(data)) {
    if (existsSync(id) || existsSync(host.unit))
      throw new Error('Managed PostgreSQL data is missing');
    const stage = mkdtempSync(join(base, '.init-'));
    try {
      host.provision(stage);
      host.execute(join(pg.bin, 'initdb'), [
        '-D',
        stage,
        '-U',
        host.user,
        '--auth-local=peer',
        '--auth-host=scram-sha-256',
        '--no-locale',
        '--encoding=UTF8',
      ]);
      renameSync(stage, data);
    } finally {
      if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
    }
  }
  if (!lstatSync(data).isDirectory()) throw new Error('Invalid PostgreSQL data directory');
  const control = host.execute(join(pg.bin, 'pg_controldata'), [data]);
  const systemId = /^Database system identifier:\s*(\d+)$/m.exec(control)?.[1];
  if (!systemId) throw new Error('PostgreSQL cluster identity unavailable');
  if (!existsSync(id) && existsSync(host.unit))
    throw new Error('Managed PostgreSQL identity missing');
  ensureFile(id, systemId);
  ensureFile(
    join(base, 'pg_hba.conf'),
    `local all ${host.user} peer
host "${pg.name}" ${roles.map((role) => 'telemetry_' + role + '_login').join(',')} 127.0.0.1/32 scram-sha-256
`,
  );
  ensureFile(host.unit, unitText(pg, host));
  host.start();
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      host.execute(join(pg.bin, 'pg_isready'), [
        '-h',
        host.socket,
        '-p',
        String(pg.port),
        '-U',
        host.user,
        '-d',
        'postgres',
        '-t',
        '1',
      ]);
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
  verifyCluster(pg, host, 'postgres');
  const oidFile = join(base, 'database-oid');
  if (!existsSync(oidFile)) {
    psql(
      pg,
      host,
      'postgres',
      `SELECT 'CREATE DATABASE "${pg.name}" OWNER "${host.user}"' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='${pg.name}') \\gexec
REVOKE ALL ON DATABASE "${pg.name}" FROM PUBLIC;`,
    );
    ensureFile(oidFile, applicationId(pg, host));
  }
  assertPostgres(pg, host);
}

export function grantLogins(
  pg: PgSettings,
  passwords: Passwords,
  pools: Pools,
  host: PgHost = linux,
) {
  assertPostgres(pg, host);
  const limits = {
    collector: pools.collector,
    query: pools.query,
    worker: pools.worker,
    maintainer: 2,
    cleanup: 6,
  };
  if (Object.values(limits).reduce((sum, n) => sum + n, 0) > 36)
    throw new Error('PostgreSQL connection budget exceeded');
  const grants = roles.map((role) => {
    const login = 'telemetry_' + role + '_login';
    if (
      !/^[a-f0-9]{64}$/.test(passwords[role]) ||
      !Number.isSafeInteger(limits[role]) ||
      limits[role] < 1
    )
      throw new Error('Invalid standalone PostgreSQL login settings');
    return `DO $login$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${login}') THEN
   CREATE ROLE ${login} LOGIN;
 ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname='${login}' AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication OR NOT rolcanlogin)) THEN
   RAISE EXCEPTION 'Invalid login role';
 END IF;
 IF EXISTS (SELECT FROM pg_authid WHERE rolname='${login}' AND rolpassword IS NULL) THEN
   ALTER ROLE ${login} PASSWORD '${passwords[role]}';
 END IF;
END $login$;
ALTER ROLE ${login} CONNECTION LIMIT ${limits[role]};
GRANT telemetry_${role} TO ${login};
GRANT CONNECT ON DATABASE "${pg.name}" TO ${login};`;
  });
  psql(
    pg,
    host,
    pg.name,
    `BEGIN;
SET LOCAL log_statement='none';
SET LOCAL log_min_error_statement='panic';
SET LOCAL log_min_duration_statement=-1;
${grants.join('\n')}
COMMIT;`,
  );
}
