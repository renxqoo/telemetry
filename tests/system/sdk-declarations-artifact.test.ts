import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('property: every published SDK declaration resolves without private workspace packages', async () => {
  const root = 'dist/telemetry-sdk/types';
  const files = (await readdir(root, { recursive: true }))
    .filter((file) => file.endsWith('.d.ts'))
    .map((file) => join(root, file));
  expect(files.length).toBeGreaterThan(0);
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/typescript/bin/tsc',
      '--ignoreConfig',
      '--noEmit',
      '--strict',
      '--module',
      'esnext',
      '--moduleResolution',
      'bundler',
      '--target',
      'es2024',
      ...files,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
