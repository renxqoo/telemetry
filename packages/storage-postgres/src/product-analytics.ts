import type { AnalyticsFilter } from '../../protocol/src/types.js';
import { StoreError } from '../../storage-contract/src/index.js';

const keyPattern = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const allowedContextKeys = new Set([
  'request_id',
  'trace_id',
  'span_id',
  'user_id',
  'session_id',
  'device_id',
  'route',
  'platform',
  'device_type',
  'os',
  'browser',
  'referrer_host',
  'locale',
  'viewport',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'country',
  'region',
  'city',
]);

const promotedContextColumns = new Set([
  'request_id',
  'trace_id',
  'user_id',
  'device_id',
  'session_id',
  'country',
]);

export interface ResolvedField {
  expr: string;
  needsProfile: boolean;
}

export function resolveFieldExpr(field: string, params: unknown[]): ResolvedField {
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
    return { expr: `e.properties->>$${params.length}`, needsProfile: false };
  }
  if (field.startsWith('user.')) {
    const key = field.slice(5);
    if (!keyPattern.test(key)) throw new StoreError('invalid_request');
    params.push(key);
    return { expr: `up.properties->>$${params.length}`, needsProfile: true };
  }
  throw new StoreError('invalid_request');
}

export function buildFilterClauses(
  filters: AnalyticsFilter[] | undefined,
  params: unknown[],
): { clauses: string[]; needsProfile: boolean } {
  if (!filters || filters.length === 0) return { clauses: [], needsProfile: false };
  if (filters.length > 16) throw new StoreError('invalid_request');
  const clauses: string[] = [];
  let needsProfile = false;
  for (const filter of filters) {
    const resolved = resolveFieldExpr(filter.field, params);
    needsProfile ||= resolved.needsProfile;
    const expr = resolved.expr;
    if (filter.op === 'exists') {
      clauses.push(`(${expr} IS NOT NULL AND ${expr} <> '')`);
    } else if (filter.op === 'eq') {
      if (filter.value === null) {
        clauses.push(`(${expr} IS NULL)`);
      } else if (Array.isArray(filter.value) || filter.value === undefined) {
        throw new StoreError('invalid_request');
      } else {
        params.push(String(filter.value));
        clauses.push(`(${expr} = $${params.length})`);
      }
    } else if (filter.op === 'neq') {
      if (filter.value === null) {
        clauses.push(`(${expr} IS NOT NULL)`);
      } else if (Array.isArray(filter.value) || filter.value === undefined) {
        throw new StoreError('invalid_request');
      } else {
        params.push(String(filter.value));
        clauses.push(`(${expr} IS DISTINCT FROM $${params.length})`);
      }
    } else if (filter.op === 'in') {
      if (!Array.isArray(filter.value) || filter.value.length === 0 || filter.value.length > 64)
        throw new StoreError('invalid_request');
      params.push(filter.value.map((v) => String(v)));
      clauses.push(`(${expr} = ANY($${params.length}::text[]))`);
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
      clauses.push(
        `(${expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' AND (${expr})::double precision ${opSql} $${params.length}::double precision)`,
      );
    } else {
      throw new StoreError('invalid_request');
    }
  }
  return { clauses, needsProfile };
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
  'lock',
  'listen',
  'notify',
  'prepare',
  'deallocate',
  'into',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_activity',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_sleep',
  'dblink',
  'lo_import',
  'lo_export',
  'set_config',
  'current_setting',
  'pg_catalog',
  'information_schema',
]);

const forbiddenSqlRelations = new Set([
  'control_settings',
  'control_audit',
  'source_maps',
  'alert_rules',
  'alert_outbox',
  'alert_deliveries',
  'query_audit',
  'trace_query_audit',
  'ingest_receipts',
  'span_receipts',
  'schema_version',
  'issue_shards',
  'issue_affected_users',
]);

function stripSqlStringLiterals(sql: string): string {
  let out = '';
  let inSingle = false;
  let escapeSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (inSingle) {
      if (escapeSingle && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === "'" && sql[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
        escapeSingle = false;
        out += ' ';
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') throw new StoreError('invalid_request');
      if (ch === '"' && sql[i + 1] === '"') throw new StoreError('invalid_request');
      if (ch === '"') {
        inDouble = false;
        out += ' ';
      } else {
        out += ch;
      }
      continue;
    }
    if (
      (ch === 'u' || ch === 'U') &&
      sql[i + 1] === '&' &&
      (sql[i + 2] === '"' || sql[i + 2] === "'")
    ) {
      throw new StoreError('invalid_request');
    }
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : '';
      const beforePrev = i > 1 ? sql[i - 2] : '';
      escapeSingle =
        (prev === 'e' || prev === 'E') && (!beforePrev || !/[A-Za-z0-9_$]/.test(beforePrev));
      inSingle = true;
      out += ' ';
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ' ';
      continue;
    }
    out += ch;
  }
  if (inSingle || inDouble) throw new StoreError('invalid_request');
  return out;
}

export function validateReadOnlySelectSql(
  rawSql: string,
  allowTraces: boolean,
  allowErrors = true,
): string {
  if (typeof rawSql !== 'string' || rawSql.includes('\0') || rawSql.length > 8192)
    throw new StoreError('invalid_request');
  const trimmed = rawSql.trim().replace(/;\s*$/, '').trim();
  if (!trimmed) throw new StoreError('invalid_request');
  const masked = stripSqlStringLiterals(trimmed);
  if (
    masked.includes(';') ||
    masked.includes('--') ||
    masked.includes('/*') ||
    masked.includes('*/')
  )
    throw new StoreError('invalid_request');
  if (masked.includes('$$')) throw new StoreError('invalid_request');
  const tokens = masked.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? [];
  if (!tokens.length || (tokens[0] !== 'select' && tokens[0] !== 'with'))
    throw new StoreError('invalid_request');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.startsWith('pg_') || forbiddenSqlKeywords.has(tok) || forbiddenSqlRelations.has(tok))
      throw new StoreError('invalid_request');
    if (
      tok === 'for' &&
      (tokens[i + 1] === 'update' || tokens[i + 1] === 'share' || tokens[i + 1] === 'no')
    )
      throw new StoreError('invalid_request');
    if (!allowTraces && (tok === 'trace_spans' || tok === 'trace_rollups_hourly'))
      throw new StoreError('forbidden');
    if (!allowErrors && tok === 'error_issues') throw new StoreError('forbidden');
  }
  return trimmed;
}
