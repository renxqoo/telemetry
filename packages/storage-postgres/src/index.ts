import { createTraceStore } from './traces.js';
import { createProductStores } from './product.js';
import type {
  CanonicalBatch,
  EventKey,
  EventQuery,
  OperationOptions,
  QueryAccess,
  SerializedEventLookup,
  SerializedEventPage,
  TelemetryStore,
  TraceQueryAccess,
  WriteReceipt,
} from '../../storage-contract/src/index.js';
import { StoreError } from '../../storage-contract/src/index.js';
import type { Acknowledgement } from '../../protocol/src/types.js';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  budget,
  createConnections,
  remaining,
  type Budget,
  type Connection,
} from './connections.js';
import { positiveInteger, type PostgresStoreOptions } from './options.js';

export { migrate, maintain } from './schema.js';
export type {
  PostgresStoreOptions,
  MaintenanceOptions,
  MaintenanceResult,
  MigrationOptions,
} from './options.js';

const coalesceFallback = Symbol('coalesce_fallback');
const maxCoalescedEvents = 200;

const appendEventsSql =
  'SELECT fast,received_at,retain_until FROM telemetry.append_events_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)';
const findEventsSql =
  'SELECT items_json,row_count,has_more,last_received_at,last_service,last_source,last_id FROM telemetry.find_events_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37)';
const getEventSql =
  'SELECT status,event_json FROM telemetry.get_event_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)';

function validateAccess(access: QueryAccess | TraceQueryAccess) {
  const allowedKinds = 'allowedKinds' in access ? access.allowedKinds : ['span'];
  if (
    !access.projectId ||
    !access.environment ||
    !access.actorKeyId ||
    !access.requestId ||
    !access.queryDigest ||
    !access.allowedServices.length ||
    !allowedKinds.length ||
    allowedKinds.some(
      (kind) =>
        kind !== 'event' &&
        kind !== 'error' &&
        !(kind === 'span' && ['spans', 'trace'].includes(access.queryKind)),
    )
  )
    throw new StoreError('forbidden');
  if (
    (access.queryKind === 'errors' || access.queryKind === 'error') &&
    (allowedKinds.length !== 1 || allowedKinds[0] !== 'error')
  )
    throw new StoreError('forbidden');
  positiveInteger(access.auditRetentionDays, 'auditRetentionDays', 3660);
}

