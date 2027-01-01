import { readFileSync } from 'node:fs';
import { decodeTraces } from '../../protocol/src/traces/codec.js';
import { projectSpan } from '../../protocol/src/traces/policy.js';
import { emptyTracePolicy } from '../../protocol/src/traces/types.js';
import type { CanonicalSpans } from '../../storage-contract/src/index.js';
import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, appendFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer, createConnection, type Socket } from 'node:net';
import { Client } from 'pg';
import { createPostgresStore, migrate } from '../src/index.js';
import type { CanonicalBatch, TelemetryStore } from '../../storage-contract/src/index.js';
import { freePort, postgresBinaries } from '../../../tests/support/postgres.js';

const run = promisify(execFile);

interface TlsClusterScenario {
  promote: 1 | 2;
  writers: 2 | 3 | 4;
  blockedStartupNode: 1 | 2;
  cancelledWaiters: readonly number[];
  startupHoldMs: number;
  commitTimeoutMs: number;
}

export async function runTlsClusterProbe(
  scenario: TlsClusterScenario = {
    promote: 1,
    writers: 4,
    blockedStartupNode: 1,
    cancelledWaiters: [1],
    startupHoldMs: 350,
    commitTimeoutMs: 200,
  },
) {
  const otherStandby = scenario.promote === 1 ? 2 : 1;
  const pgBin = await postgresBinaries();
  const ports: number[] = [];
  if (process.env.TELEMETRY_PG_BASE_PORT) {
    const basePort = Number(process.env.TELEMETRY_PG_BASE_PORT);
    assert.ok(
      Number.isInteger(basePort) && basePort > 0 && basePort <= 65533,
      'TELEMETRY_PG_BASE_PORT must be an integer from 1 to 65533',
    );
    ports.push(basePort, basePort + 1, basePort + 2);
  } else {
    while (ports.length < 3) {
      const port = await freePort();
      if (!ports.includes(port)) ports.push(port);
    }
  }
  const fixture = await mkdtemp(join(tmpdir(), 'telemetry-tls-postgres-'));
  const directories = ports.map((_, index) => join(fixture, `node${index}`));
  const certificate = join(fixture, 'server.crt');
  const privateKey = join(fixture, 'server.key');
  const stopped = new Set<number>();
  const clients = new Set<Client>();
  const stores = new Set<TelemetryStore>();
  const paused = new Set<number>();
  const results: string[] = [];
  const gates: { close(): Promise<void> }[] = [];
  const operation = (ms = 5000) => ({
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + ms,
  });
  const url = (port: number, user = 'postgres', tls = true) =>
    `postgresql://${user}@localhost:${port}/postgres${tls ? `?sslmode=verify-full&sslrootcert=${encodeURIComponent(certificate)}` : ''}`;
  async function database(port: number, user = 'postgres') {
    const client = new Client({ connectionString: url(port, user), connectionTimeoutMillis: 1000 });
    client.on('error', () => undefined);
    await client.connect();
    clients.add(client);
    return client;
  }
  async function closeClient(client: Client) {
    clients.delete(client);
    await client.end().catch(() => undefined);
  }
  async function dataGate(port: number) {
    const sockets = new Set<Socket>();
    const held = new Set<Socket>();
    const buffered = new Map<Socket, Buffer[]>();
    let holding = false;
    function forward(client: Socket) {
      client.removeAllListeners('data');
      const upstream = createConnection({ host: 'localhost', port });
      sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => {
        sockets.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
      for (const chunk of buffered.get(client) ?? []) upstream.write(chunk);
      buffered.delete(client);
      client.pipe(upstream).pipe(client);
    }
    const server = createServer((client) => {
      sockets.add(client);
      client.on('error', () => undefined);
      client.on('close', () => {
        sockets.delete(client);
        held.delete(client);
        buffered.delete(client);
      });
      if (holding) {
        held.add(client);
        const chunks: Buffer[] = [];
        buffered.set(client, chunks);
        client.on('data', (chunk: Buffer) => chunks.push(chunk));
      } else forward(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    let closing: Promise<void> | undefined;
    const gate = {
      port: address.port,
      hold() {
        holding = true;
      },
      held: () => held.size,
      active: () => sockets.size,
      release() {
        holding = false;
        for (const socket of held) if (!socket.destroyed) forward(socket);
        held.clear();
      },
      close() {
        closing ??= (async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        })();
        return closing;
      },
    };
    gates.push(gate);
    return gate;
  }
  async function sql(port: number, text: string, values?: unknown[]) {
    const client = await database(port);
    try {
      return await client.query(text, values);
    } finally {
      await closeClient(client);
    }
  }
  async function ctl(index: number, command: string, extra: string[] = []) {
    await run(join(pgBin!, 'pg_ctl'), ['-D', directories[index], command, ...extra], {
      timeout: 10000,
    });
  }
  async function waitFor(test: () => Promise<boolean>, label: string) {
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      try {
        if (await test()) return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timeout: ${label}`);
  }
  async function waitForSynchronousFlush(port: number, standbys: number, label: string) {
    const { lsn } = (await sql(port, 'SELECT pg_current_wal_flush_lsn() AS lsn')).rows[0];
    await waitFor(async () => {
      const result = await sql(
        port,
        `SELECT count(*)::int AS count FROM pg_stat_replication
         WHERE state='streaming' AND sync_state='quorum' AND flush_lsn >= $1::pg_lsn`,
        [lsn],
      );
      return result.rows[0].count === standbys;
    }, label);
  }
  function config(role: 'collector' | 'query', instanceId: string) {
    return {
      connectionString: url(ports[0], `probe_${role}`),
      profile: 'ha' as const,
      role,
      instanceId,
      nodeId: 'fixture',
      requireTls: true,
      maxConnections: 4,
      maxCleanupConnections: 2,
      cleanupTimeoutMs: 300,
      poolWaitMs: 250,
      physicalNodes: ports.map((port, index) => ({
        id: `node${index}`,
        connectionString: url(port, `probe_${role}`),
        cleanupConnectionString: url(port, 'probe_cleanup'),
      })),
    };
  }
  function driver(
    role: 'collector' | 'query',
    instanceId: string,
    commitTimeoutMs?: number,
    incidents?: string[],
  ) {
    const value = createPostgresStore({
      ...config(role, instanceId),
      commitTimeoutMs,
      onIncident: ({ code, nodeId, pending }) => incidents?.push([code, nodeId, pending].join('/')),
    });
    stores.add(value);
    return value;
  }
  function batch(): CanonicalBatch {
    return {
      scope: {
        projectId: 'tls-probe',
        environment: 'test',
        service: 'service',
        source: 'server',
        release: 'r1',
        buildId: 'b1',
        policyVersion: 'p1',
        retentionDays: 30,
        receiptDays: 7,
      },
      events: [
        {
          digest: 'a'.repeat(64),
          payload: {
            id: randomUUID(),
            occurred_at: '2026-01-01T00:00:00.000Z',
            kind: 'event',
            name: 'probe',
            properties: {},
          },
        },
      ],
    };
  }
  function spanBatch(): CanonicalSpans {
    const payload = projectSpan(
      decodeTraces(readFileSync('tests/support/trace/golden.json'), false).candidates[0].span,
      emptyTracePolicy,
    );
    payload.trace_id = randomUUID().replaceAll('-', '');
    payload.resource.attributes = [
      { key: 'service.name', value: { type: 'string', value: 'service' } },
    ];
    return {
      projectId: 'tls-probe',
      environment: 'test',
      allowedServices: ['service'],
      policyVersion: '1',
      retentionDays: 30,
      receiptDays: 7,
      spans: [{ service: 'service', payload, digest: 'a'.repeat(64) }],
    };
  }
  async function persistedIds(port: number, batches: CanonicalBatch[]) {
    return (
      await sql(
        port,
        'SELECT event_id FROM telemetry.telemetry_events WHERE event_id=ANY($1::text[]) ORDER BY event_id',
        [batches.flatMap((value) => value.events.map((event) => event.payload.id))],
      )
    ).rows.map((row) => row.event_id as string);
  }
  async function waitForReceiptLock(instanceId: string, expected: number) {
    await waitFor(async () => {
      const result = await sql(
        ports[0],
        `SELECT count(*)::int AS count FROM pg_stat_activity
         WHERE starts_with(application_name,$1) AND wait_event_type='Lock'`,
        [`telemetry:${instanceId}:`],
      );
      return result.rows[0].count === expected;
    }, `receipt lock for ${instanceId}`);
  }
  async function pass(name: string, work: () => Promise<void>) {
    await work();
    results.push(name);
    console.log(`PASS ${name}`);
  }
  try {
    await run(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        privateKey,
        '-out',
        certificate,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ],
      { timeout: 10000 },
    );
    await chmod(privateKey, 0o600);
    await run(join(pgBin, 'initdb'), ['-D', directories[0], '-U', 'postgres', '-A', 'trust'], {
      timeout: 10000,
    });
    await appendFile(
      join(directories[0], 'postgresql.conf'),
      `\nlisten_addresses='127.0.0.1,::1'\nport=${ports[0]}\nunix_socket_directories='${fixture}'\nwal_level=replica\nmax_wal_senders=8\nmax_replication_slots=8\nhot_standby=on\nssl=on\nssl_cert_file='${certificate}'\nssl_key_file='${privateKey}'\n`,
    );
    await ctl(0, 'start', ['-l', join(fixture, 'node0.log')]);
    await migrate(url(ports[0]));
    await sql(
      ports[0],
      `CREATE ROLE probe_collector LOGIN CONNECTION LIMIT 4; GRANT telemetry_collector TO probe_collector;
 CREATE ROLE probe_query LOGIN CONNECTION LIMIT 4; GRANT telemetry_query TO probe_query;
 CREATE ROLE probe_cleanup LOGIN CONNECTION LIMIT 2; GRANT telemetry_cleanup TO probe_cleanup;`,
    );
    for (let index = 1; index < 3; index++) {
      await run(
        join(pgBin, 'pg_basebackup'),
        [
          '-h',
          '127.0.0.1',
          '-p',
          String(ports[0]),
          '-U',
          'postgres',
          '-D',
          directories[index],
          '-R',
          '-X',
          'stream',
          '--checkpoint=fast',
          '-C',
          '-S',
          `probe_slot_${index}`,
        ],
        { timeout: 15000 },
      );
      await appendFile(join(directories[index], 'postgresql.conf'), `\nport=${ports[index]}\n`);
      await appendFile(
        join(directories[index], 'postgresql.auto.conf'),
        `\nprimary_conninfo='host=127.0.0.1 port=${ports[0]} user=postgres application_name=node${index} sslmode=prefer'\n`,
      );
      await ctl(index, 'start', ['-l', join(fixture, `node${index}.log`)]);
    }
    await waitFor(
      async () =>
        Number(
          (await sql(ports[0], "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'"))
            .rows[0].count,
        ) === 2,
      'two streaming standbys',
    );
    await sql(ports[0], "ALTER SYSTEM SET synchronous_standby_names='ANY 1 (node1,node2)'");
    await sql(ports[0], 'SELECT pg_reload_conf()');
    await waitForSynchronousFlush(ports[0], 2, 'both synchronous standbys have caught up');
    const writer = driver('collector', 'tlswriter');
    const reader = driver('query', 'tlsreader');
    const confirmedBeforeFault: CanonicalBatch[] = [];
    let original: CanonicalBatch;
    const originalSpan = spanBatch();
    await pass(
      'verified TLS and restricted roles safely write and audit against the discovered primary',
      async () => {
        assert.deepEqual(await writer.readiness(operation()), { ready: true });
        original = batch();
        assert.equal(
          (await writer.writer.appendBatch(original, operation())).acknowledged[0].status,
          'stored',
        );
        confirmedBeforeFault.push(original);
        const requestId = randomUUID();
        const key = {
          environment: 'test',
          service: 'service',
          source: 'server' as const,
          id: original.events[0].payload.id,
        };
        assert.equal(
          (
            await reader.reader.getEvent(
              key,
              {
                projectId: 'tls-probe',
                environment: 'test',
                allowedServices: ['service'],
                allowedKinds: ['event', 'error'],
                actorKeyId: 'probe',
                requestId,
                queryKind: 'event',
                queryDigest: 'test',
                auditRetentionDays: 90,
              },
              operation(),
            )
          ).status,
          'found',
        );
        assert.deepEqual(
          (
            await sql(ports[0], 'SELECT row_count FROM telemetry.query_audit WHERE request_id=$1', [
              requestId,
            ])
          ).rows,
          [{ row_count: 1 }],
        );
      },
    );
    await pass(
      'startup reconciliation uses the readiness deadline without consuming the pool admission budget',
      async () => {
        const gate = await dataGate(ports[scenario.blockedStartupNode]);
        gate.hold();
        const options = config('collector', 'startup-budget');
        options.poolWaitMs = 200;
        options.cleanupTimeoutMs = 1000;
        options.physicalNodes[scenario.blockedStartupNode].cleanupConnectionString = url(
          gate.port,
          'probe_cleanup',
        ).replace('localhost', '127.0.0.1');
        const starting = createPostgresStore(options);
        stores.add(starting);
        let release: ReturnType<typeof setTimeout> | undefined;
        try {
          const pending = starting.readiness(operation());
          await waitFor(async () => gate.held() > 0, 'held startup reconciliation');
          release = setTimeout(() => gate.release(), scenario.startupHoldMs);
          assert.deepEqual(await pending, { ready: true });
        } finally {
          if (release) clearTimeout(release);
          await gate.close();
          await starting.close(operation(2000));
          stores.delete(starting);
        }
      },
    );
    await pass(
      'startup reconciles prior-generation sessions on every direct physical node',
      async () => {
        const residues: Client[] = [];
        for (const [index, port] of ports.entries())
          for (let ordinal = 0; ordinal < 1 + ((scenario.writers + index) % 3); ordinal++) {
            const client = new Client({
              connectionString: url(port, 'probe_collector'),
              application_name: `telemetry:restart:previous:${index}-${ordinal}`,
            });
            client.on('error', () => undefined);
            await client.connect();
            clients.add(client);
            residues.push(client);
          }
        const restarted = driver('collector', 'restart');
        assert.equal((await restarted.readiness(operation())).ready, true);
        for (const port of ports)
          assert.equal(
            (
              await sql(
                port,
                "SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name LIKE 'telemetry:restart:previous:%'",
              )
            ).rows[0].count,
            0,
          );
        for (const client of residues) await closeClient(client);
        await restarted.close(operation());
        stores.delete(restarted);
      },
    );
    await pass(
      'regression: concurrent HA writes do not fail while data connection capacity remains',
      async () => {
        await sql(
          ports[0],
          `CREATE ROLE probe_burst LOGIN CONNECTION LIMIT ${scenario.writers}; GRANT telemetry_collector TO probe_burst`,
        );
        const options = config('collector', 'burst');
        options.physicalNodes = options.physicalNodes.map((node, index) => ({
          ...node,
          connectionString: url(ports[index], 'probe_burst'),
        }));
        const burst = createPostgresStore({
          ...options,
          maxConnections: scenario.writers,
          poolWaitMs: 1000,
        });
        stores.add(burst);
        assert.equal((await burst.readiness(operation())).ready, true);
        const batches = Array.from({ length: scenario.writers }, () => batch());
        const blocker = await database(ports[0]);
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
        const pending = Promise.allSettled(
          batches.map((value) => burst.writer.appendBatch(value, operation())),
        );
        try {
          await waitForReceiptLock('burst', scenario.writers);
        } finally {
          await closeClient(blocker);
        }
        const written = await pending;
        assert.deepEqual(
          written
            .flatMap((result) =>
              result.status === 'fulfilled' ? result.value.acknowledged.map((item) => item.id) : [],
            )
            .sort(),
          batches.map((value) => value.events[0].payload.id).sort(),
        );
        for (const result of written) {
          assert.equal(result.status, 'fulfilled');
          assert.equal(result.value.acknowledged[0].status, 'stored');
        }
        assert.deepEqual(
          await persistedIds(ports[0], batches),
          batches.map((value) => value.events[0].payload.id).sort(),
        );
        confirmedBeforeFault.push(...batches);
        const counts = await sql(
          ports[0],
          "SELECT usename,count(*)::int AS count FROM pg_stat_activity WHERE usename IN ('probe_burst','probe_cleanup') GROUP BY usename",
        );
        for (const row of counts.rows)
          assert.ok(row.count <= (row.usename === 'probe_cleanup' ? 2 : scenario.writers));
        await burst.close(operation());
        stores.delete(burst);
      },
    );
    await pass(
      'regression: cancelling a primary-discovery waiter does not cancel another writer',
      async () => {
        await sql(
          ports[0],
          'CREATE ROLE probe_cancel LOGIN CONNECTION LIMIT 4; GRANT telemetry_collector TO probe_cancel',
        );
        const gate = await dataGate(ports[0]);
        const options = config('collector', 'cancel-probe');
        options.physicalNodes = options.physicalNodes.map((node, index) => ({
          ...node,
          connectionString: url(ports[index], 'probe_cancel'),
          cleanupConnectionString:
            index === 0
              ? url(gate.port, 'probe_cleanup').replace('localhost', '127.0.0.1')
              : node.cleanupConnectionString,
        }));
        const cancellable = createPostgresStore({
          ...options,
          poolWaitMs: 1000,
          lockTimeoutMs: 1000,
          statementTimeoutMs: 2000,
        });
        stores.add(cancellable);
        assert.equal((await cancellable.readiness(operation())).ready, true);
        const blocker = await database(ports[0]);
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
        gate.hold();
        const batches = Array.from({ length: scenario.writers }, () => batch());
        const controllers = batches.map(() => new AbortController());
        const write = (value: CanonicalBatch, index: number) =>
          cancellable.writer.appendBatch(value, {
            ...operation(),
            signal: controllers[index].signal,
          });
        const first = Promise.allSettled([write(batches[0], 0)]);
        await waitForReceiptLock('cancel-probe', 1);
        const pendingWrites = Promise.allSettled(
          batches.slice(1).map((value, index) => write(value, index + 1)),
        );
        await waitFor(async () => gate.held() > 0, 'shared discovery before waiter cancellation');
        for (const index of scenario.cancelledWaiters) controllers[index].abort();
        gate.release();
        await blocker.query('ROLLBACK');
        const outcomes = [...(await first), ...(await pendingWrites)];
        assert.deepEqual(
          outcomes.map((value) => value.status),
          batches.map((_, index) =>
            scenario.cancelledWaiters.includes(index) ? 'rejected' : 'fulfilled',
          ),
        );
        assert.deepEqual(
          await persistedIds(ports[0], batches),
          batches
            .filter((_, index) => !scenario.cancelledWaiters.includes(index))
            .map((value) => value.events[0].payload.id)
            .sort(),
        );
        confirmedBeforeFault.push(
          ...batches.filter((_, index) => !scenario.cancelledWaiters.includes(index)),
        );
        await cancellable.close(operation());
        stores.delete(cancellable);
        await closeClient(blocker);
        await gate.close();
      },
    );
    await pass(
      'regression: closing during primary discovery rejects pending writers and releases every cleanup connection',
      async () => {
        await sql(
          ports[0],
          'CREATE ROLE probe_closing LOGIN CONNECTION LIMIT 4; GRANT telemetry_collector TO probe_closing',
        );
        const gate = await dataGate(ports[0]);
        const options = config('collector', 'closing-probe');
        options.physicalNodes = options.physicalNodes.map((node, index) => ({
          ...node,
          connectionString: url(ports[index], 'probe_closing'),
          cleanupConnectionString:
            index === 0
              ? url(gate.port, 'probe_cleanup').replace('localhost', '127.0.0.1')
              : node.cleanupConnectionString,
        }));
        const closing = createPostgresStore({
          ...options,
          poolWaitMs: 1000,
          lockTimeoutMs: 1000,
          statementTimeoutMs: 2000,
        });
        stores.add(closing);
        assert.equal((await closing.readiness(operation())).ready, true);
        const blocker = await database(ports[0]);
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
        gate.hold();
        const batches = Array.from({ length: scenario.writers }, () => batch());
        const first = Promise.allSettled([closing.writer.appendBatch(batches[0], operation())]);
        await waitForReceiptLock('closing-probe', 1);
        const writes = Promise.allSettled(
          batches.slice(1).map((value) => closing.writer.appendBatch(value, operation())),
        );
        await waitFor(async () => gate.held() > 0, 'discovery before store shutdown');
        await blocker.query('ROLLBACK');
        await closing.close(operation(3000));
        const results = await writes;
        assert.ok(results.every((result) => result.status === 'rejected'));
        const [firstResult] = await first;
        assert.deepEqual(await persistedIds(ports[0], batches.slice(1)), []);
        if (firstResult.status === 'fulfilled') {
          assert.deepEqual(await persistedIds(ports[0], batches.slice(0, 1)), [
            batches[0].events[0].payload.id,
          ]);
          confirmedBeforeFault.push(batches[0]);
        }
        assert.equal(
          (
            await sql(
              ports[0],
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE starts_with(application_name,'telemetry:closing-probe:')",
            )
          ).rows[0].count,
          0,
        );
        assert.equal(gate.active(), 0);
        await assert.rejects(closing.writer.appendBatch(batch(), operation()));
        stores.delete(closing);
        await closeClient(blocker);
        await gate.close();
      },
    );
    await pass(
      'regression: shutdown reclaims identified predecessor sessions even when startup reconciliation is interrupted',
      async () => {
        const orphan = new Client({
          connectionString: url(ports[0], 'probe_closing'),
          application_name: 'telemetry:startup-close:previous:nonce',
        });
        orphan.on('error', () => undefined);
        await orphan.connect();
        clients.add(orphan);
        const gate = await dataGate(ports[scenario.blockedStartupNode]);
        const options = config('collector', 'startup-close');
        options.physicalNodes[scenario.blockedStartupNode].cleanupConnectionString = url(
          gate.port,
          'probe_cleanup',
        ).replace('localhost', '127.0.0.1');
        const incidents: string[] = [];
        const interrupted = createPostgresStore({
          ...options,
          poolWaitMs: 1000,
          onIncident: ({ code, nodeId, pending }) =>
            incidents.push([code, nodeId, pending].join('/')),
        });
        stores.add(interrupted);
        gate.hold();
        const ready = interrupted.readiness(operation());
        await waitFor(async () => gate.held() > 0, 'startup after predecessor discovery');
        const backlog = interrupted.pendingCleanup?.();
        assert.deepEqual(
          backlog,
          new Map([
            ['node0', 1],
            ['node1', 0],
            ['node2', 0],
          ]),
        );
        const closingAt = performance.now();
        await interrupted.close(operation(3000));
        const elapsed = Math.ceil(performance.now() - closingAt);
        const status = await ready;
        assert.equal(status.ready, false);
        assert.deepEqual(
          interrupted.pendingCleanup?.(),
          new Map([
            ['node0', 0],
            ['node1', 0],
            ['node2', 0],
          ]),
        );
        assert.equal(backlog?.get('node0'), 1);
        assert.equal(
          (
            await sql(
              ports[0],
              "SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name='telemetry:startup-close:previous:nonce'",
            )
          ).rows[0].count,
          0,
          `Predecessor must exit on close. ${JSON.stringify({ elapsed_ms: elapsed, status, incidents })}`,
        );
        assert.equal(gate.active(), 0);
        stores.delete(interrupted);
        await closeClient(orphan);
        await gate.close();
      },
    );
    await pass(
      'a mismatched cleanup node is rejected without signaling another physical node',
      async () => {
        const sentinel = new Client({
          connectionString: url(ports[scenario.blockedStartupNode], 'probe_collector'),
          application_name: 'telemetry:badtarget:previous:sentinel',
        });
        sentinel.on('error', () => undefined);
        await sentinel.connect();
        clients.add(sentinel);
        const identity = (await sentinel.query('SELECT pg_backend_pid() AS pid')).rows[0];
        const options = config('collector', 'badtarget');
        options.physicalNodes[0].cleanupConnectionString = url(
          ports[scenario.blockedStartupNode],
          'probe_cleanup',
        );
        const invalid = createPostgresStore(options);
        stores.add(invalid);
        assert.equal((await invalid.readiness(operation())).ready, false);
        await invalid.close(operation());
        stores.delete(invalid);
        assert.deepEqual(
          (await sentinel.query('SELECT pg_backend_pid() AS pid')).rows[0],
          identity,
          'closing a store that rejected its topology must preserve the session on the mismatched node',
        );
        await closeClient(sentinel);
      },
    );
    await pass(
      'trace writes and audited queries use the protected synchronous barrier',
      async () => {
        assert.deepEqual(await writer.traces.appendSpans(originalSpan, operation()), {
          rejectedSpans: 0,
          duplicateSpans: 0,
          conflictSpans: 0,
          expiredSpans: 0,
        });
        assert.deepEqual(await writer.traces.appendSpans(originalSpan, operation()), {
          rejectedSpans: 0,
          duplicateSpans: 1,
          conflictSpans: 0,
          expiredSpans: 0,
        });
        const requestId = randomUUID();
        const result = await reader.traces.findSpans(
          {
            from: new Date(Date.now() - 86400000).toISOString(),
            to: new Date(Date.now() + 1000).toISOString(),
            limit: 10,
            pageBytes: 4194304,
            trace_id: originalSpan.spans[0].payload.trace_id,
          },
          {
            projectId: 'tls-probe',
            environment: 'test',
            allowedServices: ['service'],

            actorKeyId: 'probe',
            requestId,
            queryKind: 'trace',
            queryDigest: 'trace-probe',
            auditRetentionDays: 90,
          },
          operation(),
        );
        assert.deepEqual(
          (JSON.parse(result.itemsJson) as { span_id: string }[]).map((span) => span.span_id),
          [originalSpan.spans[0].payload.span_id],
        );
        assert.deepEqual(
          (
            await sql(
              ports[0],
              'SELECT row_count FROM telemetry.trace_query_audit WHERE request_id=$1',
              [requestId],
            )
          ).rows,
          [{ row_count: 1 }],
        );
      },
    );
    await pass(
      'synchronous COMMIT deadlines remain unknown and actual backend counts stay bounded',
      async () => {
        const writeInstance = 'tls-deadline-w';
        const readInstance = 'tls-deadline-r';
        const incidents: string[] = [];
        const deadlineWriter = driver(
          'collector',
          writeInstance,
          scenario.commitTimeoutMs,
          incidents,
        );
        const deadlineReader = driver('query', readInstance, scenario.commitTimeoutMs, incidents);
        assert.deepEqual(await deadlineWriter.readiness(operation()), { ready: true });
        assert.deepEqual(await deadlineReader.readiness(operation()), { ready: true });
        for (const index of [scenario.promote, otherStandby]) {
          const result = await sql(ports[index], 'SELECT pid FROM pg_stat_wal_receiver');
          const pid = Number(result.rows[0].pid);
          assert.ok(Number.isInteger(pid) && pid > 1);
          process.kill(pid, 'SIGSTOP');
          paused.add(pid);
          if (paused.size === 1) {
            const healthy = batch();
            assert.equal(
              (await writer.writer.appendBatch(healthy, operation())).acknowledged[0].status,
              'stored',
            );
            assert.deepEqual(await persistedIds(ports[0], [healthy]), [
              healthy.events[0].payload.id,
            ]);
            confirmedBeforeFault.push(healthy);
          }
        }
        const observer = await database(ports[0]);
        const observedCommits = new Set<string>();
        async function expectUnknownCommit(instance: string, work: () => Promise<unknown>) {
          const started = performance.now();
          let completed = false;
          const pending = work().then(
            () => {
              completed = true;
              return undefined;
            },
            (error: unknown) => {
              completed = true;
              return error;
            },
          );
          let sawSyncRep = false;
          while (!completed) {
            const watching = await observer.query(
              `SELECT concat(pid,'/',backend_start,'/',query_start) AS identity FROM pg_stat_activity
               WHERE starts_with(application_name,$1) AND wait_event='SyncRep' AND query='COMMIT'`,
              [`telemetry:${instance}:`],
            );
            const current = watching.rows.find((row) => !observedCommits.has(row.identity));
            if (current) {
              observedCommits.add(current.identity);
              sawSyncRep = true;
              break;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
          }
          const result = await pending;
          const context = JSON.stringify({
            instance,
            observed: observedCommits.size,
            elapsed_ms: Math.ceil(performance.now() - started),
            code:
              result && typeof result === 'object' && 'code' in result ? result.code : undefined,
            outcome:
              result && typeof result === 'object' && 'outcome' in result
                ? result.outcome
                : undefined,
            incidents,
          });
          assert.ok(
            sawSyncRep,
            `Each operation must reach its own synchronous COMMIT barrier. ${context}`,
          );
          assert.ok(
            result &&
              typeof result === 'object' &&
              'outcome' in result &&
              result.outcome === 'unknown',
            `Expected unknown while replication is paused. ${context}`,
          );
          assert.ok(
            performance.now() - started < 1000,
            'COMMIT must settle inside the independent budget',
          );
        }
        const blockedEvent = batch();
        const blockedSpan = spanBatch();
        for (const candidate of [blockedEvent, original!])
          await expectUnknownCommit(writeInstance, () =>
            deadlineWriter.writer.appendBatch(candidate, operation()),
          );
        const hidden = structuredClone(originalSpan);
        hidden.allowedServices = ['hidden'];
        hidden.spans[0].service = 'hidden';
        hidden.spans[0].digest = 'b'.repeat(64);
        for (const candidate of [blockedSpan, originalSpan, hidden])
          await expectUnknownCommit(writeInstance, () =>
            deadlineWriter.traces.appendSpans(candidate, operation()),
          );
        await expectUnknownCommit(readInstance, () =>
          deadlineReader.traces.findSpans(
            {
              from: new Date(Date.now() - 86400000).toISOString(),
              to: new Date(Date.now() + 1000).toISOString(),
              limit: 10,
              pageBytes: 4194304,
            },
            {
              projectId: 'tls-probe',
              environment: 'test',
              allowedServices: ['service'],

              actorKeyId: 'probe',
              requestId: randomUUID(),
              queryKind: 'spans',
              queryDigest: 'trace-unknown',
              auditRetentionDays: 90,
            },
            operation(),
          ),
        );
        await closeClient(observer);

        await waitFor(
          async () =>
            Number(
              (
                await sql(
                  ports[0],
                  `SELECT count(*) FROM pg_stat_activity WHERE
                   (starts_with(application_name,$1) OR starts_with(application_name,$2))
                   AND application_name NOT LIKE '%:cleanup:%'`,
                  [`telemetry:${writeInstance}:`, `telemetry:${readInstance}:`],
                )
              ).rows[0].count,
            ) === 0,
          'expired data backend cleanup',
        );
        for (const port of ports) {
          const counts = await sql(
            port,
            "SELECT usename,count(*)::int AS count FROM pg_stat_activity WHERE usename IN ('probe_collector','probe_cleanup') GROUP BY usename",
          );
          for (const row of counts.rows)
            assert.ok(row.count <= (row.usename === 'probe_cleanup' ? 2 : 4));
        }
        for (const pid of paused) process.kill(pid, 'SIGCONT');
        paused.clear();
        await waitForSynchronousFlush(ports[0], 2, 'both resumed standbys have caught up');
        assert.deepEqual(await deadlineWriter.readiness(operation()), { ready: true });
        assert.deepEqual(await deadlineReader.readiness(operation()), { ready: true });
        assert.equal(
          (await writer.writer.appendBatch(original!, operation())).acknowledged[0].status,
          'already_present',
        );
        assert.equal(
          (await writer.writer.appendBatch(blockedEvent, operation())).acknowledged[0].id,
          blockedEvent.events[0].payload.id,
        );
        assert.deepEqual(await persistedIds(ports[0], [blockedEvent]), [
          blockedEvent.events[0].payload.id,
        ]);
        confirmedBeforeFault.push(blockedEvent);
        assert.equal((await writer.traces.appendSpans(blockedSpan, operation())).rejectedSpans, 0);
        assert.deepEqual(
          (
            await sql(ports[0], 'SELECT span_id FROM telemetry.trace_spans WHERE trace_id=$1', [
              blockedSpan.spans[0].payload.trace_id,
            ])
          ).rows,
          [{ span_id: blockedSpan.spans[0].payload.span_id }],
        );
        for (const deadlineStore of [deadlineReader, deadlineWriter]) {
          await deadlineStore.close(operation());
          stores.delete(deadlineStore);
        }
      },
    );
    await pass(
      'regression: an unidentified failed connection retains old-node debt without blocking the healthy promoted node',
      async () => {
        await sql(ports[0], 'CHECKPOINT');
        const lsn = (await sql(ports[0], 'SELECT pg_current_wal_flush_lsn() AS lsn')).rows[0].lsn;
        for (const port of ports.slice(1))
          await waitFor(
            async () =>
              (await sql(port, 'SELECT pg_last_wal_replay_lsn()>=$1::pg_lsn AS caught', [lsn]))
                .rows[0].caught,
            'standby caught up',
          );
        await sql(
          ports[0],
          'CREATE ROLE probe_fault LOGIN CONNECTION LIMIT 4; GRANT telemetry_collector TO probe_fault',
        );
        const roleLsn = (await sql(ports[0], 'SELECT pg_current_wal_flush_lsn() AS lsn')).rows[0]
          .lsn;
        for (const port of ports.slice(1))
          await waitFor(
            async () =>
              (await sql(port, 'SELECT pg_last_wal_replay_lsn()>=$1::pg_lsn AS caught', [roleLsn]))
                .rows[0].caught,
            'fault role replicated',
          );
        const gate = await dataGate(ports[0]);
        const options = config('collector', 'node-fault');
        options.physicalNodes = options.physicalNodes.map((node, index) => ({
          ...node,
          connectionString:
            index === 0
              ? url(gate.port, 'probe_fault').replace('localhost', '127.0.0.1')
              : url(ports[index], 'probe_fault'),
        }));
        const incidents: { code: string; nodeId: string; pending: number }[] = [];
        const recovering = createPostgresStore({
          ...options,
          poolWaitMs: 1000,
          onIncident: (value) => incidents.push(value),
        });
        stores.add(recovering);
        assert.equal((await recovering.readiness(operation())).ready, true);
        const blocker = await database(ports[0]);
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE telemetry.ingest_receipts IN SHARE MODE');
        gate.hold();
        const interruptedBatches = Array.from({ length: scenario.writers }, () => batch());
        const first = Promise.allSettled([
          recovering.writer.appendBatch(interruptedBatches[0], operation()),
        ]);
        await waitForReceiptLock('node-fault', 1);
        const interrupted = Promise.allSettled(
          interruptedBatches
            .slice(1)
            .map((value) => recovering.writer.appendBatch(value, operation())),
        );
        await waitFor(
          async () => gate.held() === scenario.writers - 1,
          'connections blocked before backend identity',
        );
        await ctl(0, 'stop', ['-m', 'immediate']);
        stopped.add(0);
        await gate.close();
        const failures = [...(await first), ...(await interrupted)];
        assert.deepEqual(
          failures.map((result) => result.status),
          interruptedBatches.map(() => 'rejected'),
        );
        const primaryPort = ports[scenario.promote];
        await ctl(scenario.promote, 'promote');
        await waitFor(
          async () =>
            !(await sql(primaryPort, 'SELECT pg_is_in_recovery() AS recovery')).rows[0].recovery,
          'promoted node',
        );
        await ctl(otherStandby, 'stop', ['-m', 'fast']);
        stopped.add(otherStandby);
        await appendFile(
          join(directories[otherStandby], 'postgresql.auto.conf'),
          `\nprimary_conninfo='host=127.0.0.1 port=${primaryPort} user=postgres application_name=node${otherStandby} sslmode=prefer'\nprimary_slot_name=''\n`,
        );
        await ctl(otherStandby, 'start', ['-l', join(fixture, `node${otherStandby}.log`)]);
        stopped.delete(otherStandby);
        await sql(
          primaryPort,
          `ALTER SYSTEM SET synchronous_standby_names='ANY 1 (node${otherStandby})'`,
        );
        await sql(primaryPort, 'SELECT pg_reload_conf()');
        await waitForSynchronousFlush(
          primaryPort,
          1,
          'the promoted primary has a caught-up standby',
        );
        assert.equal(
          (await writer.writer.appendBatch(original!, operation(10000))).acknowledged[0].status,
          'already_present',
        );
        assert.deepEqual(await persistedIds(primaryPort, interruptedBatches), []);
        const fresh = batch();
        assert.equal(
          (await writer.writer.appendBatch(fresh, operation(10000))).acknowledged[0].status,
          'stored',
        );
        await assert.doesNotReject(async () => {
          assert.equal(
            (await recovering.writer.appendBatch(original!, operation(10000))).acknowledged[0]
              .status,
            'already_present',
          );
        }, 'an unidentified old-node connection must not block the healthy promoted primary');
        for (const value of interruptedBatches)
          assert.equal(
            (await recovering.writer.appendBatch(value, operation(10000))).acknowledged[0].status,
            'stored',
          );
        const expectedBatches = [...confirmedBeforeFault, fresh, ...interruptedBatches];
        assert.deepEqual(
          await persistedIds(primaryPort, expectedBatches),
          expectedBatches.map((value) => value.events[0].payload.id).sort(),
        );
        assert.ok(
          incidents.some(
            (value) =>
              value.code === 'physical_node_unavailable' &&
              value.nodeId === 'node0' &&
              value.pending >= scenario.writers,
          ),
        );
      },
    );
    await pass(
      'regression: a newly started HA instance becomes ready and writes under N-1 single-node loss',
      async () => {
        const primaryPort = ports[scenario.promote];
        const cold = driver('collector', 'nminus1-start');
        assert.deepEqual(await cold.readiness(operation(10000)), { ready: true });
        const freshBatch = batch();
        assert.equal(
          (await cold.writer.appendBatch(freshBatch, operation(10000))).acknowledged[0].status,
          'stored',
        );
        assert.deepEqual(await persistedIds(primaryPort, [freshBatch]), [
          freshBatch.events[0].payload.id,
        ]);
        await cold.close(operation(2000));
        stores.delete(cold);
      },
    );
    const report = {
      postgres: readFileSync(join(directories[0], 'PG_VERSION'), 'utf8').trim(),
      fixture: 'three local TLS nodes; no cross-zone or Patroni claim',
      passed: results.length,
      scenario,
      checks: results,
    };
    console.log(JSON.stringify(report));
    return report;
  } finally {
    await Promise.all(gates.map((gate) => gate.close()));
    for (const pid of paused) {
      try {
        process.kill(pid, 'SIGCONT');
      } catch {}
    }
    await Promise.all([...stores].map((store) => store.close(operation(2000))));
    await Promise.all([...clients].map(closeClient));
    for (let index = 2; index >= 0; index--)
      if (!stopped.has(index))
        await ctl(index, 'stop', ['-m', 'fast'])
          .catch(() => ctl(index, 'stop', ['-m', 'immediate']))
          .catch(() => undefined);
    await rm(fixture, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]))
  await runTlsClusterProbe();
