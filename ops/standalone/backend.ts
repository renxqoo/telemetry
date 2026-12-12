import { nativeBuild, nativeFiles, nativeManifest } from './bundle.js';
import { docker } from './docker.js';
import {
  checkNativeHost,
  startNative,
  stopNative,
  nativeLogs,
  nativeStatus,
  maintainNative,
} from './native-services.js';
import type { Deployment } from './release.js';

function verifyNative(app: Deployment) {
  if (nativeManifest(app.dir).id !== app.release.id)
    throw new Error('Native release identity mismatch');
}

export const backend = nativeBuild
  ? {
      files: [...nativeFiles, 'SHA256SUMS'],
      bun: 'bin/bun',
      bootstrap: 'dist/ops/bootstrap.js',
      migrate: 'dist/scripts/migrate.js',
      probe: 'dist/ops/probe.js',
      readRelease: nativeManifest,
      checkHost: checkNativeHost,
      stage: verifyNative,
      verify: verifyNative,
      start: startNative,
      stop: stopNative,
      logs: nativeLogs,
      status: nativeStatus,
      maintain: maintainNative,
    }
  : docker;
