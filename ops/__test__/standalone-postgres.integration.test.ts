import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { Client } from 'pg';
import { test, expect, vi } from 'vitest';
import { freePort, postgresBinaries } from '../../tests/support/postgres.js';
import {
  createPostgresStore,
  maintain,
  migrate,
} from '../../packages/storage-postgres/src/index.js';
import {
  preparePostgres,
  grantLogins,
  assertPostgres,
  type PgHost,
} from '../standalone/postgres.js';

async function sandbox() {
  const pg = { bin: await postgresBinaries(), port: await freePort(), name: 'standalone' };
  const socket = mkdtempSync(join(realpathSync(tmpdir()), 'pg-standalone-'));
  const directory = join(socket, 'cluster');
  const unit = join(socket, 'test.service');
  let started = false;
  const host: PgHost = {
    socket,
    directory,
    unit,
    user: userInfo().username,
    preflight() {},
    provision() {},
    execute(file, args, input) {
      return execFileSync(file, args, {
        env: { ...process.env, LC_ALL: 'C' },
        input,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    },
    start() {
      if (started) return;
      const command = readFileSync(unit, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('ExecStart='))!;
      const options = command.slice(command.indexOf(' -h '));
      this.execute(join(pg.bin, 'pg_ctl'), [
        '-D',
        join(directory, 'data'),
        '-l',
        join(socket, 'log'),
        '-o',
        options,
        '-w',
        'start',
      ]);
      started = true;
    },
  };
  return {
    pg,
    host,
    stop: () => {
      if (started)
        host.execute(join(pg.bin, 'pg_ctl'), [
          '-D',
          join(directory, 'data'),
          '-m',
          'fast',
          '-w',
          'stop',
        ]);
      rmSync(socket, { force: true, recursive: true });
    },
  };
}

test('standalone installation refuses an unrelated system unit and does not claim unmarked data', async () => {
  const { pg, host, stop } = await sandbox();
  try {
    writeFileSync(host.unit, 'external');
    expect(() => preparePostgres(pg, host)).toThrow(/service/);
    expect(readFileSync(host.unit, 'utf8')).toBe('external');
    expect(() => preparePostgres(pg, { ...host, directory: host.socket })).toThrow(/adopt/);
  } finally {
    stop();
  }
});

test('standalone reruns preserve data and SCRAM login identities and enforce per-role limits', async () => {
  const { pg, host, stop } = await sandbox();
  const adminUrl = `postgresql://${host.user}@localhost:${pg.port}/${pg.name}?host=${encodeURIComponent(host.socket)}`;
  const admin = new Client({ connectionString: adminUrl });
  const secret = () => randomBytes(32).toString('hex');
  const passwords = {
    collector: secret(),
    query: secret(),
    worker: secret(),
    maintainer: secret(),
    cleanup: secret(),
  };
  try {
    preparePostgres(pg, host);
    await migrate(adminUrl);
    await admin.connect();
    const pools = { collector: 4, query: 2, worker: 2 };
    grantLogins(pg, passwords, pools, host);
    await admin.query('CREATE TABLE public.install_sentinel AS SELECT 42 AS value');
    const snapshot = () =>
      admin.query(
        "SELECT rolname,rolpassword FROM pg_authid WHERE rolname LIKE 'telemetry%login' ORDER BY rolname",
      );
    const initial = await snapshot();
    expect(initial.rowCount).toBe(5);
    preparePostgres(pg, host);
    grantLogins(pg, passwords, { ...pools, query: 4 }, host);
    const after = await snapshot();
    expect(
      after.rows.every(
        (row, i) =>
          row.rolpassword.startsWith('SCRAM-SHA-256$') &&
          row.rolpassword === initial.rows[i].rolpassword,
      ),
    ).toBe(true);
    expect((await admin.query('SELECT value FROM public.install_sentinel')).rows).toEqual([
      { value: 42 },
    ]);
    for (const [role, password] of Object.entries(passwords)) {
      const client = new Client({
        host: '127.0.0.1',
        port: pg.port,
        database: pg.name,
        user: 'telemetry_' + role + '_login',
        password,
      });
      try {
        await client.connect();
        const result = await client.query(
          `SELECT rolconnlimit,rolsuper,rolbypassrls,pg_has_role(session_user,$1,'MEMBER') AS member FROM pg_roles WHERE rolname=session_user`,
          ['telemetry_' + role],
        );
        expect(result.rows).toEqual([
          {
            rolconnlimit: { collector: 4, query: 4, worker: 2, maintainer: 2, cleanup: 6 }[role],
            rolsuper: false,
            rolbypassrls: false,
            member: true,
          },
        ]);
      } finally {
        await client.end();
      }
    }
    expect(() => preparePostgres({ ...pg, name: 'unrelated' }, host)).toThrow(/adopt/);
    writeFileSync(join(host.directory, 'system-id'), '123');
    expect(() => assertPostgres(pg, host)).toThrow(/identity/);
    expect(() => grantLogins(pg, passwords, pools, host)).toThrow(/identity/);
    expect(() => preparePostgres(pg, host)).toThrow(/unmanaged/);
  } finally {
    await admin.end();
    stop();
  }
}, 30000);

test('standalone installation recovers from an interrupted initdb but never recreates a missing application database', async () => {
  const { pg, host, stop } = await sandbox();
  try {
    expect(() =>
      preparePostgres(pg, {
        ...host,
        provision() {
          throw new Error('interrupted');
        },
      }),
    ).toThrow(/interrupted/);
    preparePostgres(pg, host);
    host.execute(join(pg.bin, 'psql'), [
      '-X',
      '-h',
      host.socket,
      '-p',
      String(pg.port),
      '-d',
      'postgres',
      '-c',
      'ALTER DATABASE standalone RENAME TO preserved',
    ]);
    expect(() => preparePostgres(pg, host)).toThrow(/missing/);
  } finally {
    stop();
  }
}, 30000);

test('slow first connections during standalone startup do not consume the normal checkout timeout', async () => {
  const { pg, host, stop } = await sandbox();
  const connectionString = `postgresql://${host.user}@localhost:${pg.port}/${pg.name}?host=${encodeURIComponent(host.socket)}`;
  const initial = { initialPoolWaitMs: 2000 };
  const op = () => ({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal });
  const connect = Reflect.get(Client.prototype, 'connect');
  const latency = vi.spyOn(Client.prototype, 'connect').mockImplementation(async function (
    this: Client,
  ) {
    const client = await Reflect.apply(connect, this, []);
    await new Promise((resolve) => setTimeout(resolve, 175));
    return client;
  });
  try {
    preparePostgres(pg, host);
    await migrate(connectionString, initial);
    expect((await maintain(connectionString, initial)).acquired).toBe(true);
    const store = createPostgresStore({
      ...initial,
      connectionString,
      profile: 'development',
      role: 'query',
      nodeId: 'local',
      instanceId: 'cold',
      poolWaitMs: 50,
    });
    try {
      expect(await store.control!.loadSnapshot(op())).toBeNull();
    } finally {
      await store.close(op());
    }
  } finally {
    latency.mockRestore();
    stop();
  }
}, 30000);
