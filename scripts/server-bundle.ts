import './trace-proto.js';
import { build } from 'esbuild';
import { nativeEntries, serverEntries } from '../ops/standalone/bundle.js';

export function buildServer(outdir: string, target: 'runtime' | 'native') {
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
