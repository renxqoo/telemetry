import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const releaseIdentity = z.strictObject({
  id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  schema: z.string().regex(/^[a-f0-9]{64}$/),
});

declare const TELEMETRY_NATIVE: boolean;
export const nativeBuild = typeof TELEMETRY_NATIVE !== 'undefined' && TELEMETRY_NATIVE;

export const serverEntries = [
  'apps/collector/src/main.ts',
  'apps/query-api/src/main.ts',
  'apps/worker/src/main.ts',
  'scripts/migrate.ts',
  'scripts/maintain.ts',
  'ops/probe.ts',
  'ops/bootstrap.ts',
  'ops/console.ts',
];
export const nativeEntries = [...serverEntries, 'ops/standalone/main.ts'];
export const nativeFiles = [
  'telemetry',
  'bin/bun',
  'dist/apps/admin/bundle.json',
  ...nativeEntries.map((entry) => 'dist/' + entry.replace(/\.ts$/, '.js')),
];

export function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readMember(dir: string, file: string) {
  for (let parent = dirname(file); parent !== '.'; parent = dirname(parent)) {
    if (!lstatSync(join(dir, parent)).isDirectory()) throw new Error('Invalid directory ' + parent);
  }
  const path = join(dir, file);
  if (!lstatSync(path).isFile()) throw new Error('Expected regular file ' + file);
  return readFileSync(path);
}

export function nativeChecksums(dir: string) {
  return nativeFiles.map((file) => sha256(readMember(dir, file)) + '  ' + file + '\n').join('');
}

export function nativeManifest(dir: string) {
  const sums = readMember(dir, 'SHA256SUMS').toString('utf8');
  if (nativeChecksums(dir) !== sums) throw new Error('Native package checksum mismatch');
  return {
    id: 'sha256:' + sha256(sums),
    schema: sha256(readMember(dir, 'dist/scripts/migrate.js')),
  };
}
