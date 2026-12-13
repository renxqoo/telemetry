import './trace-proto.js';
import { build } from 'esbuild';
import { nativeEntries, serverEntries } from '../ops/standalone/bundle.js';

import { buildAdmin } from '../apps/admin/build.js';
export async function buildServer(outdir: string, target: 'runtime' | 'native') {
  await buildAdmin(outdir);
  const native = target === 'native';
  return build({
    entryPoints: native
      ? nativeEntries
      : [...serverEntries, 'packages/cli/src/main.ts', 'scripts/load.ts', 'scripts/ha.ts'],
    outdir,
    outbase: '.',
    bundle: true,
    platform: 'node',
    target: 'es2024',
    format: 'esm',
    external: ['pg-native'],
    define: { TELEMETRY_NATIVE: String(native) },
    sourcemap: false,
  });
}
