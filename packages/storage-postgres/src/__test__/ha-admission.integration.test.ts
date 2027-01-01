import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runTlsClusterProbe } from '../../probes/tls-cluster.js';
import { createRng } from '../../../../tests/support/property.js';
import { postgresBinaries } from '../../../../tests/support/postgres.js';

const seed = 0x544c5331;
const rng = createRng(seed);
const scenarios = ([1, 2] as const).flatMap((promote) =>
  ([2, 3, 4] as const).map((writers) => ({
    seed,
    promote,
    writers,
    cancelledWaiters: rng
      .shuffle(Array.from({ length: writers - 1 }, (_, index) => index + 1))
      .slice(0, writers === 4 ? 2 : 1),
    blockedStartupNode: promote,
    startupHoldMs: rng.pick([300, 350, 400]),
    commitTimeoutMs: rng.pick([200, 250, 300]),
  })),
);

it('invalid TLS probe base ports leave no temporary clusters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'probe-validation-'));
  try {
    vi.stubEnv('TMPDIR', root);
    for (const port of ['0', '1.5', '65534', 'invalid']) {
      vi.stubEnv('TELEMETRY_PG_BASE_PORT', port);
      await expect(runTlsClusterProbe()).rejects.toThrow(/TELEMETRY_PG_BASE_PORT/);
      expect(await readdir(root)).toEqual([]);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(scenarios)(
  'property: real TLS admission, cleanup and confirmation report the installed PostgreSQL major for seed=$seed promote=$promote writers=$writers',
  { timeout: 60000 },
  async (scenario) => {
    const version = execFileSync(join(await postgresBinaries(), 'postgres'), ['--version'], {
      encoding: 'utf8',
    });
    const report = await runTlsClusterProbe(scenario);
    expect(report.checks).toHaveLength(12);
    expect(report.postgres).toBe(version.match(/\b(\d+)\./)?.[1]);
  },
);
