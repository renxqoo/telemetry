import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port allocated');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}
export async function postgresBinaries(): Promise<string> {
  if (process.env.TELEMETRY_PG_BIN) return process.env.TELEMETRY_PG_BIN;
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try {
      await access(join(directory, 'initdb'), constants.X_OK);
      await access(join(directory, 'pg_ctl'), constants.X_OK);
      return resolve(directory);
    } catch {}
  }
  throw new Error('Set TELEMETRY_PG_BIN or add PostgreSQL server binaries to PATH.');
}
export async function startPostgres(options: { passwordAuthentication?: boolean } = {}): Promise<{
  url: string;
  directory: string;
  bin: string;
  stop: () => Promise<void>;
  whileStopped: (task: () => Promise<void>) => Promise<void>;
}> {
  const bin = await postgresBinaries();
  const directory = await mkdtemp(join(tmpdir(), 'oneaster-postgres-'));
  const data = join(directory, 'data');
  const port = await freePort();
  const run = (binary: string, args: string[]) => {
    const result = spawnSync(join(bin, binary), args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`${binary} failed: ${result.stderr || result.stdout}`);
  };
  let started = false;
  try {
    const password = options.passwordAuthentication ? randomBytes(32).toString('hex') : undefined;
    const passwordFile = join(directory, 'pg-password');
    if (password) await writeFile(passwordFile, password, { mode: 0o600, flag: 'wx' });
    run('initdb', [
      '-D',
      data,
      '-U',
      'telemetry_test_admin',
      ...(password ? ['--auth=scram-sha-256', '--pwfile=' + passwordFile] : ['--auth=trust']),
      '--no-locale',
      '-E',
      'UTF8',
    ]);
    if (password) await unlink(passwordFile);
    function startInstance() {
      run('pg_ctl', [
        '-D',
        data,
        '-l',
        join(directory, 'postgres.log'),
        '-o',
        `-h 127.0.0.1 -p ${port} -k ${directory} -c max_connections=100`,
        '-w',
        'start',
      ]);
      started = true;
    }
    startInstance();
    const stopInstance = () => {
      const fast = spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], {
        encoding: 'utf8',
      });
      if (fast.status !== 0) run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
      started = false;
    };
    return {
      url: `postgresql://telemetry_test_admin${password ? ':' + password : ''}@127.0.0.1:${port}/postgres`,
      directory,
      bin,
      async whileStopped(task) {
        stopInstance();
        try {
          await task();
        } finally {
          startInstance();
        }
      },
      stop: async () => {
        if (started) stopInstance();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (started) {
      const fast = spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], {
        encoding: 'utf8',
      });
      if (fast.status !== 0)
        spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], {
          encoding: 'utf8',
        });
    }
    let log = '';
    try {
      log = await readFile(join(directory, 'postgres.log'), 'utf8');
    } catch {}
    await rm(directory, { recursive: true, force: true });
    throw new Error(`${error instanceof Error ? error.message : 'Postgres setup failed'}\n${log}`);
  }
}
