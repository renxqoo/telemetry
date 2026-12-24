import { StoreError, type OperationOptions } from '../../storage-contract/src/index.js';
import type {
  ConsoleStore,
  Member,
  StaffRequest,
  BoardAccess,
} from '../../storage-contract/src/console.js';
import { setScopeSql, type ProductStoreRuntime } from './product.js';
import { monitorReport } from './monitoring.js';
import { llmReport } from './llm.js';

export type Execute = (sql: string, values?: unknown[]) => Promise<Record<string, any>[]>;
const fields = 'id,login,display_name,platform,can_audit,grants,disabled,version,must_change';
async function record(
  exec: Execute,
  staff: StaffRequest,
  action: string,
  project: string | null,
  result = 'ok',
) {
  await exec(
    `INSERT INTO telemetry.console_audit(actor,action,project_id,result,retain_until)
 VALUES($1,$2,$3,$4,clock_timestamp()+make_interval(days=>$5))`,
    [staff.actor, action, project, result, staff.days],
  );
}
function member(row: Record<string, any> | undefined) {
  if (!row) throw new StoreError('config_conflict');
  return row as Member;
}
const visibleBoards = `b.project_id=$1 AND (b.owner=$2 OR b.definition->>'visibility'='project')
 AND ($3::uuid IS NULL OR b.id=$3)
 AND (b.definition->>'service' IS NULL OR b.definition->>'service'=ANY($4::text[]))
 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(b.definition->'panels') panel,
 jsonb_array_elements(panel->'analysis'->'steps') step WHERE NOT (step->>'service'=ANY($4::text[])))
 AND (b.definition->>'environment' IS NULL OR b.definition->>'environment'=ANY($5::text[]))`;
