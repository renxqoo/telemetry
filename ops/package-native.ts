import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { buildServer } from '../scripts/server-bundle.js';
import { nativeChecksums, sha256 } from './standalone/bundle.js';

const version = '1.4.5';
const binaryHash = 'f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083';
const archiveHash = '0c72edca57b0cbf0a07a242daf0ea8ea96711827f042b80a1c383ce1cc51c771';
const filename = 'telemetry-linux-amd64.tar.gz';

async function installBun(work: string, target: string) {
  const local = process.env.TELEMETRY_BUN_LINUX_AMD64;
  if (local) {
    copyFileSync(local, target);
  } else {
    const url = `https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-${version}.tgz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: 'error' });
    if (!response.ok) throw new Error('Bun download failed: HTTP ' + response.status);
    const archive = Buffer.from(await response.arrayBuffer());
    if (sha256(archive) !== archiveHash) throw new Error('Bun archive checksum mismatch');
    const path = join(work, 'bun.tgz');
    writeFileSync(path, archive);
    execFileSync('tar', ['-xzf', path, '-C', work, 'package/bin/bun']);
    renameSync(join(work, 'package/bin/bun'), target);
  }
  if (sha256(readFileSync(target)) !== binaryHash)
    throw new Error(`Expected Linux x64 Bun ${version}, checksum mismatch`);
  chmodSync(target, 0o755);
}

if (process.argv.length > 3) throw new Error('Usage: bun run build:native [output-directory]');
const output = resolve(process.argv[2] ?? 'artifacts/native');
mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, '.build-'));
try {
  const dir = join(work, 'root');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  await installBun(work, join(dir, 'bin/bun'));
  await buildServer(join(dir, 'dist'), 'native');
  copyFileSync('ops/production/telemetry-native', join(dir, 'telemetry'));
  chmodSync(join(dir, 'telemetry'), 0o755);
  copyFileSync('ops/production/telemetry.yaml', join(dir, 'telemetry.yaml'));
  writeFileSync(join(dir, 'SHA256SUMS'), nativeChecksums(dir));
  const archive = join(work, filename);
  execFileSync(
    'tar',
    ['-czf', archive, '-C', dir, 'telemetry', 'telemetry.yaml', 'bin', 'dist', 'SHA256SUMS'],
    {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    },
  );
  const digest = sha256(readFileSync(archive)) + '  ' + filename + '\n';
  writeFileSync(archive + '.sha256', digest);
  for (const name of [filename, filename + '.sha256'])
    renameSync(join(work, name), join(output, name));
  console.log(join(output, filename));
  console.log(digest.trim());
} finally {
  rmSync(work, { recursive: true, force: true });
}
