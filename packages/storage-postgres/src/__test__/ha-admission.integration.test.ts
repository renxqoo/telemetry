import { it } from 'vitest';
import { runTlsClusterProbe } from '../../probes/tls-cluster.js';

it('regression: HA admission preserves writes and connection bounds across concurrency and node failure', async () => {
  await runTlsClusterProbe();
}, 60000);
