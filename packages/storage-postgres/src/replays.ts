import {
  replayChunkSchema,
  replayLimits,
  type ReplaySummary,
  type ReplayPage,
} from '../../protocol/src/replay.js';
import {
  StoreError,
  type ReplayStore,
  type ProductAccess,
  type OperationOptions,
} from '../../storage-contract/src/index.js';
import type { ProductStoreRuntime } from './product.js';
import { locateReplay, replayAccountSql } from './activity.js';
import { resolvedUserSql } from './accounts-sql.js';
import { clearReplayFields } from './replay-schema.js';

const predicate = `project_id=$1 AND environment=$2 AND service=$3`;
const active = `${predicate} AND session_id IS NOT NULL AND expires_at>transaction_timestamp()`;
const uuid = replayChunkSchema.shape.replay_id;
type Run = (sql: string, extra: unknown[]) => Promise<Record<string, any>[]>;
function summary(row: Record<string, any>): ReplaySummary {
  return {
    replay_id: row.replay_id,
    ...(row.started_at ? { started_at: row.started_at.toISOString() } : {}),
    session_id: row.session_id,
    ...(row.user_id != null ? { user_id: row.user_id } : {}),
    ...(row.device_id != null ? { device_id: row.device_id } : {}),
    service: row.service,
    environment: row.environment,
    received_at: row.received_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
    duration_ms: row.duration_ms,
    chunk_count: row.chunk_count,
    frame_count: row.frame_count,
    ended: row.ended,
  };
}
function invalid(): never {
  throw new StoreError('invalid_request');
}

