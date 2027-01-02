import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { samples, arb, forAllAsync } from '../../tests/support/property.js';

const checker = fileURLToPath(new URL('../check-architecture.ts', import.meta.url));
const names = {
  admin: '@oneaster/telemetry-admin',
  protocol: '@oneaster/telemetry-protocol',
  sdk: '@oneaster/telemetry',
  application: '@oneaster/telemetry-application',
  'storage-contract': '@oneaster/storage-contract',
  'storage-postgres': '@oneaster/storage-postgres',
  cli: '@oneaster/telemetry-cli',
};
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'telemetry-architecture-'));
  await Promise.all(
    Object.entries(names).map(async ([module, name]) => {
      const root = join(directory, module === 'admin' ? 'apps' : 'packages', module);
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'package.json'), JSON.stringify({ name }));
    }),
  );
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
async function check(module: string, source: string, file = 'probe.ts') {
  const fullPath = join(directory, module === 'admin' ? 'apps' : 'packages', module, 'src', file);
  await mkdir(join(fullPath, '..'), { recursive: true });
  await writeFile(fullPath, source);
  return spawnSync('bun', ['run', checker], { cwd: directory, encoding: 'utf8', timeout: 3000 });
}

it('rejects backend dependencies in admin components', async () => {
  const result = await check('admin', "import { readFile } from 'node:fs';", 'view.tsx');
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('admin browser code imports node:fs');
});

it.each([
  ['named', "import { createCollector } from '@oneaster/telemetry-application';"],
  ['side-effect', "import '@oneaster/telemetry-application';"],
  ['dynamic', "await import('@oneaster/telemetry-application');"],
  ['require', "const app = require('@oneaster/telemetry-application');"],
  ['subpath', "import { startService } from '@oneaster/telemetry-application/runtime';"],
  ['re-export', "export { createCollector } from '@oneaster/telemetry-application';"],
  ['type-import', "type Config = import('@oneaster/telemetry-application').Configuration;"],
  ['template', 'await import(`@oneaster/telemetry-application`);'],
  ['relative side-effect', "import '../../application/src/index.js';"],
])(
  'regression: architecture checks must reject forbidden SDK %s dependencies',
  async (_name, source) => {
    const result = await check('sdk', source);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('forbidden dependency');
  },
);

it('property: forbidden dependencies track each manifest rename across static and dynamic import forms', async () => {
  await forAllAsync(
    arb.record({
      scope: arb.string('abcdefghijklmnopqrstuvwxyz', 5, 9),
      name: arb.string('abcdefghijklmnopqrstuvwxyz', 5, 11),
    }),
    async ({ scope, name }) => {
      const pkg = `@${scope}/${name}`;
      await writeFile(
        join(directory, 'packages/application/package.json'),
        JSON.stringify({ name: pkg }),
      );
      const forms = [
        `import { createCollector } from "${pkg}/named";`,
        `import "${pkg}/side-effect";`,
        `await import('${pkg}/dynamic');`,
        `const application = require("${pkg}/required");`,
        `export { createCollector } from "${pkg}/re-export";`,
        `type Config = import("${pkg}/type").Configuration;`,
        'await import(`' + pkg + '/template`);',
        'import "../../application/src/index.js";',
        `const text = "from '${pkg}/only-text'";`,
      ];
      const result = await check('sdk', forms.join('\n'));
      expect(result.status).not.toBe(0);
      for (const suffix of [
        'named',
        'side-effect',
        'dynamic',
        'required',
        're-export',
        'type',
        'template',
      ])
        expect(result.stderr).toContain(`forbidden dependency ${pkg}/${suffix}`);
      expect(result.stderr).toContain('forbidden dependency ../../application/src/index.js');
      expect(result.stderr).not.toContain('only-text');
    },
    { seed: 822, runs: 8 },
  );
});

