import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { archiveImageId } from './standalone/image.js';
import { sha256 } from './standalone/bundle.js';
import { build } from 'esbuild';
import { packageReports } from './package-reports.js';

const dir = resolve(process.argv[2] ?? 'dist/standalone');
mkdirSync(resolve(dir, '..'), { recursive: true });
mkdirSync(dir);
const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const image = 'oneaster-telemetry:standalone-' + randomUUID();
const staging = join(dir, 'reports');
const compose = readFileSync('ops/production/compose.yml', 'utf8');
const args = ['build', '--platform', 'linux/amd64', '--tag', image];
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
args.push('--label', 'org.opencontainers.image.revision=' + revision);
for (const key of ['VITE_TELEMETRY_API_PREFIX', 'VITE_TELEMETRY_DBIP']) {
  if (process.env[key]) args.push('--build-arg', key);
}
try {
  let config = compose;
  const raw = process.env.TELEMETRY_PROJECT_REPORTS;
  if (raw !== undefined) {
    const entries = await packageReports(raw, staging);
    const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
    const data = bun.YAML.parse(compose) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    data.services['query-api'].environment.TELEMETRY_PROJECT_REPORTS = JSON.stringify(
      entries,
    ).replaceAll('$', () => '$$');
    config = JSON.stringify(data, null, 2) + '\n';
    args.push('--build-context', 'project_reports=' + staging);
  }
  writeFileSync(join(dir, 'compose.yml'), config);
  docker(...args, '.');
} finally {
  rmSync(staging, { recursive: true, force: true });
}
const built = docker('image', 'inspect', '--format', '{{.Id}}', image);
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
const archive = join(dir, 'image.tar');
docker('save', '-o', archive, image);
if (docker('image', 'inspect', '--format', '{{.Id}}', image) !== built)
  throw new Error('Image tag changed during packaging');
const id = archiveImageId(archive, image);
const schema = sha256(readFileSync(join(dir, 'migrate.js')));
writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ image, id, schema }) + '\n');
execFileSync('gzip', ['-n', join(dir, 'image.tar')]);
await build({
  entryPoints: ['ops/standalone/main.ts'],
  outfile: join(dir, 'standalone.js'),
  platform: 'node',
  format: 'esm',
  bundle: true,
  target: 'es2024',
});
for (const file of ['telemetry', 'telemetry.yaml'])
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
  .map((file) => sha256(readFileSync(join(dir, file))) + '  ' + file + '\n')
  .join('');
writeFileSync(join(dir, 'SHA256SUMS'), sums);
console.log('Offline bundle: ' + dir);
