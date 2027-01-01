import { businessTraffic } from './traffic.js';
import type {
  AudienceSelection,
  ProductAccess,
  MemberPage,
  AnalyticsGenericQuery,
} from '../../storage-contract/src/index.js';
import type { AnalysisMembers, AnalyticsTimeField } from '../../protocol/src/types.js';
import { StoreError } from '../../storage-contract/src/index.js';
import { buildAudienceSet, audienceAccountSql } from './audience.js';

export async function prepareAnalyticsTime(
  input: Pick<AnalyticsGenericQuery, 'time_zone' | 'time_field'>,
  execute: (sql: string, params: unknown[]) => Promise<unknown>,
  scope?: { sql: string; params: unknown[] },
) {
  if (
    (input.time_field !== undefined &&
      input.time_field !== 'received_at' &&
      input.time_field !== 'occurred_at') ||
    (input.time_zone !== undefined &&
      (input.time_zone.length > 64 ||
        !/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z_][A-Za-z0-9_+-]*)+)$/.test(input.time_zone)))
  )
    throw new StoreError('invalid_request');

  let sql = scope?.sql ?? '';
  const params = scope?.params ?? [];
  if (input.time_zone && input.time_zone !== 'UTC') {
    sql += `${scope ? ', ' : 'SELECT '}timezone($${params.push(input.time_zone)}::text, statement_timestamp())`;
  }
  try {
    if (sql) await execute(sql, params);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '22023')
      throw new StoreError('invalid_request');
    throw error;
  }
}

export function analysisPredicate(
  input: AudienceSelection & { time_field?: AnalyticsTimeField; time_zone?: string },
  access: ProductAccess,
  params: unknown[],
) {
  const traffic = ' AND ' + businessTraffic(access, params);
  if (!input.audience) return traffic;
  if (
    !access.allowWildcardService ||
    (access.allowedKinds && !access.allowedKinds.includes('event'))
  )
    throw new StoreError('forbidden');
  if (Date.parse(input.to) - Date.parse(input.from) > 30 * 86400000)
    throw new StoreError('invalid_request');
  const audience = buildAudienceSet(
    {
      ...input.audience,
      from: input.from,
      to: input.to,
      time_field: input.time_field,
      time_zone: input.time_zone,
    },
    access,
  );
  const offset = params.length;
  const select = audience.sql.replace(
    /\$(\d+)/g,
    (_, index: string) => '$' + (Number(index) + offset),
  );
  params.push(...audience.params);
  return (
    traffic +
    ` AND e.kind='event' AND (${audienceAccountSql} IN (SELECT user_id FROM (${select}) members)) IS TRUE`
  );
}

export function memberPageSql(input: MemberPage, params: unknown[], selection: string) {
  const after =
    input.after_user_id === undefined
      ? ''
      : `WHERE user_id COLLATE "C" > $${params.push(input.after_user_id)}`;
  return `(WITH members AS MATERIALIZED (${selection}), page AS (
  SELECT user_id FROM members ${after} ORDER BY user_id COLLATE "C" LIMIT $${params.push(input.limit + 1)}
 ) SELECT jsonb_build_object('total',(SELECT count(*) FROM members),'items',
 COALESCE(jsonb_agg(page ORDER BY user_id COLLATE "C"),'[]'::jsonb)) FROM page)`;
}
export function memberPage(
  page: Omit<AnalysisMembers, 'next_after_user_id'>,
  limit: number,
): AnalysisMembers {
  const more = page.items.length > limit;
  if (more) page.items.pop();
  return { ...page, next_after_user_id: more ? page.items.at(-1)!.user_id : null };
}

export function comparisonRange(
  input: AnalyticsGenericQuery,
  shifted?: { starts_at: Date; ends_at: Date },
) {
  const from = Date.parse(input.from);
  const duration = Date.parse(input.to) - from;
  const maximum = 30 * 86400000;
  if (!Number.isFinite(duration) || duration <= 0 || duration > maximum)
    throw new StoreError('invalid_request');
  if (
    input.compare !== 'custom' &&
    (input.compare_from !== undefined || input.compare_to !== undefined)
  )
    throw new StoreError('invalid_request');
  if (!input.compare) return undefined;
  const range =
    input.compare === 'previous_period'
      ? { from: new Date(from - duration).toISOString(), to: input.from }
      : input.compare === 'custom'
        ? { from: input.compare_from ?? '', to: input.compare_to ?? '' }
        : shifted
          ? { from: shifted.starts_at.toISOString(), to: shifted.ends_at.toISOString() }
          : undefined;
  if (!range) throw new StoreError('invalid_request');
  const length = Date.parse(range.to) - Date.parse(range.from);
  if (
    !Number.isFinite(length) ||
    length <= 0 ||
    length > (shifted ? 34 * 86400000 : maximum) ||
    new Date(range.from).getUTCFullYear() < 1
  )
    throw new StoreError('invalid_request');
  return range;
}
