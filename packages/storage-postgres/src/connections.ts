import { Client, type QueryResult, type QueryResultRow } from 'pg';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { StoreError, type OperationOptions } from '../../storage-contract/src/index.js';
import { positiveInteger, type PostgresStoreOptions } from './options.js';

interface Backend {
  nodeId: string;
  pid: number;
  started: string;
  database: string;
  username: string;
  application: string;
  address: string;
  port: number;
  serverStarted: string;
}

export interface Connection {
  client: Client;
  backend: Backend;
  broken: boolean;
  transportFailed: boolean;
  busy: boolean;
}

export class RequestDeadlineExceeded extends StoreError {
  constructor() {
    super('storage_unavailable');
  }
}

export interface Budget {
  options: OperationOptions;
  expires: number;
  requestExpires: number;
}

export type ScheduledOperation = OperationOptions & { requestExpires: number };

export function budget(options: OperationOptions | ScheduledOperation): Budget {
  if (!Number.isFinite(options.deadlineAtMs)) throw new StoreError('storage_unavailable');
  const expires = Math.min(
    performance.now() + Math.max(0, options.deadlineAtMs - Date.now()),
    'requestExpires' in options ? options.requestExpires : Infinity,
  );
  return { options, expires, requestExpires: expires };
}

export function remaining(value: Budget): number {
  if (value.options.signal.aborted) throw new StoreError('storage_unavailable');
  const left = Math.floor(value.expires - performance.now());
  if (left <= 0) throw expiredBudget(value);
  return left;
}

function expiredBudget(value: Budget): StoreError {
  return value.expires === value.requestExpires
    ? new RequestDeadlineExceeded()
    : new StoreError('storage_unavailable');
}

async function identity(client: Client, nodeId: string): Promise<Backend> {
  const result =
    await client.query(`SELECT pg_backend_pid() AS pid, a.backend_start::text AS started,
 current_database() AS database, session_user AS username, current_setting('application_name') AS application,
 COALESCE(inet_server_addr()::text,'local') AS address, COALESCE(inet_server_port(),0) AS port,
 pg_postmaster_start_time()::text AS "serverStarted"
 FROM pg_stat_activity a WHERE a.pid=pg_backend_pid()`);
  if (!result.rows[0]?.started) throw new StoreError('storage_unavailable');
  return { ...result.rows[0], nodeId } as Backend;
}

const forbiddenDsnParams = new Set([
  'application_name',
  'statement_timeout',
  'query_timeout',
  'idle_in_transaction_session_timeout',
  'idle_session_timeout',
  'lock_timeout',
  'client_min_messages',
  'synchronous_commit',
  'uselibpqcompat',
]);
const unsafeOptionPattern =
  /(?:statement_timeout|lock_timeout|idle_in_transaction_session_timeout|idle_session_timeout|client_min_messages|synchronous_commit|application_name|search_path|default_transaction_read_only|\brole\b)/i;

export function validateConnectionString(
  connectionString: string,
  requireTls?: boolean,
  strictOptions = false,
): void {
  const parsed = new URL(connectionString);
  const sslModes: string[] = [];
  for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
    const normalized = paramKey.toLowerCase();
    if (normalized === 'uselibpqcompat') {
      if (requireTls) throw new Error('Verified TLS requires sslmode=verify-full');
      throw new Error('Unsafe DSN parameter: uselibpqcompat');
    }
    if (normalized === 'options') {
      if (strictOptions || unsafeOptionPattern.test(paramValue))
        throw new Error('Unsafe DSN parameter: options');
      continue;
    }
    if (forbiddenDsnParams.has(normalized)) throw new Error(`Unsafe DSN parameter: ${normalized}`);
    if (paramKey === 'sslmode') sslModes.push(paramValue);
    else if (normalized === 'sslmode' && requireTls)
      throw new Error('Verified TLS requires sslmode=verify-full');
  }
  if (requireTls && (sslModes.length === 0 || sslModes.some((mode) => mode !== 'verify-full')))
    throw new Error('Verified TLS requires sslmode=verify-full');
}