export function createReplayStore(runtime: ProductStoreRuntime): ReplayStore {
  async function audited<T>(
    kind: 'replay_list' | 'replay' | 'replay_delete',
    service: string,
    access: ProductAccess,
    op: OperationOptions,
    work: (run: Run) => Promise<{ data: T; count: number }>,
  ): Promise<T> {
    if (
      runtime.role !== 'query' ||
      !access.projectId ||
      !access.environment ||
      !service ||
      !access.actorKeyId ||
      !access.requestId ||
      !access.queryDigest ||
      access.allowedKinds?.length !== 0 ||
      !access.allowedServices.includes(service)
    )
      throw new StoreError('forbidden');
    if (
      !Number.isSafeInteger(access.auditRetentionDays) ||
      access.auditRetentionDays < 1 ||
      access.auditRetentionDays > 3660
    )
      invalid();
    return runtime.transaction(op, null, async (connection, budget) => {
      const key = [access.projectId, access.environment, service];
      const run: Run = async (sql, values) =>
        (await runtime.query(connection, sql, [...key, ...values], budget)).rows;
      await run(
        `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),
 set_config('telemetry.replay_service',$3,true),set_config('telemetry.kinds','{replay}',true)`,
        [],
      );
      const { data, count } = await work(run);
      try {
        const audit = await runtime.query(
          connection,
          `INSERT INTO telemetry.query_audit
 (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,allowed_kinds,as_of,row_count,created_at,retain_until)
 VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,ARRAY['replay'],transaction_timestamp(),$8,statement_timestamp(),statement_timestamp()+$9::int*interval '24 hours')`,
          [
            access.projectId,
            access.environment,
            access.actorKeyId,
            access.requestId,
            kind,
            access.queryDigest,
            runtime.hashAllowedServices([service]),
            count,
            access.auditRetentionDays,
          ],
          budget,
        );
        if (audit.rowCount !== 1) throw new StoreError('audit_unavailable');
      } catch (error) {
        if (error instanceof StoreError) throw error;
        throw new StoreError('audit_unavailable');
      }
      return { result: data, verified: false };
    });
  }
  return {
    locate: (input, access, op) => locateReplay(runtime, input, access, op),
    async append(scope, chunk, op) {
      if (runtime.role !== 'collector') throw new StoreError('forbidden');
      if (
        !scope.projectId ||
        !scope.environment ||
        !scope.service ||
        !Number.isSafeInteger(scope.retentionDays) ||
        scope.retentionDays < 1 ||
        !replayChunkSchema.safeParse(chunk).success
      )
        invalid();
      if (Buffer.byteLength(JSON.stringify(chunk)) > replayLimits.chunkBytes)
        throw new StoreError('payload_too_large');
      return runtime.transaction(op, null, async (connection, budget) => {
        const row = (
          await runtime.query(
            connection,
            `SELECT telemetry.append_replay_tx($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12) AS status`,
            [
              scope.projectId,
              scope.environment,
              scope.service,
              chunk.replay_id,
              chunk.session_id,
              chunk.device_id ?? null,
              chunk.user_id ?? null,
              chunk.seq,
              JSON.stringify(chunk.frames),
              Math.min(scope.retentionDays, replayLimits.retentionDays),
              runtime.requireHa,
              chunk.started_at ?? null,
            ],
            budget,
          )
        ).rows[0];
        const status = row?.status;
        if (status === 'event_conflict' || status === 'event_expired') throw new StoreError(status);
        if (status !== 'stored' && status !== 'already_present')
          throw new StoreError('storage_integrity_error');
        return { result: { replay_id: chunk.replay_id, seq: chunk.seq, status }, verified: true };
      });
    },
    async list(input, access, op) {
      if (
        !Number.isSafeInteger(input.limit) ||
        input.limit < 1 ||
        input.limit > replayLimits.listSize ||
        !replayChunkSchema.shape.user_id.safeParse(input.user_id).success ||
        (input.session_id !== undefined && !uuid.safeParse(input.session_id).success)
      )
        invalid();
      if (input.after !== undefined && !uuid.safeParse(input.after).success)
        throw new StoreError('invalid_cursor');
      return audited('replay_list', input.service, access, op, async (run) => {
        const linked =
          input.account_id === undefined ? '' : ` AND ${replayAccountSql}=${resolvedUserSql('$7')}`;
        const match = `${active} AND ($4::uuid IS NULL OR session_id=$4) AND ($5::text IS NULL OR user_id=$5)${linked}`;
        const base = `SELECT * FROM telemetry.replay_recordings r WHERE ${match}`;
        const order = 'ORDER BY received_at DESC,replay_id DESC LIMIT $6';
        const rows = await run(
          input.after
            ? `SELECT p.* FROM (SELECT received_at,replay_id FROM telemetry.replay_recordings r WHERE ${match} AND replay_id=$${linked ? 8 : 7}) anchor
 LEFT JOIN LATERAL (${base} AND (received_at,replay_id)<(anchor.received_at,anchor.replay_id) ${order}) p ON true
 ORDER BY p.received_at DESC,p.replay_id DESC`
            : `${base} ${order}`,
          [
            input.session_id ?? null,
            input.user_id ?? null,
            input.limit + 1,
            ...(linked ? [input.account_id] : []),
            ...(input.after ? [input.after] : []),
          ],
        );
        if (input.after && !rows.length) throw new StoreError('invalid_cursor');
        const items = rows[0]?.replay_id ? rows.slice(0, input.limit).map(summary) : [];
        return {
          count: items.length,
          data: { items, next_after: rows.length > input.limit ? items.at(-1)!.replay_id : null },
        };
      });
    },
    async read(input, access, op) {
      if (
        !uuid.safeParse(input.replay_id).success ||
        (input.after_seq !== undefined &&
          !replayChunkSchema.shape.seq.safeParse(input.after_seq).success)
      )
        invalid();
      const result = await audited<ReplayPage | null>(
        'replay',
        input.service,
        access,
        op,
        async (run) => {
          const after = input.after_seq ?? -1;
          const row = (
            await run(
              `SELECT r.*,ARRAY(SELECT jsonb_build_object('seq',seq,'frames',frames) FROM telemetry.replay_chunks
 WHERE ${predicate} AND replay_id=$4 AND seq>$5 ORDER BY seq LIMIT $6) AS chunks
 FROM telemetry.replay_recordings r WHERE ${active} AND replay_id=$4`,
              [input.replay_id, after, replayLimits.pageSize],
            )
          )[0];
          if (!row) return { data: null, count: 0 };
          const chunks: ReplayPage['chunks'] = row.chunks;
          const count = chunks.length;
          if (
            count !== Math.min(replayLimits.pageSize, Math.max(0, row.chunk_count - after - 1)) ||
            chunks.some((c, i) => c.seq !== after + 1 + i)
          )
            throw new StoreError('storage_integrity_error');
          return {
            count,
            data: {
              summary: summary(row),
              chunks,
              next_after_seq: after + count + 1 < row.chunk_count ? after + count : null,
            },
          };
        },
      );
      if (!result) throw new StoreError('not_found');
      return result;
    },
    async remove(input, access, op) {
      if (!uuid.safeParse(input.replay_id).success) invalid();
      const removed = await audited('replay_delete', input.service, access, op, async (run) => {
        const ids = [input.replay_id];
        const rows = await run(
          `UPDATE telemetry.replay_recordings SET ${clearReplayFields} WHERE ${active} AND replay_id=$4 RETURNING replay_id`,
          ids,
        );
        if (rows.length)
          await run(`DELETE FROM telemetry.replay_chunks WHERE ${predicate} AND replay_id=$4`, ids);
        return { count: rows.length, data: rows.length };
      });
      if (!removed) throw new StoreError('not_found');
    },
  };
}
