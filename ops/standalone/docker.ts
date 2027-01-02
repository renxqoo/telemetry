import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { archiveImageId } from './image.js';
import { releaseIdentity } from './bundle.js';
import type { Deployment } from './release.js';

const manifest = releaseIdentity.extend({
  image: z.string().regex(/^oneaster-telemetry:standalone-[a-f0-9-]+$/),
});

function compose(app: Deployment, args: string[], print = false) {
  return execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      join(app.dir, 'env/release.env'),
      '-f',
      join(app.dir, 'compose.yml'),
      ...(app.config.server.geoip_db_path ? ['-f', join(app.dir, 'env/geoip.compose.json')] : []),
      ...args,
    ],
    {
      cwd: app.dir,
      encoding: 'utf8',
      stdio: ['ignore', print ? 'inherit' : 'pipe', 'inherit'],
      timeout: 180000,
    },
  );
}
function verifyImage(app: Deployment) {
  if (!app.release.image) throw new Error('Docker release missing image');
  const id = execFileSync(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', app.release.image],
    { encoding: 'utf8' },
  ).trim();
  if (id === app.release.id + ' linux/amd64') return;
  if (!/^sha256:[a-f0-9]{64} linux\/amd64$/.test(id))
    throw new Error('Invalid image identity or architecture');
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-image-'));
  try {
    const archive = join(dir, 'image.tar');
    execFileSync('docker', ['save', '-o', archive, app.release.image], { timeout: 120000 });
    if (archiveImageId(archive, app.release.image) !== app.release.id)
      throw new Error('Image identity mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const docker = {
  files: [
    'telemetry',
    'bun',
    'bootstrap.js',
    'migrate.js',
    'probe.js',
    'standalone.js',
    'compose.yml',
    'manifest.json',
  ],
  bun: 'bun',
  bootstrap: 'bootstrap.js',
  migrate: 'migrate.js',
  probe: 'probe.js',
  readRelease(dir: string) {
    return manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  },
  checkHost() {
    execFileSync('docker', ['info', '--format', '{{.OSType}}/{{.Architecture}}'], {
      timeout: 15000,
    });
    execFileSync('docker', ['compose', 'version'], { timeout: 15000 });
    execFileSync('systemctl', ['is-enabled', '--quiet', 'docker.service'], { timeout: 15000 });
  },
  checkNewProject() {
    if (
      execFileSync(
        'docker',
        ['ps', '-aq', '--filter', 'label=com.docker.compose.project=oneaster-telemetry'],
        { encoding: 'utf8' },
      ).trim()
    )
      throw new Error('Compose project already exists');
  },
  stage(app: Deployment, bundle: string, reuse: boolean) {
    if (!reuse)
      execFileSync('docker', ['load', '-i', join(bundle, 'image.tar.gz')], { stdio: 'inherit' });
    verifyImage(app);
    compose(app, ['--profile', 'jobs', 'config', '--quiet']);
  },
  verify: verifyImage,
  start(app: Deployment, force: boolean) {
    compose(
      app,
      [
        'up',
        '-d',
        '--no-build',
        '--pull',
        'never',
        '--wait',
        '--wait-timeout',
        '90',
        ...(force ? ['--force-recreate'] : []),
      ],
      true,
    );
  },
  stop(app: Deployment) {
    compose(app, ['stop'], true);
  },
  logs(app: Deployment) {
    compose(app, ['logs', '--tail', '100'], true);
  },
  status(app: Deployment) {
    compose(app, ['ps', '--all'], true);
  },
  maintain(app: Deployment) {
    return compose(app, ['run', '--rm', '--no-deps', '-T', 'maintainer']);
  },
};
