import { buildServer } from './server-bundle.js';
import { build } from 'esbuild';
import { mkdir, writeFile, cp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
await rm('dist', { recursive: true, force: true });
await mkdir('dist/telemetry-sdk', { recursive: true });
await buildServer('dist', 'runtime');
const browser = await build({
  entryPoints: {
    browser: 'packages/sdk/src/browser.ts',
    'browser/analytics': 'packages/sdk/src/browser/analytics.ts',
    'browser/visual': 'packages/sdk/src/browser/visual.ts',
    'browser/replay': 'packages/sdk/src/browser/replay.ts',
  },
  outdir: 'dist/telemetry-sdk',
  bundle: true,
  external: ['@oneaster/telemetry/browser', '@oneaster/telemetry/browser/*'],
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true,
  metafile: true,
  banner: { js: "'use client';" },
});
const forbidden = Object.keys(browser.metafile?.inputs ?? {}).filter(
  (input) =>
    /node_modules\/(pg|hono)\//.test(input) ||
    /storage-postgres|sdk\/src\/tracing|node_modules\/@opentelemetry\//.test(input),
);
if (forbidden.length) throw new Error('Browser bundle includes server dependencies');
const browserPlugins = await build({
  entryPoints: ['packages/sdk/src/browser/plugins.ts'],
  outfile: 'dist/telemetry-sdk/browser/plugins.js',
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true,
  metafile: true,
  banner: { js: "'use client';" },
});
const forbiddenPlugins = Object.keys(browserPlugins.metafile?.inputs ?? {}).filter(
  (input) =>
    /node_modules\/(zod|react|pg|hono)\//.test(input) ||
    /storage-postgres|sdk\/src\/tracing|node_modules\/@opentelemetry\//.test(input),
);
if (forbiddenPlugins.length)
  throw new Error('Browser plugins bundle includes forbidden dependencies');
const serverEntries = await build({
  entryPoints: {
    analytics: 'packages/sdk/src/analytics.ts',
    requests: 'packages/sdk/src/requests.ts',
    'identity/server': 'packages/sdk/src/identity/server.ts',
    server: 'packages/sdk/src/server.ts',
    'next/server': 'packages/sdk/src/next/server.ts',
    'tracing/server': 'packages/sdk/src/tracing/server.ts',
  },
  outdir: 'dist/telemetry-sdk',
  bundle: true,
  platform: 'neutral',
  target: 'es2022',
  format: 'esm',
  packages: 'external',
  metafile: true,
});
for (const dependency of serverEntries.metafile.outputs['dist/telemetry-sdk/next/server.js']!
  .imports)
  if (isBuiltin(dependency.path))
    throw new Error('Next instrumentation depends on a Node.js builtin: ' + dependency.path);
const tracingImports =
  serverEntries.metafile?.outputs['dist/telemetry-sdk/tracing/server.js']?.imports.map(
    (entry) => entry.path,
  ) ?? [];
if (tracingImports.some((item) => item.startsWith('protobufjs')))
  throw new Error('SDK tracing bundle unexpectedly depends on protobufjs');
const clientEntries = await build({
  entryPoints: {
    react: 'packages/sdk/src/react.tsx',
    'next/client': 'packages/sdk/src/next/client.ts',
  },
  outdir: 'dist/telemetry-sdk',
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  packages: 'external',
  metafile: true,
});
const reactImports =
  clientEntries.metafile?.outputs['dist/telemetry-sdk/react.js']?.imports.map(
    (entry) => entry.path,
  ) ?? [];
if (reactImports.some((item) => item.startsWith('zod')))
  throw new Error('SDK react bundle unexpectedly depends on zod');
const declaration = spawnSync(
  process.execPath,
  ['node_modules/typescript/bin/tsc', '--project', 'tsconfig.build.json'],
  { stdio: 'inherit' },
);
if (declaration.status !== 0) throw new Error('Declaration build failed');
for (const name of ['sdk', 'protocol'])
  await cp(`dist/types/packages/${name}`, `dist/telemetry-sdk/types/packages/${name}`, {
    recursive: true,
  });
await cp('packages/sdk/README.md', 'dist/telemetry-sdk/README.md');
await cp('packages/sdk/VISUAL.md', 'dist/telemetry-sdk/VISUAL.md');
await cp('packages/sdk/TRACING.md', 'dist/telemetry-sdk/TRACING.md');
await cp('packages/protocol/proto', 'dist/telemetry-sdk/protocol-sources', { recursive: true });
const root = JSON.parse(await readFile('package.json', 'utf8')) as {
  dependencies: Record<string, string>;
};
const sdkManifest = JSON.parse(await readFile('packages/sdk/package.json', 'utf8')) as {
  version: string;
};
const zodRange = root.dependencies.zod.startsWith('^')
  ? root.dependencies.zod
  : `^${root.dependencies.zod}`;
const exports = Object.fromEntries(
  [
    'browser',
    'browser/analytics',
    'browser/plugins',
    'browser/visual',
    'browser/replay',
    'analytics',
    'requests',
    'identity/server',
    'server',
    'react',
    'next/client',
    'next/server',
    'tracing/server',
  ].map((entry) => [
    `./${entry}`,
    { types: `./types/packages/sdk/src/${entry}.d.ts`, import: `./${entry}.js` },
  ]),
);
await writeFile(
  'dist/telemetry-sdk/package.json',
  JSON.stringify(
    {
      name: '@oneaster/telemetry',
      version: sdkManifest.version,
      type: 'module',
      sideEffects: false,
      exports,
      dependencies: { zod: zodRange },
      peerDependencies: { react: '^19.0.0', next: '^16.0.0' },
      peerDependenciesMeta: { react: { optional: true }, next: { optional: true } },
    },
    null,
    2,
  ) + '\n',
);
await writeFile(
  'dist/build.json',
  JSON.stringify(
    {
      bun: process.versions.bun ?? process.version,
      browserBytes: browser.metafile.outputs['dist/telemetry-sdk/browser.js']!.bytes,
      visualBytes: browser.metafile.outputs['dist/telemetry-sdk/browser/visual.js']!.bytes,
      replayBytes: browser.metafile.outputs['dist/telemetry-sdk/browser/replay.js']!.bytes,
    },
    null,
    2,
  ) + '\n',
);
