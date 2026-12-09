import { createHash, randomUUID } from 'node:crypto';
import { budget, remaining, type Budget, type Connection } from './connections.js';
import {
  StoreError,
  type CanonicalSpans,
  type OperationOptions,
  type SerializedSpanPage,
  type SpanQuery,
  type TraceQueryAccess,
  type TraceStore,
} from '../../storage-contract/src/index.js';
import { traceBounds } from '../../protocol/src/traces/types.js';

interface TraceRuntime {
  role: string;
  requireHa: boolean;
  maxConnections: number;
  poolWaitMs: number;
  statementTimeoutMs: number;
  coalesceFallback: symbol;
  validateAccess(this: void, access: TraceQueryAccess): void;
  transaction<T>(
    this: void,
    operation: OperationOptions,
    readTarget: 'telemetry_events' | 'trace_spans' | null,
    work: (connection: Connection, value: Budget) => Promise<{ result: T; verified: boolean }>,
    onCommitStart?: () => void,
  ): Promise<T>;
  query(
    this: void,
    connection: Connection,
    text: string,
    values: unknown[] | undefined,
    value: Budget,
    name?: string,
  ): Promise<{ rows: Record<string, any>[]; rowCount: number | null }>;
  verify(this: void, connection: Connection, value: Budget): Promise<void>;
}

const maxCoalescedSpans = 400;
const appendSpansSql =
  'SELECT telemetry.append_spans_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) AS fast';
const findSpansSql =
  'SELECT items_json,row_count,has_more,last_received_at,last_trace_id,last_span_id FROM telemetry.find_spans_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)';

type SpanAppendResult = {
  rejectedSpans: number;
  duplicateSpans?: number;
  conflictSpans?: number;
  expiredSpans?: number;
};

interface SpanCandidate {
  key: string;
  trace_id: string;
  span_id: string;
  service: string;
  digest: string;
  item: CanonicalSpans['spans'][number];
  serialized: string;
  groupSize: number;
}

