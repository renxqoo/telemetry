import type {
  AnalyticsDistributionBucket,
  AnalyticsFilter,
  AnalyticsFunnelGroupResult,
  AnalyticsFunnelStep,
  AnalyticsFunnelStepResult,
  AnalyticsIntervalBucket,
  AnalyticsPathDirection,
  AnalyticsPathEdge,
  AnalyticsPathMode,
  AnalyticsPathSequence,
  Properties,
} from '../../protocol/src/types.js';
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

export interface FunnelRow {
  actor: string;
  name: string;
  service: string;
  source: string;
  release: string;
  kind: string;
  ts: number;
  properties: Properties;
  context: Record<string, unknown> | null;
  userProperties: Properties | null;
  errorCode?: string;
  joinValue?: string;
  groupValue?: string;
}

function readRowField(row: FunnelRow, field: string): string | null {
  if (field === 'service') return row.service;
  if (field === 'source') return row.source;
  if (field === 'release') return row.release;
  if (field === 'kind') return row.kind;
  if (field === 'name') return row.name;
  if (field === 'error_code') return row.errorCode ?? null;
  if (field.startsWith('ctx.')) {
    const val = row.context?.[field.slice(4)];
    return typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
      ? String(val)
      : null;
  }
  if (field.startsWith('prop.')) {
    const val = row.properties[field.slice(5)];
    return val === undefined || val === null ? null : String(val);
  }
  if (field.startsWith('user.')) {
    const val = row.userProperties?.[field.slice(5)];
    return val === undefined || val === null ? null : String(val);
  }
  return null;
}

export function matchesInMemoryFilters(
  row: FunnelRow,
  filters: AnalyticsFilter[] | undefined,
): boolean {
  if (!filters || filters.length === 0) return true;
  for (const filter of filters) {
    const raw = readRowField(row, filter.field);
    if (filter.op === 'exists') {
      if (raw === null || raw === '') return false;
    } else if (filter.op === 'eq') {
      if (filter.value === null) {
        if (raw !== null) return false;
      } else if (raw !== String(filter.value)) {
        return false;
      }
    } else if (filter.op === 'neq') {
      if (filter.value === null) {
        if (raw === null) return false;
      } else if (raw === String(filter.value)) {
        return false;
      }
    } else if (filter.op === 'in') {
      if (!Array.isArray(filter.value) || raw === null) return false;
      if (!filter.value.some((v) => String(v) === raw)) return false;
    } else if (filter.op === 'contains') {
      if (raw === null || typeof filter.value !== 'string' || !raw.includes(filter.value))
        return false;
    } else if (
      filter.op === 'gt' ||
      filter.op === 'gte' ||
      filter.op === 'lt' ||
      filter.op === 'lte'
    ) {
      if (raw === null || typeof filter.value !== 'number') return false;
      const num = Number(raw);
      if (!Number.isFinite(num)) return false;
      if (filter.op === 'gt' && !(num > filter.value)) return false;
      if (filter.op === 'gte' && !(num >= filter.value)) return false;
      if (filter.op === 'lt' && !(num < filter.value)) return false;
      if (filter.op === 'lte' && !(num <= filter.value)) return false;
    }
  }
  return true;
}

function buildStepResults(
  steps: AnalyticsFunnelStep[],
  counts: number[],
): AnalyticsFunnelStepResult[] {
  const startCount = counts[0] ?? 0;
  return steps.map((step, index) => {
    const users = counts[index] ?? 0;
    const prevUsers = index === 0 ? users : (counts[index - 1] ?? 0);
    return {
      step: index + 1,
      name: step.name,
      users,
      conversion_from_previous: prevUsers > 0 ? Math.round((users / prevUsers) * 10000) / 10000 : 0,
      conversion_from_start: startCount > 0 ? Math.round((users / startCount) * 10000) / 10000 : 0,
    };
  });
}

