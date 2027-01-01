import {
  StoreError,
  type ProductAccess,
  type OperationOptions,
} from '../../storage-contract/src/index.js';
import {
  reportRetentionDays,
  type AnalyticsJobs,
  type AnalysisJob,
} from '../../storage-contract/src/analytics-jobs.js';
import type { ProductStoreRuntime } from './product.js';
import { enqueueAnalysisAlert } from './analysis-alerts.js';
import { buildAudienceSet } from './audience.js';
import { prepareAnalyticsTime } from './analysis-scope.js';

type Execute = (
  sql: string,
  args?: unknown[],
) => Promise<{ rows: Record<string, any>[]; rowCount: number | null }>;
const maxMembers = 50000;

async function authorized(execute: Execute, access: ProductAccess) {
  if (access.memberVersion === undefined) return true;
  await execute("SELECT set_config('telemetry.console','true',true)");
  const auth = await execute(
    'SELECT id FROM telemetry.console_members WHERE id=$1 AND NOT disabled AND version=$2 FOR SHARE',
    [access.actorKeyId.slice(7), access.memberVersion],
  );
  return !!auth.rowCount;
}

async function publish(
  execute: Execute,
  job: AnalysisJob,
  version: number,
  ids: string[] | undefined,
) {
  const input = job.task.input;
  if (job.task.kind === 'audience') await prepareAnalyticsTime(job.task.input, execute);
  const source =
    job.task.kind === 'audience'
      ? buildAudienceSet(job.task.input, job.access)
      : { sql: 'SELECT DISTINCT unnest($1::text[]) AS user_id', params: [ids] as unknown[] };
  const bind = (v: unknown) => '$' + source.params.push(v);
  const key = bind(job.id) + '::uuid',
    scope = bind(job.access.jobScope) + '::text',
    next = bind(version) + '::int';
  const { rows } = await execute(
    `WITH matched AS MATERIALIZED (
 SELECT user_id FROM (${source.sql}) candidate LIMIT ${maxMembers + 1}
 ), removed AS (
 UPDATE telemetry.analytics_members m SET departed=${next}
 WHERE m.job_id=${key} AND m.departed IS NULL AND (m.user_id IN (SELECT user_id FROM matched)) IS FALSE
 RETURNING 1
 ), added AS (
 INSERT INTO telemetry.analytics_members(job_id,scope,user_id,entered)
 SELECT ${key},${scope},a.user_id,${next} FROM matched a
 WHERE (a.user_id IN (SELECT m.user_id FROM telemetry.analytics_members m WHERE m.job_id=${key} AND m.departed IS NULL)) IS FALSE
 RETURNING 1
 )
 INSERT INTO telemetry.analytics_versions(job_id,scope,version,from_time,to_time,total,joined,departed)
 SELECT ${key},${scope},${next},${bind(input.from)},${bind(input.to)},(SELECT count(*) FROM matched),(SELECT count(*) FROM added),(SELECT count(*) FROM removed)
 RETURNING version,total,joined,departed,from_time,to_time`,
    source.params,
  );
  if (rows[0]!.total > maxMembers) throw new StoreError('payload_too_large');
  return rows[0]!;
}

