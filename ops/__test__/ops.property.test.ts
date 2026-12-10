import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProbe } from '../probe.js';
import { arb, forAllAsync } from '../../tests/support/property.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ops probe and render property invariants', () => {
  it('property: runProbe cancels stalled read bodies and reaches healthy endpoints within both budgets', async () => {
    await forAllAsync(
      arb.record({ writes: arb.int(0, 3), reads: arb.int(1, 3), split: arb.int(0, 3) }),
      async ({ writes, reads, split }) => {
        const servers: ReturnType<typeof createServer>[] = [];
        const sockets = new Set<import('node:net').Socket>();
        const startServer = async (
          handler: (
            req: import('node:http').IncomingMessage,
            res: import('node:http').ServerResponse,
          ) => void,
        ) => {
          const server = createServer(handler);
          server.on('connection', (s) => {
            sockets.add(s);
            s.once('close', () => sockets.delete(s));
          });
          await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
          servers.push(server);
          const addr = server.address() as { port: number };
          return `http://127.0.0.1:${addr.port}`;
        };
        const projectId = '11111111-1111-4111-8111-111111111111';
        let savedId = '';
        const attemptedIds: string[] = [];
        let closedReads = 0;
        try {
          const blackholes: string[] = [];
          for (let i = 0; i < writes; i++) {
            blackholes.push(await startServer((_req, _res) => undefined));
          }
          const stalledQueries = [];
          for (let i = 0; i < reads; i++)
            stalledQueries.push(
              await startServer((req, res) => {
                attemptedIds.push(req.url!.split('?')[0]!.split('/').at(-1)!);
                res.on('close', () => {
                  closedReads++;
                });
                if (i >= split) {
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.write('{');
                }
              }),
            );
          const healthyCollector = await startServer((req, res) => {
            let body = '';
            req.on('data', (c) => (body += c));
            req.on('end', () => {
              const parsed = JSON.parse(body) as { events: { id: string }[] };
              savedId = parsed.events[0]!.id;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  request_id: '00000000-0000-4000-8000-000000000001',
                  project_id: projectId,
                  environment: 'prod',
                  source: 'server',
                  service: 'probe',
                  acknowledged: [
                    {
                      id: savedId,
                      status: 'stored',
                      received_at: '2026-11-01T00:00:00.000Z',
                      retain_until: '2026-12-01T00:00:00.000Z',
                    },
                  ],
                }),
              );
            });
          });
          const healthyQuery = await startServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: savedId,
                project_id: projectId,
                environment: 'prod',
                service: 'probe',
                source: 'server',
              }),
            );
          });
          const result = await runProbe(
            {
              collector_endpoints: [...blackholes, healthyCollector],
              query_endpoints: [...stalledQueries, healthyQuery],
              project_id: projectId,
              environment: 'prod',
              service: 'probe',
              release: '1',
              build_id: '1',
              event_name: 'probe_ping',
              timeouts: { total_ms: 1250, write_ms: 550 },
            },
            { writeToken: `writer.${'w'.repeat(32)}`, readToken: `reader.${'r'.repeat(32)}` },
          );
          expect(result.success).toBe(true);
          expect(result.durationMs).toBeLessThan(1250);
          expect(attemptedIds).toEqual(Array.from({ length: reads }, () => savedId));
          await vi.waitFor(() => expect(closedReads).toBe(reads));
        } finally {
          for (const s of sockets) s.destroy();
          await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
        }
      },
      { seed: 701, runs: 5 },
    );
  });

  it('property: ops/render guarantees collector 4m body limit, query 16m limit, worker StatefulSets, Patroni <=30s recovery, and safe watchdog margins', async () => {
    await forAllAsync(
      arb.record({
        cluster: arb.string('abcdefghijklmnopqrstuvwxyz', 3, 10),
        zonePrefix: arb.string('abcdefghijklmnopqrstuvwxyz', 2, 6),
      }),
      async ({ cluster, zonePrefix }, rng) => {
        const dir = await mkdtemp(join(tmpdir(), 'ops-prop-'));
        directories.push(dir);
        const inv = {
          cluster,
          namespace: cluster,
          app_image: `registry.example/${cluster}@sha256:${'b'.repeat(64)}`,
          config_name: 'telemetry-config',
          database_tls_secret: 'database-tls',
          ingress_namespaces: ['ingress'],
          maintenance_secret: 'maintenance',
          nodes: rng.shuffle(['a', 'b', 'c']).map((slot) => ({
            name: slot,
            zone: `${zonePrefix}-${slot}`,
            host: `db-${slot}.example`,
            etcd_host: `etcd-${slot}.example`,
            collector_secret: `collector-${slot}`,
            query_secret: `query-${slot}`,
            collector_host: `collector-${slot}.example`,
            query_host: `query-${slot}.example`,
            ingress_class: `edge-${slot}`,
            ingress_tls_secret: `edge-${slot}`,
          })),
          database_cidrs: ['10.0.0.0/8'],
          tls: { ca: '/tls/ca.crt', cert: '/tls/server.crt', key: '/tls/server.key' },
          postgres_bin: '/usr/lib/postgresql/17/bin',
          data_directory: '/var/lib/postgresql/17/data',
          backup: { repository: '/backup' },
        };
        const invPath = join(dir, 'inventory.json');
        await writeFile(invPath, JSON.stringify(inv));
        execFileSync(process.execPath, [resolve('ops/render.ts'), invPath, dir], {
          timeout: 5000,
          stdio: 'pipe',
        });
        const apps = JSON.parse(await readFile(join(dir, 'applications.json'), 'utf8')) as {
          items: {
            kind: string;
            metadata: { name: string; annotations?: Record<string, string> };
            spec?: {
              template?: { spec?: { containers?: { command?: string[] }[] } };
              jobTemplate?: {
                spec?: { template?: { spec?: { containers?: { command?: string[] }[] } } };
              };
            };
          }[];
        };
        const ingresses = apps.items.filter((item) => item.kind === 'Ingress');
        expect(ingresses).toHaveLength(6);
        for (const ingress of ingresses) {
          const isCollector = ingress.metadata.name.startsWith('collector-');
          const expectedSize = isCollector ? '4m' : '16m';
          const expectedTimeout = isCollector ? '4' : '10';
          expect(
            ingress.metadata.annotations?.['nginx.ingress.kubernetes.io/proxy-body-size'],
          ).toBe(expectedSize);
          expect(
            ingress.metadata.annotations?.['nginx.ingress.kubernetes.io/proxy-read-timeout'],
          ).toBe(expectedTimeout);
          expect(
            ingress.metadata.annotations?.['nginx.ingress.kubernetes.io/proxy-send-timeout'],
          ).toBe(expectedTimeout);
        }
        expect(
          apps.items.filter(
            (item) => item.kind === 'StatefulSet' && item.metadata.name.startsWith('worker-'),
          ),
        ).toHaveLength(3);
        for (const workload of apps.items.filter((item) => item.kind === 'StatefulSet')) {
          expect(workload.spec?.template?.spec?.containers?.[0]?.command?.[0]).toBe('bun');
        }
        for (const job of apps.items.filter((item) => item.kind === 'CronJob')) {
          expect(job.spec?.jobTemplate?.spec?.template?.spec?.containers?.[0]?.command?.[0]).toBe(
            'bun',
          );
        }
        for (const node of inv.nodes) {
          const patroni = JSON.parse(
            await readFile(join(dir, `${node.name}.patroni.json`), 'utf8'),
          ) as {
            bootstrap: { dcs: { loop_wait: number; ttl: number; primary_start_timeout: number } };
            watchdog: { mode: string; safety_margin: number };
          };
          expect(
            patroni.bootstrap.dcs.loop_wait * 2 + patroni.bootstrap.dcs.primary_start_timeout,
          ).toBeLessThanOrEqual(30);
          expect(patroni.watchdog.mode).toBe('required');
          const deviceTimeout =
            patroni.watchdog.safety_margin === -1
              ? Math.floor(patroni.bootstrap.dcs.ttl / 2)
              : patroni.bootstrap.dcs.ttl - patroni.watchdog.safety_margin;
          expect(deviceTimeout).toBeGreaterThan(0);
          expect(deviceTimeout * 2).toBeLessThanOrEqual(patroni.bootstrap.dcs.ttl);
        }
      },
      { seed: 702, runs: 5 },
    );
  });

  it('property: production alerts cover all trace routes and runProbe rejects unknown partialSuccess keys', async () => {
    const alerts = await readFile(resolve('ops/production/alerts.yml'), 'utf8');
    const routeRegexes = [...alerts.matchAll(/route=~"([^"]+)"/g)].map(
      (match) => new RegExp(`^(?:${match[1]!})$`),
    );
    expect(routeRegexes.length).toBeGreaterThanOrEqual(2);
    for (const route of ['/v1/ingest/server', '/v1/traces', '/v1/spans', '/v1/traces/:trace_id'])
      expect(routeRegexes.some((pattern) => pattern.test(route))).toBe(true);

    const servers: ReturnType<typeof createServer>[] = [];
    const sockets = new Set<import('node:net').Socket>();
    try {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (req.method === 'POST' && url.pathname === '/v1/ingest/server') {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              environment: string;
              service: string;
              events: { id: string }[];
            };
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                request_id: '00000000-0000-4000-8000-000000000001',
                project_id: '11111111-1111-4111-8111-111111111111',
                environment: body.environment,
                source: 'server',
                service: body.service,
                acknowledged: body.events.map((e) => ({
                  id: e.id,
                  status: 'stored',
                  received_at: '2026-11-01T00:00:00.000Z',
                  retain_until: '2026-12-01T00:00:00.000Z',
                })),
              }),
            );
            return;
          }
          if (req.method === 'GET' && url.pathname.startsWith('/v1/events/server/')) {
            const id = url.pathname.split('/').pop()!;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id,
                project_id: '11111111-1111-4111-8111-111111111111',
                environment: 'prod',
                service: 'probe',
                source: 'server',
              }),
            );
            return;
          }
          if (req.method === 'POST' && url.pathname === '/v1/traces') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ partialSuccess: { rejected_spans: '1' } }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      server.on('connection', (s) => {
        sockets.add(s);
        s.once('close', () => sockets.delete(s));
      });
      servers.push(server);
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const port = (server.address() as { port: number }).port;
      const endpoint = `http://127.0.0.1:${port}`;
      const probeResult = await runProbe(
        {
          collector_endpoints: [endpoint],
          query_endpoints: [endpoint],
          project_id: '11111111-1111-4111-8111-111111111111',
          environment: 'prod',
          service: 'probe',
          release: '1',
          build_id: '1',
          event_name: 'probe_ping',
          traces: { span_name: 'probe.span' },
          timeouts: { total_ms: 2000, write_ms: 1000 },
        },
        { writeToken: `writer.${'w'.repeat(32)}`, readToken: `reader.${'r'.repeat(32)}` },
      );
      expect(probeResult.traceSuccess).toBe(false);
      expect(probeResult.success).toBe(false);
    } finally {
      for (const s of sockets) s.destroy();
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    }
  });
});