function boardArgs(a: BoardAccess, id?: string) {
  return [a.project, a.actor, id, a.services, a.environments];
}
async function lockGrants(exec: Execute, staff: StaffRequest | null) {
  await exec("SELECT pg_advisory_xact_lock(hashtextextended('telemetry:members',0))");
  if (staff?.scopeRevision === undefined) return;
  await exec("SELECT set_config('telemetry.admin','true',true)");
  const rows = await exec(
    'SELECT revision FROM telemetry.control_settings WHERE singleton AND revision=$1 FOR SHARE',
    [staff.scopeRevision],
  );
  if (!rows.length) throw new StoreError('config_conflict');
}
export function createConsoleStore(runtime: ProductStoreRuntime): ConsoleStore {
  function run<T>(
    op: OperationOptions,
    fn: (exec: Execute) => Promise<T>,
    target: 'telemetry_events' | 'trace_spans' | null = null,
  ) {
    return runtime.transaction(op, target, async (c, b) => {
      const exec: Execute = async (sql, values) => (await runtime.query(c, sql, values, b)).rows;
      await exec("SELECT set_config('telemetry.console','true',true)");
      return { result: await fn(exec), verified: false };
    });
  }
  return {
    connections(input, op) {
      return run(op, async (exec) => {
        const { project, environment, services, kinds, readers } = input;
        const audit = readers.length > 0;
        await exec(
          "SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',$3::text[]::text,true),set_config('telemetry.kinds',$4::text[]::text,true)",
          [project, environment, services, kinds],
        );
        const filter = `project_id=$1 AND environment=$2 AND service=ANY($3::text[]) AND retain_until>statement_timestamp()`;
        const args = [project, environment, services, kinds];
        const since = `statement_timestamp()-interval '24 hours'`;
        const signals = await exec(
          `SELECT service,kind,count(*)::float8 AS count,max(received_at) AS last_at FROM telemetry.telemetry_events WHERE ${filter} AND kind=ANY($4::text[]) AND received_at>=${since} GROUP BY service,kind
 UNION ALL SELECT service,'span',count(*)::float8,max(received_at) FROM telemetry.trace_spans WHERE ${filter} AND 'span'=ANY($4::text[]) AND received_at>=${since} GROUP BY service`,
          args,
        );
        const receipts = await exec(
          `SELECT service,source,credential_ref AS credential,kind,count(*)::float8 AS count,max(first_received_at) AS last_at FROM telemetry.ingest_receipts WHERE ${filter} AND kind=ANY($4::text[]) AND credential_ref IS NOT NULL AND first_received_at>=${since} GROUP BY service,source,credential_ref,kind
 UNION ALL SELECT service,'server',credential_ref,'span',count(*)::float8,max(first_received_at) FROM telemetry.span_receipts WHERE ${filter} AND 'span'=ANY($4::text[]) AND credential_ref IS NOT NULL AND first_received_at>=${since} GROUP BY service,credential_ref`,
          args,
        );
        if (audit) await exec("SELECT set_config('telemetry.audit_reader','true',true)");
        const queries = audit
          ? await exec(
              `SELECT actor_key_id AS credential,count(*)::float8 AS count,max(created_at) AS last_at FROM (
 SELECT actor_key_id,created_at FROM telemetry.query_audit WHERE project_id=$1 AND environment=$2 AND created_at>=${since} AND retain_until>statement_timestamp()
 UNION ALL SELECT actor_key_id,created_at FROM telemetry.trace_query_audit WHERE project_id=$1 AND environment=$2 AND created_at>=${since} AND retain_until>statement_timestamp()
 ) q JOIN jsonb_to_recordset($3::jsonb) AS reader(id text,since timestamptz)
 ON reader.id=actor_key_id AND (reader.since IS NULL OR q.created_at>=reader.since)
 GROUP BY actor_key_id`,
              [project, environment, JSON.stringify(readers)],
            )
          : [];
        return {
          services: signals,
          receipts,
          queries,
        } as import('../../storage-contract/src/console.js').ConnectionUsage;
      });
    },
    credentials(login, op) {
      return run(op, async (exec) => {
        const row = (
          await exec(
            `SELECT ${fields},digest FROM telemetry.console_members WHERE login=$1 AND NOT disabled`,
            [login],
          )
        )[0];
        if (!row) return null;
        const { digest, ...rest } = row;
        return { member: member(rest), digest };
      });
    },
    login(m, digest, expires, days, op) {
      return run(op, async (exec) => {
        const locked = await exec(
          'SELECT id FROM telemetry.console_members WHERE id=$1 AND version=$2 AND NOT disabled FOR UPDATE',
          [m.id, m.version],
        );
        if (!locked.length) throw new StoreError('unauthenticated');
        await exec(
          `DELETE FROM telemetry.console_sessions WHERE digest IN
 (SELECT digest FROM telemetry.console_sessions WHERE member_id=$1 ORDER BY created_at DESC OFFSET 7)`,
          [m.id],
        );
        await exec(
          'INSERT INTO telemetry.console_sessions(digest,member_id,expires_at) VALUES($1,$2,$3)',
          [digest, m.id, expires],
        );
        await record(exec, { actor: 'member:' + m.id, days }, 'login', null);
      });
    },
    logout(digest, op) {
      return run(op, async (exec) => {
        await exec('DELETE FROM telemetry.console_sessions WHERE digest=$1', [digest]);
      });
    },
    session(digest, op) {
      return run(op, async (exec) => {
        const row = (
          await exec(
            `SELECT ${fields},s.expires_at FROM telemetry.console_members m JOIN telemetry.console_sessions s ON m.id=s.member_id WHERE s.digest=$1 AND s.expires_at>statement_timestamp() AND NOT disabled`,
            [digest],
          )
        )[0];
        if (!row) return null;
        const { expires_at, ...rest } = row;
        return { member: member(rest), expires_at: expires_at.toISOString() };
      });
    },
    member(id, op) {
      return run(op, async (exec) => {
        const row = (
          await exec(
            `SELECT ${fields} FROM telemetry.console_members WHERE id=$1 AND NOT disabled AND NOT must_change`,
            [id],
          )
        )[0];
        return row ? member(row) : null;
      });
    },
    members(q, op) {
      return run(op, async (exec) =>
        (
          await exec(
            `SELECT ${fields} FROM telemetry.console_members
 WHERE ($1::text IS NULL OR position(lower($1) in lower(login||' '||display_name))>0) AND ($2::text IS NULL OR disabled=($2='disabled'))
 ORDER BY login LIMIT $3 OFFSET $4`,
            [q.query, q.state, q.limit + 1, q.offset],
          )
        ).map(member),
      );
    },
    create(input, staff, op) {
      return run(op, async (exec) => {
        await lockGrants(exec, staff);
        if (!staff && (await exec('SELECT 1 FROM telemetry.console_members LIMIT 1')).length)
          throw new StoreError('config_conflict');
        const rows = await exec(
          `INSERT INTO telemetry.console_members(login,display_name,platform,grants,disabled,digest,must_change,can_audit)
  VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8) ON CONFLICT(login) DO NOTHING RETURNING ${fields}`,
          [
            input.login,
            input.display_name,
            input.platform,
            JSON.stringify(input.grants),
            input.disabled,
            input.digest,
            !!staff,
            input.can_audit,
          ],
        );
        const created = member(rows[0]);
        if (staff) await record(exec, staff, 'create_member:' + created.id, null);
        return created;
      });
    },
    update(id, version, patch, staff, op) {
      return run(op, async (exec) => {
        await lockGrants(exec, 'digest' in patch ? null : staff);
        const rows =
          'digest' in patch
            ? await exec(
                `UPDATE telemetry.console_members SET digest=$3,must_change=$4,version=version+1 WHERE id=$1 AND version=$2 RETURNING ${fields}`,
                [id, version, patch.digest, patch.reset],
              )
            : await exec(
                `UPDATE telemetry.console_members SET display_name=$3,platform=$4,grants=$5::jsonb,disabled=$6,can_audit=$7,version=version+1 WHERE id=$1 AND version=$2 RETURNING ${fields}`,
                [
                  id,
                  version,
                  patch.display_name,
                  patch.platform,
                  JSON.stringify(patch.grants),
                  patch.disabled,
                  patch.can_audit,
                ],
              );
        const updated = member(rows[0]);
        if (
          !(
            await exec(
              'SELECT 1 FROM telemetry.console_members WHERE platform AND NOT disabled AND NOT must_change LIMIT 1',
            )
          ).length
        )
          throw new StoreError('invalid_request');
        await exec('DELETE FROM telemetry.console_sessions WHERE member_id=$1', [id]);
        await record(
          exec,
          staff,
          ('digest' in patch ? (patch.reset ? 'reset_password:' : 'password:') : 'update_member:') +
            id,
          null,
        );
        return updated;
      });
    },
    record(staff, action, project, result, op) {
      return run(op, (exec) => record(exec, staff, action, project, result));
    },
    audit(q, op) {
      return run(op, async (exec) => {
        await exec(
          "SELECT set_config('telemetry.audit_reader','true',true),set_config('telemetry.admin','true',true)",
        );
        return exec(
          `WITH trail AS (
 SELECT id,actor,action,project_id,result,created_at,'console' AS source FROM telemetry.console_audit WHERE retain_until>statement_timestamp()
 UNION ALL SELECT id,actor_key_id,action,NULL,'ok',created_at,'control' FROM telemetry.control_audit
 UNION ALL SELECT audit_id,actor_key_id,query_kind,project_id,'ok',created_at,'query' FROM telemetry.query_audit WHERE retain_until>statement_timestamp()
 UNION ALL SELECT audit_id,actor_key_id,query_kind,project_id,'ok',created_at,'trace' FROM telemetry.trace_query_audit WHERE retain_until>statement_timestamp())
 SELECT * FROM trail WHERE created_at>=$1 AND created_at<$2 AND ($3::text IS NULL OR actor=$3)
 AND ($4::text IS NULL OR action=$4) AND ($5::text IS NULL OR project_id=$5) AND ($6::text IS NULL OR source=$6) AND ($7::text IS NULL OR result=$7)
 ORDER BY created_at DESC,id LIMIT $8 OFFSET $9`,
          [q.from, q.to, q.actor, q.action, q.project, q.source, q.result, q.limit + 1, q.offset],
        );
      });
    },
    favoriteBoard(access, id, favorite, op) {
      return run(op, async (exec) => {
        const rows = await exec(
          `SELECT b.id FROM telemetry.console_boards b WHERE ${visibleBoards} FOR SHARE`,
          boardArgs(access, id),
        );
        if (!rows.length) throw new StoreError('not_found');
        await exec(
          favorite
            ? 'INSERT INTO telemetry.console_board_favorites(board_id,actor) VALUES ($1,$2) ON CONFLICT DO NOTHING'
            : 'DELETE FROM telemetry.console_board_favorites WHERE board_id=$1 AND actor=$2',
          [id, access.actor],
        );
      });
    },
    boards(access, id, q, op) {
      return run(op, (exec) =>
        exec(
          `SELECT b.*,f.board_id IS NOT NULL AS favorite FROM telemetry.console_boards b LEFT JOIN telemetry.console_board_favorites f ON b.id=f.board_id AND f.actor=$2
 WHERE ${visibleBoards} AND ($6::text IS NULL OR b.definition->>'visibility'=$6)
 AND ($11::text IS NULL OR b.definition->>'environment'=$11)
 AND ($7::text IS NULL OR strpos(lower(b.definition->>'name'),lower($7))>0
 OR ($11::text IS NOT NULL AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.definition->'panels') p WHERE strpos(lower(concat_ws(' ',p->>'title',p->>'description')),lower($7))>0)))
 AND ($8::text IS NULL OR f.board_id IS NOT NULL)
 ORDER BY b.updated_at DESC,b.id LIMIT $9 OFFSET $10`,
          [
            ...boardArgs(access, id),
            q.visibility,
            q.query,
            q.favorite,
            q.limit + 1,
            q.offset,
            q.reports,
          ],
        ),
      );
    },
    saveBoard(project, staff, id, version, board, op) {
      return run(op, async (exec) => {
        const args = [project, staff.actor, id, version];
        const rows = !id
          ? await exec(
              'INSERT INTO telemetry.console_boards(project_id,owner,definition) VALUES($1,$2,$3) RETURNING *',
              [project, staff.actor, JSON.stringify(board)],
            )
          : board
            ? await exec(
                'UPDATE telemetry.console_boards SET definition=$5,version=version+1,updated_at=clock_timestamp() WHERE project_id=$1 AND owner=$2 AND id=$3 AND version=$4 RETURNING *',
                [...args, JSON.stringify(board)],
              )
            : await exec(
                'DELETE FROM telemetry.console_boards WHERE project_id=$1 AND owner=$2 AND id=$3 AND version=$4 RETURNING id',
                args,
              );
        if (!rows.length) throw new StoreError('config_conflict');
        await record(
          exec,
          staff,
          (!id ? 'create' : board ? 'update' : 'delete') + '_board:' + rows[0]!.id,
          project,
        );
        return rows[0]!;
      });
    },
    jobs(access, q, op) {
      return run(op, async (exec) => {
        const scope = setScopeSql(access, ['event']);
        await exec(scope.sql, scope.params);
        return exec(
          `SELECT id,name,kind,state,version,attempts,error,created_at,expires_at,interval_seconds,delivered_at,delivered_at IS NOT NULL AND read_version<version AS unread,
  CASE WHEN kind='governance' THEN jsonb_array_length(result->'alerts') END AS quality_alerts,
  CASE WHEN state IN ('queued','scheduled') THEN next_run END AS next_run FROM telemetry.analytics_jobs
  WHERE scope=$1 AND expires_at>statement_timestamp() AND ($2::text IS NULL OR state=$2) AND ($3::text IS NULL OR kind=$3)
  AND (NOT $7::boolean OR EXISTS(SELECT 1 FROM telemetry.analytics_versions v WHERE v.job_id=analytics_jobs.id))
  AND ($6::text IS NULL OR (delivered_at IS NOT NULL AND ($6='all' OR read_version<version)))
  ORDER BY CASE WHEN $6::text IS NOT NULL THEN delivered_at END DESC,created_at DESC,id LIMIT $4 OFFSET $5`,
          [
            access.jobScope,
            q.state,
            q.kind,
            q.limit + 1,
            q.offset,
            q.inbox,
            q.snapshots === 'true',
          ],
        );
      });
    },
    report(type, input, access, op) {
      return run(
        op,
        async (exec) => {
          if (input.signals.includes('span') && input.signals.some((k) => k !== 'span'))
            await exec('LOCK TABLE ONLY telemetry.trace_spans IN ACCESS SHARE MODE');
          const scope = setScopeSql(access, input.signals);
          await exec(scope.sql, scope.params);
          const data = await monitorReport(exec, type, input, access);
          await record(
            exec,
            { actor: access.actorKeyId, days: access.auditRetentionDays },
            'monitor:' + type,
            access.projectId,
          );
          return data;
        },
        input.signals.every((k) => k === 'span') ? 'trace_spans' : 'telemetry_events',
      );
    },
    llmReport(type, input, access, op) {
      return run(
        op,
        async (exec) => {
          const scope = setScopeSql(access, ['span']);
          await exec(scope.sql, scope.params);
          const data = await llmReport(exec, type, input, access);
          await record(
            exec,
            { actor: access.actorKeyId, days: access.auditRetentionDays },
            'llm:' + type,
            access.projectId,
          );
          return data;
        },
        'trace_spans',
      );
    },
  };
}
