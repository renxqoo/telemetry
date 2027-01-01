import {
  StoreError,
  type AnalysisModelQuery,
  type ProductAccess,
} from '../../storage-contract/src/index.js';
import { audienceAccountSql } from './audience.js';
import { analysisPredicate, memberPageSql } from './analysis-scope.js';
import {
  actorExprSql,
  identityJoinSql,
  buildFilterClauses,
  resolveFieldExpr,
  safeNumericSqlExpr,
} from './product-analytics.js';

export function buildModelQuery(
  input: AnalysisModelQuery,
  access: ProductAccess,
  profileJoinSql: string,
  limit: number,
) {
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    input.from,
    input.to,
  ];
  const bind = (value: unknown) => '$' + params.push(value);
  const time = input.time_field === 'occurred_at' ? 'e.occurred_at' : 'e.received_at';
  const conditions = [
    'e.project_id=$1',
    'e.environment=$2',
    'e.service=ANY($3::text[])',
    "e.kind='event'",
    'e.retain_until>statement_timestamp()',
    `${time} < $5::timestamptz`,
  ];
  const fields = [`${actorExprSql} AS actor`, `${time} AS stamp`];
  const filtered = buildFilterClauses(input.filters, params);
  conditions.push(...filtered.clauses);
  let needsProfile = filtered.needsProfile;
  if (input.service) conditions.push('e.service=' + bind(input.service));
  const field = (value: string) => {
    const resolved = resolveFieldExpr(value.includes('.') ? value : 'prop.' + value, params);
    needsProfile ||= resolved.needsProfile;
    return resolved;
  };
  const numberField = (value: string) => {
    const resolved = field(value);
    return safeNumericSqlExpr(resolved.expr, resolved.jsonExpr);
  };
  const audience = analysisPredicate(input, access, params);
  const order = 'occurred_at,received_at,service,source,event_id';
  const from = '$4::timestamptz';
  let extra = '';
  let result: string;
  let members = '';
  let exceeded = '(SELECT exceeded FROM budget)';
  if (input.model === 'lifecycle') {
    conditions.push(`${audienceAccountSql} IS NOT NULL`);
    if (input.event_name) conditions.push('e.name=' + bind(input.event_name));
    fields.push(`${audienceAccountSql} AS user_id`);
    extra = `, states AS MATERIALIZED (
    SELECT user_id,CASE
     WHEN min(stamp)>=${from} THEN 'new'
     WHEN max(stamp)>=${from} THEN CASE WHEN max(stamp) FILTER(WHERE stamp<${from})>=${from}-($5::timestamptz-${from}) THEN 'active' ELSE 'returning' END
     WHEN max(stamp)>=${from}-($5::timestamptz-${from}) THEN 'dormant' ELSE 'churned' END AS state
    FROM activity GROUP BY user_id
   )`;
    const counts = ['new', 'active', 'returning', 'dormant', 'churned']
      .map((state) => `'${state}',count(*) FILTER(WHERE state='${state}')`)
      .join(',');
    result = `(SELECT jsonb_build_object('counts',jsonb_build_object(${counts})) FROM states)`;
    if (input.drilldown)
      members = memberPageSql(
        input.drilldown,
        params,
        `SELECT user_id FROM states WHERE state=${bind(input.drilldown.state)}`,
      );
  } else if (input.model === 'sequence') {
    fields.push('e.name,e.occurred_at,e.received_at,e.service,e.source,e.event_id');
    conditions.push(`${time}>=${from}`, `${actorExprSql} IS NOT NULL`);
    const steps = input.steps.map(bind);
    const window = bind(input.window_seconds);
    if (input.mode === 'strict') {
      const match = steps.map((step, index) => `lead(name,${index}) OVER w=${step}`);
      extra = `, sequences AS (
    SELECT actor, (${match.join(' AND ')} AND lead(occurred_at,${steps.length - 1}) OVER w-occurred_at<=${window}::int*interval '1 second') AS matched
    FROM activity WINDOW w AS(PARTITION BY actor ORDER BY ${order})
   ), hits AS MATERIALIZED (SELECT DISTINCT actor FROM sequences WHERE matched)`;
    } else {
      conditions.push(`e.name IN (${steps.join(',')})`);
      const mask = steps
        .map((step, index) => `CASE WHEN name=${step} THEN ${1 << index} ELSE 0 END`)
        .join(' | ');
      extra = `, streams AS (
    SELECT actor,array_agg((${mask}) ORDER BY ${order}) AS masks,
     array_agg((EXTRACT(EPOCH FROM occurred_at)*1000)::double precision ORDER BY ${order}) AS stamps
    FROM activity GROUP BY actor
   ), hits AS MATERIALIZED (
    SELECT actor FROM streams CROSS JOIN LATERAL telemetry.eval_funnel_stream(${steps.length},${window}::double precision*1000,masks,stamps,NULL::text[]) f WHERE max_step=${steps.length - 1}
   )`;
    }
    result = `(SELECT jsonb_build_object('users',count(*)) FROM hits)`;
    if (input.drilldown)
      members = memberPageSql(
        input.drilldown,
        params,
        "SELECT substr(actor,3) AS user_id FROM hits WHERE actor LIKE 'u:%'",
      );
  } else if (input.model === 'metric') {
    conditions.push(
      `${time}>=${from}`,
      `e.name=ANY(${bind(input.terms.flatMap((t) => t.events))}::text[])`,
    );
    const aggregates = input.terms.map((term, index) => {
      const filters = buildFilterClauses(term.filters, params);
      needsProfile ||= filters.needsProfile;
      const where = [`e.name=ANY(${bind(term.events)}::text[])`, ...filters.clauses].join(' AND ');
      const metric = term.metric;
      if (metric === 'count' || metric === 'identified_count' || metric === 'unique_users') {
        fields.push(`(${where}) AS hit_${index}`);
        return `count(${metric === 'count' ? '*' : metric === 'identified_count' ? 'actor' : 'DISTINCT actor'}) FILTER(WHERE hit_${index})::numeric AS t_${index}`;
      }
      if (!term.property || !['sum', 'avg', 'min', 'max'].includes(metric))
        throw new StoreError('invalid_request');
      fields.push(`CASE WHEN ${where} THEN ${numberField(term.property)} END AS value_${index}`);
      const agg = `${metric}(value_${index})`;
      return (metric === 'sum' ? `COALESCE(${agg},0)` : agg) + ` AS t_${index}`;
    });
    const terms = input.terms.map((_, i) => 't_' + i);
    if (!['add', 'subtract', 'multiply', 'divide'].includes(input.operation) || !terms.length)
      throw new StoreError('invalid_request');
    const operator = { add: '+', subtract: '-', multiply: '*', divide: '/' }[input.operation];
    const expression = terms.reduce(
      (a, b) => `(${a} ${operator} ${operator === '/' ? 'NULLIF(' + b + ',0)' : b})`,
    );
    extra = `, metrics AS (SELECT ${aggregates.join(',')} FROM activity)`;
    result = `(SELECT jsonb_build_object('terms',jsonb_build_array(${terms.join(',')}),'value',${expression}) FROM metrics)`;
  } else {
    const touch = bind(input.touch_event);
    const conversion = bind(input.conversion_event);
    const lookback = bind(input.lookback_seconds) + `::int*interval '1 second'`;
    conditions.push(
      `${actorExprSql} IS NOT NULL`,
      `((e.name=${conversion} AND ${time}>=${from}) OR (e.name=${touch} ${input.time_field === 'occurred_at' ? ` AND e.occurred_at>=${from}-${lookback}` : ''}))`,
    );
    fields.push(
      'e.name,e.occurred_at,e.received_at,e.service,e.source,e.event_id',
      `COALESCE(NULLIF(${field(input.channel).expr},''),'unknown') AS channel`,
      `${input.value_property ? numberField(input.value_property) : '0::numeric'} AS amount`,
    );
    const linear = input.method === 'linear';
    const direction = input.method === 'first' ? 'ASC' : 'DESC';
    extra = `, ranked AS MATERIALIZED (
    SELECT *,row_number() OVER(PARTITION BY actor ORDER BY ${order}) AS pos FROM activity
   ), pairs AS MATERIALIZED (
    SELECT c.actor,c.pos,c.amount,t.channel,t.pos AS touch_pos
    FROM ranked c LEFT JOIN ranked t ON c.actor=t.actor AND t.name=${touch} AND t.pos<c.pos AND t.occurred_at>=c.occurred_at-${lookback}
    WHERE c.name=${conversion} AND c.stamp>=${from} LIMIT ${limit + 1}
   ), weights AS (
    SELECT *,${linear ? '1::numeric/count(*) OVER(PARTITION BY actor,pos)' : `CASE WHEN row_number() OVER(PARTITION BY actor,pos ORDER BY touch_pos ${direction})=1 THEN 1 ELSE 0 END`} AS credit FROM pairs
   ), channels AS (
    SELECT COALESCE(channel,'unknown') AS channel,round(sum(credit),8) AS conversions,round(sum(COALESCE(amount,0)*credit),8) AS value
    FROM weights WHERE credit>0 GROUP BY 1
   )`;
    result = `(SELECT jsonb_build_object('channels',COALESCE(jsonb_agg(channels ORDER BY conversions DESC,channel),'[]'::jsonb)) FROM channels)`;
    exceeded += ` OR (SELECT count(*) FROM pairs)>${limit} OR (SELECT count(*) FROM channels)>200`;
  }
  const sql = `WITH candidates AS MATERIALIZED (
 SELECT ${fields.join(',')} FROM telemetry.telemetry_events e ${identityJoinSql}
 ${needsProfile ? profileJoinSql : ''} WHERE ${conditions.join(' AND ')} ${audience} LIMIT ${limit + 1}
 ), budget AS (SELECT count(*)>${limit} AS exceeded FROM candidates),
 activity AS (SELECT * FROM candidates WHERE NOT (SELECT exceeded FROM budget))
 ${extra}
 SELECT ${exceeded} AS exceeded, ${result} AS data ${members ? ', ' + members + ' AS members' : ''}`;
  return { sql, params };
}
