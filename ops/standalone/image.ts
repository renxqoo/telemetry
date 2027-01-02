import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { sha256 } from './bundle.js';

export function archiveImageId(archive: string, tag: string) {
  const member = (name: string) => execFileSync('tar', ['-xOf', archive, name], { timeout: 30000 });
  const entries = z
    .array(z.object({ RepoTags: z.array(z.string()).nullish(), Config: z.string() }))
    .parse(JSON.parse(member('manifest.json').toString()));
  const matches = entries.filter((e) => e.RepoTags?.includes(tag));
  if (matches.length !== 1) throw new Error('Expected one image for release tag');
  const file = matches[0].Config;
  const match = /^(?:blobs\/sha256\/([a-f0-9]{64})|([a-f0-9]{64})\.json)$/.exec(file);
  if (!match) throw new Error('Invalid image config path');
  const bytes = member(file);
  const digest = sha256(bytes);
  if (digest !== (match[1] ?? match[2])) throw new Error('Image config checksum mismatch');
  z.object({ os: z.literal('linux'), architecture: z.literal('amd64') }).parse(
    JSON.parse(bytes.toString()),
  );
  return 'sha256:' + digest;
}
