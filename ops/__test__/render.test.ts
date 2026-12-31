import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { samples, arb, forAllAsync } from '../../tests/support/property.js';
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});
function inventory() {
  return {
    cluster: 'telemetry',
    namespace: 'telemetry',
    app_image: `registry.example/telemetry@sha256:${'a'.repeat(64)}`,
    config_name: 'telemetry-config',
    database_tls_secret: 'database-tls',
    ingress_namespaces: ['ingress'],
    maintenance_secret: 'maintenance',
    nodes: ['a', 'b', 'c'].map((slot) => ({
      name: slot,
      zone: `zone-${slot}`,
      host: `database-${slot}.example`,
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
    postgres_bin: '/opt/postgresql/bin',
    data_directory: '/var/lib/telemetry/postgres',
    backup: { repository: '/backup' },
  };
}
interface Resource {
  kind: string;
  metadata: { name: string };
  spec: {
    selector: Record<string, string>;
    rules: { host: string; http: { paths: { backend: { service: { name: string } } }[] } }[];
    template: {
      metadata: { labels: Record<string, string> };
      spec: {
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: { matchExpressions: { key: string; values: string[] }[] }[];
            };
          };
        };
      };
    };
  };
}
async function render(input: ReturnType<typeof inventory>, target?: 'k8s' | 'systemd') {
  const directory = await mkdtemp(join(tmpdir(), 'telemetry-render-'));
  directories.push(directory);
  const path = join(directory, 'inventory.json');
  await writeFile(path, JSON.stringify(input));
  const args = [resolve('ops/render.ts'), path, directory];
  if (target) args.push('--target', target);
  execFileSync(process.execPath, args, {
    timeout: 5000,
    stdio: 'pipe',
  });
  return JSON.parse(await readFile(join(directory, 'applications.json'), 'utf8')) as {
    items: Resource[];
  };
}
test.each(['k8s', 'systemd'] as const)(
  'regression: %s Patroni configuration provides TLS etcd addresses accepted by etcd3.hosts',
  async (target) => {
    for (const suffix of ['', ...samples(7078, 2, (rng) => '-' + arb.hex(6)(rng))]) {
      const input = inventory();
      input.nodes.forEach((node) => {
        node.etcd_host = 'etcd-' + node.name + suffix + '.example';
      });
      await render(input, target);
      const directory = directories.at(-1)!;
      for (const node of input.nodes) {
        const { etcd3 } = JSON.parse(
          await readFile(join(directory, `${node.name}.patroni.json`), 'utf8'),
        );
        expect(etcd3.protocol).toBe('https');
        expect(etcd3.hosts).toEqual(input.nodes.map((member) => `${member.etcd_host}:2379`));
      }
    }
  },
);
test('regression: PostgreSQL crash recovery cannot consume the 30 second failover budget', async () => {
  await render(inventory());
  const configuration = JSON.parse(
    await readFile(join(directories.at(-1)!, 'a.patroni.json'), 'utf8'),
  ) as {
    bootstrap: { dcs: { loop_wait: number; primary_start_timeout?: number } };
  };
  const dcs = configuration.bootstrap.dcs;
  const recoverySeconds = dcs.loop_wait + (dcs.primary_start_timeout ?? 300) + dcs.loop_wait;
  expect(recoverySeconds).toBeLessThanOrEqual(30);
});
test('a delayed watchdog keepalive must still expire inside the renewed leader lease', async () => {
  await render(inventory());
  const configuration = JSON.parse(
    await readFile(join(directories.at(-1)!, 'a.patroni.json'), 'utf8'),
  ) as {
    bootstrap: { dcs: { ttl: number } };
    watchdog: { mode: string; safety_margin: number };
  };
  const { ttl } = configuration.bootstrap.dcs;
  const { safety_margin: margin } = configuration.watchdog;
  const deviceTimeout = margin === -1 ? Math.floor(ttl / 2) : ttl - margin;
  expect(configuration.watchdog.mode).toBe('required');
  expect(deviceTimeout).toBeGreaterThan(0);
  expect(deviceTimeout * 2).toBeLessThanOrEqual(ttl);
});
test('property: every renamed regional ingress selects workloads only in its declared availability zone', async () => {
  await forAllAsync(
    arb.string('abcdefghijklmnopqrstuvwxyz', 3, 7),
    async (prefix, rng) => {
      const input = inventory();
      input.nodes = rng.shuffle(input.nodes).map((node) => ({
        ...node,
        name: `${prefix}-${node.name}`,
        zone: `${prefix}-${node.zone}`,
        collector_host: `${prefix}-${node.collector_host}`,
        query_host: `${prefix}-${node.query_host}`,
      }));
      const { items } = await render(input);
      const services = new Map(
        items.filter((item) => item.kind === 'Service').map((item) => [item.metadata.name, item]),
      );
      const workloads = items.filter((item) => item.kind === 'StatefulSet');
      const ingresses = items.filter((item) => item.kind === 'Ingress');
      expect(ingresses).toHaveLength(6);
      for (const ingress of ingresses) {
        const rule = ingress.spec.rules[0]!;
        const expected = input.nodes.find(
          (node) => node.collector_host === rule.host || node.query_host === rule.host,
        )!;
        const service = services.get(rule.http.paths[0]!.backend.service.name)!;
        const selected = workloads.filter((workload) =>
          Object.entries(service.spec.selector).every(
            ([key, value]) => workload.spec.template.metadata.labels[key] === value,
          ),
        );
        expect(selected).toHaveLength(1);
        const terms =
          selected[0]!.spec.template.spec.affinity.nodeAffinity
            .requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
        expect(
          terms.flatMap((term) =>
            term.matchExpressions
              .filter((expression) => expression.key === 'topology.kubernetes.io/zone')
              .flatMap((expression) => expression.values),
          ),
        ).toEqual([expected.zone]);
      }
    },
    { seed: 713, runs: 6 },
  );
});
test.each([
  [0, 'collector_host', 1, 'collector_host'],
  [1, 'query_host', 2, 'query_host'],
  [0, 'query_host', 0, 'collector_host'],
  [2, 'collector_host', 0, 'query_host'],
] as const)(
  'property: duplicate ingress host on node %s %s and node %s %s is rejected',
  async (target, targetField, source, sourceField) => {
    const input = inventory();
    input.nodes[target]![targetField] = input.nodes[source]![sourceField];
    await expect(render(input)).rejects.toThrow('Six distinct ingress hostnames required');
  },
);
test.each(['monitoring', ...samples(7085, 2, (rng) => 'metrics-' + arb.hex(5)(rng))])(
  'regression: rendered production manifests include pgBackRest config, local peer pg_hba, preStop drain, maintenance TLS/zones/tmp, monitoring NetworkPolicy, and full alerts/probe binary resolution (%s)',
  async (namespace) => {
    const input = { ...inventory(), monitoring_namespaces: [namespace] };
    const { items } = await render(input);
    const patroni = JSON.parse(
      await readFile(join(directories.at(-1)!, 'a.patroni.json'), 'utf8'),
    ) as {
      bootstrap: { dcs: { postgresql: { parameters: { archive_command: string } } } };
      postgresql: { pg_hba: string[] };
    };
    expect(patroni.bootstrap.dcs.postgresql.parameters.archive_command).toContain(
      '--config=/etc/oneaster/pgbackrest.conf',
    );
    expect(patroni.postgresql.pg_hba[0]).toBe('local all postgres peer');

    const workloads = items.filter((item) => item.kind === 'StatefulSet') as unknown as {
      metadata: { name: string };
      spec: {
        template: {
          spec: {
            terminationGracePeriodSeconds: number;
            containers: { lifecycle?: { preStop?: { exec?: { command?: string[] } } } }[];
          };
        };
      };
    }[];
    for (const workload of workloads) {
      expect(workload.spec.template.spec.terminationGracePeriodSeconds).toBeGreaterThanOrEqual(25);
      expect(
        workload.spec.template.spec.containers[0]?.lifecycle?.preStop?.exec?.command?.length,
      ).toBeGreaterThan(0);
    }

    const jobs = items.filter((item) => item.kind === 'CronJob') as unknown as {
      metadata: { name: string };
      spec: {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                affinity?: {
                  nodeAffinity?: {
                    requiredDuringSchedulingIgnoredDuringExecution?: {
                      nodeSelectorTerms: {
                        matchExpressions: { key: string; values: string[] }[];
                      }[];
                    };
                  };
                };
                containers: {
                  env?: { name: string; value: string }[];
                  volumeMounts?: { name: string; mountPath: string }[];
                }[];
                volumes?: { name: string; emptyDir?: unknown }[];
              };
            };
          };
        };
      };
    }[];
    expect(jobs).toHaveLength(2);
    for (const [index, job] of jobs.entries()) {
      const podSpec = job.spec.jobTemplate.spec.template.spec;
      expect(podSpec.containers[0]?.env).toContainEqual({
        name: 'TELEMETRY_REQUIRE_TLS',
        value: 'true',
      });
      expect(podSpec.containers[0]?.volumeMounts).toContainEqual({
        name: 'tmp',
        mountPath: '/tmp',
      });
      expect(podSpec.volumes?.some((v) => v.name === 'tmp' && v.emptyDir)).toBe(true);
      const zones =
        podSpec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms.flatMap(
          (term) => term.matchExpressions.flatMap((expr) => expr.values),
        ) ?? [];
      expect(zones).toEqual([input.nodes[index]!.zone]);
    }

    const netpol = items.find((item) => item.kind === 'NetworkPolicy') as unknown as {
      spec: {
        ingress: {
          from: { namespaceSelector: { matchLabels: Record<string, string> } }[];
          ports: { port: number }[];
        }[];
      };
    };
    const allowedNamespaces = netpol.spec.ingress.flatMap((rule) =>
      rule.from.map((src) => src.namespaceSelector.matchLabels['kubernetes.io/metadata.name']),
    );
    expect(allowedNamespaces).toContain(namespace);
    const monitoringPorts = netpol.spec.ingress
      .filter((rule) =>
        rule.from.some(
          (src) => src.namespaceSelector.matchLabels['kubernetes.io/metadata.name'] === namespace,
        ),
      )
      .flatMap((rule) => rule.ports.map((p) => p.port));
    expect(monitoringPorts).toEqual(expect.arrayContaining([4320, 4321, 4322]));
    expect(workloads.filter((w) => w.metadata.name.startsWith('worker-'))).toHaveLength(3);

    const probeSh = await readFile(resolve('ops/production/probe.sh'), 'utf8');
    expect(probeSh).toContain('TELEMETRY_BUN_BIN');
    expect(probeSh).toContain('/usr/local/bin/bun');

    const alerts = await readFile(resolve('ops/production/alerts.yml'), 'utf8');
    const ingest = ['/v1/ingest/browser', '/v1/ingest/server', '/v1/ingest/replay'];
    const queries = ['/v1/replays', '/v1/replays/:id'];
    for (const [rule, routes] of Object.entries({
      TelemetryIngestLatency: ingest,
      TelemetryQueryLatency: queries,
      TelemetryErrorBudgetBurn: [...ingest, ...queries],
      TelemetryLongErrorBudgetBurn: [...ingest, ...queries],
    })) {
      const block = alerts.split('- alert: ').find((section) => section.startsWith(rule + '\n'));
      const filters = Array.from((block ?? '').matchAll(/route=~"([^"]+)"/g));
      expect(filters.length, rule).toBe(rule.endsWith('BudgetBurn') ? 2 : 1);
      for (const [, pattern] of filters) {
        const routePattern = new RegExp('^(?:' + pattern + ')$');
        for (const route of routes) expect(route, rule).toMatch(routePattern);
        expect('/v1/ingest/unknown', rule).not.toMatch(routePattern);
      }
    }
    expect(alerts).toContain('TelemetryQueryLatency');
    expect(alerts).toContain('TelemetryStorageIntegrityError');
    expect(alerts).toContain('TelemetryConfirmationUnknown');
    expect(alerts).toContain('telemetry_storage_incidents_total');
    expect(alerts).toContain('telemetry_config_reload_failures_total');
    expect(alerts).toContain(
      '(count(pg_stat_replication_pg_wal_lsn_diff{sync_state=~"sync|quorum"} >= 0) or vector(0)) < 1',
    );
    expect(alerts).not.toContain('time() - pgbackrest_backup_since_last_completion_seconds');
    expect(alerts).toContain('pgbackrest_backup_since_last_completion_seconds > 93600');
  },
);

test('render supports native Linux systemd target with collector, query, worker, and maintain units', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'telemetry-render-systemd-'));
  directories.push(dir);
  const inputPath = join(dir, 'inventory.json');
  const outDir = join(dir, 'out');
  await writeFile(inputPath, JSON.stringify(inventory()));
  execFileSync(
    process.execPath,
    ['run', resolve('ops/render.ts'), inputPath, outDir, '--target', 'systemd'],
    { stdio: 'pipe' },
  );
  const collectorUnit = await readFile(join(outDir, 'systemd/telemetry-collector.service'), 'utf8');
  const queryUnit = await readFile(join(outDir, 'systemd/telemetry-query.service'), 'utf8');
  const workerUnit = await readFile(join(outDir, 'systemd/telemetry-worker.service'), 'utf8');
  const maintainTimer = await readFile(join(outDir, 'systemd/telemetry-maintain.timer'), 'utf8');
  expect(collectorUnit).toContain('dist/apps/collector/src/main.js');
  expect(queryUnit).toContain('dist/apps/query-api/src/main.js');
  expect(workerUnit).toContain('dist/apps/worker/src/main.js');
  expect(maintainTimer).toContain('OnCalendar=hourly');
});