export function createTraceStore(runtime: TraceRuntime): {
  store: TraceStore;
  rejectQueued(): void;
} {
  const { query, transaction, verify, coalesceFallback } = runtime;
  let closing = false;
  const maxSpanFlushers = Math.min(runtime.maxConnections, 8);

  function buildSpanArrays(candidates: SpanCandidate[]) {
    const traceIds: string[] = [];
    const spanIds: string[] = [];
    const services: string[] = [];
    const digests: string[] = [];
    const names: string[] = [];
    const parentSpanIds: (string | null)[] = [];
    const kinds: number[] = [];
    const flags: number[] = [];
    const statusMessages: string[] = [];
    const startNs: string[] = [];
    const endNs: string[] = [];
    const statusCodes: number[] = [];
    const durationNs: string[] = [];
    const payloads: string[] = [];
    let inBatchDuplicates = 0;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      const p = c.item.payload;
      traceIds.push(c.trace_id);
      spanIds.push(c.span_id);
      services.push(c.service);
      digests.push(c.digest);
      names.push(p.name);
      parentSpanIds.push(p.parent_span_id);
      kinds.push(p.kind);
      flags.push(p.flags);
      statusMessages.push(p.status.message);
      startNs.push(p.start_time_unix_nano);
      endNs.push(p.end_time_unix_nano);
      statusCodes.push(p.status.code);
      durationNs.push(p.duration_ns);
      payloads.push(c.serialized);
      inBatchDuplicates += c.groupSize - 1;
    }
    return {
      traceIds,
      spanIds,
      services,
      digests,
      names,
      parentSpanIds,
      kinds,
      flags,
      statusMessages,
      startNs,
      endNs,
      statusCodes,
      durationNs,
      payloads,
      inBatchDuplicates,
    };
  }

  async function findSpans(
    input: SpanQuery,
    access: TraceQueryAccess,
    operation: OperationOptions,
  ): Promise<SerializedSpanPage> {
    if (runtime.role !== 'query' || !['spans', 'trace'].includes(access.queryKind))
      throw new StoreError('forbidden');
    runtime.validateAccess(access);
    if (
      !Number.isFinite(Date.parse(input.from)) ||
      !Number.isFinite(Date.parse(input.to)) ||
      Date.parse(input.to) <= Date.parse(input.from) ||
      Date.parse(input.to) - Date.parse(input.from) > 7 * 86400000 ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 500 ||
      input.pageBytes < traceBounds.minPageBytes ||
      input.pageBytes > traceBounds.maxPageBytes
    )
      throw new StoreError('invalid_request');
    const servicesDigest = createHash('sha256')
      .update(JSON.stringify([...new Set(access.allowedServices)].sort()))
      .digest('hex');
    return transaction(operation, 'trace_spans', async (connection, value) => {
      const res = await query(
        connection,
        findSpansSql,
        [
          access.projectId,
          access.environment,
          access.allowedServices,
          input.from,
          input.to,
          input.limit,
          input.pageBytes,
          input.service ?? null,
          input.trace_id ?? null,
          input.span_id ?? null,
          input.name ?? null,
          input.status_code ?? null,
          input.min_duration_ns ?? null,
          input.max_duration_ns ?? null,
          input.after?.received_at ?? null,
          input.after?.trace_id ?? null,
          input.after?.span_id ?? null,
          access.actorKeyId,
          access.requestId,
          access.queryKind,
          access.queryDigest,
          servicesDigest,
          access.auditRetentionDays,
          runtime.requireHa,
        ],
        value,
        'telemetry_find_spans_tx',
      );
      const row = res.rows[0]!;
      const nextCursor =
        row.has_more && row.last_received_at
          ? {
              received_at: new Date(row.last_received_at).toISOString(),
              trace_id: String(row.last_trace_id),
              span_id: String(row.last_span_id),
            }
          : null;
      return {
        verified: true,
        result: {
          itemsJson: String(row.items_json),
          nextCursor,
          queryId: randomUUID(),
          consistency: 'primary_committed',
          range: { from: input.from, to: input.to },
        },
      };
    });
  }

  async function appendSpansSolo(
    batch: CanonicalSpans,
    candidates: SpanCandidate[],
    conflicts: number,
    operation: OperationOptions,
  ): Promise<SpanAppendResult> {
    const {
      traceIds,
      spanIds,
      services,
      digests,
      names,
      parentSpanIds,
      kinds,
      flags,
      statusMessages,
      startNs,
      endNs,
      statusCodes,
      durationNs,
      payloads,
      inBatchDuplicates,
    } = buildSpanArrays(candidates);

    return transaction(operation, null, async (connection, value) => {
      const operationId = randomUUID();
      const nonce = randomUUID();
      const fastRes = await query(
        connection,
        appendSpansSql,
        [
          batch.projectId,
          batch.environment,
          batch.allowedServices,
          batch.policyVersion,
          batch.retentionDays,
          batch.receiptDays,
          operationId,
          nonce,
          traceIds,
          spanIds,
          services,
          digests,
          names,
          parentSpanIds,
          kinds,
          flags,
          statusMessages,
          startNs,
          endNs,
          statusCodes,
          durationNs,
          payloads,
          runtime.requireHa,
        ],
        value,
        'telemetry_append_spans_tx',
      );
      if (fastRes.rows[0]?.fast) {
        return {
          verified: true,
          result: {
            rejectedSpans: conflicts,
            duplicateSpans: inBatchDuplicates,
            conflictSpans: conflicts,
            expiredSpans: 0,
          },
        };
      }

      const freshRows = await query(
        connection,
        `SELECT r.trace_id, r.span_id FROM telemetry.span_receipts r
 WHERE r.project_id=$1 AND r.environment=$2 AND r.first_operation_id=$3::uuid AND r.trace_id=ANY($4::text[]) AND r.span_id=ANY($5::text[])`,
        [batch.projectId, batch.environment, operationId, traceIds, spanIds],
        value,
      );
      const freshKeySet = new Set(freshRows.rows.map((row) => `${row.trace_id}:${row.span_id}`));
      const existingKeys = candidates
        .filter((c) => !freshKeySet.has(c.key))
        .map((c) => ({ trace_id: c.trace_id, span_id: c.span_id }));
      if (existingKeys.length) {
        const confirmation = await query(
          connection,
          'SELECT telemetry.confirm_span_receipts($1::jsonb,$2::uuid) AS touched_count',
          [JSON.stringify(existingKeys), nonce],
          value,
        );
        if (confirmation.rows[0].touched_count !== existingKeys.length)
          throw new StoreError('storage_unavailable');
      }
      const rows = await query(
        connection,
        `SELECT r.*,r.retain_until>clock_timestamp() AS alive FROM telemetry.span_receipts r
 WHERE r.project_id=$1 AND r.environment=$2 AND r.trace_id=ANY($3::text[]) AND r.span_id=ANY($4::text[])`,
        [batch.projectId, batch.environment, traceIds, spanIds],
        value,
      );
      const receipts = new Map(rows.rows.map((row) => [`${row.trace_id}:${row.span_id}`, row]));
      const duplicateAccepted: SpanCandidate[] = [];
      const freshCandidates: SpanCandidate[] = [];
      let txRejected = conflicts,
        txDuplicates = 0,
        txConflicts = conflicts,
        txExpired = 0;
      for (const candidate of candidates) {
        const receipt = receipts.get(candidate.key);
        if (
          !receipt ||
          receipt.payload_digest !== candidate.digest ||
          receipt.service !== candidate.service ||
          !receipt.alive
        ) {
          txRejected += candidate.groupSize;
          if (
            !receipt ||
            receipt.payload_digest !== candidate.digest ||
            receipt.service !== candidate.service
          )
            txConflicts += candidate.groupSize;
          else txExpired += candidate.groupSize;
          continue;
        }
        if (receipt.first_operation_id === operationId) {
          freshCandidates.push(candidate);
          txDuplicates += candidate.groupSize - 1;
        } else {
          duplicateAccepted.push(candidate);
          txDuplicates += candidate.groupSize;
        }
      }
      if (freshCandidates.length) {
        const ins = await query(
          connection,
          `INSERT INTO telemetry.trace_spans
 (project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,name,parent_span_id,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes)
 SELECT r.project_id,r.environment,r.trace_id,r.span_id,r.service,r.first_received_at,r.retain_until,r.policy_version,
        u.name,u.parent_span_id,u.kind,u.flags,u.status_message,u.start_ns,u.end_ns,u.status_code,u.duration_ns,
        u.payload,octet_length(u.payload::text)
 FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::int[],$6::bigint[],$7::text[],$8::numeric[],$9::numeric[],$10::int[],$11::numeric[],$12::jsonb[])
  AS u(trace_id,span_id,name,parent_span_id,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,payload)
 JOIN telemetry.span_receipts r ON r.project_id=$13 AND r.environment=$14 AND r.trace_id=u.trace_id AND r.span_id=u.span_id
 WHERE r.first_operation_id=$15::uuid AND r.trace_id=ANY($1::text[]) AND r.span_id=ANY($2::text[])`,
          [
            freshCandidates.map((c) => c.trace_id),
            freshCandidates.map((c) => c.span_id),
            freshCandidates.map((c) => c.item.payload.name),
            freshCandidates.map((c) => c.item.payload.parent_span_id),
            freshCandidates.map((c) => c.item.payload.kind),
            freshCandidates.map((c) => c.item.payload.flags),
            freshCandidates.map((c) => c.item.payload.status.message),
            freshCandidates.map((c) => c.item.payload.start_time_unix_nano),
            freshCandidates.map((c) => c.item.payload.end_time_unix_nano),
            freshCandidates.map((c) => c.item.payload.status.code),
            freshCandidates.map((c) => c.item.payload.duration_ns),
            freshCandidates.map((c) => c.serialized),
            batch.projectId,
            batch.environment,
            operationId,
          ],
          value,
        );
        if (ins.rowCount !== freshCandidates.length)
          throw new StoreError('storage_integrity_error');
        const firstFresh = receipts.get(freshCandidates[0]!.key)!;
        await query(
          connection,
          `SELECT telemetry.record_trace_rollups($1,$2,$3::timestamptz,$4::timestamptz,$5::text[],$6::text[],$7::text[],$8::int[],$9::numeric[])`,
          [
            batch.projectId,
            batch.environment,
            new Date(firstFresh.first_received_at).toISOString(),
            new Date(firstFresh.retain_until).toISOString(),
            freshCandidates.map((c) => c.span_id),
            freshCandidates.map((c) => c.service),
            freshCandidates.map((c) => c.item.payload.name),
            freshCandidates.map((c) => c.item.payload.status.code),
            freshCandidates.map((c) => c.item.payload.duration_ns),
          ],
          value,
        );
      }
      if (duplicateAccepted.length) {
        const duplicateTriples = duplicateAccepted.map((c) => ({
          traceId: c.trace_id,
          spanId: c.span_id,
          receivedAt: new Date(receipts.get(c.key)!.first_received_at).toISOString(),
        }));
        const receivedTimes = [...new Set(duplicateTriples.map((item) => item.receivedAt))].sort();
        await query(connection, 'SET LOCAL enable_sort=off', undefined, value);
        const present = await query(
          connection,
          `SELECT found.trace_id, found.span_id, found.service, found.received_at
 FROM unnest($5::timestamptz[], $6::text[], $7::text[]) AS u(received_at, trace_id, span_id)
 CROSS JOIN LATERAL (
  SELECT s.trace_id, s.span_id, s.service, s.received_at FROM telemetry.trace_spans s
  WHERE s.project_id=$1 AND s.environment=$2
    AND s.received_at>=$3::timestamptz AND s.received_at<=$4::timestamptz
    AND s.received_at=u.received_at AND s.trace_id=u.trace_id
    AND s.span_id>=u.span_id AND s.span_id<=u.span_id
  ORDER BY s.project_id, s.environment, s.received_at, s.trace_id, s.span_id
  LIMIT 1
 ) found`,
          [
            batch.projectId,
            batch.environment,
            receivedTimes[0],
            receivedTimes.at(-1)!,
            duplicateTriples.map((item) => item.receivedAt),
            duplicateTriples.map((item) => item.traceId),
            duplicateTriples.map((item) => item.spanId),
          ],
          value,
        );
        await query(connection, 'SET LOCAL enable_sort=on', undefined, value);
        const presentKeys = new Set(
          present.rows.map(
            (row) =>
              `${row.trace_id}:${row.span_id}:${row.service}:${new Date(row.received_at).getTime()}`,
          ),
        );
        const missing = duplicateAccepted.filter((c) => {
          const receipt = receipts.get(c.key)!;
          return !presentKeys.has(
            `${c.trace_id}:${c.span_id}:${receipt.service}:${new Date(receipt.first_received_at).getTime()}`,
          );
        });
        if (missing.length) {
          const checked = await query(
            connection,
            'SELECT clock_timestamp() AS now',
            undefined,
            value,
          );
          const checkedAt = new Date(checked.rows[0].now).getTime();
          if (
            missing.some((c) => new Date(receipts.get(c.key)!.retain_until).getTime() > checkedAt)
          )
            throw new StoreError('storage_integrity_error');
          for (const c of missing) {
            txRejected += c.groupSize;
            txExpired += c.groupSize;
            txDuplicates = Math.max(0, txDuplicates - c.groupSize);
          }
        }
      }
      await verify(connection, value);
      return {
        verified: true,
        result: {
          rejectedSpans: txRejected,
          duplicateSpans: txDuplicates,
          conflictSpans: txConflicts,
          expiredSpans: txExpired,
        },
      };
    });
  }

  interface SpanWaiter {
    batch: CanonicalSpans;
    candidates: SpanCandidate[];
    conflicts: number;
    inBatchDuplicates: number;
    operation: OperationOptions;
    resolve: (result: SpanAppendResult) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort: () => void;
    settled: boolean;
  }
  interface SpanLane {
    queue: SpanWaiter[];
    active: number;
  }
  const spanLanes = new Map<string, SpanLane>();

  function cleanupSpanWaiter(waiter: SpanWaiter) {
    clearTimeout(waiter.timer);
    waiter.operation.signal.removeEventListener('abort', waiter.onAbort);
  }

  async function drainSpanLane(laneKey: string, lane: SpanLane) {
    lane.active += 1;
    try {
      while (lane.queue.length > 0 && !closing) {
        const group: SpanWaiter[] = [];
        const seenKeys = new Set<string>();
        let totalSpans = 0;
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
            cleanupSpanWaiter(waiter);
            waiter.reject(new StoreError('storage_unavailable'));
            continue;
          }
          if (
            group.length > 0 &&
            (group.length >= 32 || totalSpans + waiter.candidates.length > maxCoalescedSpans)
          )
            break;
          let collides = false;
          for (let j = 0; j < waiter.candidates.length; j++) {
            if (seenKeys.has(waiter.candidates[j]!.key)) {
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
          cleanupSpanWaiter(waiter);
          for (let j = 0; j < waiter.candidates.length; j++) {
            seenKeys.add(waiter.candidates[j]!.key);
          }
          group.push(waiter);
          totalSpans += waiter.candidates.length;
        }
        if (!group.length) break;
        if (group.length === 1) {
          const single = group[0]!;
          try {
            single.resolve(
              await appendSpansSolo(
                single.batch,
                single.candidates,
                single.conflicts,
                single.operation,
              ),
            );
          } catch (error) {
            single.reject(error);
          }
          continue;
        }
        const first = group[0]!.batch;
        const combined: SpanCandidate[] = [];
        let minDeadline = Infinity;
        for (let i = 0; i < group.length; i++) {
          const w = group[i]!;
          if (w.operation.deadlineAtMs < minDeadline) minDeadline = w.operation.deadlineAtMs;
          for (let j = 0; j < w.candidates.length; j++) combined.push(w.candidates[j]!);
        }
        combined.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const arrays = buildSpanArrays(combined);
        const groupController = new AbortController();
        let commitStarted = false;
        const aborted = new Set<SpanWaiter>();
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
          await transaction(
            { signal: groupController.signal, deadlineAtMs: minDeadline },
            null,
            async (connection, value) => {
              const fastRes = await query(
                connection,
                appendSpansSql,
                [
                  first.projectId,
                  first.environment,
                  first.allowedServices,
                  first.policyVersion,
                  first.retentionDays,
                  first.receiptDays,
                  randomUUID(),
                  randomUUID(),
                  arrays.traceIds,
                  arrays.spanIds,
                  arrays.services,
                  arrays.digests,
                  arrays.names,
                  arrays.parentSpanIds,
                  arrays.kinds,
                  arrays.flags,
                  arrays.statusMessages,
                  arrays.startNs,
                  arrays.endNs,
                  arrays.statusCodes,
                  arrays.durationNs,
                  arrays.payloads,
                  runtime.requireHa,
                ],
                value,
                'telemetry_append_spans_tx',
              );
              if (!fastRes.rows[0]?.fast) throw coalesceFallback;
              return { verified: true, result: undefined };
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
            w.resolve({
              rejectedSpans: w.conflicts,
              duplicateSpans: w.inBatchDuplicates,
              conflictSpans: w.conflicts,
              expiredSpans: 0,
            });
          }
        } catch (error) {
          detach();
          if (error === coalesceFallback || (!commitStarted && aborted.size > 0)) {
            const live: SpanWaiter[] = [];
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
                w.resolve(await appendSpansSolo(w.batch, w.candidates, w.conflicts, w.operation));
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
      if (lane.active === 0 && lane.queue.length === 0) spanLanes.delete(laneKey);
    }
  }

  const store: TraceStore = {
    async appendSpans(batch: CanonicalSpans, operation: OperationOptions) {
      if (runtime.role !== 'collector') throw new StoreError('forbidden');
      if (
        !batch.projectId ||
        !batch.environment ||
        !batch.policyVersion ||
        Buffer.byteLength(batch.projectId) > 128 ||
        Buffer.byteLength(batch.environment) > 32 ||
        Buffer.byteLength(batch.policyVersion) > 128 ||
        !batch.allowedServices.length ||
        batch.spans.length > traceBounds.maxSpans ||
        !Number.isInteger(batch.retentionDays) ||
        batch.retentionDays < 1 ||
        batch.retentionDays > 3660 ||
        !Number.isInteger(batch.receiptDays) ||
        batch.receiptDays < 1 ||
        batch.receiptDays > 3660
      )
        throw new StoreError('invalid_request');
      for (const item of batch.spans)
        if (
          !batch.allowedServices.includes(item.service) ||
          Buffer.byteLength(item.service) > 64 ||
          !/^[a-f0-9]{64}$/.test(item.digest)
        )
          throw new StoreError('forbidden');
      const serializedList: string[] = [];
      for (let i = 0; i < batch.spans.length; i++) {
        const item = batch.spans[i]!;
        if (item.serializedPayload !== undefined && item.serializedBytes !== undefined) {
          if (item.serializedBytes > traceBounds.maxSafeSpanBytes)
            throw new StoreError('invalid_request');
          serializedList.push(item.serializedPayload);
        } else {
          const text = JSON.stringify(item.payload);
          if (Buffer.byteLength(text) > traceBounds.maxSafeSpanBytes)
            throw new StoreError('invalid_request');
          serializedList.push(text);
        }
      }
      if (!batch.spans.length) return { rejectedSpans: 0 };
      const groups = new Map<
        string,
        { span: CanonicalSpans['spans'][number]; serialized: string }[]
      >();
      for (let i = 0; i < batch.spans.length; i++) {
        const span = batch.spans[i]!;
        const key = `${span.payload.trace_id}:${span.payload.span_id}`;
        const items = groups.get(key);
        const entry = { span, serialized: serializedList[i]! };
        if (items) items.push(entry);
        else groups.set(key, [entry]);
      }
      const ordered = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      let conflicts = 0;
      let inBatchDuplicates = 0;
      const candidates: SpanCandidate[] = [];
      for (const [key, items] of ordered) {
        let mismatch = false;
        const firstDigest = items[0]!.span.digest;
        for (let i = 1; i < items.length; i++) {
          if (items[i]!.span.digest !== firstDigest) {
            mismatch = true;
            break;
          }
        }
        if (mismatch) {
          conflicts += items.length;
          continue;
        }
        const first = items[0]!;
        candidates.push({
          key,
          trace_id: first.span.payload.trace_id,
          span_id: first.span.payload.span_id,
          service: first.span.service,
          digest: first.span.digest,
          item: first.span,
          serialized: first.serialized,
          groupSize: items.length,
        });
        inBatchDuplicates += items.length - 1;
      }
      if (!candidates.length)
        return {
          rejectedSpans: conflicts,
          duplicateSpans: 0,
          conflictSpans: conflicts,
          expiredSpans: 0,
        };
      remaining(budget(operation));
      const leftMs = operation.deadlineAtMs - Date.now();
      if (
        closing ||
        candidates.length > 256 ||
        runtime.maxConnections < 2 ||
        runtime.poolWaitMs < 50 ||
        leftMs < Math.max(runtime.statementTimeoutMs * 2, 1000)
      ) {
        return appendSpansSolo(batch, candidates, conflicts, operation);
      }
      const laneKey = JSON.stringify([
        batch.projectId,
        batch.environment,
        batch.policyVersion,
        batch.retentionDays,
        batch.receiptDays,
        ...[...new Set(batch.allowedServices)].sort(),
      ]);
      let lane = spanLanes.get(laneKey);
      if (!lane) {
        lane = { queue: [], active: 0 };
        spanLanes.set(laneKey, lane);
      }
      if (lane.queue.length >= runtime.maxConnections * 4) throw new StoreError('overloaded');
      return new Promise<SpanAppendResult>((resolve, reject) => {
        const waiter: SpanWaiter = {
          batch,
          candidates,
          conflicts,
          inBatchDuplicates,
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
          Math.max(1, Math.min(runtime.poolWaitMs, leftMs)),
        );
        operation.signal.addEventListener('abort', waiter.onAbort, { once: true });
        lane.queue.push(waiter);
        if (lane.active < maxSpanFlushers) void drainSpanLane(laneKey, lane);
      });
    },
    findSpans,
  };

  return {
    store,
    rejectQueued() {
      closing = true;
      for (const lane of spanLanes.values()) {
        for (const waiter of lane.queue.splice(0)) {
          if (!waiter.settled) {
            waiter.settled = true;
            cleanupSpanWaiter(waiter);
            waiter.reject(new StoreError('overloaded'));
          }
        }
      }
    },
  };
}
