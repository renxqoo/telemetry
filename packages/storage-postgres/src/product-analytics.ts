import { accountJoinSql, accountIdSql } from './accounts-sql.js';
import type { AnalyticsFilter } from '../../protocol/src/types.js';
import { StoreError, type AnalyticsGenericQuery } from '../../storage-contract/src/index.js';
import { sqlRelationCatalog } from '../../protocol/src/sql-schema.js';

export function analyticsActorSql(account: string, device: string, session: string) {
  return `COALESCE('u:' || (${account}), 'd:' || (${device}), 's:' || (${session}))`;
}

export const actorExprSql = analyticsActorSql(
  accountIdSql,
  "NULLIF(e.ctx_device_id,'')",
  "NULLIF(e.ctx_session_id,'')",
);
export const identityBindingsSql = `(
 SELECT project_id, environment, device_id, identity_epoch, user_id FROM telemetry.identity_links WHERE user_id IS NOT NULL
 UNION ALL
 SELECT project_id, environment, device_id, identity_epoch, user_id FROM telemetry.identity_history
)`;
export const storedIdentityEpochSql =
  "COALESCE(e.identity_epoch,CASE WHEN e.kind<>'log' THEN 0 END)";
export const identityJoinSql = `LEFT JOIN ${identityBindingsSql} il ON il.project_id=e.project_id AND il.environment=e.environment
 AND NULLIF(e.ctx_user_id,'') IS NULL AND e.ctx_device_id IS NOT NULL
 AND il.device_id=NULLIF(e.ctx_device_id,'') AND il.identity_epoch=${storedIdentityEpochSql}
${accountJoinSql}`;

const keyPattern = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const allowedContextKeys = new Set([
  'request_id',
  'trace_id',
  'span_id',
  'user_id',
  'session_id',
  'device_id',
  'page_key',
  'page_view_id',
  'content_id',
  'tab_id',
  'tab_seq',
  'route',
  'platform',
  'device_type',
  'os',
  'browser',
  'referrer_host',
  'locale',
  'viewport',
  'browser_version',
  'os_version',
  'screen',
  'pixel_ratio',
  'browser_language',
  'time_zone',
  'network_type',
  'effective_connection',
  'cpu_cores',
  'device_memory_gb',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'country',
  'region',
  'city',
  'geo_resolution',
]);

const promotedContextColumns = new Set([
  'request_id',
  'trace_id',
  'user_id',
  'device_id',
  'session_id',
  'country',
]);

const safeNumericRegex = '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]{1,2})?$';

export function safeNumericSqlExpr(expr: string, jsonExpr?: string): string {
  const number = jsonExpr
    ? `WHEN jsonb_typeof(${jsonExpr}) = 'number' THEN (${expr})::numeric `
    : '';
  return `CASE ${number}WHEN char_length(${expr}) <= 64 AND ${expr} ~ '${safeNumericRegex}' THEN (${expr})::numeric END`;
}

export interface ResolvedField {
  expr: string;
  jsonExpr?: string;
  needsProfile: boolean;
}

