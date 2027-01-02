import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sha256 } from '../standalone/bundle.js';
import { archiveImageId } from '../standalone/image.js';

it('an image index and the classic engine identify the same amd64 config and reject tag or content drift', () => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-image-'));
  try {
    const archive = join(dir, 'image.tar');
    const tag = 'oneaster-telemetry:standalone-abc';
    const body = JSON.stringify({
      os: 'linux',
      architecture: 'amd64',
      config: { version: crypto.randomUUID() },
    });
    const digest = sha256(body);
    const config = digest + '.json';
    function pack(value: string, tags: string[]) {
      writeFileSync(
        join(dir, 'manifest.json'),
        JSON.stringify(tags.map((t) => ({ RepoTags: [t], Config: config }))),
      );
      writeFileSync(join(dir, config), value);
      execFileSync('tar', ['-cf', archive, '-C', dir, 'manifest.json', config]);
    }
    pack(body, [tag]);
    expect(archiveImageId(archive, tag)).toBe('sha256:' + digest);
    expect(() => archiveImageId(archive, 'other')).toThrow();
    pack(body, [tag, tag]);
    expect(() => archiveImageId(archive, tag)).toThrow();
    pack(body + ' ', [tag]);
    expect(() => archiveImageId(archive, tag)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
