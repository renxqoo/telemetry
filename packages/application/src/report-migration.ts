import { z } from 'zod';
import type {
  AnalysisJob,
  AnalyticsTask,
  MigrationSource,
} from '../../storage-contract/src/analytics-jobs.js';
import type { AnalyticsStore, OperationOptions } from '../../storage-contract/src/index.js';
import type { ProjectConfiguration } from './config.js';
import { definitions } from './definitions.js';
import { operations } from './operations.js';
import { hash } from './security.js';
import { HttpError } from './errors.js';

const base = { environment: z.string().min(1).max(32), id: z.uuid(), version: z.int().positive() };
const target = { definition_version: z.int().positive().optional() };
export const migrationRequest = z.discriminatedUnion('action', [
  z.strictObject({ ...base, ...target, action: z.literal('preview') }),
  z.strictObject({
    ...base,
    ...target,
    action: z.literal('apply'),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    ...base,
    action: z.enum(['rollback', 'seal']),
    source_version: z.int().positive(),
  }),
]);
const savedRange = z.object({ from: z.iso.datetime(), to: z.iso.datetime() });
const counts = z.array(
  z.object({ group: z.record(z.string(), z.unknown()), event_count: z.int().nonnegative() }),
);
const totals = z.object({ values: z.object({ views: z.int().nonnegative() }) });
type Snapshot = Pick<MigrationSource, 'version' | 'task' | 'result'>;
function targetReport(source: Snapshot, environment: string, d: ReturnType<typeof definitions>) {
  const t = source.task;
  const range = savedRange.safeParse(source.result.range);
  if (!range.success || source.result.partial || !d.version) return;
  const common = { environment, ...range.data, definition_version: d.version, rules: d.rules };
  if (t.kind === 'pages' || t.kind === 'indicators') {
    const input = { ...t.input, ...common };
    if (input.goal && !d.goals.some((g) => g.key === input.goal)) return;
    const page = d.pages.find((p) => p.key === input.page_key);
    if (
      input.page_key &&
      !(input.page_url && /^auto_[a-f0-9]{32}$/.test(input.page_key)) &&
      (!page || (input.content_id && !Object.hasOwn(page.contents, input.content_id)))
    )
      return;
    const data = totals.safeParse(source.result.totals);
    if (!data.success || input.definition_version === t.input.definition_version) return;
    return { kind: t.kind, input, before: data.data.values.views, clock: 'occurred_at' };
  }
  if (t.kind !== 'query') return;
  const q = t.input;
  const names = q.event_names ?? (q.event_name ? [q.event_name] : []);
  const groups = q.group_by ?? [];
  if (
    q.kind !== 'event' ||
    q.metric !== 'count' ||
    new Set(names).size !== new Set(d.rules.view).size ||
    !names.every((n) => d.rules.view.includes(n)) ||
    q.filters?.length ||
    q.audience ||
    q.granularity ||
    q.compare ||
    groups.length > 1 ||
    groups.some(
      (k) =>
        ![
          'ctx.route',
          'ctx.page_key',
          ...(d.route_property ? ['prop.' + d.route_property] : []),
        ].includes(k),
    )
  )
    return;
  const data = counts.safeParse(source.result.rows);
  if (!data.success || data.data.length >= q.limit) return;
  return {
    kind: 'pages' as const,
    input: { ...common, group_by: 'template' as const, service: q.service },
    dimension: groups[0],
    groups: data.data.map((r) => [r.group[groups[0]!], r.event_count]),
    before: data.data.reduce((n, r) => n + r.event_count, 0),
    clock: q.time_field ?? 'received_at',
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value))
    return (
      '[' +
      value
        .map(canonical)
        .sort((a, b) => a.localeCompare(b))
        .join(',') +
      ']'
    );
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return (
    '{' +
    Object.entries(value)
      .filter(([key, v]) => v !== undefined && !['label', 'owner'].includes(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
      .join(',') +
    '}'
  );
}
function reportEvidence(data: Record<string, unknown>) {
  return Object.fromEntries(
    [
      'rows',
      'totals',
      'channels',
      'growth',
      'alerts',
      'rules',
      'orphan_leaves',
      'errors_available',
    ].map((k) => [k, canonical(data[k])]),
  );
}
export async function previewMigration(
  store: AnalyticsStore,
  source: Snapshot,
  project: ProjectConfiguration,
  access: AnalysisJob['access'],
  op: OperationOptions,
  request: { id: string; environment: string; definition_version?: number },
  asOf: string,
  revision: number,
) {
  const definition = definitions(project, request.environment, request.definition_version);
  const next = targetReport(source, request.environment, definition);
  if (!next) return { ready: false as const, reason: 'unsupported_scope' };
  const { kind, input, before, clock } = next;
  const task: AnalyticsTask = { kind, input };
  const result = await operations(store, project, access, op, kind, input, asOf);
  if (!('totals' in result)) throw new HttpError('invalid_request');
  const after = result.totals.values.views;
  const { as_of: _time, watermark: _watermark, ...evidence } = result;
  const digest = hash(
    JSON.stringify([access.jobScope, revision, request.id, source.version, task, evidence]),
  );
  const differences: string[] = [];
  if (source.task.kind === 'query') {
    if ('dimension' in next && next.dimension && 'rules' in result) {
      const byPage = result.rows.map((r) => [
        next.dimension === 'ctx.page_key' ? r.page_key : r.route,
        r.values.views,
      ]);
      if (canonical(next.groups) !== canonical(byPage)) differences.push('groups');
    }
    if (!after) differences.push('empty');
  } else {
    const prior = reportEvidence(source.result);
    for (const [key, value] of Object.entries(reportEvidence(result)))
      if (value !== prior[key]) differences.push(key);
    if (
      !after &&
      (!('growth' in result) ||
        !result.growth ||
        !(
          result.growth.registered_accounts ||
          result.growth.active_accounts ||
          result.growth.activated_accounts ||
          result.growth.revenue.some((r) => r.by_currency.length)
        ))
    )
      differences.push('empty');
  }
  if (before !== after) differences.push('views');
  if (result.totals.quality.sampled) differences.push('sampled');
  const summary = {
    differences,
    before,
    after,
    source_clock: clock,
    target_clock: 'occurred_at',
    definition_version: definition.version,
    kind,
    quality: result.totals.quality,
    range: result.range,
  };
  if (differences.length) return { ...summary, ready: false as const, reason: 'incomparable' };
  return { ...summary, ready: true as const, digest, task, result };
}