type PageDirectory = AnalyticsGenericQuery['page_directory'];
function pageUrlExpr(directory: NonNullable<PageDirectory>, params: unknown[]) {
  if (!Object.keys(directory.pages).length) return "e.context->>'page_url'";
  const catalog = `$${params.push({ routes: directory.routes, pages: directory.pages, route_property: directory.route_property })}::jsonb`;
  return `(SELECT COALESCE(e.context->>'page_url',page->>'url',page->'contents'->>COALESCE(
    e.context->>'content_id', CASE WHEN jsonb_typeof(content)='string' THEN content #>> '{}' END))
 FROM (SELECT COALESCE(e.context->'route',NULLIF(e.properties->(${catalog}->>'route_property'),'null'::jsonb)) AS route) r
 CROSS JOIN LATERAL (SELECT ${catalog}->'pages'->COALESCE(e.context->>'page_key',${catalog}->'routes'->>(r.route #>> '{}')) AS page) p
 CROSS JOIN LATERAL (SELECT e.properties->(page->>'content_property') AS content) c
 WHERE page IS NULL OR r.route IS NULL OR page->'route'=r.route)`;
}
export function resolveFieldExpr(
  field: string,
  params: unknown[],
  directory?: PageDirectory,
): ResolvedField {
  if (field === 'page_url' && directory)
    return { expr: pageUrlExpr(directory, params), needsProfile: false };
  if (field === 'account_id') return { expr: accountIdSql, needsProfile: false };
  if (field === 'service') return { expr: 'e.service', needsProfile: false };
  if (field === 'source') return { expr: 'e.source', needsProfile: false };
  if (field === 'release') return { expr: 'e.release', needsProfile: false };
  if (field === 'kind') return { expr: 'e.kind', needsProfile: false };
  if (field === 'name') return { expr: 'e.name', needsProfile: false };
  if (field === 'error_code') return { expr: "e.error->>'code'", needsProfile: false };
  if (field.startsWith('ctx.')) {
    const key = field.slice(4);
    if (!allowedContextKeys.has(key)) throw new StoreError('invalid_request');
    if (promotedContextColumns.has(key)) {
      return { expr: `e.ctx_${key}`, needsProfile: false };
    }
    return { expr: `e.context->>'${key}'`, needsProfile: false };
  }
  if (field.startsWith('prop.')) {
    const key = field.slice(5);
    if (!keyPattern.test(key)) throw new StoreError('invalid_request');
    params.push(key);
    return {
      expr: `e.properties->>$${params.length}`,
      jsonExpr: `e.properties->$${params.length}`,
      needsProfile: false,
    };
  }
  if (field.startsWith('user.')) {
    const key = field.slice(5);
    if (!keyPattern.test(key)) throw new StoreError('invalid_request');
    params.push(key);
    return {
      expr: `up.properties->>$${params.length}`,
      jsonExpr: `up.properties->$${params.length}`,
      needsProfile: true,
    };
  }
  throw new StoreError('invalid_request');
}

export function buildFilterClauses(
  filters: AnalyticsFilter[] | undefined,
  params: unknown[],
  directory?: PageDirectory,
): { clauses: string[]; needsProfile: boolean } {
  if (!filters || filters.length === 0) return { clauses: [], needsProfile: false };
  if (filters.length > 16) throw new StoreError('invalid_request');
  const clauses: string[] = [];
  let needsProfile = false;
  for (const filter of filters) {
    const resolved = resolveFieldExpr(filter.field, params, directory);
    needsProfile ||= resolved.needsProfile;
    const { expr, jsonExpr } = resolved;
    const jsonNumber = jsonExpr
      ? `(CASE WHEN jsonb_typeof(${jsonExpr}) = 'number' THEN (${expr})::numeric END)`
      : undefined;
    if (filter.op === 'exists') {
      clauses.push(`(${expr} IS NOT NULL AND ${expr} <> '')`);
    } else if (filter.op === 'eq' || filter.op === 'neq') {
      if (filter.value === null) {
        clauses.push(`(${expr} IS ${filter.op === 'neq' ? 'NOT ' : ''}NULL)`);
      } else if (Array.isArray(filter.value) || filter.value === undefined) {
        throw new StoreError('invalid_request');
      } else {
        params.push(String(filter.value));
        const param = `$${params.length}::text`;
        const matches =
          typeof filter.value === 'number' && jsonNumber
            ? `(${expr} = ${param} OR ${jsonNumber} = (${param})::numeric)`
            : `(${expr} = ${param})`;
        clauses.push(filter.op === 'neq' ? `(${matches} IS NOT TRUE)` : matches);
      }
    } else if (filter.op === 'in') {
      if (!Array.isArray(filter.value) || filter.value.length === 0 || filter.value.length > 64)
        throw new StoreError('invalid_request');
      const nonNull: string[] = [];
      const numbers: number[] = [];
      let hasNull = false;
      for (const item of filter.value) {
        if (item === null) {
          hasNull = true;
        } else if (
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'boolean'
        ) {
          nonNull.push(String(item));
          if (typeof item === 'number') numbers.push(item);
        } else {
          throw new StoreError('invalid_request');
        }
      }
      const matches: string[] = [];
      if (hasNull) matches.push(`${expr} IS NULL`);
      if (nonNull.length > 0) {
        params.push(nonNull);
        matches.push(`${expr} = ANY($${params.length}::text[])`);
      }
      if (jsonNumber && numbers.length) {
        params.push(numbers);
        matches.push(`${jsonNumber} = ANY($${params.length}::numeric[])`);
      }
      clauses.push(`(${matches.join(' OR ')})`);
    } else if (filter.op === 'contains') {
      if (typeof filter.value !== 'string' || !filter.value)
        throw new StoreError('invalid_request');
      params.push(filter.value);
      clauses.push(`(${expr} IS NOT NULL AND strpos(${expr}, $${params.length}) > 0)`);
    } else if (
      filter.op === 'gt' ||
      filter.op === 'gte' ||
      filter.op === 'lt' ||
      filter.op === 'lte'
    ) {
      if (typeof filter.value !== 'number' || !Number.isFinite(filter.value))
        throw new StoreError('invalid_request');
      const opSql =
        filter.op === 'gt' ? '>' : filter.op === 'gte' ? '>=' : filter.op === 'lt' ? '<' : '<=';
      params.push(filter.value);
      clauses.push(`(${safeNumericSqlExpr(expr, jsonExpr)} ${opSql} $${params.length}::numeric)`);
    } else {
      throw new StoreError('invalid_request');
    }
  }
  return { clauses, needsProfile };
}