it('ignores regular expressions and template text while checking real imports', async () => {
  const result = await check(
    'sdk',
    [
      String.raw`const pattern = /\s*at\s+/;`,
      "const example = `from '@oneaster/telemetry-application'`;",
    ].join('\n'),
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Architecture boundaries passed');
});

it.each([
  ...samples(
    7073,
    6,
    (rng) =>
      'import {createServerClient as client_' + arb.hex(6)(rng) + "} from './server-client.js';",
  ),
  "import { createServerClient } from './server-client.js';",
  "export { createServerClient } from './server-client.js';",
  "await import('./server-client.js');",
])(
  'property: browser-reachable SDK modules reject internal server-client references %s',
  async (source) => {
    const result = await check('sdk', source, 'browser.ts');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('server-client');
  },
);

it.each([
  ['sdk', "import { parseEnvelope } from '@oneaster/telemetry-protocol';", 'probe.ts'],
  ['application', "import type { TelemetryStore } from '@oneaster/storage-contract';", 'probe.ts'],
  ['storage-postgres', "import { StoreError } from '@oneaster/storage-contract';", 'probe.ts'],
  ['sdk', "import { AsyncLocalStorage } from 'node:async_hooks';", 'server.ts'],
  ['sdk', "import { AsyncLocalStorage } from 'node:async_hooks';", 'next/server.ts'],
  ['sdk', "import { createHash } from 'node:crypto';", 'identity/server.ts'],
  ['sdk', "import { AsyncLocalStorage } from 'node:async_hooks';", 'tracing/server.ts'],
  ['sdk', 'const example = "from \'@oneaster/telemetry-application\'";', 'probe.ts'],
])('allows the current %s boundary for %s', async (module, source, file) => {
  const result = await check(module, source, file);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Architecture boundaries passed');
});

it.each([
  ['browser importing node', 'sdk', "import crypto from 'node:crypto';", 'browser.ts'],
  [
    'browser importing tracing',
    'sdk',
    "import { createTracer } from './tracing/server.js';",
    'browser.ts',
  ],
  ['next/client importing node', 'sdk', "import fs from 'node:fs';", 'next/client.ts'],
  [
    'cross-module private test import',
    'sdk',
    "import '../../protocol/src/__test__/helper.js';",
    '__test__/cross.test.ts',
  ],
  ['server sdk importing pg', 'sdk', "import pg from 'pg';", 'server.ts'],
  ['tracing server sdk importing hono', 'sdk', "import { Hono } from 'hono';", 'tracing/server.ts'],
])('rejects %s boundary violations', async (_name, module, source, file) => {
  const result = await check(module, source, file);
  expect(result.status).not.toBe(0);
});

it('property: every browser SDK entry rejects bare builtins and relative or exported server entries', async () => {
  const references = [
    'fs/promises',
    'async_hooks',
    'node:crypto',
    'bun',
    'bun:sqlite',
    './server.js',
    './next/server.js',
    './identity/server.js',
    './tracing/server.js',
    `${names.sdk}/server`,
    `${names.sdk}/next/server`,
    `${names.sdk}/identity/server`,
    `${names.sdk}/tracing/server`,
  ];
  const manifest = JSON.parse(
    await readFile(new URL('../../packages/sdk/package.json', import.meta.url), 'utf8'),
  ) as {
    exports: Record<string, string>;
  };
  const browserEntries = Object.entries(manifest.exports).filter(
    ([entry]) => !entry.endsWith('/server'),
  );
  expect(browserEntries.map(([name]) => name)).toEqual(
    expect.arrayContaining(['./browser', './react', './next/client']),
  );
  for (const [, target] of browserEntries) {
    const file = relative('src', target);
    const referencesFromFile = references.map((reference) => {
      if (!reference.startsWith('./')) return reference;
      const path = relative(dirname(file), reference);
      return path.startsWith('.') ? path : './' + path;
    });
    const source = referencesFromFile.map((reference) => `import ${JSON.stringify(reference)};`);
    const dynamic = samples(7107, 1, (rng) =>
      rng.shuffle(referencesFromFile).slice(0, rng.int(2, 5)),
    )[0]!;
    const imports = await check(
      'sdk',
      dynamic.map((name) => 'await import(' + JSON.stringify(name) + ');').join('\n'),
      file,
    );
    expect(imports.status).not.toBe(0);
    for (const name of dynamic)
      expect(imports.stderr).toContain('SDK browser graph imports ' + name);
    const result = await check('sdk', source.join('\n'), file);
    expect(result.status).not.toBe(0);
    for (const reference of referencesFromFile)
      expect(result.stderr).toContain(
        `${join('packages/sdk/src', file)}: SDK browser graph imports ${reference}`,
      );
  }
});

it.each([
  ['protocol', "import { createServerClient } from '@oneaster/telemetry';"],
  ['application', "import { createPostgresStore } from '@oneaster/storage-postgres';"],
  ['cli', "import { createCollector } from '@oneaster/telemetry-application';"],
])('rejects forbidden cross-package dependencies from %s', async (module, source) => {
  const result = await check(module, source);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('forbidden dependency');
});
