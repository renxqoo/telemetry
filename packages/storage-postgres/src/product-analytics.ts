import type {
  AnalyticsFilter,
  AnalyticsFunnelGroupResult,
  AnalyticsFunnelStep,
  AnalyticsFunnelStepResult,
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

function matchesInMemoryFilters(row: FunnelRow, filters: AnalyticsFilter[] | undefined): boolean {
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
