import { forAllAsync } from '../../tests/support/property.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';

const run = promisify(execFile);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'reconcile-'));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});
const event = {
  project_id: '15acf3d1-ff97-45e2-b80c-b64405abd301',
  environment: 'production',
  service: 'private-service',
  source: 'browser',
  kind: 'event',
  id: '56a08531-a30d-40e6-bd82-57989c207b66',
};
const other = { ...event, kind: 'log', source: 'server' };
const receipt = { ...event, status: 'stored' };
async function source(name: string, rows: unknown[], extra: Record<string, unknown> = {}) {
  const file = join(root, name);
  await writeFile(file, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  await writeFile(
    file + '.manifest.json',
    JSON.stringify({
      schema_version: '1',
      format: 'ndjson',
      count: rows.length,
      complete: true,
      ...extra,
    }),
  );
  return file;
}
async function compare(expected: string, ack: string, ...actual: string[]) {
  const result = await run(
    process.execPath,
    [
      '--no-env-file',
      'scripts/reconcile.ts',
      '--expected',
      expected,
      '--ack',
      ack,
      ...actual.flatMap((path) => ['--actual', path]),
    ],
    { timeout: 6000 },
  ).then(
    (r) => ({ ...r, code: 0 }),
    (e: { code: number; stdout: string; stderr: string }) => e,
  );
  const raw = result.stdout + result.stderr;
  expect(raw).not.toContain(root);
  for (const secret of [event.project_id, event.service, event.id, 'secret@example.org'])
    expect(raw).not.toContain(secret);
  return { code: result.code, ...JSON.parse(raw) };
}
it('property: three-way reconciliation is invariant under row permutation and counts set differences independently of multiplicity', async () => {
  await forAllAsync(
    (rng) => {
      const draw = () =>
        rng.shuffle([0, ...Array.from({ length: rng.int(1, 16) }, () => rng.int(0, 7))]);
      return { plan: draw(), receipts: draw(), rows: draw() };
    },
    async ({ plan, receipts, rows }) => {
      const signal = (n: number) => ({ ...event, service: 'scope' + n });
      const expected = await source('expected', plan.map(signal));
      const ack = await source(
        'ack',
        receipts.map((n) => ({ ...signal(n), status: 'stored' })),
      );
      const actual = await source('actual', rows.map(signal));
      const difference = (a: number[], b: number[]) =>
        new Set(a.filter((n) => !b.includes(n))).size;
      const repeated = (a: number[]) => a.length - new Set(a).size;
      const report = await compare(expected, ack, actual);
      expect(report.totals).toMatchObject({
        expected: plan.length,
        acknowledged: receipts.length,
        stored: rows.length,
        duplicate_expected: repeated(plan),
        duplicate_ack: repeated(receipts),
        duplicate_stored: repeated(rows),
        missing: difference(plan, rows),
        unconfirmed: difference(plan, receipts),
        unexpected: difference(rows, plan),
        unexpected_ack: difference(receipts, plan),
        ack_without_storage: difference(receipts, rows),
        stored_without_ack: difference(rows, receipts),
      });
      const distinct = [...new Set(plan)];
      const same = [plan, receipts, rows].every(
        (items) => items.length === distinct.length && distinct.every((n) => items.includes(n)),
      );
      expect(report.consistent).toBe(same);
      const complete = await compare(
        await source('clean-plan', distinct.map(signal)),
        await source(
          'clean-ack',
          distinct.toReversed().map((n) => ({ ...signal(n), status: 'already_present' })),
        ),
        await source('clean-rows', distinct.toSorted((a, b) => a - b).map(signal)),
      );
      expect(complete).toMatchObject({ code: 0, consistent: true });
    },
    { seed: 814, runs: 10 },
  );
});

it('reports duplicates and missing or extra identities separately even when streams have equal sizes', async () => {
  const a = { ...event, kind: 'error' };
  const b = { ...event, environment: 'staging' };
  const expected = await source('plan', [event, other, a, a]);
  const ack = await source('ack', [
    receipt,
    receipt,
    { ...a, status: 'already_present' },
    { ...b, status: 'stored' },
  ]);
  const actual = await source('actual', [event, event, other, { ...event, service: 'another' }]);
  expect(await compare(expected, ack, actual)).toMatchObject({
    code: 1,
    consistent: false,
    totals: {
      expected: 4,
      acknowledged: 4,
      stored: 4,
      missing: 1,
      unconfirmed: 1,
      unexpected: 1,
      unexpected_ack: 1,
      duplicate_expected: 1,
      duplicate_ack: 1,
      duplicate_stored: 1,
      ack_without_storage: 2,
      stored_without_ack: 2,
    },
  });
});
it('accepts complete CLI exports and rows spanning multiple input chunks without emitting event details', async () => {
  const expected = await source('expected', [event, other]);
  const ack = await source('ack', [receipt, { ...other, status: 'already_present' }]);
  const a = await source(
    'events',
    [{ ...event, properties: { note: 'secret@example.org', text: '表'.repeat(42000) } }],
    { kind: 'events', pagination: 'live-pagination' },
  );
  const b = await source('logs', [{ ...other, level: 'INFO' }], { kind: 'logs' });
  expect(await compare(expected, ack, a, b)).toMatchObject({
    code: 0,
    consistent: true,
    totals: { expected: 2, acknowledged: 2, stored: 2 },
  });
});
it('never passes incomplete exports, unknown receipts, invalid identities, empty runs or oversize records', async () => {
  const plan = await source('expected', [event]);
  const ack = await source('ack', [receipt]);
  for (const incomplete of [
    { complete: false },
    { count: 2 },
    { next_cursor: 'secret@example.org' },
    { next_after_seq: 0 },
    { format: 'csv' },
  ]) {
    const actual = await source('actual', [event], incomplete);
    expect((await compare(plan, ack, actual)).code).toBe(2);
  }
  for (const invalid of [
    { ...event, id: 'secret@example.org' },
    { ...event, next_after: 'nonterminal' },
    { ...event, raw: 'x'.repeat(1048576) },
  ]) {
    expect((await compare(plan, ack, await source('actual', [invalid]))).code).toBe(2);
  }
  const actual = await source('query', [event]);
  expect(
    (await compare(plan, await source('invalid', [{ ...receipt, status: 'unknown' }]), actual))
      .code,
  ).toBe(2);
  expect(
    (await compare(await source('p', []), await source('a', []), await source('r', []))).code,
  ).toBe(2);
});
it('identity includes trace and span IDs and the recording sequence', async () => {
  const scope = {
    project_id: event.project_id,
    environment: event.environment,
    service: event.service,
  };
  const span = {
    ...scope,
    kind: 'span',
    source: 'server',
    trace_id: '1'.repeat(32),
    span_id: '1'.repeat(16),
  };
  const replay = { ...scope, kind: 'replay', source: 'browser', replay_id: event.id, seq: 0 };
  const expected = await source('plan', [span, replay]);
  const ack = await source('ack', [
    { ...span, status: 'accepted' },
    { ...replay, status: 'stored' },
  ]);
  const actual = await source('actual', [
    { ...scope, kind: 1, trace_id: '2'.repeat(32), span_id: span.span_id },
    { ...replay, seq: 1 },
  ]);
  expect(await compare(expected, ack, actual)).toMatchObject({
    code: 1,
    totals: { missing: 2, unexpected: 2, ack_without_storage: 2 },
  });
});
it('accepts the CLI errors manifest for an error-only result', async () => {
  const error = { ...event, kind: 'error' };
  const expected = await source('expected', [error]);
  const ack = await source('ack', [{ ...error, status: 'stored' }]);
  const actual = await source('errors', [error], { kind: 'errors', pagination: 'live-pagination' });
  expect((await compare(expected, ack, actual)).code).toBe(0);
});
it('does not collapse project IDs that the collector stores as distinct text keys', async () => {
  const plan = await source('plan', [event]);
  const ack = await source('receipts', [receipt]);
  const rows = await source('rows', [{ ...event, project_id: event.project_id.toUpperCase() }]);
  expect(await compare(plan, ack, rows)).toMatchObject({
    code: 1,
    project_count: 2,
    totals: { missing: 1, unexpected: 1 },
  });
});
it('rejects conflicting pagination metadata even when all IDs match', async () => {
  const plan = await source('plan', [event]);
  const ack = await source('receipts', [receipt]);
  const rows = await source('rows', [event], { pagination: { next_cursor: 'pending' } });
  expect((await compare(plan, ack, rows)).code).toBe(2);
});
