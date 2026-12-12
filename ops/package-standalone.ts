import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { build } from 'esbuild';

const dir = resolve(process.argv[2] ?? 'dist/standalone');
mkdirSync(resolve(dir, '..'), { recursive: true });
mkdirSync(dir);
const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const image = 'oneaster-telemetry:standalone-' + randomUUID();
docker('build', '--platform', 'linux/amd64', '--tag', image, '.');
const id = docker('image', 'inspect', '--format', '{{.Id}}', image);
const container = docker('create', '--platform', 'linux/amd64', image);
try {
  for (const [src, name] of [
    ['/usr/local/bin/bun', 'bun'],
    ['/app/dist/ops/bootstrap.js', 'bootstrap.js'],
    ['/app/dist/ops/probe.js', 'probe.js'],
    ['/app/dist/scripts/migrate.js', 'migrate.js'],
  ]) {
    docker('cp', container + ':' + src, join(dir, name));
  }
} finally {
  docker('rm', container);
}
const schema = createHash('sha256')
  .update(readFileSync(join(dir, 'migrate.js')))
  .digest('hex');
writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ image, id, schema }) + '\n');
docker('save', '-o', join(dir, 'image.tar'), image);
execFileSync('gzip', ['-n', join(dir, 'image.tar')]);
await build({
  entryPoints: ['ops/standalone/main.ts'],
  outfile: join(dir, 'standalone.js'),
  platform: 'node',
  format: 'esm',
  bundle: true,
  target: 'es2024',
});
for (const file of ['telemetry', 'compose.yml', 'telemetry.yaml'])
  copyFileSync('ops/production/' + file, join(dir, file));
for (const file of ['telemetry', 'bun']) chmodSync(join(dir, file), 0o755);
const files = [
  'telemetry',
  'bun',
  'bootstrap.js',
  'probe.js',
  'migrate.js',
  'standalone.js',
  'compose.yml',
  'manifest.json',
  'image.tar.gz',
];
const sums = files
  .map(
    (file) =>
      createHash('sha256')
        .update(readFileSync(join(dir, file)))
        .digest('hex') +
      '  ' +
      file +
      '\n',
  )
  .join('');
writeFileSync(join(dir, 'SHA256SUMS'), sums);
console.log('Offline bundle: ' + dir);
