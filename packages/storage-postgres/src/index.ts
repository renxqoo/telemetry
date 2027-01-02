import {
  coalesceFallback,
  createCoalescingDispatcher,
  createGlobalFlusherBudget,
} from './coalescer.js';
import { createTraceStore } from './traces.js';
import { identityEpochSql } from './product-schema.js';
import { applyAutoProfiles } from './auto-profiles.js';
import { createReplayStore } from './replays.js';
import { createMetricsStore } from './metrics.js';
import { createAccountStore } from './accounts.js';
import { createConsoleStore } from './console.js';
import { createProductStores, setScopeSql } from './product.js';
import { actorExprSql, identityJoinSql, storedIdentityEpochSql } from './product-analytics.js';
import { excludedAccounts, excludedAccountSql, excludedDevices } from './traffic.js';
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
import { logLevels, type Acknowledgement } from '../../protocol/src/types.js';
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

const maxCoalescedEvents = 200;

function hashAllowedServices(services: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([...new Set(services)].sort()))
    .digest('hex');
}

const appendEventsSql =
  'SELECT fast,received_at,retain_until FROM telemetry.append_events_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)';
const findEventsSql =
  'SELECT items_json,row_count,has_more,last_received_at,last_service,last_source,last_id FROM telemetry.find_events_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42)';
const getEventSql =
  'SELECT status,event_json FROM telemetry.get_event_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)';