type SqlTokenKind = 'word' | 'string' | 'number' | 'punct';
interface SqlToken {
  kind: SqlTokenKind;
  value: string;
}

const forbiddenSqlKeywords = new Set([
  'insert',
  'update',
  'delete',
  'drop',
  'alter',
  'truncate',
  'create',
  'grant',
  'revoke',
  'copy',
  'execute',
  'call',
  'do',
  'set',
  'reset',
  'show',
  'vacuum',
  'analyze',
  'cluster',
  'reindex',
  'discard',
  'explain',
  'lock',
  'listen',
  'notify',
  'prepare',
  'deallocate',
  'into',
  'table',
  'fetch',
  'move',
  'declare',
  'cursor',
  'xmltable',
  'pg_catalog',
  'information_schema',
]);

const baseAllowedSqlRelations = new Set(
  sqlRelationCatalog.filter((r) => r.scope === 'base').map((r) => r.table),
);

const errorSqlRelations = new Set(
  sqlRelationCatalog.filter((r) => r.scope === 'error').map((r) => r.table),
);
const traceSqlRelations = new Set(
  sqlRelationCatalog.filter((r) => r.scope === 'trace').map((r) => r.table),
);

const sqlNonFunctionKeywords = new Set([
  'select',
  'from',
  'where',
  'join',
  'inner',
  'left',
  'right',
  'full',
  'cross',
  'natural',
  'on',
  'using',
  'group',
  'order',
  'by',
  'having',
  'limit',
  'offset',
  'union',
  'intersect',
  'except',
  'all',
  'distinct',
  'as',
  'and',
  'or',
  'not',
  'in',
  'is',
  'null',
  'true',
  'false',
  'case',
  'when',
  'then',
  'else',
  'end',
  'exists',
  'any',
  'some',
  'over',
  'partition',
  'filter',
  'within',
  'values',
  'lateral',
  'with',
  'recursive',
  'materialized',
  'cast',
  'extract',
  'substring',
  'trim',
  'position',
  'overlay',
  'array',
  'row',
  'interval',
  'between',
  'like',
  'ilike',
  'similar',
  'to',
  'preceding',
  'following',
  'unbounded',
  'current',
  'rows',
  'range',
  'groups',
  'first',
  'last',
  'nulls',
  'asc',
  'desc',
  'time',
  'timestamp',
  'timestamptz',
  'numeric',
  'decimal',
  'varchar',
  'char',
  'character',
  'varying',
  'bit',
  'double',
  'precision',
  'integer',
  'bigint',
  'smallint',
  'text',
  'boolean',
  'json',
  'jsonb',
  'date',
  'uuid',
]);

