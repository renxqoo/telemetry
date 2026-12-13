import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const bun = (globalThis as { Bun?: { YAML: { parse(source: string): unknown } } }).Bun!;
type Step = { id?: string; run?: string; env?: Record<string, string> };
const workflow = bun.YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  jobs: {
    verify: { outputs?: Record<string, string>; steps: Step[] };
    release: { steps: Step[] };
  };
};
const { verify, release } = workflow.jobs;
const publish = release.steps.find((step) => step.run)!;
const commit = 'a'.repeat(40);

const github = `
gh() {
  case "$1 $2" in
    "api "*/branches/main) echo "$GITHUB_SHA" ;;
    "api "*/git/matching-refs/tags/*) echo "$TAG_SHA" ;;
    "api "*/commits/*) echo "$GITHUB_SHA" ;;
    "release view")
      if [[ "$*" == *"--jq .url" ]]; then echo "https://example.com/$3"
      elif [[ "$STATE" == "published" || "$STATE" == "retry" ]]; then echo '{"isDraft":false}'
      elif [[ "$STATE" == "draft" ]]; then printf '{"isDraft":true,"targetCommitish":"%s"}' "$GITHUB_SHA"
      elif [[ "$STATE" == "foreign-draft" ]]; then echo '{"isDraft":true,"targetCommitish":"other"}'
      else return 1
      fi ;;
    "release create"|"release upload"|"release edit") printf '<%s>' "$@" ;;
    "release download") mkdir published && cp "$asset" "$asset.sha256" published/ ;;
    *) return 1 ;;
  esac
}
`;

function runRelease(version: unknown, state = 'new') {
  const cwd = mkdtempSync(join(tmpdir(), 'telemetry-github-'));
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version }));
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH!,
      GH_REPO: 'example/telemetry',
      GITHUB_SHA: commit,
      GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
      GITHUB_OUTPUT: join(cwd, 'output'),
      TAG_SHA: state === 'published' || state === 'conflict' ? 'b'.repeat(40) : '',
      STATE: state,
    };
    if (state === 'retry') env.TAG_SHA = commit;
    const step = verify.steps.find((item) => item.id === 'package_version')!;
    const result = spawnSync('bash', ['-ec', step.run!], { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) return result;
    const output = readFileSync(env.GITHUB_OUTPUT!, 'utf8').trim().split('=');
    expect(verify.outputs?.version).toBe('${{ steps.package_version.outputs.version }}');
    expect(publish.env?.PACKAGE_VERSION).toBe('${{ needs.verify.outputs.version }}');
    expect(output[0]).toBe('version');
    env.PACKAGE_VERSION = output[1]!;
    const asset = 'telemetry-linux-amd64.tar.gz';
    writeFileSync(join(cwd, 'SHA256SUMS'), 'checksums');
    writeFileSync(join(cwd, 'telemetry.yaml'), 'deployment: standalone');
    execFileSync('tar', ['-czf', asset, 'SHA256SUMS', 'telemetry.yaml'], { cwd });
    execFileSync('bash', ['-ec', 'sha256sum "$1" > "$1.sha256"', 'bash', asset], { cwd });
    return spawnSync('bash', ['-ec', github + publish.run], { cwd, env, encoding: 'utf8' });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test.each([
  ['0.1.0', true],
  ['1.12.34', true],
  ['1.2.3+linux-amd64', true],
  ['2.0.0-rc.1', false],
] as const)(
  'a verified package at %s publishes its version and targets the verified commit',
  (version, stable) => {
    const result = runRelease(version);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('<release><create><v' + version + '>');
    expect(result.stdout).toContain('<--title><Telemetry v' + version + '>');
    expect(result.stdout).toContain('<--target><' + commit + '>');
    expect(result.stdout).toContain(stable ? '<--latest>' : '<--prerelease>');
    if (!stable) expect(result.stdout).not.toContain('<--latest>');
  },
);

test.each(['published', 'retry'])('the %s case leaves a published version intact', (state) => {
  const result = runRelease('0.1.0', state);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('<release>');
});

test.each(['conflict', 'foreign-draft'])(
  'a %s belonging to another commit blocks publication',
  (state) => {
    const result = runRelease('0.1.0', state);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('<release>');
  },
);

test('retrying a matching draft finishes publishing under the package version', () => {
  const result = runRelease('0.1.0', 'draft');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('<release><upload><v0.1.0>');
  expect(result.stdout).toContain('<release><edit><v0.1.0>');
  expect(result.stdout).not.toContain('<create>');
});

test.each([
  undefined,
  'v1.0.0',
  '1.02.3',
  '1.2',
  '1.0.0-01',
  '1.0.0\nextra=1',
  'invalid\n1.0.0',
  7,
])('invalid package version %j cannot produce a release', (version) => {
  const result = runRelease(version);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('package.json');
  expect(result.stdout).not.toContain('<release>');
});