export function createAnalyticsJobs(runtime: ProductStoreRuntime): AnalyticsJobs {
  function transaction<T>(
    op: OperationOptions,
    access: ProductAccess | null,
    work: (execute: Execute) => Promise<T>,
    serialize?: string,
  ) {
    if (runtime.role !== 'query' || (access && !access.jobScope)) throw new StoreError('forbidden');
    return runtime.transaction(
      op,
      access && !serialize ? 'telemetry_events' : null,
      async (c, b) => {
        const execute: Execute = (sql, args) => runtime.query(c, sql, args, b);
        if (access)
          await execute(
            `SELECT set_config('telemetry.analytics_scope',$1,true),set_config('telemetry.project_id',$2,true),set_config('telemetry.environment',$3,true),
      set_config('telemetry.services',$4::text[]::text,true),set_config('telemetry.kinds',$5::text[]::text,true)`,
            [
              access.jobScope,
              access.projectId,
              access.environment,
              access.allowedServices,
              [...new Set([...(access.allowedKinds ?? []), ...(access.audienceKinds ?? [])])],
            ],
          );
        if (serialize && access) {
          await execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [access.jobScope]);
          const { rows } = await execute(
            "SELECT count(*) AS used FROM telemetry.analytics_jobs WHERE scope=$1 AND expires_at>statement_timestamp() AND state IN ('queued','running','scheduled') AND id IS DISTINCT FROM $2::uuid",
            [access.jobScope, serialize === 'new' ? null : serialize],
          );
          if (Number(rows[0]!.used) >= 32) throw new StoreError('overloaded');
        }
        return { verified: false, result: await work(execute) };
      },
    );
  }
  async function audit(execute: Execute, access: ProductAccess, count: number) {
    await execute(
      `INSERT INTO telemetry.query_audit
 (audit_id,project_id,environment,actor_key_id,request_id,query_kind,query_digest,services_digest,allowed_kinds,as_of,row_count,created_at,retain_until)
 VALUES(gen_random_uuid(),$1,$2,$3,$4,'events',$5,$6,$7,transaction_timestamp(),$8,statement_timestamp(),statement_timestamp()+$9::int*interval '24 hours')`,
      [
        access.projectId,
        access.environment,
        access.actorKeyId,
        access.requestId,
        access.queryDigest,
        runtime.hashAllowedServices(access.allowedServices),
        [...new Set([...(access.allowedKinds ?? []), ...(access.audienceKinds ?? [])])],
        count,
        access.auditRetentionDays,
      ],
    );
  }
  return {
    references(version, access, op) {
      return transaction(op, access, async (execute) => {
        if (!(await authorized(execute, access))) throw new StoreError('config_conflict');
        const jobs = (
          await execute(
            `SELECT count(*)::int AS reports,count(*) FILTER(WHERE interval_seconds IS NOT NULL)::int AS subscriptions
          FROM telemetry.analytics_jobs WHERE scope=$1 AND expires_at>statement_timestamp() AND kind IN ('pages','indicators') AND payload#>>'{task,input,definition_version}'=$2`,
            [access.jobScope, String(version)],
          )
        ).rows[0]!;
        const panels =
          access.memberVersion === undefined
            ? null
            : (
                await execute(
                  `SELECT count(*)::int AS n FROM telemetry.console_boards b CROSS JOIN LATERAL jsonb_array_elements(b.definition->'panels') panel
          WHERE b.project_id=$1 AND b.owner=$2 AND b.definition->>'environment'=$3 AND (b.definition->>'service' IS NULL OR b.definition->>'service'=ANY($4::text[])) AND panel#>>'{operating,definition_version}'=$5`,
                  [
                    access.projectId,
                    access.actorKeyId,
                    access.environment,
                    access.allowedServices,
                    String(version),
                  ],
                )
              ).rows[0]!.n;
        await audit(execute, access, jobs.reports + (panels ?? 0));
        return { reports: jobs.reports, subscriptions: jobs.subscriptions, panels };
      });
    },
    migrationSource(id, access, op) {
      return transaction(op, access, async (execute) => {
        const row = (
          await execute(
            `SELECT version,state,payload->'task' AS task,result,
         (SELECT version FROM telemetry.analytics_history h WHERE h.job_id=j.id AND rollback_task IS NOT NULL) AS rollback_version
         FROM telemetry.analytics_jobs j WHERE id=$1 AND expires_at>statement_timestamp()`,
            [id],
          )
        ).rows[0];
        if (!row) throw new StoreError('not_found');
        await audit(execute, access, 1);
        return row as import('../../storage-contract/src/analytics-jobs.js').MigrationSource;
      });
    },
    changeReport(id, version, change, access, op) {
      return transaction(op, access, async (execute) => {
        const current = (
          await execute(
            `SELECT state,version,kind FROM telemetry.analytics_jobs WHERE id=$1 AND expires_at>statement_timestamp() FOR UPDATE`,
            [id],
          )
        ).rows[0];
        if (!current) throw new StoreError('not_found');
        if (!(await authorized(execute, access))) throw new StoreError('config_conflict');
        if (current.version !== version || !['scheduled', 'completed'].includes(current.state))
          throw new StoreError('config_conflict');
        const archived = (
          await execute(
            `SELECT version,rollback_task,result FROM telemetry.analytics_history WHERE job_id=$1 AND rollback_task IS NOT NULL FOR UPDATE`,
            [id],
          )
        ).rows[0];
        if (
          change.action === 'apply'
            ? !!archived
            : !archived || archived.version !== change.source_version
        )
          throw new StoreError('config_conflict');
        if (archived)
          await execute(
            'UPDATE telemetry.analytics_history SET rollback_task=NULL WHERE job_id=$1 AND version=$2',
            [id, archived.version],
          );
        await audit(execute, access, 1);
        if (change.action === 'seal') return { version };
        const task = change.action === 'apply' ? change.task : archived!.rollback_task;
        const result = JSON.stringify(change.action === 'apply' ? change.result : archived!.result);
        if (Buffer.byteLength(result) > 1024 * 1024) throw new StoreError('payload_too_large');
        await execute(
          `INSERT INTO telemetry.analytics_history(job_id,scope,version,kind,result,criteria,rollback_task)
          SELECT id,scope,version,kind,result,payload->'task'->'input',CASE WHEN $2 THEN payload->'task' END FROM telemetry.analytics_jobs WHERE id=$1`,
          [id, change.action === 'apply'],
        );
        await execute(
          `UPDATE telemetry.analytics_jobs SET kind=$2,payload=jsonb_set(payload,'{task}',$3::jsonb),result=$4::jsonb || CASE WHEN result ? 'coverage_incident' THEN jsonb_build_object('coverage_incident',result->'coverage_incident') ELSE '{}'::jsonb END,read_version=CASE WHEN read_version=version THEN version+1 ELSE read_version END,version=version+1 WHERE id=$1`,
          [id, task.kind, JSON.stringify(task), result],
        );
        return { version: version + 1 };
      });
    },
    enqueue(task, schedule, access, op) {
      return transaction(
        op,
        access,
        async (execute) => {
          const created = await execute(
            `INSERT INTO telemetry.analytics_jobs(project_id,environment,scope,name,kind,payload,interval_seconds,expires_at)
 SELECT $1,$2,$3,$4,$5,$6,$7,statement_timestamp()+$8::int*interval '24 hours'
 RETURNING id`,
            [
              access.projectId,
              access.environment,
              access.jobScope,
              schedule.name,
              task.kind,
              JSON.stringify({ task, access: { ...access, trafficExclusions: undefined } }),
              schedule.interval_seconds,
              reportRetentionDays(access.auditRetentionDays),
            ],
          );
          if (!created.rowCount) throw new StoreError('overloaded');
          return { id: String(created.rows[0]!.id) };
        },
        'new',
      );
    },
    claim(op) {
      return transaction(op, null, async (execute) => {
        const { rows } = await execute('SELECT * FROM telemetry.claim_analytics_job()');
        const row = rows[0];
        return row
          ? ({
              ...row.payload,
              id: row.id,
              ticket: row.ticket,
              interval_seconds: row.interval_seconds,
            } as AnalysisJob)
          : null;
      });
    },
    finish(job, output, op) {
      return transaction(op, job.access, async (execute) => {
        const keys = [job.id, job.ticket];
        const lock = await execute(
          `SELECT version, result->>'coverage_incident' = 'true' AS incident FROM telemetry.analytics_jobs WHERE id=$1 AND ticket=$2 AND state='running' AND next_run>statement_timestamp() AND expires_at>statement_timestamp() FOR UPDATE`,
          keys,
        );
        if (!lock.rowCount) return;
        if (!output.error && !(await authorized(execute, job.access)))
          output = { error: 'forbidden' };
        if (output.error) {
          await execute(
            `UPDATE telemetry.analytics_jobs SET error=$3,ticket=NULL,state=CASE WHEN attempts>=3 OR $3 IN ('forbidden','invalid_request','payload_too_large') THEN 'failed' ELSE 'queued' END,
 next_run=statement_timestamp()+attempts*interval '5 seconds' WHERE id=$1 AND ticket=$2`,
            [...keys, output.error],
          );
          return;
        }
        const version = Number(lock.rows[0]!.version) + 1;
        const members = job.task.kind === 'audience' || output.members !== undefined;
        let report = members ? await publish(execute, job, version, output.members) : output.result;
        if (members) {
          const totals = report as { total: number; joined: number; departed: number };
          await audit(execute, job.access, Number(totals.total));
          await enqueueAnalysisAlert(execute, job.access, {
            kind: 'audience_change',
            job_id: job.id,
            version,
            joined: Number(totals.joined),
            departed: Number(totals.departed),
          });
        } else if (job.task.kind === 'governance' || job.task.kind === 'pages') {
          const alerts = (report as { alerts: unknown[] }).alerts.length;
          let recovered = false;
          if (job.task.kind === 'pages') {
            const page = report as { totals: { quality: { coverage: number | null } } };
            const previous = lock.rows[0]!.incident === true;
            const open = page.totals.quality.coverage === null ? previous : alerts > 0;
            recovered = previous && !open;
            report = { ...page, coverage_incident: open };
          }
          await enqueueAnalysisAlert(execute, job.access, {
            kind: 'data_quality',
            job_id: job.id,
            version,
            alerts,
            ...(recovered ? { recovered: true } : {}),
          });
        }
        const encoded = JSON.stringify(report);
        if (!encoded || Buffer.byteLength(encoded) > 1024 * 1024)
          throw new StoreError('payload_too_large');
        await execute(
          `UPDATE telemetry.analytics_jobs SET state=CASE WHEN interval_seconds IS NULL THEN 'completed' ELSE 'scheduled' END,
 attempts=0,error=NULL,ticket=NULL,result=$3,version=$4,delivered_at=CASE WHEN interval_seconds IS NOT NULL THEN statement_timestamp() END,next_run=statement_timestamp()+coalesce(interval_seconds,0)*interval '1 second'
 WHERE id=$1 AND ticket=$2`,
          [...keys, encoded, version],
        );
      });
    },
    markRead(id, version, access, op) {
      return transaction(op, access, async (execute) => {
        const result = await execute(
          `UPDATE telemetry.analytics_jobs SET read_version=greatest(read_version,$2)
          WHERE id=$1 AND delivered_at IS NOT NULL AND expires_at>statement_timestamp() AND version >= $2`,
          [id, version],
        );
        if (!result.rowCount) throw new StoreError('config_conflict');
      });
    },
    read(id, page, access, op) {
      return transaction(op, access, async (execute) => {
        const base = (
          await execute(
            `SELECT id,name,kind,state,interval_seconds,attempts,error,version,created_at,expires_at,
 CASE WHEN state IN ('queued','scheduled') THEN next_run END AS next_run,result
 FROM telemetry.analytics_jobs WHERE id=$1 AND expires_at>statement_timestamp()`,
            [id],
          )
        ).rows[0];
        if (!base) throw new StoreError('not_found');
        const version = page.version ?? base.version;
        if (page.version && page.version > base.version) throw new StoreError('not_found');
        const { rows: trend } = await execute(
          `SELECT version,total,joined,departed,from_time,to_time,created_at FROM telemetry.analytics_versions
 WHERE job_id=$1 AND version<=$2 ORDER BY version DESC LIMIT 100`,
          [id, version],
        );
        if (!trend.length) {
          if (page.changes) throw new StoreError('not_found');
          if (page.version) {
            const frozen = (
              await execute(
                'SELECT kind,version,result,criteria,archived_at FROM telemetry.analytics_history WHERE job_id=$1 AND version=$2',
                [id, page.version],
              )
            ).rows[0];
            if (!frozen) throw new StoreError('not_found');
            await audit(execute, access, 1);
            return { ...base, ...frozen, state: 'archived', next_run: null };
          }
          if (['query', 'pages', 'indicators'].includes(base.kind)) {
            base.history = (
              await execute(
                'SELECT version,kind,archived_at,rollback_task IS NOT NULL AS reversible FROM telemetry.analytics_history WHERE job_id=$1 ORDER BY version DESC',
                [id],
              )
            ).rows;
          }
          await audit(execute, access, base.result == null ? 0 : 1);
          return base;
        }
        const filter = page.changes
          ? '(entered=$2 OR departed=$2)'
          : 'entered<=$2 AND (departed IS NULL OR departed>$2)';
        const data = await execute(
          `SELECT user_id ${page.changes ? ",CASE WHEN entered=$2 THEN 'joined' ELSE 'departed' END AS change" : ''} FROM telemetry.analytics_members
 WHERE job_id=$1 AND ${filter} AND ($3::text IS NULL OR user_id COLLATE "C">$3)
 ORDER BY user_id COLLATE "C" LIMIT $4`,
          [id, version, page.after_user_id, page.limit + 1],
        );
        const items = data.rows;
        const more = items.length > page.limit;
        if (more) items.pop();
        await audit(execute, access, items.length);
        return {
          ...base,
          version,
          result: trend[0],
          trend,
          items,
          next_after_user_id: more ? items.at(-1)!.user_id : null,
        };
      });
    },
    action(id, action, access, op) {
      return transaction(
        op,
        access,
        async (execute) => {
          const { rowCount } = await execute(
            `UPDATE telemetry.analytics_jobs SET
 state=CASE WHEN $2='cancel' THEN 'cancelled' ELSE 'queued' END,ticket=NULL,attempts=0,error=NULL,next_run=statement_timestamp()
 WHERE id=$1 AND expires_at>statement_timestamp() AND
 (($2='cancel' AND state IN ('queued','scheduled','running')) OR ($2='retry' AND state='failed') OR ($2='refresh' AND state IN ('completed','scheduled')))`,
            [id, action],
          );
          if (!rowCount) throw new StoreError('not_found');
        },
        action === 'cancel' ? undefined : id,
      );
    },
  };
}