const allowedSqlFunctions = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'percentile_cont',
  'percentile_disc',
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'variance',
  'var_pop',
  'var_samp',
  'bool_and',
  'bool_or',
  'string_agg',
  'array_agg',
  'json_agg',
  'jsonb_agg',
  'round',
  'floor',
  'ceil',
  'ceiling',
  'abs',
  'sqrt',
  'power',
  'ln',
  'log',
  'exp',
  'mod',
  'trunc',
  'sign',
  'width_bucket',
  'date_trunc',
  'date_part',
  'extract',
  'to_char',
  'age',
  'now',
  'lower',
  'upper',
  'trim',
  'btrim',
  'ltrim',
  'rtrim',
  'left',
  'right',
  'length',
  'char_length',
  'character_length',
  'octet_length',
  'substring',
  'substr',
  'strpos',
  'split_part',
  'replace',
  'concat',
  'concat_ws',
  'regexp_match',
  'regexp_replace',
  'coalesce',
  'nullif',
  'greatest',
  'least',
  'jsonb_typeof',
  'jsonb_array_length',
  'jsonb_each',
  'jsonb_each_text',
  'jsonb_object_keys',
  'jsonb_array_elements',
  'jsonb_array_elements_text',
  'jsonb_extract_path',
  'jsonb_extract_path_text',
  'json_typeof',
  'json_array_length',
  'row_number',
  'rank',
  'dense_rank',
  'lag',
  'lead',
  'first_value',
  'last_value',
  'nth_value',
  'ntile',
  'percent_rank',
  'cume_dist',
  'generate_series',
  'unnest',
  'cardinality',
  'array_length',
  'array_position',
  'to_timestamp',
  'make_interval',
]);

function tokenizeReadOnlySql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') throw new StoreError('invalid_request');
    if (ch === '/' && sql[i + 1] === '*') throw new StoreError('invalid_request');
    if (ch === '*' && sql[i + 1] === '/') throw new StoreError('invalid_request');
    if (ch === ';' || ch === '$' || ch === '\\') throw new StoreError('invalid_request');
    if (
      (ch === 'e' || ch === 'E' || ch === 'b' || ch === 'B' || ch === 'x' || ch === 'X') &&
      sql[i + 1] === "'"
    ) {
      throw new StoreError('invalid_request');
    }
    if ((ch === 'u' || ch === 'U') && sql[i + 1] === '&') {
      throw new StoreError('invalid_request');
    }
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new StoreError('invalid_request');
      tokens.push({ kind: 'string', value: '' });
      continue;
    }
    if (ch === '"') {
      i += 1;
      let ident = '';
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\') throw new StoreError('invalid_request');
        if (sql[i] === '"' && sql[i + 1] === '"') throw new StoreError('invalid_request');
        if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i]!;
        i += 1;
      }
      if (!closed || !ident || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident))
        throw new StoreError('invalid_request');
      tokens.push({ kind: 'word', value: ident.toLowerCase() });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end += 1;
      if (sql[end] === '$') throw new StoreError('invalid_request');
      tokens.push({ kind: 'word', value: sql.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[0-9._eE+-]/.test(sql[end]!)) {
        if ((sql[end] === '+' || sql[end] === '-') && sql[end - 1] !== 'e' && sql[end - 1] !== 'E')
          break;
        end += 1;
      }
      tokens.push({ kind: 'number', value: sql.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === ':' && sql[i + 1] === ':') {
      tokens.push({ kind: 'punct', value: '::' });
      i += 2;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '>' && sql[i + 2] === '>') {
      tokens.push({ kind: 'punct', value: '->>' });
      i += 3;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '>') {
      tokens.push({ kind: 'punct', value: '->' });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

function collectCteNames(tokens: readonly SqlToken[]): Set<string> {
  const ctes = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'word' && tok.value === 'with') {
      let j = i + 1;
      if (tokens[j]?.kind === 'word' && tokens[j]!.value === 'recursive') j += 1;
      while (j < tokens.length) {
        const nameTok = tokens[j];
        if (!nameTok || nameTok.kind !== 'word') break;
        ctes.add(nameTok.value);
        j += 1;
        if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '(') {
          let colDepth = 1;
          j += 1;
          while (j < tokens.length && colDepth > 0) {
            if (tokens[j]!.kind === 'punct' && tokens[j]!.value === '(') colDepth += 1;
            else if (tokens[j]!.kind === 'punct' && tokens[j]!.value === ')') colDepth -= 1;
            j += 1;
          }
        }
        if (tokens[j]?.kind !== 'word' || tokens[j]!.value !== 'as') break;
        j += 1;
        if (tokens[j]?.kind === 'word' && tokens[j]!.value === 'not') j += 1;
        if (tokens[j]?.kind === 'word' && tokens[j]!.value === 'materialized') j += 1;
        if (tokens[j]?.kind !== 'punct' || tokens[j]!.value !== '(') break;
        let bodyDepth = 1;
        j += 1;
        while (j < tokens.length && bodyDepth > 0) {
          if (tokens[j]!.kind === 'punct' && tokens[j]!.value === '(') bodyDepth += 1;
          else if (tokens[j]!.kind === 'punct' && tokens[j]!.value === ')') bodyDepth -= 1;
          j += 1;
        }
        if (tokens[j]?.kind === 'punct' && tokens[j]!.value === ',') {
          j += 1;
          continue;
        }
        break;
      }
    }
  }
  return ctes;
}

