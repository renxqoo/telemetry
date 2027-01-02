import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { packageReports } from '../package-reports.js';

it('a release keeps its verified project modules when the external build changes or disappears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-reports-'));
  try {
    const body =
      "export const sources=[{service:'web',source:'browser'}];export function generate(){return 17}";
    const file = join(dir, 'input.mjs');
    const entry = { project_id: crypto.randomUUID(), environment: 'production', module: file };
    writeFileSync(file, body);
    const dest = join(dir, 'release');
    const raw = JSON.stringify([entry, { ...entry, environment: 'staging' }]);
    const entries = await packageReports(raw, dest);
    rmSync(file);
    expect(entries.map((e) => e.environment)).toEqual(['production', 'staging']);
    for (const { module } of entries) {
      expect(module).toMatch(/^\/app\/reports\/[a-f0-9]{64}\.mjs$/);
      expect(readFileSync(join(dest, module.slice('/app/reports/'.length)), 'utf8')).toBe(body);
    }
    await expect(packageReports(raw, join(dir, 'missing'))).rejects.toThrow();
    writeFileSync(file, body);
    await expect(packageReports(JSON.stringify([entry, entry]), join(dir, 'dup'))).rejects.toThrow(
      /Duplicate/,
    );
    writeFileSync(file, 'export const sources=[]');
    await expect(packageReports(raw, join(dir, 'invalid'))).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
