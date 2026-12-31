import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { loadProjectReports } from '../project-report.js';

it('loads trusted local modules once per scope and rejects ambiguous inputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'report-module-'));
  try {
    const entry = {
      project_id: crypto.randomUUID(),
      environment: 'qa',
      module: join(dir, 'test.mjs'),
    };
    const stream = { service: 'demo', source: 'browser' };
    const code = (sources: unknown[]) =>
      `export const sources=${JSON.stringify(sources)};export function generate(rows){return rows.length}`;
    await writeFile(entry.module, code([stream]));
    const reports = await loadProjectReports(JSON.stringify([entry]));
    expect(reports[0]?.generate([{}, {}], { from: 0, to: 1, asOf: 1 })).toBe(2);
    await expect(loadProjectReports(JSON.stringify([entry, entry]))).rejects.toThrow('Duplicate');
    await expect(
      loadProjectReports(JSON.stringify([{ ...entry, module: 'relative.mjs' }])),
    ).rejects.toThrow();
    const invalid = join(dir, 'repeated.mjs');
    await writeFile(invalid, code([stream, stream]));
    await expect(
      loadProjectReports(JSON.stringify([{ ...entry, module: invalid }])),
    ).rejects.toThrow('Invalid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
