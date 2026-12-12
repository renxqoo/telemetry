import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { postgresBinaries } from '../../tests/support/postgres.js';

const run = promisify(execFile);

async function cleanup(directory: string, bin: string) {
  for (const name of await readdir(directory)) {
    if (!name.startsWith('oneaster-postgres-')) continue;
    const data = join(directory, name, 'data');
    if ((await readdir(data)).includes('postmaster.pid')) {
      await run(join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop']);
    }
  }
  await rm(directory, { force: true, recursive: true });
}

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
        expected_events: 20,
        scheduled_events: 20,
        sent_events: 20,
        unsent_events: 0,
        expected_query_requests: 1,
        query_requests: 1,
        unsent_query_requests: 0,
        acknowledged_events: 20,
        stored_events: 20,
        unique_events: 20,
        failures: {},
      });
      expect(await readdir(directory)).toEqual(['result.json']);
    } finally {
      await cleanup(directory, bin);
    }
  },
);

it.each(['lag', 'invalid_ack'])(
  'load cannot pass with %s even if all sent rows commit',
  async (fault) => {
    const bin = await postgresBinaries();
    const directory = await mkdtemp(join(tmpdir(), 'ld'));
    const report = join(directory, 'result.json');
    try {
      const command = run(
        process.execPath,
        [
          '--no-env-file',
          '--preload',
          './scripts/__test__/load-client.ts',
          'scripts/load.ts',
          '--duration-ms',
          '100',
          '--rate',
          '500',
          '--query-rate',
          '20',
          '--log-rate',
          '500',
          '--trace-rate',
          '500',
          '--trace-query-rate',
          '20',
          '--pool-wait-ms',
          '410',
          '--lock-timeout-ms',
          '420',
          '--statement-timeout-ms',
          '800',
          '--out',
          report,
        ],
        {
          timeout: 15000,
          env: {
            NODE_ENV: 'test',
            LC_ALL: 'C',
            PATH: process.env.PATH,
            TELEMETRY_PG_BIN: bin,
            TMPDIR: directory,
            LOAD_TEST_FAULT: fault,
          },
        },
      );
      await expect(command).rejects.toMatchObject({ code: 1 });
      const result = JSON.parse(await readFile(report, 'utf8'));
      expect(result.collector_store_overrides).toEqual({
        poolWaitMs: 410,
        lockTimeoutMs: 420,
        statementTimeoutMs: 800,
      });
      if (fault === 'lag') {
        for (const key of ['events', 'logs', 'spans']) {
          expect(result['expected_' + key]).toBe(60);
          expect(result['scheduled_' + key]).toBe(20);
          expect(result['sent_' + key]).toBe(20);
          expect(result['unsent_' + key]).toBe(40);
          expect(result['acknowledged_' + key]).toBe(20);
          expect(result['stored_' + key]).toBe(20);
          expect(result['unique_' + key]).toBe(20);
        }
        for (const key of ['query_requests', 'trace_query_requests']) {
          expect(result['expected_' + key]).toBe(2);
          expect(result['scheduled_' + key]).toBe(1);
          expect(result['sent_' + key]).toBe(1);
          expect(result['unsent_' + key]).toBe(1);
          expect(result[key]).toBe(1);
        }
        expect(result.failures).toEqual({
          load_generator_lag: 40,
          log_load_generator_lag: 40,
          trace_generator_lag: 40,
          query_generator_lag: 1,
          trace_query_generator_lag: 1,
        });
      } else {
        for (const key of ['events', 'logs', 'spans']) {
          expect(result['acknowledged_' + key]).toBe(0);
          expect(result['stored_' + key]).toBeGreaterThan(0);
        }
        expect(result.failures.invalid_ack).toBe(result.stored_events);
        expect(result.failures.log_invalid_ack).toBe(result.stored_logs);
        expect(result.failures.trace_invalid_ack).toBe(result.stored_spans);
      }
    } finally {
      await cleanup(directory, bin);
    }
  },
);

it.each(['invalid_page', ''])(
  'mixed load rejects malformed 200 pages and mismatched playback summaries (fault=%s)',
  async (fault) => {
    const directory = await mkdtemp(join(tmpdir(), 'rl'));
    const bin = await postgresBinaries();
    try {
      const out = join(directory, 'load.json');
      const command = run(
        process.execPath,
        [
          '--no-env-file',
          ...(fault ? ['--preload', './scripts/__test__/load-client.ts'] : []),
          'scripts/load.ts',
          '--duration-ms',
          '1000',
          '--rate',
          '40',
          '--query-rate',
          '2',
          '--trace-rate',
          '40',
          '--trace-query-rate',
          '2',
          '--replay-rate',
          '5',
          '--out',
          out,
        ],
        {
          env: {
            NODE_ENV: 'test',
            LOAD_TEST_FAULT: fault,
            LC_ALL: 'C',
            PATH: process.env.PATH,
            TELEMETRY_PG_BIN: bin,
            TMPDIR: directory,
          },
          timeout: 15000,
        },
      );
      if (fault) {
        await expect(command).rejects.toMatchObject({ code: 1 });
        expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({
          failures: { query_invalid_page: 2, trace_query_invalid_page: 2, replay_read_mismatch: 5 },
          query_requests: 0,
          trace_query_requests: 0,
          replay: { verified_recordings: 0, acknowledged_chunks: 10, stored_chunks: 10 },
        });
        return;
      }
      await command;
      expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({
        query_requests: 2,
        trace_query_requests: 2,
        failures: {},
        stored_events: 40,
        replay: {
          expected_recordings: 5,
          acknowledged_recordings: 5,
          verified_recordings: 5,
          complete_recordings: 5,
          acknowledged_chunks: 10,
          stored_chunks: 10,
          unique_chunks: 10,
          unsent_recordings: 0,
        },
      });
    } finally {
      await cleanup(directory, bin);
    }
  },
);

it.each([
  ['--pool-wait-ms', '0'],
  ['--replay-rate', '501'],
  ['--lock-timeout-ms', '10001'],
  ['--statement-timeout-ms', '30001'],
  ['--statement-timeout-ms', '1.5'],
])('rejects out-of-range collector option %s=%s before opening a database', async (key, value) => {
  await expect(
    run(process.execPath, ['--no-env-file', 'scripts/load.ts', key, value], {
      env: { NODE_ENV: 'test', TELEMETRY_PG_BIN: '/missing' },
      timeout: 5000,
    }),
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Invalid ' + key) });
});