export function validateReadOnlySelectSql(
  rawSql: string,
  allowTraces: boolean,
  allowErrors = true,
  allowEvents = true,
): string {
  if (typeof rawSql !== 'string' || rawSql.includes('\0') || rawSql.length > 8192)
    throw new StoreError('invalid_request');
  const trimmed = rawSql.trim().replace(/;\s*$/, '').trim();
  if (!trimmed) throw new StoreError('invalid_request');
  const tokens = tokenizeReadOnlySql(trimmed);
  if (
    !tokens.length ||
    tokens[0]!.kind !== 'word' ||
    (tokens[0]!.value !== 'select' && tokens[0]!.value !== 'with')
  ) {
    throw new StoreError('invalid_request');
  }
  let parenDepth = 0;
  for (const tok of tokens) {
    if (tok.kind === 'punct' && tok.value === '(') parenDepth += 1;
    else if (tok.kind === 'punct' && tok.value === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) throw new StoreError('invalid_request');
    }
  }
  if (parenDepth !== 0) throw new StoreError('invalid_request');

  const cteNames = collectCteNames(tokens);

  function checkRelationAllowed(schema: string | undefined, name: string): void {
    if (schema !== undefined && schema !== 'telemetry') throw new StoreError('invalid_request');
    if (schema === undefined && cteNames.has(name)) return;
    if (traceSqlRelations.has(name)) {
      if (!allowTraces) throw new StoreError('forbidden');
      return;
    }
    if (errorSqlRelations.has(name)) {
      if (!allowErrors) throw new StoreError('forbidden');
      return;
    }
    if (baseAllowedSqlRelations.has(name)) {
      if (!allowEvents && name !== 'telemetry_events' && name !== 'event_rollups_hourly') {
        throw new StoreError('forbidden');
      }
      return;
    }
    throw new StoreError('invalid_request');
  }

  const clauseStopKeywords = new Set([
    'where',
    'group',
    'order',
    'having',
    'limit',
    'offset',
    'union',
    'intersect',
    'except',
    'window',
    'fetch',
    'for',
    'on',
    'using',
    'inner',
    'left',
    'right',
    'full',
    'cross',
    'natural',
    'join',
  ]);
  const exprFromFunctions = new Set(['extract', 'trim', 'substring', 'overlay']);
  const parenContextStack: string[] = [];

  function validateFromItem(startIndex: number): number {
    let idx = startIndex;
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.value === 'lateral') idx += 1;
    if (tokens[idx]?.kind === 'word' && tokens[idx]!.value === 'only') idx += 1;
    const item = tokens[idx];
    if (!item) throw new StoreError('invalid_request');
    if (item.kind === 'punct' && item.value === '(') {
      let depth = 1;
      idx += 1;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx]!.kind === 'punct' && tokens[idx]!.value === '(') depth += 1;
        else if (tokens[idx]!.kind === 'punct' && tokens[idx]!.value === ')') depth -= 1;
        idx += 1;
      }
      return idx;
    }
    if (item.kind !== 'word') throw new StoreError('invalid_request');
    const afterItem = tokens[idx + 1];
    if (afterItem?.kind === 'punct' && afterItem.value === '(') {
      let depth = 1;
      idx += 2;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx]!.kind === 'punct' && tokens[idx]!.value === '(') depth += 1;
        else if (tokens[idx]!.kind === 'punct' && tokens[idx]!.value === ')') depth -= 1;
        idx += 1;
      }
      return idx;
    }
    if (afterItem?.kind === 'punct' && afterItem.value === '.') {
      const tableTok = tokens[idx + 2];
      if (!tableTok || tableTok.kind !== 'word') throw new StoreError('invalid_request');
      if (tokens[idx + 3]?.kind === 'punct' && tokens[idx + 3]!.value === '(') {
        throw new StoreError('invalid_request');
      }
      checkRelationAllowed(item.value, tableTok.value);
      return idx + 3;
    }
    checkRelationAllowed(undefined, item.value);
    return idx + 1;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'punct' && tok.value === '(') {
      const prevTok = i > 0 ? tokens[i - 1] : undefined;
      parenContextStack.push(prevTok?.kind === 'word' ? prevTok.value : '');
      continue;
    }
    if (tok.kind === 'punct' && tok.value === ')') {
      parenContextStack.pop();
      continue;
    }
    if (tok.kind !== 'word') continue;
    const val = tok.value;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    if (val.startsWith('pg_') || forbiddenSqlKeywords.has(val)) {
      throw new StoreError('invalid_request');
    }
    if (
      val === 'for' &&
      next?.kind === 'word' &&
      (next.value === 'update' ||
        next.value === 'share' ||
        next.value === 'no' ||
        next.value === 'key')
    ) {
      throw new StoreError('invalid_request');
    }

    if (next?.kind === 'punct' && next.value === '(') {
      const isCastType = prev?.kind === 'punct' && prev.value === '::';
      const isCteDecl =
        cteNames.has(val) &&
        ((prev?.kind === 'word' && (prev.value === 'with' || prev.value === 'recursive')) ||
          (prev?.kind === 'punct' && prev.value === ','));
      const isQualified = prev?.kind === 'punct' && prev.value === '.';
      if (isQualified) throw new StoreError('invalid_request');
      if (
        !isCastType &&
        !isCteDecl &&
        !sqlNonFunctionKeywords.has(val) &&
        !allowedSqlFunctions.has(val)
      ) {
        throw new StoreError('invalid_request');
      }
    }

    if (val === 'from') {
      const enclosingFn = parenContextStack[parenContextStack.length - 1];
      if (enclosingFn && exprFromFunctions.has(enclosingFn)) continue;
      let cursor = validateFromItem(i + 1);
      while (cursor < tokens.length) {
        const t = tokens[cursor]!;
        if (t.kind === 'punct' && t.value === ')') break;
        if (t.kind === 'word' && clauseStopKeywords.has(t.value)) break;
        if (t.kind === 'punct' && t.value === ',') {
          cursor = validateFromItem(cursor + 1);
          continue;
        }
        if (t.kind === 'punct' && t.value === '(') {
          let depth = 1;
          cursor += 1;
          while (cursor < tokens.length && depth > 0) {
            if (tokens[cursor]!.kind === 'punct' && tokens[cursor]!.value === '(') depth += 1;
            else if (tokens[cursor]!.kind === 'punct' && tokens[cursor]!.value === ')') depth -= 1;
            cursor += 1;
          }
          continue;
        }
        cursor += 1;
      }
    } else if (val === 'join') {
      validateFromItem(i + 1);
    }
  }

  return trimmed;
}
