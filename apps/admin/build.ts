import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function buildAdmin(out: string, mode = 'production') {
  const prefix = process.env.VITE_TELEMETRY_API_PREFIX;
  if (prefix && !/^(\/[a-zA-Z0-9_-]+)+$/.test(prefix)) throw new Error('Invalid admin API prefix');
  const result = await build({
    configFile: false,
    root: 'apps/admin',
    mode,
    base: '/admin/',
    plugins: [react(), tailwind()],
    build: { write: false, chunkSizeWarningLimit: 850 },
  });
  const files: Record<string, string> = {};
  for (const item of Array.isArray(result) ? result : [result]) {
    if (!('output' in item)) throw new Error('Admin build incomplete');
    for (const asset of item.output) {
      if (
        asset.type === 'chunk' &&
        Object.keys(asset.modules).some((id) =>
          /\/packages\/(application|storage-postgres|cli)\/|\/node_modules\/(pg|hono)\//.test(id),
        )
      )
        throw new Error('Server code in admin');
      files[asset.fileName] = Buffer.from(
        asset.type === 'chunk' ? asset.code : asset.source,
      ).toString('base64');
    }
  }
  files['LICENSE.txt'] = (await readFile('apps/admin/LICENSE')).toString('base64');
  const path = join(out, 'apps/admin');
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'bundle.json'), JSON.stringify(files));
}
