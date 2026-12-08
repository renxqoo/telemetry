import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StoredEvent } from '../../../protocol/src/types.js';
import { withBuildArtifacts } from '../artifacts.js';
import { runCli, symbolicateEvent } from '../index.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';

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
});