function validateAccess(access: QueryAccess | TraceQueryAccess) {
  const allowedKinds = 'allowedKinds' in access ? access.allowedKinds : ['span'];
  const logQuery = access.queryKind === 'logs' || access.queryKind === 'log';
  if (
    !access.projectId ||
    !access.environment ||
    !access.actorKeyId ||
    !access.requestId ||
    !access.queryDigest ||
    !access.allowedServices.length ||
    !allowedKinds.length ||
    (logQuery
      ? allowedKinds.length !== 1 || allowedKinds[0] !== 'log'
      : allowedKinds.some(
          (kind) =>
            kind !== 'event' &&
            kind !== 'error' &&
            !(kind === 'span' && ['spans', 'trace'].includes(access.queryKind)),
        ))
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
        await connections.commit(connection, value, () => {
          commitStarted = true;
          onCommitStart?.();
        });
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
        const retryable =
          code === '40P01' ||
          code === '40001' ||
          (code === '55P03' && options.role === 'collector' && readTarget === null);
        if (attempt === 0 && ended && !commitStarted && retryable) {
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
    const levelArr =
      sorted[0]?.payload.kind === 'log' ? sorted.map((item) => item.payload.level!) : null;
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
      levelArr,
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
      levelArr,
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
            levelArr,
            current.credentialRef,
          ],
          value,
          'telemetry_append_events_tx',
        );
        const fastRow = fastRes.rows[0]!;
        if (fastRow.fast) {
          if (batch.autoProfiles) await applyAutoProfiles(productRuntime, connection, value, batch);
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
          let epochs: string | null = null;
          if (freshSorted[0]!.payload.kind !== 'log') {
            const freshFirst = receiptById.get(freshSorted[0]!.payload.id)!;
            const aggregates = await connections.query(
              connection,
              `SELECT telemetry.record_event_aggregates($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::text[],$9::text[],$10::text[],$11::jsonb[],$12::jsonb[],$13::text[])::text AS epochs`,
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
            epochs = aggregates.rows[0]!.epochs;
          }
          const ins = await connections.query(
            connection,
            `INSERT INTO telemetry.telemetry_events
 (project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,error,fingerprint,truncated,sample_rate,policy_version,retain_until,level,identity_epoch)
 SELECT r.project_id,r.environment,r.service,r.source,r.first_received_at,r.event_id,r.kind,u.occurred_at,$6,$7,u.name,u.properties,u.context,u.error,u.fingerprint,u.truncated,u.sample_rate,r.policy_version,r.retain_until,u.level,${identityEpochSql('$18::jsonb', 'r.kind', 'r.project_id', 'r.environment')}
 FROM unnest($1::text[],$9::timestamptz[],$10::text[],$11::jsonb[],$12::jsonb[],$13::jsonb[],$14::text[],$15::boolean[],$16::double precision[],$17::text[])
  AS u(id,occurred_at,name,properties,context,error,fingerprint,truncated,sample_rate,level)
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
              freshSorted.map((e) => e.payload.level ?? null),
              epochs,
            ],
            value,
          );
          if (ins.rowCount !== freshSorted.length) throw new StoreError('storage_integrity_error');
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
        if (batch.autoProfiles && freshSorted.length)
          await applyAutoProfiles(
            productRuntime,
            connection,
            value,
            batch,
            new Set(freshSorted.map((e) => e.payload.id)),
          );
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
              `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',ARRAY[$3::text]::text,true),set_config('telemetry.kinds','{"event","error","log"}',true)`,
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

  const flusherBudget = createGlobalFlusherBudget(settings.maxConnections);
  const maxEventFlushers = Math.min(settings.maxConnections, 8);
  let storeClosing = false;

  const eventDispatcher = createCoalescingDispatcher<CanonicalBatch, WriteReceipt>({
    budget: flusherBudget,
    maxLaneFlushers: maxEventFlushers,
    maxQueuePerLane: settings.maxConnections * 4,
    maxGroupSize: 32,
    maxGroupItems: maxCoalescedEvents,
    poolWaitMs: settings.poolWaitMs,
    itemCount: (batch) => batch.events.length,
    itemKeys: (batch) => {
      const keys = batch.events.map((e) => e.payload.id);
      if (batch.scope.source === 'server') {
        for (const { payload } of batch.events) {
          if (payload.kind !== 'log' && payload.context?.user_id && payload.context.device_id)
            keys.push('device:' + payload.context.device_id);
        }
      }
      return keys;
    },
    serialKeys: (batch) => {
      const fingerprints: string[] = [];
      for (const event of batch.events)
        if (event.payload.kind === 'error' && event.fingerprint)
          fingerprints.push(
            JSON.stringify([batch.scope.projectId, batch.scope.environment, event.fingerprint]),
          );
      return fingerprints;
    },
    runSolo: appendBatchSolo,
    runGroup: async (batches, ctx) => {
      const scope = batches[0]!.scope;
      const combined: CanonicalBatch['events'] = [];
      for (let i = 0; i < batches.length; i += 1) {
        const events = batches[i]!.events;
        for (let j = 0; j < events.length; j += 1) combined.push(events[j]!);
      }
      combined.sort((a, b) =>
        a.payload.id < b.payload.id ? -1 : a.payload.id > b.payload.id ? 1 : 0,
      );
      const arrays = buildEventArrays(combined);
      const outcome = await transaction(
        ctx.operation,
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
              arrays.levelArr,
              scope.credentialRef,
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
        ctx.markCommitStarted,
      );
      return batches.map((batch) => ({
        acknowledged: batch.events.map((event) => ({
          id: event.payload.id,
          status: 'stored',
          received_at: outcome.receivedAtIso,
          retain_until: outcome.retainUntilIso,
        })),
      }));
    },
  });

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
    const logs = events[0]!.payload.kind === 'log';
    const ids = new Set<string>();
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!;
      const { kind, level, error } = event.payload;
      if (
        (kind === 'log') !== logs ||
        (logs
          ? level === undefined ||
            !logLevels.includes(level) ||
            error !== undefined ||
            event.fingerprint !== undefined
          : (kind !== 'event' && kind !== 'error') || level !== undefined)
      )
        throw new StoreError('invalid_request');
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
      batch.autoProfiles ||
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
      current.credentialRef,
      logs,
    ]);
    return eventDispatcher.enqueue(laneKey, batch, operation);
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
    if (!errors && access.queryKind !== 'events' && access.queryKind !== 'logs')
      throw new StoreError('forbidden');
    if (
      (query.reportHistory && !query.reportOccurrenceFrom) ||
      (query.reportOccurrenceFrom !== undefined &&
        (access.queryKind !== 'events' ||
          access.allowedKinds.length !== 1 ||
          access.allowedKinds[0] !== 'event' ||
          !query.source ||
          !query.service ||
          !Number.isFinite(Date.parse(query.reportOccurrenceFrom)) ||
          Date.parse(query.reportOccurrenceFrom) > Date.parse(query.from) ||
          Date.parse(query.from) - Date.parse(query.reportOccurrenceFrom) > 86400000)) ||
      (access.queryKind === 'logs' &&
        (query.code !== undefined || query.fingerprint !== undefined)) ||
      (query.level !== undefined &&
        (access.queryKind !== 'logs' || !logLevels.includes(query.level))) ||
      !Number.isInteger(query.limit) ||
      query.limit < 1 ||
      query.limit > 500 ||
      !Number.isFinite(Date.parse(query.from)) ||
      !Number.isFinite(Date.parse(query.to)) ||
      Date.parse(query.to) <= Date.parse(query.from) ||
      Date.parse(query.to) - Date.parse(query.from) > 7 * 86400000
    )
      throw new StoreError('invalid_request');
    const servicesDigest = hashAllowedServices(access.allowedServices);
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
            query.level ?? null,
            query.reportOccurrenceFrom ?? null,
            query.reportHistory ? excludedAccounts(access) : null,
            query.reportHistory ? excludedDevices(access) : null,
            query.reportHistory ?? null,
          ],
          value,
          'telemetry_find_events_tx',
        );
        const row = res.rows[0]!;
        let identities: SerializedEventPage['identities'];
        let accountExclusions: SerializedEventPage['accountExclusions'];
        const { user_ids, test_user_ids } = access.trafficExclusions ?? {};
        if (
          (query.reportIdentity || user_ids?.length || test_user_ids?.length) &&
          access.queryKind === 'events' &&
          Number(row.row_count) > 0
        ) {
          const scope = setScopeSql(access, ['event']);
          await connections.query(connection, scope.sql, scope.params, value);
          const matches = await connections.query(
            connection,
            `
            SELECT (item.ordinality-1)::int AS position, ${actorExprSql} AS actor, ${storedIdentityEpochSql}::text AS epoch,
              CASE WHEN ${excludedAccountSql('$5')} THEN 'test'
                   WHEN ${excludedAccountSql('$6')} THEN 'internal' END AS reason
            FROM jsonb_array_elements($4::jsonb) WITH ORDINALITY item
            JOIN telemetry.telemetry_events e
              ON e.event_id=item.value->>'id' AND e.source=item.value->>'source' AND e.service=item.value->>'service'
              AND e.received_at=(item.value->>'received_at')::timestamptz
            ${identityJoinSql}
            WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[]) AND e.kind='event'`,
            [
              access.projectId,
              access.environment,
              access.allowedServices,
              row.items_json,
              test_user_ids ?? [],
              user_ids ?? [],
            ],
            value,
          );
          if (query.reportIdentity) {
            if (matches.rows.length !== Number(row.row_count))
              throw new StoreError('storage_integrity_error');
            identities = matches.rows.map((m) => ({
              index: Number(m.position),
              actor: m.actor ?? undefined,
              epoch: m.epoch ?? undefined,
            }));
          }
          accountExclusions = matches.rows.flatMap((m) =>
            m.reason === 'test' || m.reason === 'internal'
              ? [{ index: Number(m.position), reason: m.reason }]
              : [],
          );
        }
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
            ...(identities ? { identities } : {}),
            ...(accountExclusions?.length ? { accountExclusions } : {}),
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
    if (access.queryKind !== 'event' && access.queryKind !== 'error' && access.queryKind !== 'log')
      throw new StoreError('forbidden');
    const servicesDigest = hashAllowedServices(access.allowedServices);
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
    flusherBudget,
    hashAllowedServices,
    validateAccess,
    transaction,
    query: connections.query,
    verify,
  });

  const productRuntime = {
    hashAllowedServices,
    role: options.role,
    requireHa,
    transaction,
    query: connections.query,
  };
  const productStores = createProductStores(productRuntime);

  return {
    console: options.role === 'query' ? createConsoleStore(productRuntime) : undefined,
    accounts: createAccountStore(productRuntime),
    replays: createReplayStore(productRuntime),
    metrics: createMetricsStore(productRuntime),
    writeConcurrency: settings.maxConnections,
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
    jobs: productStores.jobs,
    sourcemaps: productStores.sourcemaps,
    control: productStores.control,
    profiles: productStores.profiles,
    diagnostics: productStores.diagnostics,
    pendingCleanup: connections.pendingCleanup,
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
 AND has_column_privilege(current_user,'telemetry.alert_rules','source','SELECT')
 AND has_table_privilege(current_user,'telemetry.alert_outbox','SELECT')
 AND has_column_privilege(current_user,'telemetry.alert_outbox','source','SELECT')
 AND has_function_privilege(current_user,'telemetry.count_alert_window(uuid,timestamptz)','EXECUTE')
 AND has_function_privilege(current_user,'telemetry.trace_alert_window(uuid,timestamptz)','EXECUTE')
 AND has_function_privilege(current_user,'telemetry.event_drop_window(uuid,timestamptz)','EXECUTE')
 AND has_function_privilege(current_user,'telemetry.adaptive_alert_window(uuid)','EXECUTE')
 AND has_column_privilege(current_user,'telemetry.alert_deliveries','service','INSERT')
 AND has_column_privilege(current_user,'telemetry.alert_deliveries','correlation_digest','INSERT')
 AND has_column_privilege(current_user,'telemetry.alert_deliveries','is_test','INSERT')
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
   AND has_function_privilege(current_user,'telemetry.append_spans_tx(text,text,text[],text,integer,integer,uuid,uuid,text[],text[],text[],text[],text[],text[],integer[],bigint[],text[],numeric[],numeric[],integer[],numeric[],jsonb[],boolean,text)','EXECUTE')
   AND NOT has_column_privilege(current_user,'telemetry.span_receipts','payload_digest','UPDATE') AND NOT has_table_privilege(current_user,'telemetry.span_receipts','DELETE')
 ELSE has_table_privilege(current_user,'telemetry.trace_spans','SELECT') AND has_table_privilege(current_user,'telemetry.span_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.trace_query_audit','INSERT')
   AND has_function_privilege(current_user,'telemetry.find_spans_tx(text,text,text[],timestamptz,timestamptz,integer,integer,text,text,text,text,integer,numeric,numeric,timestamptz,text,text,text,text,text,text,text,integer,boolean)','EXECUTE') END AS trace_ready,
 (SELECT count(*)=2 FROM pg_inherits WHERE NOT inhdetachpending AND
   ((inhparent='telemetry.telemetry_events'::regclass AND inhrelid=to_regclass('telemetry.events_'||today.suffix))
   OR (inhparent='telemetry.trace_spans'::regclass AND inhrelid=to_regclass('telemetry.spans_'||today.suffix)))) AS partition_ready,
 (SELECT count(*)=6 FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE
 c.oid IN ('telemetry.replay_recordings'::regclass,'telemetry.replay_chunks'::regclass)
 AND c.relrowsecurity AND c.relforcerowsecurity AND p.polname IN ('replay_reader','replay_writer','replay_owner'))
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.query_audit'::regclass
  AND conname='query_audit_signal_check' AND pg_get_constraintdef(oid) LIKE '%activity%') AND EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='telemetry.replay_recordings'::regclass AND polname='replay_activity')
 AND NOT has_table_privilege('telemetry_sql_reader','telemetry.replay_recordings','SELECT')
 AND NOT has_table_privilege('telemetry_sql_reader','telemetry.replay_chunks','SELECT')
 AND (SELECT count(*)=5 AND bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class WHERE oid=ANY(ARRAY['telemetry.ingest_receipts'::regclass,'telemetry.telemetry_events'::regclass,'telemetry.query_audit'::regclass,'telemetry.identity_links'::regclass,'telemetry.identity_history'::regclass]))
 AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='telemetry.issue_affected_users'::regclass
             AND conname='issue_actor_namespace' AND convalidated)
 AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='telemetry.identity_links'::regclass AND tgname='archive_device_binding' AND tgenabled IN ('A','O')) AND ($1<>'query' OR (
  has_function_privilege(current_user,'telemetry.claim_analytics_job()','EXECUTE')
  AND (SELECT count(*)=6 FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
  WHERE c.oid IN ('telemetry.analytics_jobs'::regclass,'telemetry.analytics_members'::regclass,'telemetry.analytics_versions'::regclass)
  AND c.relrowsecurity AND c.relforcerowsecurity AND p.polname IN ('analysis_actor','analysis_owner'))
 )) AS policies_ready,
 (SELECT count(*)=2 FROM pg_index WHERE indisvalid AND indisready AND indrelid='telemetry.telemetry_events'::regclass
   AND indexrelid IN (to_regclass('telemetry.telemetry_logs_page_idx'),to_regclass('telemetry.telemetry_logs_level_idx'))) AS logs_ready,
 CASE WHEN $1='collector' THEN
   has_function_privilege(current_user,'telemetry.append_replay_tx(text,text,text,uuid,uuid,text,text,integer,jsonb,integer,boolean,timestamptz)','EXECUTE')
   AND has_table_privilege(current_user,'telemetry.replay_chunks','INSERT') AND has_table_privilege(current_user,'telemetry.replay_recordings','INSERT')
   AND has_table_privilege(current_user,'telemetry.telemetry_events','SELECT') AND has_table_privilege(current_user,'telemetry.telemetry_events','INSERT')
   AND has_table_privilege(current_user,'telemetry.ingest_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.ingest_receipts','INSERT')
   AND has_column_privilege(current_user,'telemetry.ingest_receipts','confirmation_nonce','UPDATE') AND NOT has_table_privilege(current_user,'telemetry.ingest_receipts','DELETE')
   AND has_function_privilege(current_user,'telemetry.append_events_tx(text,text,text,text,text,text,text,integer,integer,uuid,uuid,text[],text[],text[],timestamptz[],text[],jsonb[],jsonb[],jsonb[],text[],boolean[],double precision[],boolean,text[],text)','EXECUTE')
   AND has_function_privilege(current_user,'telemetry.record_event_aggregates(text,text,text,text,text,timestamptz,timestamptz,text[],text[],text[],jsonb[],jsonb[],text[])','EXECUTE')
   AND has_table_privilege(current_user,'telemetry.identity_history','INSERT')
   AND has_column_privilege(current_user,'telemetry.telemetry_events','identity_epoch','INSERT')
   AND has_column_privilege(current_user,'telemetry.alert_outbox','source','INSERT')
   AND has_column_privilege(current_user,'telemetry.event_rollups_hourly','first_expiry','UPDATE')
   AND has_column_privilege(current_user,'telemetry.event_rollups_hourly','has_anonymous_device','UPDATE')
   AND has_column_privilege(current_user,'telemetry.trace_rollups_hourly','first_expiry','UPDATE')
   AND has_column_privilege(current_user,'telemetry.daily_active_users','kind','INSERT')
   AND has_column_privilege(current_user,'telemetry.hourly_active_users','kind','INSERT')
   AND has_column_privilege(current_user,'telemetry.daily_active_users','retain_until','UPDATE')
   AND has_column_privilege(current_user,'telemetry.hourly_active_users','retain_until','UPDATE')
   AND has_function_privilege(current_user,'telemetry.mutate_user_profile_tx(text,text,text,text,jsonb,jsonb,jsonb,text[],timestamptz,boolean,boolean,jsonb)','EXECUTE')
 ELSE has_table_privilege(current_user,'telemetry.telemetry_events','SELECT') AND has_table_privilege(current_user,'telemetry.ingest_receipts','SELECT') AND has_table_privilege(current_user,'telemetry.query_audit','INSERT')
   AND has_table_privilege(current_user,'telemetry.replay_chunks','SELECT') AND has_table_privilege(current_user,'telemetry.replay_chunks','DELETE')
   AND has_table_privilege(current_user,'telemetry.replay_recordings','SELECT') AND has_column_privilege(current_user,'telemetry.replay_recordings','started_at','UPDATE') AND has_column_privilege(current_user,'telemetry.replay_recordings','session_id','UPDATE')
   AND has_column_privilege(current_user,'telemetry.alert_rules','source','UPDATE')
   AND has_column_privilege(current_user,'telemetry.alert_rules','baseline','UPDATE')
   AND has_column_privilege(current_user,'telemetry.alert_deliveries','service','SELECT')
   AND has_column_privilege(current_user,'telemetry.alert_deliveries','is_test','SELECT')
   AND has_table_privilege(current_user,'telemetry.console_members','UPDATE')
   AND has_table_privilege(current_user,'telemetry.console_sessions','DELETE')
   AND has_table_privilege(current_user,'telemetry.console_boards','UPDATE')
   AND has_table_privilege(current_user,'telemetry.console_board_favorites','INSERT')
   AND has_column_privilege(current_user,'telemetry.analytics_jobs','delivered_at','UPDATE')
   AND has_column_privilege(current_user,'telemetry.analytics_jobs','read_version','UPDATE')
   AND has_table_privilege(current_user,'telemetry.console_audit','INSERT')
   AND has_column_privilege(current_user,'telemetry.event_rollups_hourly','first_expiry','SELECT')
   AND has_column_privilege(current_user,'telemetry.event_rollups_hourly','has_anonymous_device','SELECT')
   AND has_column_privilege(current_user,'telemetry.trace_rollups_hourly','first_expiry','SELECT')
   AND has_table_privilege(current_user,'telemetry.identity_history','SELECT')
   AND has_column_privilege(current_user,'telemetry.telemetry_events','identity_epoch','SELECT')
   AND has_column_privilege(current_user,'telemetry.daily_active_users','kind','SELECT')
   AND has_column_privilege(current_user,'telemetry.hourly_active_users','kind','SELECT')
   AND has_function_privilege(current_user,'telemetry.find_events_tx(text,text,text[],text[],timestamptz,timestamptz,integer,text,text,text,text,text,text,text,text,text,text,timestamptz,text,text,text,text,text,text,text,text,integer,boolean,text,text,text,text,text,text,text,text,text,text,timestamptz,text[],text[],jsonb)','EXECUTE')
   AND has_function_privilege(current_user,'telemetry.get_event_tx(text,text,text[],text[],text,text,text,text,text,text,text,text,text,integer,boolean)','EXECUTE')
   AND pg_has_role(current_user,'telemetry_sql_reader','SET') END AS privileges_ready
 FROM telemetry.schema_version CROSS JOIN today WHERE version=2`,
            [options.role],
            value,
          );
          if (
            schema.rowCount !== 1 ||
            !schema.rows[0].partition_ready ||
            !schema.rows[0].policies_ready ||
            !schema.rows[0].privileges_ready ||
            !schema.rows[0].logs_ready ||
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
      eventDispatcher.rejectQueued();
      traceStore.rejectQueued();
      await connections.close(operation);
    },
  };
}
