import { businessTraffic } from './traffic.js';
import { randomUUID } from 'node:crypto';
import { StoreError } from '../../storage-contract/src/index.js';
import type { AccountStore, AccountChange } from '../../storage-contract/src/accounts.js';
import type { ProductStoreRuntime } from './product.js';
import { accountIdSql } from './accounts-sql.js';
import { identityJoinSql } from './product-analytics.js';
type Execute = (sql: string, params?: unknown[]) => Promise<Record<string, any>[]>;
type Entry = Extract<AccountChange, { action: 'bind' }>['links'][number];
function conflict(): never {
  throw new StoreError('event_conflict');
}
async function changeBindings(
  run: Execute,
  input: Extract<AccountChange, { action: 'bind' | 'merge' | 'undo' }>,
  changeId: string,
  actor: string,
  projectId: string,
  projectCount: number,
) {
  let links: Entry[];
  if (input.action === 'bind') {
    links = input.links.filter((l) => !l.project_id || l.project_id === projectId);
    if (!links.length) throw new StoreError('invalid_request');
  } else if (input.action === 'merge') {
    if (input.source === input.target) throw new StoreError('invalid_request');
    const rows = await run(
      `SELECT namespace,external_id FROM telemetry.account_aliases WHERE project_id=$1 AND environment=$2 AND account_id=$3 LIMIT 201`,
      [input.source],
    );
    if (rows.length > 199) throw new StoreError('payload_too_large');
    links = rows.map((row) => ({
      namespace: row.namespace,
      external_id: row.external_id,
      expected_account_id: input.source,
      account_id: input.target,
    }));
    links.push({
      namespace: 'user',
      external_id: input.source,
      expected_account_id: null,
      account_id: input.target,
    });
  } else {
    const rows = await run(
      `SELECT c.*,a.change_id AS current_change FROM telemetry.account_changes c LEFT JOIN telemetry.account_aliases a
 USING(project_id,environment,namespace,external_id) WHERE c.project_id=$1 AND c.environment=$2 AND c.change_id=$3`,
      [input.change_id],
    );
    if (!rows.length) throw new StoreError('not_found');
    if (
      rows.some(
        (row) =>
          row.current_change !== input.change_id ||
          row.project_count !== projectCount ||
          row.link_count !== rows.length,
      )
    )
      conflict();
    links = rows.map((r) => ({
      namespace: r.namespace,
      external_id: r.external_id,
      account_id: r.previous_id,
      expected_account_id: r.account_id,
    }));
  }
  const keys = new Set(links.map((l) => l.namespace + ':' + l.external_id));
  if (keys.size !== links.length) throw new StoreError('invalid_request');
  const data = JSON.stringify(links);
  const updates = `SELECT * FROM jsonb_to_recordset($3::jsonb) AS r(namespace text,external_id text,expected_account_id text,account_id text)`;
  const stale = await run(
    `WITH updates AS (${updates}) SELECT 1 FROM updates u
 LEFT JOIN telemetry.account_aliases a ON a.project_id=$1 AND a.environment=$2 AND a.namespace=u.namespace AND a.external_id=u.external_id
 WHERE a.account_id IS DISTINCT FROM u.expected_account_id LIMIT 1`,
    [data],
  );
  if (stale.length) conflict();
  await run(
    `WITH updates AS (${updates}), saved AS (
 INSERT INTO telemetry.account_aliases(project_id,environment,namespace,external_id,account_id,change_id)
 SELECT $1,$2,namespace,external_id,account_id,$4 FROM updates
 ON CONFLICT(project_id,environment,namespace,external_id) DO UPDATE SET account_id=excluded.account_id,change_id=excluded.change_id
 )
 INSERT INTO telemetry.account_changes(project_id,environment,namespace,external_id,previous_id,account_id,change_id,actor,project_count,link_count)
 SELECT $1,$2,namespace,external_id,expected_account_id,account_id,$4,$5,$6,$7 FROM updates`,
    [data, changeId, actor, projectCount, links.length],
  );
  const chain = await run(
    `SELECT 1 FROM telemetry.account_aliases a JOIN telemetry.account_aliases b ON b.project_id=a.project_id AND b.environment=a.environment AND b.namespace='user' AND b.external_id=a.account_id
 WHERE a.project_id=$1 AND a.environment=$2 AND b.account_id IS NOT NULL AND (a.change_id=$3 OR b.change_id=$3) LIMIT 1`,
    [changeId],
  );
  if (chain.length) conflict();
  return { updated: links.length };
}
export function createAccountStore(runtime: ProductStoreRuntime): AccountStore {
  return {
    async manage(scopes, actor, input, op) {
      if (runtime.role !== 'query' || !scopes.length) throw new StoreError('forbidden');
      return runtime.transaction(op, null, async (conn, budget) => {
        const changeId = randomUUID();
        const items = [];
        for (const { projectId, environment } of scopes) {
          const run: Execute = async (sql, values = []) =>
            (await runtime.query(conn, sql, [projectId, environment, ...values], budget)).rows;
          await run(
            `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),pg_advisory_xact_lock(hashtextextended('account:'||$1||':'||$2,0))`,
          );
          if (
            (
              await run(
                `SELECT 1 FROM telemetry.account_erasure WHERE project_id=$1 AND environment=$2 AND status='queued' LIMIT 1`,
              )
            ).length
          )
            conflict();
          let result: Record<string, unknown>;
          if (input.action === 'organization') {
            const values = [
              input.organization_id,
              JSON.stringify(input.properties),
              [...new Set(input.members)],
              actor,
            ];
            const rows =
              input.expected_version === 0
                ? await run(
                    `INSERT INTO telemetry.organizations(project_id,environment,organization_id,properties,members,version,actor) VALUES ($1,$2,$3,$4,$5,1,$6) ON CONFLICT DO NOTHING RETURNING version`,
                    values,
                  )
                : await run(
                    `UPDATE telemetry.organizations SET properties=$4,members=$5,version=version+1,actor=$6,updated_at=clock_timestamp() WHERE project_id=$1 AND environment=$2 AND organization_id=$3 AND version=$7 RETURNING version`,
                    [...values, input.expected_version],
                  );
            result = rows[0] ?? conflict();
          } else if (input.action === 'forget') {
            if (
              (
                await run(
                  `SELECT 1 FROM telemetry.account_aliases WHERE project_id=$1 AND environment=$2 AND namespace='user' AND external_id=$3 AND account_id IS NOT NULL`,
                  [input.account_id],
                )
              ).length
            )
              conflict();
            const members = await run(
              `SELECT external_id FROM telemetry.account_aliases WHERE project_id=$1 AND environment=$2 AND namespace='user' AND account_id=$3 LIMIT 201`,
              [input.account_id],
            );
            if (members.length > 200) throw new StoreError('payload_too_large');
            await run(
              `INSERT INTO telemetry.account_erasure(project_id,environment,id,users,actor,status) VALUES($1,$2,$3,$4,$5,'queued')`,
              [changeId, [input.account_id, ...members.map((m) => m.external_id)], actor],
            );
            result = { job_id: changeId, status: 'queued' };
          } else
            result = await changeBindings(run, input, changeId, actor, projectId, scopes.length);
          items.push({ project_id: projectId, environment, ...result });
        }
        return { verified: false, result: { change_id: changeId, items } };
      });
    },
    async read(access, input, op) {
      if (
        runtime.role !== 'query' ||
        !access.allowWildcardService ||
        !access.allowedKinds?.includes('event')
      )
        throw new StoreError('forbidden');
      return runtime.transaction(op, 'telemetry_events', async (conn, budget) => {
        const run: Execute = async (sql, values = []) =>
          (
            await runtime.query(
              conn,
              sql,
              [access.projectId, access.environment, ...values],
              budget,
            )
          ).rows;
        await run(
          `SELECT set_config('telemetry.project_id',$1,true),set_config('telemetry.environment',$2,true),set_config('telemetry.services',$3::text[]::text,true),set_config('telemetry.kinds','{event}',true)`,
          [access.allowedServices],
        );
        let result: Record<string, unknown> | undefined;
        if (input.action === 'resolve') {
          result = (
            await run(
              `SELECT account_id,change_id,changed_at FROM telemetry.account_changes WHERE project_id=$1 AND environment=$2 AND namespace=$3 AND external_id=$4 AND changed_at<=COALESCE($5::timestamptz,statement_timestamp()) ORDER BY revision DESC LIMIT 1`,
              [input.namespace, input.external_id, input.as_of ?? null],
            )
          )[0];
        } else if (input.action === 'history') {
          result = {
            items: await run(
              `SELECT change_id,namespace,external_id,previous_id,account_id,actor,changed_at,revision FROM telemetry.account_changes WHERE project_id=$1 AND environment=$2 AND (account_id=$3 OR previous_id=$3) ORDER BY revision DESC LIMIT 200`,
              [input.account_id],
            ),
          };
        } else if (input.action === 'organization') {
          result = (
            await run(
              `SELECT organization_id,properties,members,version,updated_at FROM telemetry.organizations WHERE project_id=$1 AND environment=$2 AND organization_id=$3`,
              [input.organization_id],
            )
          )[0];
        } else if (input.action === 'profile') {
          const rows = await run(
            `SELECT version,actor,changed_at,
 telemetry.live_fields(properties,expires,COALESCE($5::timestamptz,changed_at)) AS properties,
 telemetry.live_fields(collections,expires,COALESCE($5::timestamptz,changed_at)) AS collections
 FROM telemetry.profile_history WHERE project_id=$1 AND environment=$2 AND user_id=$3
 AND ($4::integer IS NULL OR version=$4) AND ($5::timestamptz IS NULL OR changed_at<=$5)
 ORDER BY version DESC LIMIT 100`,
            [input.user_id, input.version ?? null, input.as_of ?? null],
          );
          result = input.version || input.as_of ? rows[0] : { items: rows };
        } else if (input.action === 'erasure') {
          result = (
            await run(
              `SELECT id AS job_id,status,changed,created_at,completed_at FROM telemetry.account_erasure WHERE project_id=$1 AND environment=$2 AND id=$3`,
              [input.job_id],
            )
          )[0];
        } else {
          const params: unknown[] = [
            access.projectId,
            access.environment,
            access.allowedServices,
            input.from,
            input.to,
            input.account_id,
            input.property ?? null,
          ];
          const traffic = businessTraffic(access, params);
          result = (
            await run(
              `WITH activity AS MATERIALIZED (
 SELECT CASE WHEN $7::text IS NULL THEN to_jsonb(e.name) ELSE NULLIF(e.properties->$7::text,'null'::jsonb) END AS choice,e.received_at FROM telemetry.telemetry_events e ${identityJoinSql}
 WHERE e.project_id=$1 AND e.environment=$2 AND e.service=ANY($3::text[]) AND e.kind='event' AND e.source='server'
 AND e.received_at>=$4 AND e.received_at<$5 AND e.retain_until>statement_timestamp() AND ${accountIdSql}=$6 AND ${traffic}
 ), top AS (SELECT choice,count(*)::bigint AS total FROM activity WHERE choice IS NOT NULL GROUP BY choice ORDER BY total DESC,choice LIMIT 10)
 SELECT count(*)::int AS event_count,count(DISTINCT (received_at AT TIME ZONE 'UTC')::date)::int AS active_days,
 min(received_at) AS first_activity_at,max(received_at) AS last_activity_at,
 COALESCE((SELECT jsonb_agg(jsonb_build_object(CASE WHEN $7::text IS NULL THEN 'name' ELSE 'value' END,choice,'total',total) ORDER BY total DESC,choice) FROM top),'[]') AS preferences FROM activity`,
              params.slice(2),
            )
          )[0];
        }
        if (!result) throw new StoreError('not_found');
        return { verified: false, result };
      });
    },
  };
}
