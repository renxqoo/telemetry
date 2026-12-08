import { expect, it } from 'vitest';
import { runTlsClusterProbe } from '../../probes/tls-cluster.js';
import { createRng } from '../../../../tests/support/property.js';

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

it.each(scenarios)(
  'property: real TLS admission, cleanup and confirmation survive seed=$seed promote=$promote writers=$writers',
  { timeout: 60000 },
  async (scenario) => {
    expect(await runTlsClusterProbe(scenario)).toHaveLength(11);
  },
);