function evaluateActorStream(
  events: FunnelRow[],
  steps: AnalyticsFunnelStep[],
  windowMs: number,
): { maxStep: number; firstGroup?: string } {
  const k = steps.length;
  const bestStart: (number | undefined)[] = Array.from({ length: k }, () => undefined);
  let maxStep = -1;
  let firstGroup: string | undefined;

  for (const ev of events) {
    for (let s = k - 1; s >= 0; s -= 1) {
      const target = steps[s]!;
      if (ev.name !== target.name) continue;
      if (target.service && ev.service !== target.service) continue;
      if (!matchesInMemoryFilters(ev, target.filters)) continue;
      if (s === 0) {
        bestStart[0] = ev.ts;
        if (maxStep < 0) {
          maxStep = 0;
          firstGroup = ev.groupValue ?? 'unknown';
        }
      } else {
        const prevStart = bestStart[s - 1];
        if (prevStart !== undefined && ev.ts >= prevStart && ev.ts - prevStart <= windowMs) {
          bestStart[s] = prevStart;
          if (s > maxStep) maxStep = s;
        }
      }
    }
  }
  return { maxStep, firstGroup };
}

export function computeFunnelResults(
  rows: FunnelRow[],
  steps: AnalyticsFunnelStep[],
  windowSeconds: number,
  useJoinProperty: boolean,
  hasGroupBy: boolean,
): { steps: AnalyticsFunnelStepResult[]; groups?: AnalyticsFunnelGroupResult[] } {
  const windowMs = windowSeconds * 1000;
  const byActor = new Map<string, FunnelRow[]>();
  for (const row of rows) {
    let list = byActor.get(row.actor);
    if (!list) {
      list = [];
      byActor.set(row.actor, list);
    }
    list.push(row);
  }

  const totalCounts = steps.map(() => 0);
  const groupCounts = new Map<string, number[]>();

  for (const actorEvents of byActor.values()) {
    let bestMax = -1;
    let actorGroup: string | undefined;

    if (useJoinProperty) {
      const byJoin = new Map<string, FunnelRow[]>();
      for (const ev of actorEvents) {
        if (!ev.joinValue) continue;
        let sub = byJoin.get(ev.joinValue);
        if (!sub) {
          sub = [];
          byJoin.set(ev.joinValue, sub);
        }
        sub.push(ev);
      }
      for (const stream of byJoin.values()) {
        const res = evaluateActorStream(stream, steps, windowMs);
        if (res.maxStep > bestMax) {
          bestMax = res.maxStep;
          if (actorGroup === undefined) actorGroup = res.firstGroup;
        } else if (res.maxStep >= 0 && actorGroup === undefined) {
          actorGroup = res.firstGroup;
        }
      }
    } else {
      const res = evaluateActorStream(actorEvents, steps, windowMs);
      bestMax = res.maxStep;
      actorGroup = res.firstGroup;
    }

    if (bestMax < 0) continue;
    for (let s = 0; s <= bestMax; s += 1) totalCounts[s]! += 1;
    if (hasGroupBy) {
      const gKey = actorGroup ?? 'unknown';
      let arr = groupCounts.get(gKey);
      if (!arr) {
        arr = steps.map(() => 0);
        groupCounts.set(gKey, arr);
      }
      for (let s = 0; s <= bestMax; s += 1) arr[s]! += 1;
    }
  }

  const overall = buildStepResults(steps, totalCounts);
  if (!hasGroupBy) return { steps: overall };
  const groups: AnalyticsFunnelGroupResult[] = [...groupCounts.entries()]
    .sort((a, b) => (b[1][0] ?? 0) - (a[1][0] ?? 0) || a[0].localeCompare(b[0]))
    .slice(0, 50)
    .map(([value, counts]) => ({
      value,
      steps: buildStepResults(steps, counts),
    }));
  return { steps: overall, groups };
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

export interface PathRow {
  actor: string;
  name: string;
  route?: string;
  ts: number;
}

export function computePathAnalysis(
  rows: PathRow[],
  options: {
    direction: AnalyticsPathDirection;
    mode: AnalyticsPathMode;
    anchorEvent: string;
    anchorRoute?: string;
    maxSteps: number;
    sessionGapSeconds: number;
    limit: number;
  },
): { totalActors: number; edges: AnalyticsPathEdge[]; topPaths: AnalyticsPathSequence[] } {
  const byActor = new Map<string, PathRow[]>();
  for (const r of rows) {
    let list = byActor.get(r.actor);
    if (!list) {
      list = [];
      byActor.set(r.actor, list);
    }
    list.push(r);
  }
  const gapMs = options.sessionGapSeconds * 1000;
  const matchedActors = new Set<string>();
  const edgeMap = new Map<
    string,
    { step: number; from: string; to: string; count: number; users: Set<string> }
  >();
  const pathMap = new Map<string, { path: string[]; count: number; users: Set<string> }>();

  const labelOf = (row: PathRow): string =>
    options.mode === 'route' ? row.route || row.name : row.name;

  const isAnchor = (row: PathRow): boolean => {
    if (row.name !== options.anchorEvent) return false;
    if (options.anchorRoute && row.route !== options.anchorRoute) return false;
    return true;
  };

  for (const [actor, actorRows] of byActor.entries()) {
    const sessions: PathRow[][] = [];
    let current: PathRow[] = [];
    for (const row of actorRows) {
      if (current.length > 0 && row.ts - current[current.length - 1]!.ts > gapMs) {
        sessions.push(current);
        current = [row];
      } else {
        current.push(row);
      }
    }
    if (current.length) sessions.push(current);

    for (const sess of sessions) {
      for (let i = 0; i < sess.length; i += 1) {
        if (!isAnchor(sess[i]!)) continue;
        matchedActors.add(actor);
        const seq: string[] = [];
        if (options.direction === 'forward') {
          for (let j = i; j < sess.length && seq.length < options.maxSteps; j += 1) {
            const lbl = labelOf(sess[j]!);
            if (options.mode === 'route' && seq.length > 0 && seq[seq.length - 1] === lbl) continue;
            seq.push(lbl);
          }
        } else {
          const rev: string[] = [];
          for (let j = i; j >= 0 && rev.length < options.maxSteps; j -= 1) {
            const lbl = labelOf(sess[j]!);
            if (options.mode === 'route' && rev.length > 0 && rev[rev.length - 1] === lbl) continue;
            rev.push(lbl);
          }
          rev.reverse();
          seq.push(...rev);
        }
        const pathKey = seq.join('\u001f');
        let pEntry = pathMap.get(pathKey);
        if (!pEntry) {
          pEntry = { path: seq, count: 0, users: new Set() };
          pathMap.set(pathKey, pEntry);
        }
        pEntry.count += 1;
        pEntry.users.add(actor);

        for (let step = 0; step + 1 < seq.length; step += 1) {
          const from = seq[step]!;
          const to = seq[step + 1]!;
          const eKey = `${step + 1}\u001f${from}\u001f${to}`;
          let eEntry = edgeMap.get(eKey);
          if (!eEntry) {
            eEntry = { step: step + 1, from, to, count: 0, users: new Set() };
            edgeMap.set(eKey, eEntry);
          }
          eEntry.count += 1;
          eEntry.users.add(actor);
        }
        break;
      }
    }
  }

  const edges: AnalyticsPathEdge[] = [...edgeMap.values()]
    .sort((a, b) => a.step - b.step || b.count - a.count || a.from.localeCompare(b.from))
    .slice(0, options.limit * 4)
    .map((e) => ({
      step: e.step,
      from: e.from,
      to: e.to,
      count: e.count,
      unique_users: e.users.size,
    }));

  const topPaths: AnalyticsPathSequence[] = [...pathMap.values()]
    .sort((a, b) => b.count - a.count || b.users.size - a.users.size)
    .slice(0, options.limit)
    .map((p) => ({
      path: p.path,
      count: p.count,
      unique_users: p.users.size,
    }));

  return { totalActors: matchedActors.size, edges, topPaths };
}

export function percentileSorted(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return Math.round(sorted[0]! * 10000) / 10000;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;
  const value = sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
  return Math.round(value * 10000) / 10000;
}

export function computeDistributionStats(
  values: number[],
  mode: 'frequency' | 'property',
  customBuckets?: number[],
): {
  totalSamples: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  buckets: AnalyticsDistributionBucket[];
} {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return {
      totalSamples: 0,
      min: null,
      max: null,
      avg: null,
      p50: null,
      p95: null,
      p99: null,
      buckets: [],
    };
  }
  const minVal = sorted[0]!;
  const maxVal = sorted[n - 1]!;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avg = Math.round((sum / n) * 10000) / 10000;

  let edges: number[];
  if (customBuckets && customBuckets.length >= 2) {
    edges = [...new Set(customBuckets.filter((b) => Number.isFinite(b)))].sort((a, b) => a - b);
  } else if (mode === 'frequency') {
    edges = [1, 2, 3, 6, 11, 26, 51];
  } else if (maxVal <= minVal) {
    edges = [minVal, minVal + 1];
  } else {
    const step = (maxVal - minVal) / 6;
    edges = Array.from({ length: 6 }, (_, i) => Math.round((minVal + step * i) * 100) / 100);
  }

  const buckets: AnalyticsDistributionBucket[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const lo = edges[i]!;
    const hi = i + 1 < edges.length ? edges[i + 1]! : null;
    const count = sorted.filter((v) => v >= lo && (hi === null || v < hi)).length;
    const label = hi === null ? `${lo}+` : `[${lo}, ${hi})`;
    buckets.push({
      label,
      min: lo,
      max: hi,
      count,
      share: Math.round((count / n) * 10000) / 10000,
    });
  }

  return {
    totalSamples: n,
    min: Math.round(minVal * 10000) / 10000,
    max: Math.round(maxVal * 10000) / 10000,
    avg,
    p50: percentileSorted(sorted, 0.5),
    p95: percentileSorted(sorted, 0.95),
    p99: percentileSorted(sorted, 0.99),
    buckets,
  };
}

