import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { loadProjectReports, reportBindings } from '../packages/application/src/project-report.js';
import { sha256 } from './standalone/bundle.js';

export async function packageReports(raw: string, directory: string) {
  mkdirSync(directory);
  const staged = reportBindings(raw).map((entry) => {
    const bytes = readFileSync(entry.module);
    const file = join(directory, sha256(bytes) + '.mjs');
    writeFileSync(file, bytes);
    return { ...entry, module: file };
  });
  await loadProjectReports(JSON.stringify(staged));
  return staged.map((entry) => ({ ...entry, module: '/app/reports/' + basename(entry.module) }));
}