export function createPostgresStore(options: PostgresStoreOptions): TelemetryStore {
  const connections = createConnections(options);
  const { settings } = connections;
  const requireHa = options.profile === 'ha';

  async function verify(connection: Connection, value: Budget) {
    const result = requireHa
      ? await connections.query(
          connection,
          `SELECT current_setting('synchronous_commit') AS sync,
 current_setting('client_min_messages') AS messages,current_setting('fsync') AS fsync,
 current_setting('full_page_writes') AS full_page_writes,current_setting('synchronous_standby_names') AS standbys,
 pg_is_in_recovery() AS recovery,
 telemetry.sync_replica_available() AS sync_available`,
          undefined,
          value,
          'telemetry_verify_session_ha',
        )
      : await connections.query(
          connection,
          `SELECT current_setting('synchronous_commit') AS sync,
 current_setting('client_min_messages') AS messages,
 pg_is_in_recovery() AS recovery`,
          undefined,
          value,
          'telemetry_verify_session_dev',
        );
    const row = result.rows[0];
    if (row.recovery) {
      connection.transportFailed = true;
      connections.discard(connection);
      connections.discardNode(connection.backend.nodeId);
      throw new StoreError('storage_unavailable');
    }
    if (row.messages !== 'warning' || row.sync !== 'on') {
      connections.discard(connection);
      throw new StoreError('storage_unavailable');
    }
    if (
      requireHa &&
      (row.fsync !== 'on' || row.full_page_writes !== 'on' || !row.standbys || !row.sync_available)
    )
      throw new StoreError('storage_unavailable');
  }

  async function transaction<T>(
    operation: OperationOptions,
    readTarget: 'telemetry_events' | 'trace_spans' | null,
    work: (connection: Connection, value: Budget) => Promise<{ result: T; verified: boolean }>,
    onCommitStart?: () => void,
  ): Promise<T> {
    const value = budget(operation);
    let dataBudget: Budget | undefined;
    for (let attempt = 0; ; attempt++) {
      const connection = await connections.acquire(dataBudget ?? value);
      dataBudget ??= {
        ...value,
        expires: Math.min(value.expires, performance.now() + settings.statementTimeoutMs),
      };
      let begun = false;
      let commitStarted = false;
      let ended = false;
      try {
        const sqlBudget = Math.min(settings.statementTimeoutMs, remaining(dataBudget));
        const lockBudget = Math.min(settings.lockTimeoutMs, sqlBudget);
        const setupSql = readTarget
          ? `BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL transaction_read_only=off; SET LOCAL statement_timeout=${sqlBudget}; SET LOCAL lock_timeout=${lockBudget}; SET LOCAL synchronous_commit=on; SET LOCAL client_min_messages=warning; LOCK TABLE ONLY telemetry.${readTarget} IN ACCESS SHARE MODE`
          : `BEGIN; SET LOCAL statement_timeout=${sqlBudget}; SET LOCAL lock_timeout=${lockBudget}; SET LOCAL synchronous_commit=on; SET LOCAL client_min_messages=warning`;
        begun = true;
        await connections.query(connection, setupSql, undefined, dataBudget);
        const { result, verified } = await work(connection, dataBudget);
        if (!verified) await verify(connection, dataBudget);
        if (remaining(value) <= settings.responseReserveMs)
          throw new StoreError('storage_unavailable');
        commitStarted = true;
        onCommitStart?.();
        await connections.commit(connection, value);
        ended = true;
        return result;
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : '';
        const message = error instanceof Error ? error.message : '';
        if (message === 'storage_in_recovery') {
          connection.transportFailed = true;
          connections.discard(connection);
          connections.discardNode(connection.backend.nodeId);
        } else if (message === 'storage_unsafe_session') {
          connections.discard(connection);
        } else if (
          code === '0A000' ||
          code === '25006' ||
          code === '57P01' ||
          code === '57P02' ||
          code === '57P03' ||
          code.startsWith('08')
        ) {
          connection.transportFailed = true;
          connections.discard(connection);
          connections.discardNode(connection.backend.nodeId);
        } else if (connection.transportFailed) {
          connections.discardNode(connection.backend.nodeId);
        }
        if (begun && !commitStarted && !connection.broken) {
          try {
            await connections.query(connection, 'ROLLBACK', undefined, value);
            ended = true;
          } catch {
            connections.discard(connection);
          }
        }
        if (error === coalesceFallback) throw error;
        if (attempt === 0 && ended && (code === '40P01' || code === '40001')) {
          remaining(dataBudget);
          continue;
        }
        if (error instanceof StoreError) throw error;
        if (code === 'P0001') {
          if (message === 'storage_integrity_error')
            throw new StoreError('storage_integrity_error');
          if (message === 'audit_unavailable') throw new StoreError('audit_unavailable');
        }
        throw new StoreError('storage_unavailable', commitStarted ? 'unknown' : 'not_committed');
      } finally {
        if (begun && !ended) connections.discard(connection);
        connections.release(connection);
      }
    }
  }

  function buildEventArrays(sorted: CanonicalBatch['events']) {
    const idArr: string[] = [];
    const kindArr: string[] = [];
    const digestArr: string[] = [];
    const occurredArr: string[] = [];
    const nameArr: string[] = [];
    const propArr: string[] = [];
    const ctxArr: (string | null)[] = [];
    const errArr: (string | null)[] = [];
    const fpArr: (string | null)[] = [];
    const truncArr: (boolean | null)[] = [];
    const srArr: (number | null)[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i]!;
      const p = item.payload;
      idArr.push(p.id);
      kindArr.push(p.kind);
      digestArr.push(item.digest);
      occurredArr.push(p.occurred_at);
      nameArr.push(p.name);
      propArr.push(JSON.stringify(p.properties));
      ctxArr.push(p.context !== undefined ? JSON.stringify(p.context) : null);
      errArr.push(p.error !== undefined ? JSON.stringify(p.error) : null);
      fpArr.push(item.fingerprint ?? null);
      truncArr.push(p.truncated ?? null);
      srArr.push(p.sample_rate ?? null);
    }
    return {
      idArr,
      kindArr,
      digestArr,
      occurredArr,
      nameArr,
      propArr,
      ctxArr,
      errArr,
      fpArr,
      truncArr,
      srArr,
    };
  }

  async function appendBatchSolo(
    batch: CanonicalBatch,
    operation: OperationOptions,
  ): Promise<WriteReceipt> {
    const { scope: current, events } = batch;
    const sorted = [...events].sort((a, b) =>
      a.payload.id < b.payload.id ? -1 : a.payload.id > b.payload.id ? 1 : 0,
    );
    const {
      idArr,
      kindArr,
      digestArr,
      occurredArr,
      nameArr,
      propArr,
      ctxArr,
      errArr,
      fpArr,
      truncArr,
      srArr,
    } = buildEventArrays(sorted);

    try {
      return await transaction(operation, null, async (connection, value) => {
        const operationId = randomUUID();
        const nonce = randomUUID();
        const fastRes = await connections.query(
          connection,
          appendEventsSql,
          [
            current.projectId,
            current.environment,
            current.service,
            current.source,
            current.release,
            current.buildId,
            current.policyVersion,
            current.retentionDays,
            current.receiptDays,
            operationId,
            nonce,
            idArr,
            kindArr,
            digestArr,
            occurredArr,
            nameArr,
            propArr,
            ctxArr,
            errArr,
            fpArr,
            truncArr,
            srArr,
            requireHa,
          ],
          value,
          'telemetry_append_events_tx',
        );
        const fastRow = fastRes.rows[0]!;
        if (fastRow.fast) {
          const receivedAtIso = new Date(fastRow.received_at).toISOString();
          const retainUntilIso = new Date(fastRow.retain_until).toISOString();
          const acknowledged: Acknowledgement[] = [];
          for (let i = 0; i < events.length; i++) {
            acknowledged.push({
              id: events[i]!.payload.id,
              status: 'stored',
              received_at: receivedAtIso,
              retain_until: retainUntilIso,
            });
          }
          return { result: { acknowledged }, verified: true };
        }

        await connections.query(
          connection,
          `WITH locked AS (
 SELECT project_id,environment,service,source,event_id FROM telemetry.ingest_receipts
 WHERE project_id=$1 AND environment=$2 AND service=$3 AND source=$4 AND event_id=ANY($5::text[]) AND first_operation_id<>$7::uuid
 ORDER BY event_id COLLATE "C" FOR UPDATE)
 UPDATE telemetry.ingest_receipts r SET confirmation_nonce=$6::uuid FROM locked l
 WHERE r.project_id=$1 AND r.environment=$2 AND r.service=$3 AND r.source=$4 AND r.event_id=ANY($5::text[]) AND r.event_id=l.event_id`,
          [
            current.projectId,
            current.environment,
            current.service,
            current.source,
            idArr,
            nonce,
            operationId,
          ],
          value,
        );
        const inserted = await connections.query(
          connection,
          `SELECT r.event_id,r.kind,r.payload_digest,r.first_received_at,r.retain_until,r.first_operation_id,clock_timestamp() AS now
 FROM telemetry.ingest_receipts r
 WHERE r.project_id=$1 AND r.environment=$2 AND r.service=$3 AND r.source=$4 AND r.event_id=ANY($5::text[])`,
          [current.projectId, current.environment, current.service, current.source, idArr],
          value,
        );
        const receiptById = new Map(inserted.rows.map((row) => [row.event_id as string, row]));
        const asOf = inserted.rows[0] ? new Date(inserted.rows[0].now).getTime() : Date.now();
        const conflicts = events.flatMap((event, index) => {
          const row = receiptById.get(event.payload.id);
          if (!row) throw new StoreError('storage_unavailable');
          return row.payload_digest !== event.digest || row.kind !== event.payload.kind
            ? [{ index, id: event.payload.id, reason: 'payload_mismatch' }]
            : [];
        });
        if (conflicts.length) throw new StoreError('event_conflict', 'not_committed', conflicts);
        const expired = events.flatMap((event, index) =>
          new Date(receiptById.get(event.payload.id)!.retain_until).getTime() <= asOf
            ? [{ index, id: event.payload.id, reason: 'retention_expired' }]
            : [],
        );
        if (expired.length) throw new StoreError('event_expired', 'not_committed', expired);
        const freshSorted = sorted.filter(
          (event) => receiptById.get(event.payload.id)!.first_operation_id === operationId,
        );
        if (freshSorted.length) {
          const ins = await connections.query(
            connection,
            `INSERT INTO telemetry.telemetry_events
 (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,error,fingerprint,truncated,sample_rate,policy_version,retain_until)
 SELECT r.project_id,r.environment,r.service,r.source,r.first_received_at,r.event_id,r.kind,u.occurred_at,$6,$7,u.name,u.properties,u.context,u.error,u.fingerprint,u.truncated,u.sample_rate,r.policy_version,r.retain_until
 FROM unnest($1::text[],$9::timestamptz[],$10::text[],$11::jsonb[],$12::jsonb[],$13::jsonb[],$14::text[],$15::boolean[],$16::double precision[])
  AS u(id,occurred_at,name,properties,context,error,fingerprint,truncated,sample_rate)
 JOIN telemetry.ingest_receipts r ON r.project_id=$2 AND r.environment=$3 AND r.service=$4 AND r.source=$5 AND r.event_id=u.id
 WHERE r.first_operation_id=$8::uuid AND r.event_id=ANY($1::text[])`,
            [
              freshSorted.map((e) => e.payload.id),
              current.projectId,
              current.environment,
              current.service,
              current.source,
              current.release,
              current.buildId,
              operationId,
              freshSorted.map((e) => e.payload.occurred_at),
              freshSorted.map((e) => e.payload.name),
              freshSorted.map((e) => JSON.stringify(e.payload.properties)),
              freshSorted.map((e) =>
                e.payload.context !== undefined ? JSON.stringify(e.payload.context) : null,
              ),
              freshSorted.map((e) =>
                e.payload.error !== undefined ? JSON.stringify(e.payload.error) : null,
              ),
              freshSorted.map((e) => e.fingerprint ?? null),
              freshSorted.map((e) => e.payload.truncated ?? null),
              freshSorted.map((e) => e.payload.sample_rate ?? null),
            ],
            value,
          );
          if (ins.rowCount !== freshSorted.length) throw new StoreError('storage_integrity_error');
          const freshFirst = receiptById.get(freshSorted[0]!.payload.id)!;
          await connections.query(
            connection,
            `SELECT telemetry.record_event_aggregates($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::text[],$9::text[],$10::text[],$11::jsonb[],$12::jsonb[],$13::text[])`,
            [
              current.projectId,
              current.environment,
              current.service,
              current.source,
              current.release,
              new Date(freshFirst.first_received_at).toISOString(),
              new Date(freshFirst.retain_until).toISOString(),
              freshSorted.map((e) => e.payload.id),
              freshSorted.map((e) => e.payload.kind),
              freshSorted.map((e) => e.payload.name),
              freshSorted.map((e) =>
                e.payload.context !== undefined ? JSON.stringify(e.payload.context) : null,
              ),
              freshSorted.map((e) =>
                e.payload.error !== undefined ? JSON.stringify(e.payload.error) : null,
              ),
              freshSorted.map((e) => e.fingerprint ?? null),
            ],
            value,
          );
        }
        const duplicateEvents = events.filter(
          (event) => receiptById.get(event.payload.id)!.first_operation_id !== operationId,
        );
        if (duplicateEvents.length) {
          const duplicatePairs = duplicateEvents.map((event) => ({
            id: event.payload.id,
            receivedAt: new Date(
              receiptById.get(event.payload.id)!.first_received_at,
            ).toISOString(),
          }));
          const receivedTimes = [...new Set(duplicatePairs.map((item) => item.receivedAt))].sort();
          await connections.query(connection, 'SET LOCAL enable_sort=off', undefined, value);
          const present = await connections.query(
            connection,
            `SELECT found.event_id, found.received_at, found.kind
 FROM unnest($7::timestamptz[], $8::text[]) AS u(received_at, event_id)
 CROSS JOIN LATERAL (
  SELECT e.event_id, e.received_at, e.kind FROM telemetry.telemetry_events e
  WHERE e.project_id=$1 AND e.environment=$2 AND e.service=$3 AND e.source=$4
    AND e.received_at>=$5::timestamptz AND e.received_at<=$6::timestamptz
    AND e.received_at=u.received_at AND e.event_id>=u.event_id AND e.event_id<=u.event_id
  ORDER BY e.project_id, e.environment, e.received_at, e.service, e.source, e.event_id
  LIMIT 1
 ) found`,
            [
              current.projectId,
              current.environment,
              current.service,
              current.source,
              receivedTimes[0],
              receivedTimes.at(-1)!,
              duplicatePairs.map((item) => item.receivedAt),
              duplicatePairs.map((item) => item.id),
            ],
            value,
          );
          await connections.query(connection, 'SET LOCAL enable_sort=on', undefined, value);
          const presentKeys = new Set(
            present.rows.map(
              (row) => `${row.event_id}:${new Date(row.received_at).getTime()}:${row.kind}`,
            ),
          );
          const missingIds = duplicateEvents
            .map((event) => event.payload.id)
            .filter((id) => {
              const row = receiptById.get(id)!;
              return !presentKeys.has(
                `${id}:${new Date(row.first_received_at).getTime()}:${row.kind}`,
              );
            });
          if (missingIds.length) {
            const checked = await connections.query(
              connection,
              'SELECT clock_timestamp() AS now',
              undefined,
              value,
            );
            const checkedAt = new Date(checked.rows[0].now).getTime();
            const missingExpired = new Set(
              missingIds.filter(
                (id) => new Date(receiptById.get(id)!.retain_until).getTime() <= checkedAt,
              ),
            );
            if (missingExpired.size === missingIds.length) {
              const items = events.flatMap((event, index) =>
                missingExpired.has(event.payload.id)
                  ? [{ index, id: event.payload.id, reason: 'retention_expired' }]
                  : [],
              );
              throw new StoreError('event_expired', 'not_committed', items);
            }
            throw new StoreError('storage_integrity_error');
          }
        }
        const acknowledged: Acknowledgement[] = events.map((event) => {
          const row = receiptById.get(event.payload.id)!;
          return {
            id: event.payload.id,
            status: row.first_operation_id === operationId ? 'stored' : 'already_present',
            received_at: new Date(row.first_received_at).toISOString(),
            retain_until: new Date(row.retain_until).toISOString(),
          };
        });
        return { result: { acknowledged }, verified: false };
      });
    } catch (error) {
      if (
        requireHa &&
        error instanceof StoreError &&
        (error.code === 'event_conflict' || error.code === 'event_expired') &&
        error.items?.length
      ) {
        const rejectIds = error.items
          .map((item) => item.id)
          .filter((id): id is string => typeof id === 'string')
          .sort();
        if (rejectIds.length) {
          await transaction(operation, null, async (connection, value) => {
            await connections.query(
              connection,
              `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',ARRAY[$3::text]::text,true),set_config('telemetry.kinds','{"event","error"}',true)`,
              [current.projectId, current.environment, current.service],
              value,
            );
            await connections.query(
              connection,
              `WITH locked AS (
 SELECT event_id FROM telemetry.ingest_receipts
 WHERE project_id=$1 AND environment=$2 AND service=$3 AND source=$4 AND event_id=ANY($5::text[])
 ORDER BY event_id COLLATE "C" FOR UPDATE)
 UPDATE telemetry.ingest_receipts r SET confirmation_nonce=$6::uuid FROM locked l
 WHERE r.project_id=$1 AND r.environment=$2 AND r.service=$3 AND r.source=$4 AND r.event_id=ANY($5::text[]) AND r.event_id=l.event_id`,
              [
                current.projectId,
                current.environment,
                current.service,
                current.source,
                rejectIds,
                randomUUID(),
              ],
              value,
            );
            return { result: undefined, verified: false };
          });
        }
      }
      throw error;
    }
  }

  interface EventWaiter {
    batch: CanonicalBatch;
    operation: OperationOptions;
    resolve: (receipt: WriteReceipt) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort: () => void;
    settled: boolean;
  }
  interface EventLane {
    queue: EventWaiter[];
    active: number;
  }
  const eventLanes = new Map<string, EventLane>();
  const maxEventFlushers = Math.min(settings.maxConnections, 8);
  let storeClosing = false;

  function cleanupEventWaiter(waiter: EventWaiter) {
    clearTimeout(waiter.timer);
    waiter.operation.signal.removeEventListener('abort', waiter.onAbort);
  }

  async function drainEventLane(laneKey: string, lane: EventLane) {
    lane.active += 1;
    try {
      while (lane.queue.length > 0 && !storeClosing) {
        const group: EventWaiter[] = [];
        const seenIds = new Set<string>();
        let totalEvents = 0;
        let idx = 0;
        while (idx < lane.queue.length) {
          const waiter = lane.queue[idx]!;
          if (waiter.settled) {
            lane.queue.splice(idx, 1);
            continue;
          }
          if (waiter.operation.signal.aborted || Date.now() >= waiter.operation.deadlineAtMs) {
            lane.queue.splice(idx, 1);
            waiter.settled = true;
            cleanupEventWaiter(waiter);
            waiter.reject(new StoreError('storage_unavailable'));
            continue;
          }
          if (
            group.length > 0 &&
            (group.length >= 32 || totalEvents + waiter.batch.events.length > maxCoalescedEvents)
          )
            break;
          let collides = false;
          for (let j = 0; j < waiter.batch.events.length; j++) {
            if (seenIds.has(waiter.batch.events[j]!.payload.id)) {
              collides = true;
              break;
            }
          }
          if (collides) {
            idx += 1;
            continue;
          }
          lane.queue.splice(idx, 1);
          waiter.settled = true;
          cleanupEventWaiter(waiter);
          for (let j = 0; j < waiter.batch.events.length; j++) {
            seenIds.add(waiter.batch.events[j]!.payload.id);
          }
          group.push(waiter);
          totalEvents += waiter.batch.events.length;
        }
        if (!group.length) break;
        if (group.length === 1) {
          const single = group[0]!;
          try {
            single.resolve(await appendBatchSolo(single.batch, single.operation));
          } catch (error) {
            single.reject(error);
          }
          continue;
        }
        const scope = group[0]!.batch.scope;
        const combined: CanonicalBatch['events'] = [];
        let minDeadline = Infinity;
        for (let i = 0; i < group.length; i++) {
          const w = group[i]!;
          if (w.operation.deadlineAtMs < minDeadline) minDeadline = w.operation.deadlineAtMs;
          for (let j = 0; j < w.batch.events.length; j++) combined.push(w.batch.events[j]!);
        }
        combined.sort((a, b) =>
          a.payload.id < b.payload.id ? -1 : a.payload.id > b.payload.id ? 1 : 0,
        );
        const arrays = buildEventArrays(combined);
        const groupController = new AbortController();
        let commitStarted = false;
        const aborted = new Set<EventWaiter>();
        const listeners: { signal: AbortSignal; fn: () => void }[] = [];
        for (let i = 0; i < group.length; i++) {
          const w = group[i]!;
          const fn = () => {
            aborted.add(w);
            if (!commitStarted || aborted.size === group.length) groupController.abort();
          };
          w.operation.signal.addEventListener('abort', fn, { once: true });
          listeners.push({ signal: w.operation.signal, fn });
          if (w.operation.signal.aborted) fn();
        }
        const detach = () => {
          for (let i = 0; i < listeners.length; i++) {
            const entry = listeners[i]!;
            entry.signal.removeEventListener('abort', entry.fn);
          }
        };
        try {
          const outcome = await transaction(
            { signal: groupController.signal, deadlineAtMs: minDeadline },
            null,
            async (connection, value) => {
              const fastRes = await connections.query(
                connection,
                appendEventsSql,
                [
                  scope.projectId,
                  scope.environment,
                  scope.service,
                  scope.source,
                  scope.release,
                  scope.buildId,
                  scope.policyVersion,
                  scope.retentionDays,
                  scope.receiptDays,
                  randomUUID(),
                  randomUUID(),
                  arrays.idArr,
                  arrays.kindArr,
                  arrays.digestArr,
                  arrays.occurredArr,
                  arrays.nameArr,
                  arrays.propArr,
                  arrays.ctxArr,
                  arrays.errArr,
                  arrays.fpArr,
                  arrays.truncArr,
                  arrays.srArr,
                  requireHa,
                ],
                value,
                'telemetry_append_events_tx',
              );
              const fastRow = fastRes.rows[0]!;
              if (!fastRow.fast) throw coalesceFallback;
              return {
                verified: true,
                result: {
                  receivedAtIso: new Date(fastRow.received_at).toISOString(),
                  retainUntilIso: new Date(fastRow.retain_until).toISOString(),
                },
              };
            },
            () => {
              commitStarted = true;
            },
          );
          detach();
          for (let i = 0; i < group.length; i++) {
            const w = group[i]!;
            if (aborted.has(w)) {
              w.reject(new StoreError('confirmation_unknown', 'unknown'));
              continue;
            }
            const acks: Acknowledgement[] = [];
            for (let j = 0; j < w.batch.events.length; j++) {
              acks.push({
                id: w.batch.events[j]!.payload.id,
                status: 'stored',
                received_at: outcome.receivedAtIso,
                retain_until: outcome.retainUntilIso,
              });
            }
            w.resolve({ acknowledged: acks });
          }
        } catch (error) {
          detach();
          if (error === coalesceFallback || (!commitStarted && aborted.size > 0)) {
            const live: EventWaiter[] = [];
            for (let i = 0; i < group.length; i++) {
              const w = group[i]!;
              if (aborted.has(w)) {
                w.reject(new StoreError('storage_unavailable', 'not_committed'));
              } else {
                live.push(w);
              }
            }
            for (let i = 0; i < live.length; i++) {
              const w = live[i]!;
              if (w.operation.signal.aborted || Date.now() >= w.operation.deadlineAtMs) {
                w.reject(new StoreError('storage_unavailable', 'not_committed'));
                continue;
              }
              try {
                w.resolve(await appendBatchSolo(w.batch, w.operation));
              } catch (soloError) {
                w.reject(soloError);
              }
            }
          } else {
            for (let i = 0; i < group.length; i++) group[i]!.reject(error);
          }
        }
      }
    } finally {
      lane.active -= 1;
      if (lane.active === 0 && lane.queue.length === 0) eventLanes.delete(laneKey);
    }
  }

  async function appendBatch(
    batch: CanonicalBatch,
    operation: OperationOptions,
  ): Promise<WriteReceipt> {
    if (options.role !== 'collector') throw new StoreError('forbidden');
    const { scope: current, events } = batch;
    if (
      !current.projectId ||
      !current.environment ||
      !current.service ||
      !current.policyVersion ||
      !events.length ||
      events.length > 20
    )
      throw new StoreError('invalid_request');
    positiveInteger(current.retentionDays, 'retentionDays', 3660);
    positiveInteger(current.receiptDays, 'receiptDays', 3660);
    const ids = new Set<string>();
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!;
      if (ids.has(event.payload.id) || !/^[a-f0-9]{64}$/.test(event.digest))
        throw new StoreError('invalid_request', 'not_committed', [
          { index, id: event.payload.id, reason: 'invalid_identity' },
        ]);
      ids.add(event.payload.id);
    }
    remaining(budget(operation));
    const leftMs = operation.deadlineAtMs - Date.now();
    if (
      storeClosing ||
      settings.maxConnections < 2 ||
      settings.poolWaitMs < 50 ||
      leftMs < Math.max(settings.statementTimeoutMs * 2, 1000)
    ) {
      return appendBatchSolo(batch, operation);
    }
    const laneKey = JSON.stringify([
      current.projectId,
      current.environment,
      current.service,
      current.source,
      current.release,
      current.buildId,
      current.policyVersion,
      current.retentionDays,
      current.receiptDays,
    ]);
    let lane = eventLanes.get(laneKey);
    if (!lane) {
      lane = { queue: [], active: 0 };
      eventLanes.set(laneKey, lane);
    }
    if (lane.queue.length >= settings.maxConnections * 4) throw new StoreError('overloaded');
    return new Promise<WriteReceipt>((resolve, reject) => {
      const waiter: EventWaiter = {
        batch,
        operation,
        resolve,
        reject,
        settled: false,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        onAbort: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          const pos = lane.queue.indexOf(waiter);
          if (pos >= 0) lane.queue.splice(pos, 1);
          reject(new StoreError('storage_unavailable'));
        },
      };
      waiter.timer = setTimeout(
        () => {
          if (waiter.settled) return;
          waiter.settled = true;
          operation.signal.removeEventListener('abort', waiter.onAbort);
          const pos = lane.queue.indexOf(waiter);
          if (pos >= 0) lane.queue.splice(pos, 1);
          reject(new StoreError('overloaded'));
        },
        Math.max(1, Math.min(settings.poolWaitMs, leftMs)),
      );
      operation.signal.addEventListener('abort', waiter.onAbort, { once: true });
      lane.queue.push(waiter);
      if (lane.active < maxEventFlushers) void drainEventLane(laneKey, lane);
    });
  }

  async function findInternal(
    query: EventQuery,
    access: QueryAccess,
    operation: OperationOptions,
    errors: boolean,
  ): Promise<SerializedEventPage> {
    if (options.role !== 'query') throw new StoreError('forbidden');
    validateAccess(access);
    if (
      errors &&
      (access.queryKind !== 'errors' ||
        access.allowedKinds.length !== 1 ||
        access.allowedKinds[0] !== 'error')
    )
      throw new StoreError('forbidden');
    if (!errors && access.queryKind !== 'events') throw new StoreError('forbidden');
    if (
      !Number.isInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > 500 ||
      !Number.isFinite(Date.parse(query.from)) ||
      !Number.isFinite(Date.parse(query.to)) ||
      Date.parse(query.to) <= Date.parse(query.from) ||
      Date.parse(query.to) - Date.parse(query.from) > 7 * 86400000
    )
      throw new StoreError('invalid_request');
    const servicesDigest = createHash('sha256')
      .update(JSON.stringify([...new Set(access.allowedServices)].sort()))
      .digest('hex');
    return transaction<SerializedEventPage>(
      operation,
      'telemetry_events',
      async (connection, value) => {
        const res = await connections.query(
          connection,
          findEventsSql,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            access.allowedKinds,
            query.from,
            query.to,
            query.limit,
            query.service ?? null,
            query.source ?? null,
            query.name ?? null,
            query.release ?? null,
            query.request_id ?? null,
            query.trace_id ?? null,
            query.span_id ?? null,
            query.user_id ?? null,
            query.code ?? null,
            query.fingerprint ?? null,
            query.after?.received_at ?? null,
            query.after?.service ?? null,
            query.after?.source ?? null,
            query.after?.id ?? null,
            access.actorKeyId,
            access.requestId,
            access.queryKind,
            access.queryDigest,
            servicesDigest,
            access.auditRetentionDays,
            requireHa,
            query.device_id ?? null,
            query.platform ?? null,
            query.device_type ?? null,
            query.os ?? null,
            query.browser ?? null,
            query.session_id ?? null,
            query.country ?? null,
            query.region ?? null,
            query.city ?? null,
          ],
          value,
          'telemetry_find_events_tx',
        );
        const row = res.rows[0]!;
        const nextCursor =
          row.has_more && row.last_received_at
            ? {
                received_at: new Date(row.last_received_at).toISOString(),
                service: String(row.last_service),
                source: row.last_source as 'browser' | 'server',
                id: String(row.last_id),
              }
            : null;
        return {
          verified: true,
          result: {
            itemsJson: String(row.items_json),
            nextCursor,
            queryId: randomUUID(),
            consistency: 'primary_committed',
            range: { from: query.from, to: query.to },
          },
        };
      },
    );
  }

  async function getEvent(
    key: EventKey,
    access: QueryAccess,
    operation: OperationOptions,
  ): Promise<SerializedEventLookup> {
    if (options.role !== 'query') throw new StoreError('forbidden');
    validateAccess(access);
    if (access.queryKind !== 'event' && access.queryKind !== 'error')
      throw new StoreError('forbidden');
    const servicesDigest = createHash('sha256')
      .update(JSON.stringify([...new Set(access.allowedServices)].sort()))
      .digest('hex');
    return transaction<SerializedEventLookup>(
      operation,
      'telemetry_events',
      async (connection, value) => {
        const res = await connections.query(
          connection,
          getEventSql,
          [
            access.projectId,
            access.environment,
            access.allowedServices,
            access.allowedKinds,
            key.environment,
            key.service,
            key.source,
            key.id,
            access.actorKeyId,
            access.requestId,
            access.queryKind,
            access.queryDigest,
            servicesDigest,
            access.auditRetentionDays,
            requireHa,
          ],
          value,
          'telemetry_get_event_tx',
        );
        const row = res.rows[0]!;
        if (row.status === 'found')
          return { verified: true, result: { status: 'found', eventJson: String(row.event_json) } };
        if (row.status === 'expired') return { verified: true, result: { status: 'expired' } };
        return { verified: true, result: { status: 'absent' } };
      },
    );
  }

  const traceStore = createTraceStore({
    role: options.role,
    requireHa,
    maxConnections: settings.maxConnections,
    poolWaitMs: settings.poolWaitMs,
    statementTimeoutMs: settings.statementTimeoutMs,
    coalesceFallback,
    validateAccess,
    transaction,
    query: connections.query,
    verify,
  });

  const productStores = createProductStores({
    role: options.role,
    requireHa,
    transaction,
    query: connections.query,
  });

  return {
    capabilities: {
      driver: 'postgresql',
      contractVersion: 2,
      durability: requireHa ? 'fault_domain_sync' : 'single_node',
      idempotency: 'strict_receipt',
      readConsistency: 'primary_committed',
      auditedReadBarrier: true,
    },
    traces: traceStore.store,
    writer: { appendBatch },
    reader: {
      findEvents: (query, access, operation) => findInternal(query, access, operation, false),
      findErrors: (query, access, operation) => findInternal(query, access, operation, true),
      getEvent,
    },
    issues: productStores.issues,
    alerts: productStores.alerts,
    analytics: productStores.analytics,
    sourcemaps: productStores.sourcemaps,
    control: productStores.control,
    profiles: productStores.profiles,
    diagnostics: productStores.diagnostics,
    readiness: async (operation) => {
      try {
        const value = budget(operation);
        await connections.prepare(value);
        const connection = await connections.acquire(value);
        try {
          await connections.query(connection, 'BEGIN', undefined, value);
          await connections.query(
            connection,
            'SET LOCAL synchronous_commit=on; SET LOCAL client_min_messages=warning',
            undefined,
            value,
          );
          if (options.role === 'worker') {
            const workerCheck = await connections.query(
              connection,
              `SELECT version,
 has_table_privilege(current_user,'telemetry.alert_rules','SELECT')
 AND has_table_privilege(current_user,'telemetry.alert_outbox','SELECT')
 AND has_table_privilege(current_user,'telemetry.alert_outbox','UPDATE')
 AND has_column_privilege(current_user,'telemetry.alert_outbox','claim_token','UPDATE')
 AND has_column_privilege(current_user,'telemetry.alert_outbox','claim_until','UPDATE')
 AND has_table_privilege(current_user,'telemetry.alert_deliveries','INSERT')
 AND has_table_privilege(current_user,'telemetry.alert_deliveries','UPDATE')
 AND has_column_privilege(current_user,'telemetry.alert_deliveries','outbox_id','SELECT')
 AND has_column_privilege(current_user,'telemetry.alert_deliveries','outbox_channel','SELECT')
 AND has_table_privilege(current_user,'telemetry.worker_leases','SELECT')
 AND has_table_privilege(current_user,'telemetry.worker_leases','INSERT')
 AND has_table_privilege(current_user,'telemetry.worker_leases','UPDATE')
 AND has_table_privilege(current_user,'telemetry.worker_leases','DELETE') AS worker_ready
 FROM telemetry.schema_version WHERE version=2`,
              undefined,
              value,
            );
            if (workerCheck.rowCount !== 1 || !workerCheck.rows[0]?.worker_ready)
              throw new StoreError('storage_unavailable');
            await verify(connection, value);
            await connections.query(connection, 'ROLLBACK', undefined, value);
            return { ready: true };
          }
          const schema = await connections.query(
            connection,
            `WITH today AS (SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYYMMDD') AS suffix)
 SELECT version,
 (SELECT count(*)=3 AND bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class WHERE oid=ANY(ARRAY['telemetry.span_receipts'::regclass,'telemetry.trace_spans'::regclass,'telemetry.trace_query_audit'::regclass]))
 AND (SELECT p.prosecdef AND p.proowner='telemetry_owner'::regrole AND p.proconfig @> ARRAY['search_path=pg_catalog']::text[] AND NOT EXISTS(SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') FROM pg_proc p WHERE p.oid='telemetry.confirm_span_receipts(jsonb,uuid)'::regprocedure)
 AND (SELECT count(*)=3 FROM pg_index WHERE indisvalid AND indisready AND indrelid='telemetry.trace_spans'::regclass
      AND (indisprimary OR indexrelid IN (to_regclass('telemetry.span_trace_idx'),to_regclass('telemetry.span_service_idx'))))
 AND (SELECT count(*)=3 FROM pg_policy WHERE
      (polrelid IN ('telemetry.trace_spans'::regclass,'telemetry.span_receipts'::regclass)
       AND polname=CASE WHEN $1='collector' THEN 'span_collector' ELSE 'span_query' END)
      OR (polrelid='telemetry.trace_query_audit'::regclass AND polname='trace_audit_query'))
 AND CASE WHEN $1='collector' THEN
   has_table_privilege(current_user,'telemetry.trace_spans','SELECT') AND has_table_privilege(current_user,'telemetry.trace_spans','INSERT')
   AND has_table_privilege(current_user,'telemetry.span_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.span_receipts','INSERT')
   AND has_function_privilege(current_user,'telemetry.confirm_span_receipts(jsonb,uuid)','EXECUTE')
   AND has_function_privilege(current_user,'telemetry.append_spans_tx(text,text,text[],text,integer,integer,uuid,uuid,text[],text[],text[],text[],text[],text[],integer[],bigint[],text[],numeric[],numeric[],integer[],numeric[],jsonb[],boolean)','EXECUTE')
   AND NOT has_column_privilege(current_user,'telemetry.span_receipts','payload_digest','UPDATE') AND NOT has_table_privilege(current_user,'telemetry.span_receipts','DELETE')
 ELSE has_table_privilege(current_user,'telemetry.trace_spans','SELECT') AND has_table_privilege(current_user,'telemetry.span_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.trace_query_audit','INSERT')
   AND has_function_privilege(current_user,'telemetry.find_spans_tx(text,text,text[],timestamptz,timestamptz,integer,integer,text,text,text,text,integer,numeric,numeric,timestamptz,text,text,text,text,text,text,text,integer,boolean)','EXECUTE') END AS trace_ready,
 (SELECT count(*)=2 FROM pg_inherits WHERE NOT inhdetachpending AND
   ((inhparent='telemetry.telemetry_events'::regclass AND inhrelid=to_regclass('telemetry.events_'||today.suffix))
   OR (inhparent='telemetry.trace_spans'::regclass AND inhrelid=to_regclass('telemetry.spans_'||today.suffix)))) AS partition_ready,
 (SELECT count(*)=3 AND bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class WHERE oid=ANY(ARRAY['telemetry.ingest_receipts'::regclass,'telemetry.telemetry_events'::regclass,'telemetry.query_audit'::regclass])) AS policies_ready,
 CASE WHEN $1='collector' THEN
   has_table_privilege(current_user,'telemetry.telemetry_events','SELECT') AND has_table_privilege(current_user,'telemetry.telemetry_events','INSERT')
   AND has_table_privilege(current_user,'telemetry.ingest_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.ingest_receipts','INSERT')
   AND has_column_privilege(current_user,'telemetry.ingest_receipts','confirmation_nonce','UPDATE') AND NOT has_table_privilege(current_user,'telemetry.ingest_receipts','DELETE')
   AND has_function_privilege(current_user,'telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean)','EXECUTE')
   AND has_function_privilege(current_user,'telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[])','EXECUTE')
 ELSE has_table_privilege(current_user,'telemetry.telemetry_events','SELECT') AND has_table_privilege(current_user,'telemetry.ingest_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.query_audit','INSERT')
   AND has_function_privilege(current_user,'telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text)','EXECUTE')
   AND has_function_privilege(current_user,'telemetry.get_event_tx(text,text,text[],text[],text,text,text,text,text,text,text,text,text,integer,boolean)','EXECUTE') END AS privileges_ready
 FROM telemetry.schema_version CROSS JOIN today WHERE version=2`,
            [options.role],
            value,
          );
          if (
            schema.rowCount !== 1 ||
            !schema.rows[0].partition_ready ||
            !schema.rows[0].policies_ready ||
            !schema.rows[0].privileges_ready ||
            !schema.rows[0].trace_ready
          )
            throw new StoreError('storage_unavailable');
          await verify(connection, value);
          await connections.query(connection, 'ROLLBACK', undefined, value);
        } catch (error) {
          if (!connection.broken) {
            try {
              await connections.query(connection, 'ROLLBACK', undefined, value);
            } catch {
              connections.discard(connection);
            }
          }
          throw error;
        } finally {
          connections.release(connection);
        }
        return { ready: true };
      } catch (error) {
        return {
          ready: false,
          reason: error instanceof StoreError ? error.code : 'storage_unavailable',
        };
      }
    },
    close: async (operation) => {
      storeClosing = true;
      for (const lane of eventLanes.values()) {
        for (const waiter of lane.queue.splice(0)) {
          if (!waiter.settled) {
            waiter.settled = true;
            cleanupEventWaiter(waiter);
            waiter.reject(new StoreError('overloaded'));
          }
        }
      }
      traceStore.rejectQueued();
      await connections.close(operation);
    },
  };
}
