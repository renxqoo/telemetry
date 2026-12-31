import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StoredEvent } from '../../../protocol/src/types.js';
import { withBuildArtifacts } from '../artifacts.js';
import { runCli, symbolicateEvent } from '../index.js';
import { sampleCases, arb, forAllAsync } from '../../../../tests/support/property.js';

describe('CLI property invariants and bug regressions', () => {
  it('property: uppercase and v1-v8 project UUIDs pass stored-event validation while year 0000 instants reject', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-prop-'));
    try {
      await writeFile(
        join(dir, '.telemetry-build.json'),
        JSON.stringify({ service: 'web', release: '1', build_id: 'b1', files: {} }),
      );
      await forAllAsync(
        arb.record({
          projectId: arb.uuidAnyVersion(true),
          eventId: arb.uuidV4(false),
        }),
        async ({ projectId, eventId }) => {
          const validEvent: StoredEvent = {
            id: eventId,
            occurred_at: '2026-11-01T00:00:00.000Z',
            kind: 'event',
            name: 'model_viewed',
            properties: {},
            clock_skew_ms: 5,
            project_id: projectId,
            environment: 'production',
            service: 'web',
            source: 'server',
            release: '1',
            build_id: 'b1',
            received_at: '2026-11-01T00:00:00.005Z',
            retain_until: '2026-12-01T00:00:00.005Z',
            policy_version: '1',
          };
          const out = await symbolicateEvent(validEvent, dir);
          expect(out.project_id).toBe(projectId);
          await expect(
            symbolicateEvent({ ...validEvent, received_at: '0000-01-01T00:00:00.000Z' }, dir),
          ).rejects.toThrow();
        },
        { seed: 601, runs: 50 },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('property: 5xx failover is bounded to one round across endpoints, 4xx/429 stops immediately, and every failed body is cancelled', async () => {
    await forAllAsync(
      arb.record({
        endpointCount: arb.int(2, 6),
        failStatus: arb.constantFrom(500, 502, 503, 504),
        terminalStatus: arb.constantFrom(400, 401, 403, 404, 429),
        healthyIndex: arb.int(0, 5),
        allFail: arb.boolean(),
      }),
      async ({ endpointCount, failStatus, terminalStatus, healthyIndex, allFail }) => {
        const endpoints = Array.from({ length: endpointCount }, (_, i) => `https://q${i}.example`);
        const good = healthyIndex % endpointCount;
        let cancelled = 0;
        let attempts = 0;
        const makeBody = () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{}'));
            },
            cancel() {
              cancelled++;
            },
          });
        const stdout: string[] = [];
        const statusOk = await runCli(['doctor'], {
          env: {
            TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
            TELEMETRY_ENDPOINTS: endpoints.join(','),
          },
          stdout: (t) => {
            stdout.push(t);
          },
          stderr: () => undefined,
          fetch: async (url) => {
            const href = url instanceof URL ? url.href : (url as string);
            const idx = endpoints.findIndex((ep) => href.startsWith(ep));
            attempts++;
            if (allFail || idx < good) return new Response(makeBody(), { status: failStatus });
            return Response.json({
              api_version: '1',
              project_id: '11111111-1111-4111-8111-111111111111',
            });
          },
        });
        expect(statusOk).toBe(allFail ? 1 : 0);
        expect(attempts).toBe(allFail ? endpointCount : good + 1);
        expect(cancelled).toBe(allFail ? endpointCount : good);
        let stopAttempts = 0;
        let stopCancelled = 0;
        const statusStop = await runCli(['doctor'], {
          env: {
            TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
            TELEMETRY_ENDPOINTS: endpoints.join(','),
          },
          stdout: () => undefined,
          stderr: () => undefined,
          fetch: async () => {
            stopAttempts++;
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('err'));
                },
                cancel() {
                  stopCancelled++;
                },
              }),
              { status: terminalStatus },
            );
          },
        });
        expect(statusStop).toBe(1);
        expect(stopAttempts).toBe(1);
        expect(stopCancelled).toBe(1);
      },
      { seed: 602, runs: 40 },
    );
  });

  it('property: an occupied manifest never creates an output or triggers a request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-manifest-'));
    try {
      await forAllAsync(
        arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 3, 12),
        async (name) => {
          const output = join(directory, name);
          const manifest = `${output}.manifest.json`;
          await writeFile(manifest, name);
          const result = await runCli(
            [
              'export',
              '--environment',
              'production',
              '--from',
              '2026-11-01T00:00:00.000Z',
              '--to',
              '2026-11-01T12:00:00.000Z',
              '--out',
              output,
            ],
            {
              env: {
                TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://query.example',
              },
              stdout: () => undefined,
              stderr: () => undefined,
              fetch: async () => {
                throw new Error('export requested data before reserving both files');
              },
            },
          );
          expect(result).toBe(1);
          await expect(lstat(output)).rejects.toMatchObject({ code: 'ENOENT' });
          expect(await readFile(manifest, 'utf8')).toBe(name);
        },
        { seed: 605, runs: 20 },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('property: interrupted successful response bodies fail over, while complete malformed JSON stays terminal', async () => {
    await forAllAsync(
      arb.record({ broken: arb.int(1, 4), chunks: arb.int(1, 5), malformed: arb.boolean() }),
      async ({ broken, chunks, malformed }) => {
        const endpoints = Array.from(
          { length: broken + 1 },
          (_, index) => `https://q${index}.example`,
        );
        const attempts: string[] = [];
        const code = await runCli(['doctor'], {
          env: {
            TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
            TELEMETRY_ENDPOINTS: endpoints.join(','),
          },
          stdout: () => undefined,
          stderr: () => undefined,
          fetch: async (input) => {
            if (!(input instanceof URL)) throw new Error('Expected URL');
            attempts.push(input.origin);
            if (attempts.length === endpoints.length)
              return Response.json({
                api_version: '1',
                project_id: '11111111-1111-4111-8111-111111111111',
              });
            if (malformed) return new Response('{'.repeat(chunks));
            let remaining = chunks;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (remaining-- > 0) controller.enqueue(Uint8Array.of(123));
                  else
                    controller.error(
                      new TypeError('Response connection ended before the complete body'),
                    );
                },
              }),
            );
          },
        });
        expect(code).toBe(malformed ? 1 : 0);
        expect(attempts).toEqual(malformed ? endpoints.slice(0, 1) : endpoints);
      },
      { seed: 606, runs: 24 },
    );
  });

  it('property: --cursor is forwarded on events/errors list and rejected on export', async () => {
    await forAllAsync(
      arb.record({
        kind: arb.constantFrom('events', 'errors'),
        cursor: arb.string(
          'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-',
          8,
          24,
        ),
      }),
      async ({ kind, cursor }) => {
        const seen: string[] = [];
        const code = await runCli([kind, 'list', '--environment', 'prod', '--cursor', cursor], {
          env: {
            TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
            TELEMETRY_ENDPOINTS: 'https://q.example',
          },
          stdout: () => undefined,
          stderr: () => undefined,
          fetch: async (url) => {
            seen.push(url instanceof URL ? url.href : (url as string));
            return Response.json({ items: [], next_cursor: null });
          },
        });
        expect(code).toBe(0);
        expect(new URL(seen[0]!).searchParams.get('cursor')).toBe(cursor);
        const exportCode = await runCli(
          [
            'export',
            '--environment',
            'prod',
            '--from',
            '2026-11-01T00:00:00.000Z',
            '--to',
            '2026-11-02T00:00:00.000Z',
            '--out',
            '/tmp/unused',
            '--cursor',
            cursor,
          ],
          {
            env: {
              TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
              TELEMETRY_ENDPOINTS: 'https://q.example',
            },
            stdout: () => undefined,
            stderr: () => undefined,
            fetch: async () => Response.json({}),
          },
        );
        expect(exportCode).toBe(2);
      },
      { seed: 603, runs: 30 },
    );
  });

  it('property: withBuildArtifacts rejects parent traversal, absolute paths, and symlink escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-artifacts-'));
    const outside = await mkdtemp(join(tmpdir(), 'cli-outside-'));
    try {
      const secretFile = join(outside, 'secret.map');
      await writeFile(secretFile, '{}');
      await symlink(secretFile, join(root, 'escape.map'));
      await forAllAsync(
        arb.constantFrom(
          '../outside.map',
          '../../etc/passwd',
          '/etc/passwd',
          'escape.map',
          'a/../../secret.map',
        ),
        async (badPath) => {
          await expect(
            withBuildArtifacts(root, async (read) => read(badPath, 1024)),
          ).rejects.toThrow();
        },
        { seed: 604, runs: 15 },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('property: CLI trims TELEMETRY_ENDPOINTS, enforces strict UUIDv4 on get, reports >8MiB body distinctly, rejects all-zero trace/span IDs, and caps symbolicate input size', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-hardening-'));
    try {
      const oversized = join(dir, 'huge.json');
      await writeFile(oversized, 'x'.repeat(1024 * 1024 + 10));
      let symStderr = '';
      const symCode = await runCli(['symbolicate', '--input', oversized, '--build-dir', dir], {
        stdout: () => undefined,
        stderr: (text) => {
          symStderr += text;
        },
      });
      expect(symCode).toBe(2);
      expect(symStderr).toContain('Invalid stored input event.');

      await forAllAsync(
        arb.record({
          spaces: arb.int(1, 3),
          badId: arb.constantFrom(
            '11111111-1111-1111-8111-111111111111',
            '11111111-1111-4111-0111-111111111111',
            'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
            'not-a-uuid',
          ),
        }),
        async ({ spaces, badId }) => {
          const pad = ' '.repeat(spaces);
          const seen: string[] = [];
          const okCode = await runCli(['doctor'], {
            env: {
              TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
              TELEMETRY_ENDPOINTS: `${pad}https://a.example${pad},${pad}https://b.example${pad}`,
            },
            stdout: () => undefined,
            stderr: () => undefined,
            fetch: async (url) => {
              seen.push(url instanceof URL ? url.href : (url as string));
              return Response.json({
                api_version: '1',
                project_id: '11111111-1111-4111-8111-111111111111',
              });
            },
          });
          expect(okCode).toBe(0);
          expect(seen).toEqual(['https://a.example/v1/doctor']);

          const badGetCode = await runCli(
            [
              'events',
              'get',
              '--environment',
              'prod',
              '--service',
              'web',
              '--source',
              'server',
              '--id',
              badId,
            ],
            {
              env: {
                TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://a.example',
              },
              stdout: () => undefined,
              stderr: () => undefined,
              fetch: async () => Response.json({}),
            },
          );
          expect(badGetCode).toBe(2);

          let zeroStderr = '';
          const zeroTraceCode = await runCli(['traces', 'list', '--environment', 'prod'], {
            env: {
              TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
              TELEMETRY_ENDPOINTS: 'https://a.example',
            },
            stdout: () => undefined,
            stderr: (text) => {
              zeroStderr += text;
            },
            fetch: async () =>
              Response.json({
                items: [
                  {
                    trace_id: '0'.repeat(32),
                    span_id: '0'.repeat(16),
                    environment: 'prod',
                    service: 'web',
                    received_at: '2026-11-01T00:00:00.000Z',
                    duration_ns: '1',
                    attributes: [],
                    events: [],
                    links: [],
                  },
                ],
                next_cursor: null,
                scope: 'authorized_services',
                consistency: 'primary_committed',
                pagination: 'live-pagination',
                range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
                query_id: 'q1',
              }),
          });
          expect(zeroTraceCode).toBe(1);
          expect(zeroStderr).toContain('invalid trace page');
        },
        { seed: 607, runs: 8 },
      );

      let bigStderr = '';
      const bigCode = await runCli(['doctor'], {
        env: {
          TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
          TELEMETRY_ENDPOINTS: 'https://a.example',
        },
        stdout: () => undefined,
        stderr: (text) => {
          bigStderr += text;
        },
        fetch: async () => new Response('a'.repeat(8 * 1024 * 1024 + 1)),
      });
      expect(bigCode).toBe(1);
      expect(bigStderr).toContain('Response exceeded maximum size.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('property: requestRawText stops immediately on HTTP 429 without rotating endpoints', async () => {
    await forAllAsync(
      arb.record({
        endpointCount: arb.int(2, 5),
        retryAfter: arb.int(1, 30),
      }),
      async ({ endpointCount, retryAfter }) => {
        const endpoints = Array.from({ length: endpointCount }, (_, i) => `https://q${i}.example`);
        let attempts = 0;
        const code = await runCli(
          [
            'analytics',
            'sql',
            '--environment',
            'production',
            '--sql',
            'SELECT name FROM telemetry_events',
            '--format',
            'csv',
          ],
          {
            env: {
              TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
              TELEMETRY_ENDPOINTS: endpoints.join(','),
            },
            stdout: () => undefined,
            stderr: () => undefined,
            fetch: async () => {
              attempts += 1;
              return new Response('rate_limited', {
                status: 429,
                headers: { 'retry-after': String(retryAfter) },
              });
            },
          },
        );
        expect(code).toBe(1);
        expect(attempts).toBe(1);
      },
      { seed: 608, runs: 25 },
    );
  });

  it('property: import computes exact envelope bytes, splits duplicate IDs across batches, and reports real acknowledged counts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-import-prop-'));
    const properties = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`padding${index}`, 'x'.repeat(238)]),
    );
    let exercisedByteLimit = false;
    try {
      await forAllAsync(
        arb.record({
          uniqueCount: arb.constantFrom(2, 6, 10, 19, 24),
          dupCount: arb.int(1, 4),
          batchSize: arb.constantFrom(2, 6, 18, 20),
        }),
        async ({ uniqueCount, dupCount, batchSize }) => {
          const lines: string[] = [];
          const uniqueIds = Array.from({ length: uniqueCount }, () => crypto.randomUUID());
          for (const id of uniqueIds) {
            lines.push(
              JSON.stringify({
                id,
                occurred_at: '2026-11-01T00:00:00.000Z',
                kind: 'event',
                name: 'checkout_done',
                properties,
              }),
            );
          }
          for (let i = 0; i < dupCount; i += 1) {
            lines.push(
              JSON.stringify({
                id: uniqueIds[i % uniqueIds.length]!,
                occurred_at: '2026-11-01T00:00:00.000Z',
                kind: 'event',
                name: 'checkout_done',
                properties,
              }),
            );
          }
          const filePath = join(dir, `events-${crypto.randomUUID()}.ndjson`);
          await writeFile(filePath, `${lines.join('\n')}\n`);
          const seenStored = new Set<string>();
          let stdout = '';
          const code = await runCli(
            [
              'import',
              '--file',
              filePath,
              '--environment',
              'production',
              '--service',
              'api',
              '--batch_size',
              String(batchSize),
            ],
            {
              env: {
                TELEMETRY_TOKEN: `writer.${'w'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://collector.example',
              },
              stdout: (text) => {
                stdout += text;
              },
              stderr: () => undefined,
              fetch: async (_url, init) => {
                const raw = typeof init?.body === 'string' ? init.body : '';
                expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(32 * 1024);
                const body = JSON.parse(raw) as { events: { id: string }[] };
                const idsInBatch = body.events.map((e) => e.id);
                expect(new Set(idsInBatch).size).toBe(idsInBatch.length);
                const acknowledged = idsInBatch.map((id) => {
                  const already = seenStored.has(id);
                  seenStored.add(id);
                  return {
                    id,
                    status: already ? 'already_present' : 'stored',
                    received_at: '2026-11-01T00:00:00.000Z',
                    retain_until: '2026-12-01T00:00:00.000Z',
                  };
                });
                return Response.json({
                  request_id: '00000000-0000-4000-8000-000000000001',
                  project_id: '11111111-1111-4111-8111-111111111111',
                  environment: 'production',
                  source: 'server',
                  service: 'api',
                  acknowledged,
                });
              },
            },
          );
          expect(code).toBe(0);
          const summary = JSON.parse(stdout) as {
            total_events: number;
            accepted: number;
            duplicate: number;
            rejected: number;
          };
          expect(summary.total_events).toBe(uniqueCount + dupCount);
          expect(summary.accepted).toBe(uniqueCount);
          expect(summary.duplicate).toBe(dupCount);
          expect(summary.rejected).toBe(0);
          exercisedByteLimit ||= batchSize >= 16 && uniqueCount >= 16;
        },
        { seed: 609, runs: 20 },
      );
      expect(exercisedByteLimit).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(sampleCases(7063, 3, arb.int(3, 15), 2))(
    'property: import cannot report success without a complete receipt for the submitted batch (%i)',
    async (size) => {
      const dir = await mkdtemp(join(tmpdir(), 'cli-import-receipts-'));
      try {
        const identity = {
          request_id: '00000000-0000-4000-8000-000000000001',
          project_id: '11111111-1111-4111-8111-111111111111',
          source: 'server',
          environment: 'production',
          service: 'api',
        };
        const events = Array.from({ length: size }, () => ({
          id: crypto.randomUUID(),
          occurred_at: '2026-11-01T00:00:00.000Z',
          kind: 'event',
          name: 'checkout_done',
          properties: {},
        }));
        const acknowledged = events.map(({ id }) => ({
          id,
          status: 'stored',
          received_at: '2026-11-01T00:00:00.000Z',
          retain_until: '2026-12-01T00:00:00.000Z',
        }));
        const file = join(dir, 'events.ndjson');
        await writeFile(file, events.map((event) => JSON.stringify(event)).join('\n'));
        const cases = [
          { payload: { ...identity, acknowledged: acknowledged.toReversed() }, valid: true },
          { payload: { ...identity, acknowledged: [] } },
          {
            payload: {
              ...identity,
              acknowledged: [acknowledged[0], acknowledged[0], ...acknowledged.slice(2)],
            },
          },
          {
            payload: {
              ...identity,
              acknowledged: [
                { ...acknowledged[0], id: crypto.randomUUID() },
                ...acknowledged.slice(1),
              ],
            },
          },
          { payload: { ...identity, service: 'other', acknowledged } },
          { payload: { ...identity, source: 'browser', acknowledged } },
          {
            payload: {
              ...identity,
              acknowledged: [
                { ...acknowledged[0], retain_until: acknowledged[0]!.received_at },
                ...acknowledged.slice(1),
              ],
            },
          },
          {
            payload: {
              ...identity,
              dry_run: true,
              valid: true,
              accepted_count: size,
              rejected_count: 0,
              projected_events: events,
              errors: [],
            },
            dryRun: true,
            valid: true,
          },
          { payload: { accepted_count: size, rejected_count: 0 }, dryRun: true },
          {
            payload: {
              ...identity,
              dry_run: true,
              valid: true,
              accepted_count: 1,
              rejected_count: 0,
              projected_events: [events[0]],
              errors: [],
            },
            dryRun: true,
          },
          { status: 429 },
        ];
        for (const { payload, status, dryRun, valid } of cases) {
          let calls = 0;
          let output = '';
          const code = await runCli(
            [
              'import',
              '--file',
              file,
              '--environment',
              'production',
              '--service',
              'api',
              ...(dryRun ? ['--dry_run', 'true'] : []),
            ],
            {
              env: {
                TELEMETRY_TOKEN: `writer.${'w'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://collector.example',
              },
              fetch: async () => {
                calls += 1;
                return status
                  ? new Response(null, { status, headers: { 'retry-after': '10' } })
                  : Response.json(payload);
              },
              stdout: (line) => {
                output += line;
              },
              stderr: () => undefined,
            },
          );
          expect(calls).toBe(1);
          expect(code).toBe(valid ? 0 : 1);
          if (valid)
            expect(JSON.parse(output)).toMatchObject({ accepted: size, duplicate: 0, rejected: 0 });
          else expect(output).toBe('');
        }
        for (const spelling of ['TRUE', '1', 'yes']) {
          const code = await runCli(
            [
              'import',
              '--file',
              file,
              '--environment',
              'production',
              '--service',
              'api',
              '--dry_run',
              spelling,
            ],
            {
              env: {
                TELEMETRY_TOKEN: `writer.${'w'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://collector.example',
              },
              fetch: async () => {
                throw new Error('invalid dry-run input must not send a request');
              },
              stdout: () => undefined,
              stderr: () => undefined,
            },
          );
          expect(code).toBe(2);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('property: export detects cyclic cursors and terminates with exit code 3 instead of looping', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-cycle-prop-'));
    try {
      await forAllAsync(
        arb.int(1, 4),
        async (cycleLen) => {
          const outPath = join(dir, `cycle-${crypto.randomUUID()}.ndjson`);
          const cursors = Array.from({ length: cycleLen }, (_, i) => `cursor_ring_${i}`);
          let calls = 0;
          const code = await runCli(
            [
              'export',
              '--environment',
              'production',
              '--from',
              '2026-11-01T00:00:00.000Z',
              '--to',
              '2026-11-02T00:00:00.000Z',
              '--out',
              outPath,
            ],
            {
              env: {
                TELEMETRY_TOKEN: `reader.${'r'.repeat(32)}`,
                TELEMETRY_ENDPOINTS: 'https://query.example',
              },
              stdout: () => undefined,
              stderr: () => undefined,
              fetch: async () => {
                const nextCursor = cursors[calls % cycleLen]!;
                calls += 1;
                if (calls > cycleLen + 5) throw new Error('infinite cursor loop');
                return Response.json({
                  items: [
                    {
                      id: crypto.randomUUID(),
                      occurred_at: '2026-11-01T00:00:00.000Z',
                      kind: 'event',
                      name: 'e',
                      properties: {},
                      clock_skew_ms: 0,
                      project_id: '11111111-1111-4111-8111-111111111111',
                      environment: 'production',
                      service: 'web',
                      source: 'server',
                      release: '1',
                      build_id: 'b1',
                      received_at: '2026-11-01T00:00:00.000Z',
                      retain_until: '2026-12-01T00:00:00.000Z',
                      policy_version: '1',
                    },
                  ],
                  next_cursor: nextCursor,
                  scope: 'authorized_services',
                  consistency: 'primary_committed',
                  pagination: 'live-pagination',
                  range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
                  query_id: 'q1',
                });
              },
            },
          );
          expect(code).toBe(3);
          expect(calls).toBe(cycleLen + 1);
          const manifest = JSON.parse(await readFile(`${outPath}.manifest.json`, 'utf8')) as {
            complete: boolean;
          };
          expect(manifest.complete).toBe(false);
        },
        { seed: 610, runs: 8 },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