export interface IntervalRow {
  actor: string;
  name: string;
  ts: number;
  joinValue?: string;
  isStart: boolean;
  isEnd: boolean;
}

export function computeIntervalStats(
  rows: IntervalRow[],
  windowSeconds: number,
  useJoinProperty: boolean,
  customBucketsMs?: number[],
): {
  matchedPairs: number;
  uniqueUsers: number;
  minMs: number | null;
  avgMs: number | null;
  p50Ms: number | null;
  p75Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  histogram: AnalyticsIntervalBucket[];
} {
  const windowMs = windowSeconds * 1000;
  const streams = new Map<string, { actor: string; rows: IntervalRow[] }>();
  for (const r of rows) {
    if (useJoinProperty && !r.joinValue) continue;
    const key = useJoinProperty ? `${r.actor}\u001f${r.joinValue}` : r.actor;
    let bucket = streams.get(key);
    if (!bucket) {
      bucket = { actor: r.actor, rows: [] };
      streams.set(key, bucket);
    }
    bucket.rows.push(r);
  }

  const durations: number[] = [];
  const matchedActors = new Set<string>();
  for (const stream of streams.values()) {
    let pendingStart: number | null = null;
    for (const ev of stream.rows) {
      if (pendingStart !== null && ev.isEnd && ev.ts >= pendingStart) {
        const diff = ev.ts - pendingStart;
        if (diff <= windowMs) {
          durations.push(diff);
          matchedActors.add(stream.actor);
          pendingStart = null;
          continue;
        }
        pendingStart = null;
      }
      if (ev.isStart) {
        pendingStart = ev.ts;
      }
    }
  }

  const sorted = [...durations].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return {
      matchedPairs: 0,
      uniqueUsers: 0,
      minMs: null,
      avgMs: null,
      p50Ms: null,
      p75Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      histogram: [],
    };
  }
  const avg = Math.round((sorted.reduce((a, b) => a + b, 0) / n) * 100) / 100;
  const edges =
    customBucketsMs && customBucketsMs.length >= 2
      ? [...new Set(customBucketsMs.filter((b) => Number.isFinite(b) && b >= 0))].sort(
          (a, b) => a - b,
        )
      : [0, 1000, 10000, 60000, 300000, 3600000, 86400000];
  const histogram: AnalyticsIntervalBucket[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const lo = edges[i]!;
    const hi = i + 1 < edges.length ? edges[i + 1]! : null;
    const count = sorted.filter((v) => v >= lo && (hi === null || v < hi)).length;
    histogram.push({
      label: hi === null ? `${lo}ms+` : `${lo}ms-${hi}ms`,
      min_ms: lo,
      max_ms: hi,
      count,
    });
  }
  return {
    matchedPairs: n,
    uniqueUsers: matchedActors.size,
    minMs: sorted[0]!,
    avgMs: avg,
    p50Ms: percentileSorted(sorted, 0.5),
    p75Ms: percentileSorted(sorted, 0.75),
    p90Ms: percentileSorted(sorted, 0.9),
    p95Ms: percentileSorted(sorted, 0.95),
    p99Ms: percentileSorted(sorted, 0.99),
    maxMs: sorted[n - 1]!,
    histogram,
  };
}