export function createConnections(
  input: PostgresStoreOptions,
  purpose: 'data' | 'maintenance' = 'data',
) {
  const settings = {
    maxConnections: positiveInteger(
      input.maxConnections ?? (input.role === 'collector' ? 10 : 5),
      'maxConnections',
      100,
    ),
    maxCleanupConnections: positiveInteger(
      input.maxCleanupConnections ?? 2,
      'maxCleanupConnections',
      2,
    ),
    poolWaitMs: positiveInteger(input.poolWaitMs ?? 250, 'poolWaitMs', 10000),
    statementTimeoutMs: positiveInteger(
      input.statementTimeoutMs ?? (input.role === 'collector' ? 500 : 1500),
      'statementTimeoutMs',
      30000,
    ),
    lockTimeoutMs: positiveInteger(input.lockTimeoutMs ?? 200, 'lockTimeoutMs', 10000),
    commitTimeoutMs: positiveInteger(input.commitTimeoutMs ?? 1000, 'commitTimeoutMs', 10000),
    responseReserveMs: positiveInteger(input.responseReserveMs ?? 25, 'responseReserveMs', 1000),
    cleanupTimeoutMs: positiveInteger(input.cleanupTimeoutMs ?? 1000, 'cleanupTimeoutMs', 10000),
    maxPendingCleanup: positiveInteger(input.maxPendingCleanup ?? 2, 'maxPendingCleanup', 100),
  };
  const initialPoolWaitMs = positiveInteger(
    input.initialPoolWaitMs ?? settings.poolWaitMs,
    'initialPoolWaitMs',
    10000,
  );
  if (!/^[a-zA-Z0-9_-]{1,16}$/.test(input.instanceId) || !input.nodeId)
    throw new Error('Invalid instanceId or nodeId');
  if (
    !['development', 'ha'].includes(input.profile) ||
    !['collector', 'query', 'worker'].includes(input.role)
  )
    throw new Error('Invalid profile or role');
  if (
    input.profile === 'ha' &&
    (!input.physicalNodes || input.physicalNodes.length < 3 || input.requireTls !== true)
  )
    throw new Error('HA requires at least three physicalNodes and requireTls');
  const nodes =
    input.profile === 'ha'
      ? input.physicalNodes!
      : [
          {
            id: input.nodeId,
            connectionString: input.connectionString,
            cleanupConnectionString: input.cleanupConnectionString ?? input.connectionString,
          },
        ];
  if (
    new Set(nodes.map((node) => node.id)).size !== nodes.length ||
    nodes.some((node) => !node.id || !node.connectionString || !node.cleanupConnectionString)
  )
    throw new Error('Invalid physicalNodes');
  for (const connectionString of nodes.flatMap((node) => [
    node.connectionString,
    node.cleanupConnectionString,
  ])) {
    validateConnectionString(
      connectionString,
      input.requireTls,
      input.profile === 'ha' || Boolean(input.requireTls),
    );
  }
  type PhysicalNode = (typeof nodes)[number];
  const applicationPrefix =
    purpose === 'maintenance' ? 'telemetry:maintenance-admin:' : `telemetry:${input.instanceId}:`;
  const generation = randomUUID().slice(0, 8);
  const all = new Set<Connection>();
  const connecting = new Set<Client>();
  const discovered = new Map<string, Backend>();
  const unreconciled = new Set<string>(nodes.map((node) => node.id));
  const unresolved = new Map<string, string>();
  const cleaning = new Set<string>();
  const cleanupBackoff = new Map<string, { failures: number; until: number }>();
  const cleanupRetries = new Map<string, ReturnType<typeof setTimeout>>();
  const pending = new Map<string, Backend>();
  const waiting = new Set<() => void>();
  let opening = 0;
  const cleanupActive = new Map<string, number>();
  const cleanupOwners = new WeakMap<Client, string>();
  let closing = false;
  let reconciled = false;
  let initialization: Promise<void> | undefined;
  let discovery: Promise<PhysicalNode> | undefined;
  let discoveryController: AbortController | undefined;
  const cleanupTasks = new Set<Promise<void>>();

  function pendingForNode(nodeId: string) {
    let count = 0;
    for (const backend of pending.values()) if (backend.nodeId === nodeId) count++;
    for (const id of unresolved.values()) if (id === nodeId) count++;
    return count;
  }

  function incident(code: string, nodeId: string) {
    try {
      input.onIncident?.({ code, nodeId, pending: pendingForNode(nodeId) });
    } catch {
      return;
    }
  }

  function wake() {
    for (const fn of waiting) fn();
    waiting.clear();
  }

  function key(backend: Backend) {
    return `${backend.nodeId}:${backend.address}:${backend.port}:${backend.serverStarted}:${backend.pid}:${backend.started}:${backend.application}`;
  }

  function newClient(
    connectionString: string,
    application: string,
    timeout: number,
    cleanup = false,
  ): Client {
    const sqlTimeout = cleanup ? timeout : settings.statementTimeoutMs;
    const client = new Client({
      connectionString,
      application_name: application,
      connectionTimeoutMillis: timeout,
      ...(cleanup ? { options: `-c idle_session_timeout=${settings.cleanupTimeoutMs}` } : {}),
      query_timeout: sqlTimeout,
      statement_timeout: sqlTimeout,
      idle_in_transaction_session_timeout:
        settings.statementTimeoutMs + settings.commitTimeoutMs + settings.cleanupTimeoutMs,
      keepAlive: true,
    });
    client.on('error', () => undefined);
    return client;
  }

  async function cleanupClient(
    node: PhysicalNode,
    timeout = settings.cleanupTimeoutMs,
  ): Promise<Client> {
    if ((cleanupActive.get(node.id) ?? 0) >= settings.maxCleanupConnections)
      throw new StoreError('overloaded');
    const client = newClient(
      node.cleanupConnectionString,
      purpose === 'maintenance'
        ? `telemetry:maintenance-cleanup:${generation}`
        : `${applicationPrefix}cleanup:${generation}`,
      timeout,
      true,
    );
    cleanupActive.set(node.id, (cleanupActive.get(node.id) ?? 0) + 1);
    cleanupOwners.set(client, node.id);
    try {
      await client.connect();
      if (input.requireTls) {
        const tls = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
        if (!tls.rows[0]?.ssl) throw new StoreError('storage_unavailable');
      }
      let isSuperuser = false;
      if (input.profile === 'ha') {
        const safe = await client.query(`SELECT rolsuper,rolbypassrls,rolconnlimit,
 pg_has_role(session_user,'telemetry_owner','MEMBER') AS owner,
 pg_has_role(session_user,'telemetry_collector','MEMBER') AS collector,
 pg_has_role(session_user,'telemetry_query','MEMBER') AS query,
 pg_has_role(session_user,'telemetry_worker','MEMBER') AS worker
 FROM pg_roles WHERE rolname=session_user`);
        const login = safe.rows[0];
        if (
          !login ||
          login.rolsuper ||
          login.rolbypassrls ||
          login.owner ||
          login.collector ||
          login.query ||
          login.worker ||
          login.rolconnlimit < 1 ||
          login.rolconnlimit > settings.maxCleanupConnections
        )
          throw new StoreError('storage_unavailable');
        await client.query('SET ROLE telemetry_cleanup');
      } else {
        const loginRole = await client.query(
          'SELECT rolsuper FROM pg_roles WHERE rolname=session_user',
        );
        isSuperuser = Boolean(loginRole.rows[0]?.rolsuper);
        if (!isSuperuser) await client.query('SET ROLE telemetry_cleanup');
      }
      const effectiveTimeout = Math.min(
        settings.cleanupTimeoutMs,
        Math.max(1, Math.floor(timeout)),
      );
      await client.query(
        `SET statement_timeout=${effectiveTimeout}; SET lock_timeout=${Math.min(settings.lockTimeoutMs, effectiveTimeout)}`,
      );
      return client;
    } catch (error) {
      await client.end().catch(() => undefined);
      cleanupActive.set(node.id, Math.max(0, (cleanupActive.get(node.id) ?? 1) - 1));
      throw error;
    }
  }

  async function finishCleanup(client: Client) {
    const nodeId = cleanupOwners.get(client);
    try {
      await client.end().catch(() => undefined);
    } finally {
      if (nodeId) cleanupActive.set(nodeId, Math.max(0, (cleanupActive.get(nodeId) ?? 1) - 1));
      wake();
    }
  }

  async function cleanupBackend(backend: Backend): Promise<boolean> {
    const node = nodes.find((node) => node.id === backend.nodeId);
    if (!node) throw new StoreError('storage_unavailable');
    const client = await cleanupClient(node);
    const expires = performance.now() + settings.cleanupTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => {
        void client.end().catch(() => undefined);
      }, settings.cleanupTimeoutMs);
      const here = await identity(client, node.id);
      if (
        here.address !== backend.address ||
        here.port !== backend.port ||
        here.database !== backend.database
      )
        throw new Error('Cleanup physical target mismatch');
      if (here.serverStarted !== backend.serverStarted) {
        pending.delete(key(backend));
        return true;
      }
      for (const terminate of [false, true]) {
        if (performance.now() >= expires) throw new Error('Cleanup deadline exceeded');
        const result = await client.query(
          `SELECT ${terminate ? 'pg_terminate_backend' : 'pg_cancel_backend'}(pid) AS signaled
 FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND datname=$3 AND usename=$4 AND application_name=$5`,
          [backend.pid, backend.started, backend.database, backend.username, backend.application],
        );
        if (!result.rowCount) {
          pending.delete(key(backend));
          return true;
        }
      }
      while (performance.now() < expires) {
        const still = await client.query(
          'SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz AND datname=$3 AND usename=$4 AND application_name=$5',
          [backend.pid, backend.started, backend.database, backend.username, backend.application],
        );
        if (!still.rowCount) {
          pending.delete(key(backend));
          return true;
        }
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(10, Math.max(1, expires - performance.now()))),
        );
      }
      incident('backend_cleanup_pending', backend.nodeId);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      await finishCleanup(client);
    }
  }

  function retryCleanup(nodeId: string) {
    if (purpose !== 'data' || closing || !reconciled || cleanupRetries.has(nodeId)) return;
    const delay = (cleanupBackoff.get(nodeId)?.until ?? 0) - performance.now();
    const timer = setTimeout(
      () => {
        cleanupRetries.delete(nodeId);
        if (closing) return;
        for (const backend of pending.values())
          if (backend.nodeId === nodeId) scheduleCleanup(backend);
      },
      delay > 0 ? Math.ceil(delay) : settings.cleanupTimeoutMs,
    );
    timer.unref();
    cleanupRetries.set(nodeId, timer);
  }

  function scheduleCleanup(backend: Backend, force = false) {
    const backendKey = key(backend);
    if (cleaning.has(backendKey)) return;
    const backoff = cleanupBackoff.get(backend.nodeId);
    if (
      (!force && backoff && performance.now() < backoff.until) ||
      (cleanupActive.get(backend.nodeId) ?? 0) >= settings.maxCleanupConnections
    ) {
      retryCleanup(backend.nodeId);
      return;
    }
    cleaning.add(backendKey);
    let cleared = false;
    const task = cleanupBackend(backend)
      .then((removed) => {
        cleared = removed;
      })
      .catch(() => {
        incident('backend_cleanup_failed', backend.nodeId);
      })
      .finally(() => {
        cleanupTasks.delete(task);
        cleaning.delete(backendKey);
        if (cleared) {
          cleanupBackoff.delete(backend.nodeId);
          wake();
        } else {
          const failures = (cleanupBackoff.get(backend.nodeId)?.failures ?? 0) + 1;
          const delay = Math.min(2000, 100 * 2 ** Math.min(4, failures - 1));
          cleanupBackoff.set(backend.nodeId, { failures, until: performance.now() + delay });
          retryCleanup(backend.nodeId);
        }
      });
    cleanupTasks.add(task);
  }

  async function scanNode(
    node: PhysicalNode,
    timeout = settings.cleanupTimeoutMs,
    deferCleanup = false,
  ): Promise<{ here: Backend; residues: Backend[] }> {
    const client = await cleanupClient(node, timeout);
    let here: Backend;
    const discoveredResidues: Backend[] = [];
    try {
      here = await identity(client, node.id);
      for (const [id, other] of discovered) {
        if (id !== node.id && other.address === here.address && other.port === here.port) {
          if (!reconciled) {
            for (const [backendKey, backend] of pending)
              if (backend.nodeId === id || backend.nodeId === node.id) pending.delete(backendKey);
            discovered.delete(id);
            unreconciled.add(id);
          } else {
            for (const [backendKey, backend] of pending)
              if (backend.nodeId === node.id) pending.delete(backendKey);
          }
          discovered.delete(node.id);
          unreconciled.add(node.id);
          throw new StoreError('storage_unavailable');
        }
      }
      discovered.set(node.id, here);
      const residues = await client.query(
        `SELECT pid,backend_start::text AS started,datname AS database,usename AS username,application_name AS application
 FROM pg_stat_activity WHERE starts_with(application_name,$1) AND datname=current_database() AND pid<>pg_backend_pid()`,
        [applicationPrefix],
      );
      if (
        purpose === 'maintenance' &&
        residues.rows.some(
          (residue) =>
            Number(residue.application.slice(applicationPrefix.length).split(':')[0]) > Date.now(),
        )
      )
        throw new StoreError('overloaded');
      for (const residue of residues.rows) {
        if ([...all].some((connection) => connection.backend.application === residue.application))
          continue;
        const backend = { ...here, ...residue } as Backend;
        pending.set(key(backend), backend);
        discoveredResidues.push(backend);
      }
      for (const [application, id] of unresolved)
        if (id === node.id) unresolved.delete(application);
      unreconciled.delete(node.id);
      if (residues.rows.length > settings.maxConnections)
        incident('startup_backend_budget_exceeded', node.id);
    } finally {
      await finishCleanup(client);
    }
    if (reconciled && !closing && !deferCleanup)
      for (const backend of discoveredResidues) scheduleCleanup(backend);
    return { here, residues: discoveredResidues };
  }

  async function reconcile() {
    if (reconciled) return;
    if (!initialization)
      initialization = (async () => {
        let reconciledInAttempt = 0;
        for (const node of nodes) {
          if (closing) throw new StoreError('overloaded');
          try {
            await scanNode(node);
            reconciledInAttempt += 1;
          } catch (error) {
            unreconciled.add(node.id);
            if (closing || input.profile !== 'ha') throw error;
            if (error instanceof StoreError) throw error;
            incident('physical_node_unavailable', node.id);
          }
        }
        if (input.profile === 'ha' && reconciledInAttempt < Math.floor(nodes.length / 2) + 1)
          throw new StoreError('storage_unavailable');
        for (const backend of pending.values()) {
          if (closing) throw new StoreError('overloaded');
          await cleanupBackend(backend);
        }
        if (pending.size) throw new StoreError('storage_unavailable');
        reconciled = true;
      })().catch((error: unknown) => {
        initialization = undefined;
        throw error;
      });
    await initialization;
  }

  async function reconcileUnresolved(node: PhysicalNode, value: Budget) {
    const applications = [...unresolved]
      .filter(([, nodeId]) => nodeId === node.id)
      .map(([application]) => application);
    if (!applications.length) return;
    const client = await cleanupClient(node, Math.min(settings.cleanupTimeoutMs, remaining(value)));
    try {
      const here = await guardedWait(identity(client, node.id), value, () => {
        void client.end().catch(() => undefined);
      });
      const target = discovered.get(node.id);
      if (
        !target ||
        target.address !== here.address ||
        target.port !== here.port ||
        target.database !== here.database
      )
        throw new StoreError('storage_unavailable');
      if (target.serverStarted !== here.serverStarted) {
        if (input.profile === 'ha') throw new StoreError('storage_unavailable');
        for (const [backendKey, item] of pending) {
          if (item.nodeId === node.id && item.serverStarted !== here.serverStarted)
            pending.delete(backendKey);
        }
        discovered.set(node.id, here);
      }
      const residues = await guardedWait(
        client.query(
          `SELECT pid,backend_start::text AS started,datname AS database,usename AS username,application_name AS application
 FROM pg_stat_activity WHERE application_name=ANY($1::text[]) AND datname=current_database() AND pid<>pg_backend_pid()`,
          [applications],
        ),
        value,
        () => {
          void client.end().catch(() => undefined);
        },
      );
      for (const residue of residues.rows) {
        const backend = { ...here, ...residue } as Backend;
        pending.set(key(backend), backend);
      }
      for (const application of applications) unresolved.delete(application);
    } finally {
      await finishCleanup(client);
    }
    if (!closing)
      for (const backend of pending.values())
        if (backend.nodeId === node.id) scheduleCleanup(backend);
  }

  async function discoverPrimary(value: Budget): Promise<PhysicalNode> {
    if (input.profile !== 'ha') {
      await reconcileUnresolved(nodes[0], value);
      return nodes[0];
    }
    const primary: PhysicalNode[] = [];
    const timeout = Math.max(
      1,
      Math.min(settings.cleanupTimeoutMs, Math.floor(settings.poolWaitMs / 2), remaining(value)),
    );
    await Promise.allSettled(
      nodes.map(async (node) => {
        let client: Client | undefined;
        let deferredResidues: Backend[] = [];
        try {
          if (unreconciled.has(node.id)) {
            const scanned = await guardedWait(scanNode(node, timeout, true), value);
            deferredResidues = scanned.residues;
          }
          let abandoned = false;
          let openedClient: Client | undefined;
          const openingCleanup = cleanupClient(node, timeout).then((opened) => {
            if (abandoned) {
              void finishCleanup(opened);
              return opened;
            }
            openedClient = opened;
            return opened;
          });
          client = await guardedWait(openingCleanup, value, () => {
            abandoned = true;
            if (openedClient) {
              const stale = openedClient;
              openedClient = undefined;
              void finishCleanup(stale);
            }
          });
          openedClient = undefined;
          remaining(value);
          const here = await guardedWait(identity(client, node.id), value, () => {
            void client?.end().catch(() => undefined);
          });
          const previous = discovered.get(node.id);
          if (
            previous &&
            (previous.address !== here.address ||
              previous.port !== here.port ||
              previous.database !== here.database)
          )
            throw new StoreError('storage_unavailable');
          for (const [id, other] of discovered) {
            if (id !== node.id && other.address === here.address && other.port === here.port)
              throw new StoreError('storage_unavailable');
          }
          if (previous && previous.serverStarted !== here.serverStarted) {
            for (const [backendKey, item] of pending) {
              if (item.nodeId === node.id && item.serverStarted !== here.serverStarted)
                pending.delete(backendKey);
            }
          }
          discovered.set(node.id, here);
          remaining(value);
          const result = await guardedWait(
            client.query('SELECT pg_is_in_recovery() AS recovery'),
            value,
            () => {
              void client?.end().catch(() => undefined);
            },
          );
          if (!result.rows[0].recovery) primary.push(node);
        } catch {
          incident('physical_node_unavailable', node.id);
        } finally {
          if (client) await finishCleanup(client);
          if (!closing && deferredResidues.length)
            for (const backend of deferredResidues) scheduleCleanup(backend);
        }
      }),
    );
    if (primary.length !== 1 || unreconciled.has(primary[0].id))
      throw new StoreError('storage_unavailable');
    await reconcileUnresolved(primary[0], value);
    return primary[0];
  }

  async function primaryNode(value: Budget): Promise<PhysicalNode> {
    remaining(value);
    if (input.profile !== 'ha' && !unresolved.size) return nodes[0];
    if (!discovery) {
      const controller = new AbortController();
      discoveryController = controller;
      const shared = budget({
        signal: controller.signal,
        deadlineAtMs: Date.now() + settings.poolWaitMs,
      });
      discovery = discoverPrimary(shared).finally(() => {
        discovery = undefined;
        discoveryController = undefined;
        wake();
      });
    }
    return guardedWait(discovery, value);
  }

  async function prepare(value: Budget) {
    remaining(value);
    if (closing) throw new StoreError('overloaded');
    await guardedWait(reconcile(), value);
    remaining(value);
  }

  async function acquire(value: Budget): Promise<Connection> {
    remaining(value);
    const expires = Math.min(
      value.expires,
      performance.now() + (reconciled ? settings.poolWaitMs : initialPoolWaitMs),
    );
    const admission = { ...value, expires };
    await guardedWait(reconcile(), admission);
    while (true) {
      remaining(value);
      if (closing || performance.now() >= expires) throw new StoreError('overloaded');
      for (const backend of pending.values()) scheduleCleanup(backend);
      for (const connection of all) {
        if (!connection.busy && !connection.broken) {
          connection.busy = true;
          return connection;
        }
      }
      if (all.size + opening < settings.maxConnections) {
        const node = await primaryNode(admission);
        if (closing) throw new StoreError('overloaded');
        remaining(admission);
        if (unreconciled.has(node.id)) throw new StoreError('storage_unavailable');
        const nodePending = pendingForNode(node.id);
        const nodeConnections = [...all].filter(
          (connection) => connection.backend.nodeId === node.id,
        ).length;
        if (nodePending >= settings.maxPendingCleanup) {
          if (all.size === 0) throw new StoreError('overloaded');
        } else if (nodeConnections + opening + nodePending < settings.maxConnections) {
          const nonce =
            purpose === 'maintenance'
              ? randomUUID().replaceAll('-', '').slice(0, 11)
              : randomUUID().slice(0, 16);
          const application = `${applicationPrefix}${purpose === 'maintenance' ? `${value.options.deadlineAtMs}:` : ''}${generation}:${nonce}`;
          const client = newClient(
            node.connectionString,
            application,
            Math.max(1, remaining(admission)),
          );
          opening++;
          connecting.add(client);
          let backend: Backend | undefined;
          let created: Connection | undefined;
          const establish = async () => {
            try {
              await client.connect();
              backend = await identity(client, node.id);
              const target = discovered.get(node.id);
              if (
                !target ||
                target.address !== backend.address ||
                target.port !== backend.port ||
                target.database !== backend.database
              )
                throw new StoreError('storage_unavailable');
              if (target.serverStarted !== backend.serverStarted) {
                if (input.profile === 'ha') throw new StoreError('storage_unavailable');
                for (const [backendKey, item] of pending) {
                  if (item.nodeId === node.id && item.serverStarted !== backend.serverStarted)
                    pending.delete(backendKey);
                }
                discovered.set(node.id, backend);
              }
              if (input.requireTls) {
                const tls = await client.query(
                  'SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()',
                );
                if (!tls.rows[0]?.ssl) throw new StoreError('storage_unavailable');
              }
              if (input.profile === 'ha') {
                const forbiddenRoles = [
                  'telemetry_collector',
                  'telemetry_query',
                  'telemetry_worker',
                ].filter((roleName) => roleName !== `telemetry_${input.role}`);
                const safe = await client.query(
                  `SELECT rolsuper,rolbypassrls,rolconnlimit,
 pg_has_role(session_user,'telemetry_owner','MEMBER') AS owner,
 pg_has_role(session_user,'telemetry_cleanup','MEMBER') AS cleanup,
 (pg_has_role(session_user,$1,'MEMBER') OR pg_has_role(session_user,$2,'MEMBER')) AS other
 FROM pg_roles WHERE rolname=session_user`,
                  [forbiddenRoles[0], forbiddenRoles[1]],
                );
                const login = safe.rows[0];
                if (
                  !login ||
                  login.rolsuper ||
                  login.rolbypassrls ||
                  login.owner ||
                  login.cleanup ||
                  login.other ||
                  login.rolconnlimit < 1 ||
                  login.rolconnlimit > settings.maxConnections
                )
                  throw new StoreError('storage_unavailable');
              }
              await client.query(
                `SET ROLE ${purpose === 'maintenance' ? 'telemetry_owner' : `telemetry_${input.role}`}; SET SESSION client_min_messages=warning; SET SESSION jit=off`,
              );
              const messages = await client.query(
                "SELECT current_setting('client_min_messages') AS messages, r.rolsuper,r.rolbypassrls FROM pg_roles r WHERE rolname=current_user",
              );
              if (
                messages.rows[0]?.messages !== 'warning' ||
                messages.rows[0]?.rolsuper ||
                messages.rows[0]?.rolbypassrls
              )
                throw new StoreError('storage_unavailable');
              remaining(admission);
              if (closing) throw new StoreError('overloaded');
              const connection: Connection = {
                client,
                backend,
                broken: false,
                transportFailed: false,
                busy: true,
              };
              created = connection;
              client.on('error', () => {
                connection.transportFailed = true;
                discard(connection);
              });
              client.on('end', () => {
                if (!closing) connection.transportFailed = true;
                discard(connection);
              });
              all.add(connection);
              return connection;
            } catch (error) {
              void client.end().catch(() => undefined);
              if (backend) {
                pending.set(key(backend), backend);
                scheduleCleanup(backend);
              } else {
                unresolved.set(application, node.id);
              }
              throw error instanceof StoreError ? error : new StoreError('storage_unavailable');
            } finally {
              opening--;
              connecting.delete(client);
              wake();
            }
          };
          return guardedWait(establish(), admission, () => {
            if (created) discard(created);
            else void client.end().catch(() => undefined);
          });
        }
      }
      if (performance.now() >= expires || waiting.size >= settings.maxConnections)
        throw new StoreError('overloaded');
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          done();
          reject(new StoreError('storage_unavailable'));
        };
        const timer = setTimeout(
          () => {
            done();
            reject(
              admission.expires === admission.requestExpires
                ? new RequestDeadlineExceeded()
                : new StoreError('overloaded'),
            );
          },
          Math.max(1, expires - performance.now()),
        );
        const finish = () => {
          done();
          resolve();
        };
        function done() {
          clearTimeout(timer);
          waiting.delete(finish);
          value.options.signal.removeEventListener('abort', abort);
        }
        waiting.add(finish);
        value.options.signal.addEventListener('abort', abort, { once: true });
        if (value.options.signal.aborted) abort();
      });
    }
  }

  function discard(connection: Connection) {
    if (connection.broken) return;
    connection.broken = true;
    all.delete(connection);
    pending.set(key(connection.backend), connection.backend);
    void connection.client.end().catch(() => undefined);
    scheduleCleanup(connection.backend);
    wake();
  }

  function discardNode(nodeId: string) {
    for (const connection of all) {
      if (connection.backend.nodeId === nodeId && !connection.busy) discard(connection);
    }
  }

  function release(connection: Connection) {
    if (!connection.broken) {
      connection.busy = false;
      wake();
    }
  }

  async function query<Row extends QueryResultRow = QueryResultRow>(
    connection: Connection,
    text: string,
    values: unknown[] | undefined,
    value: Budget,
    name?: string,
  ): Promise<QueryResult<Row>> {
    const timeout = remaining(value);
    const config =
      purpose === 'maintenance'
        ? { name, text, values, query_timeout: timeout }
        : { name, text, values };
    const pendingQuery = connection.client.query<Row>(config).catch((error: unknown) => {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (!/^[0-9A-Z]{5}$/.test(code)) {
        connection.transportFailed = true;
        discard(connection);
      }
      throw error;
    });
    return guardedWait(pendingQuery, value, () => discard(connection));
  }

  async function commit(
    connection: Connection,
    value: Budget,
    onCommitStart?: () => void,
  ): Promise<void> {
    const allowed = Math.min(
      settings.commitTimeoutMs,
      remaining(value) - settings.responseReserveMs,
    );
    if (allowed <= 0) throw new RequestDeadlineExceeded();
    onCommitStart?.();
    const expires = performance.now() + allowed;
    let unknown = false;
    let rejectUnknown: (error: StoreError) => void = () => undefined;
    const markUnknown = () => {
      if (unknown) return;
      unknown = true;
      rejectUnknown(new StoreError('confirmation_unknown', 'unknown'));
      discard(connection);
    };
    const unknownPromise = new Promise<never>((_, reject) => {
      rejectUnknown = reject;
    });
    void unknownPromise.catch(() => undefined);
    connection.client.on('notice', markUnknown);
    connection.client.on('error', markUnknown);
    connection.client.on('end', markUnknown);
    value.options.signal.addEventListener('abort', markUnknown, { once: true });
    const timer = setTimeout(markUnknown, allowed);
    try {
      if (value.options.signal.aborted || performance.now() >= expires) markUnknown();
      if (unknown) throw new StoreError('confirmation_unknown', 'unknown');
      const result = await Promise.race([
        connection.client.query({ text: 'COMMIT', query_timeout: allowed } as {
          text: string;
          query_timeout: number;
        }),
        unknownPromise,
      ]);
      if (
        unknown ||
        value.options.signal.aborted ||
        performance.now() >= expires ||
        performance.now() >= value.expires ||
        result.command !== 'COMMIT'
      ) {
        markUnknown();
        throw new StoreError('confirmation_unknown', 'unknown');
      }
    } catch {
      markUnknown();
      throw new StoreError('confirmation_unknown', 'unknown');
    } finally {
      clearTimeout(timer);
      connection.client.off('notice', markUnknown);
      connection.client.off('error', markUnknown);
      connection.client.off('end', markUnknown);
      value.options.signal.removeEventListener('abort', markUnknown);
    }
  }

  async function close(options: OperationOptions) {
    closing = true;
    for (const timer of cleanupRetries.values()) clearTimeout(timer);
    cleanupRetries.clear();
    discoveryController?.abort();
    for (const client of connecting) void client.end().catch(() => undefined);
    wake();
    const value = budget(options);
    while ([...all].some((c) => c.busy) || opening) {
      if (performance.now() >= value.expires || options.signal.aborted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            waiting.delete(finish);
            resolve();
          },
          Math.min(20, Math.max(1, value.expires - performance.now())),
        );
        const finish = () => {
          clearTimeout(timer);
          resolve();
        };
        waiting.add(finish);
      });
    }
    for (const connection of all) discard(connection);
    await guardedWait(Promise.allSettled([initialization, discovery]), value).catch(
      () => undefined,
    );
    const attempted = new Set<string>();
    while (performance.now() < value.expires && !options.signal.aborted) {
      for (const backend of pending.values()) {
        const backendKey = key(backend);
        if (attempted.has(backendKey)) continue;
        scheduleCleanup(backend, true);
        if (cleaning.has(backendKey)) attempted.add(backendKey);
      }
      if (!cleanupTasks.size) break;
      try {
        await guardedWait(Promise.allSettled(cleanupTasks), value);
      } catch {
        break;
      }
    }
  }

  return {
    pendingCleanup: () => new Map(nodes.map(({ id }) => [id, pendingForNode(id)])),
    prepare,
    acquire,
    release,
    discard,
    discardNode,
    query,
    commit,
    close,
    settings,
  };
}

async function guardedWait<T>(promise: Promise<T>, value: Budget, cancel?: () => void): Promise<T> {
  let left: number;
  try {
    left = remaining(value);
  } catch (error) {
    void promise.catch(() => undefined);
    cancel?.();
    throw error;
  }
  return new Promise<T>((resolve, reject) => {
    const fail = () => {
      cleanup();
      cancel?.();
      reject(
        value.options.signal.aborted ? new StoreError('storage_unavailable') : expiredBudget(value),
      );
    };
    const timer = setTimeout(fail, left);
    function cleanup() {
      clearTimeout(timer);
      value.options.signal.removeEventListener('abort', fail);
    }
    value.options.signal.addEventListener('abort', fail, { once: true });
    promise.then(
      (result) => {
        cleanup();
        if (value.options.signal.aborted || performance.now() >= value.expires) {
          cancel?.();
          reject(
            value.options.signal.aborted
              ? new StoreError('storage_unavailable')
              : expiredBudget(value),
          );
          return;
        }
        resolve(result);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
    if (value.options.signal.aborted) fail();
  });
}
