import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { postgresBinaries } from '../../tests/support/postgres.js';

const run = promisify(execFile);

it.each([
  { url: undefined, failOutput: false },
  { url: '', failOutput: false },
  { url: ' \t ', failOutput: false },
  { url: '', failOutput: true },
])(
  'load with $url and output failure $failOutput must not leave a temporary database running',
  async ({ url, failOutput }) => {
    const bin = await postgresBinaries();
    const directory = await mkdtemp(join(tmpdir(), 'ld'));
    const report = join(directory, 'result.json');
    try {
      const command = run(
        process.execPath,
        [
          '--no-env-file',
          'scripts/load.ts',
          '--duration-ms',
          '100',
          '--rate',
          '20',
          '--query-rate',
          '1',
          '--out',
          failOutput ? directory : report,
        ],
        {
          timeout: 15000,
          env: {
            NODE_ENV: 'test',
            LC_ALL: 'C',
            PATH: process.env.PATH,
            TELEMETRY_PG_BIN: bin,
            TMPDIR: directory,
            TELEMETRY_LOAD_DATABASE_URL: url,
          },
        },
      );
      if (failOutput) {
        await expect(command).rejects.toMatchObject({ stderr: expect.stringContaining('EISDIR') });
        expect(await readdir(directory)).toEqual([]);
        return;
      }
      await command;
      expect(JSON.parse(await readFile(report, 'utf8'))).toMatchObject({
        scheduled_events: 20,
        acknowledged_events: 20,
        stored_events: 20,
        unique_events: 20,
        failures: {},
      });
      expect(await readdir(directory)).toEqual(['result.json']);
    } finally {
      for (const name of await readdir(directory)) {
        if (!name.startsWith('oneaster-postgres-')) continue;
        const data = join(directory, name, 'data');
        if ((await readdir(data)).includes('postmaster.pid')) {
          await run(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
        }
      }
      await rm(directory, { force: true, recursive: true });
    }
  },
);
