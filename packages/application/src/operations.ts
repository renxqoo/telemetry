import { journeyFlow } from './flow.js';
import { validPageTitle } from '../../protocol/src/page.js';
import { growth } from './growth.js';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type {
  AnalyticsStore,
  ProductAccess,
  OperationOptions,
  OperationalFact as Fact,
} from '../../storage-contract/src/index.js';
import type { OperationsReport } from '../../storage-contract/src/analytics-jobs.js';
import { publicPageUrl } from '../../protocol/src/page.js';
import { redactText } from '../../protocol/src/index.js';
import type { ProjectConfiguration } from './config.js';
import { HttpError } from './errors.js';
import { definitions } from './definitions.js';
import { boundedWindow, byteLimit, operationWindow } from './inventory.js';
import {
  group,
  reconstruct,
  durationEvidence,
  subject,
  session,
  isAction,
  type Visit,
  type JourneyModel,
} from './visits.js';
import { conversions } from './conversions.js';
import { ratio } from './revenue.js';

const ref = z.string().regex(/^[a-f0-9]{32}$/);
const filter = z.string().min(1).max(128);
export const operationalFilters = z.strictObject({
  definition_version: z.int().nonnegative(),
  group_by: z.enum(['template', 'content']).default('template'),
  page_key: filter.nullable().optional(),
  content_id: filter.nullable().optional(),
  page_url: z.string().refine(publicPageUrl).optional(),
  mapping: z.enum(['resolved', 'static', 'missing', 'unlisted', 'unmapped', 'conflict']).optional(),
  channel: filter.optional(),
  goal: filter.optional(),
});
export const operationsQuery = z
  .strictObject({
    ...operationWindow,
    ...operationalFilters.shape,
    definition_version: z.int().nonnegative().optional(),
    outcome: z
      .enum(['success', 'failure', 'pending', 'unobserved', 'conflict', 'missing_key'])
      .optional(),
    subject_ref: ref.optional(),
    session_ref: ref.optional(),
    history_window: z.int().min(1).max(122).optional(),
    user_id: filter.optional(),
    action: filter.optional(),
    release: filter.optional(),
    has_error: z.boolean().optional(),
    status: z.enum(['interrupted', 'complete', 'unknown', 'lower_bound', 'conflict']).optional(),
  })
  .refine(boundedWindow)
  .refine((q) => (!q.outcome || !!q.goal) && !(q.user_id && q.subject_ref));
export type OperationsQuery = z.infer<typeof operationsQuery>;
type Report = 'pages' | 'indicators' | 'visits' | 'visitors' | 'journey';
function percentile(sorted: number[], q: number) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q,
    a = sorted[Math.floor(i)]!,
    b = sorted[Math.ceil(i)]!;
  return a + (b - a) * (i - Math.floor(i));
}
function distribution(times: number[]) {
  times.sort((a, b) => a - b);
  const total = times.reduce((a, b) => a + b, 0);
  return {
    visible_sum_ms: times.length ? total : null,
    visible_avg_ms: ratio(total, times.length),
    visible_p50_ms: percentile(times, 0.5),
    visible_p95_ms: percentile(times, 0.95),
  };
}
function stats(
  visits: Visit[],
  model: JourneyModel,
  errors: boolean,
  flow: ReturnType<typeof journeyFlow>,
) {
  const views = visits.filter((v) => !v.continuation).map(flow.combined(visits));
  const subjects = group(views, (v) => v.subject);
  const allSessions = group(views, (v) => v.session);
  const sessions = new Map([...allSessions].filter(([id]) => model.sessions.get(id)?.anchored));
  const eligible = Array.from(sessions.keys(), (id) => model.sessions.get(id)!).filter(
    (s) => s.bounce !== null,
  );
  const complete = views.filter((v) => v.status === 'complete').map((v) => v.duration_ms!);
  const last = views.filter((v) => v.last).length;
  const paired = views.filter((v) => v.status !== 'conflict' && v.start.context?.page_view_id);
  let exposed = 0,
    clicked = 0,
    unexposed = 0,
    friction = 0;
  const measures = new Map<string, number[]>();
  for (const v of paired) {
    const final = new Map<string, number>();
    const seen = new Set<string>(),
      hits = new Set<string>();
    let flagged = false;
    for (const f of v.related) {
      if (f.kind !== 'event' || f.source !== 'browser') continue;
      if (f.name === 'web_vital') {
        const { metric, value } = f.properties;
        if (
          typeof metric === 'string' &&
          ['LCP', 'CLS', 'INP', 'TTFB', 'FCP'].includes(metric) &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0
        )
          final.set(metric, value);
      }
      if (f.name === 'rage_click' || f.name === 'dead_click') flagged = true;
      const id = f.properties.element_id;
      if (typeof id !== 'string' || !id) continue;
      if (f.name === 'element_expose') seen.add(id);
      if (f.name === 'element_click') {
        if (seen.has(id)) hits.add(id);
        else unexposed++;
      }
    }
    for (const [metric, value] of final) {
      const samples = measures.get(metric) ?? [];
      samples.push(value);
      measures.set(metric, samples);
    }
    exposed += seen.size;
    clicked += hits.size;
    if (flagged) friction++;
  }
  const affected = errors
    ? Array.from(sessions.values()).filter((list) =>
        list.some((v) => v.related.some((f) => f.kind === 'error')),
      ).length
    : null;
  function neighbors(direction: 'previous' | 'next') {
    const next = views.flatMap((v) => (v[direction] ? [v[direction]] : []));
    return Array.from(
      group(next, (v) => v.page.page_key ?? '/' + v.page.mapping).values(),
      (list) => ({
        label: list[0]!.page.label,
        page_key: list[0]!.page.page_key,
        count: list.length,
        share: ratio(list.length, next.length),
        coverage: ratio(list.length, views.length),
      }),
    ).sort((a, b) => b.count - a.count);
  }
  const bounced = eligible.filter((s) => s.bounce).length;
  const anonymous = Array.from(subjects.values()).filter((list) =>
    list[0]!.start.actor?.startsWith('d:'),
  ).length;
  const accounts = Array.from(subjects.values()).filter((list) =>
    list[0]!.start.actor?.startsWith('u:'),
  ).length;
  return {
    values: {
      views: views.length,
      visitors: subjects.size,
      exposed,
      clicked,
      unexposed,
      friction,
      element_ctr: ratio(clicked, exposed),
      accounts,
      anonymous,
      sessions: sessions.size,
      depth: ratio(views.filter((v) => v.session && sessions.has(v.session)).length, sessions.size),
      entries: views.filter((v) => v.entry).length,
      last,
      engaged_rate:
        model.engaged_ms === null
          ? null
          : ratio(complete.filter((n) => n >= model.engaged_ms!).length, complete.length),
      last_share: ratio(last, eligible.length),
      bounced,
      bounce_denominator: eligible.length,
      bounce_rate: ratio(bounced, eligible.length),
      error_sessions: affected,
      error_rate: affected === null ? null : ratio(affected, sessions.size),
      ...distribution(complete),
    },
    successors: neighbors('next'),
    predecessors: neighbors('previous'),
    vitals: Array.from(measures, ([metric, samples]) => ({
      metric,
      samples: samples.length,
      p75: percentile(
        samples.sort((a, b) => a - b),
        0.75,
      ),
      unit: metric === 'CLS' ? 'score' : 'ms',
      coverage: ratio(samples.length, views.length),
    })),
    quality: {
      complete: complete.length,
      carry_in: allSessions.size - sessions.size,
      interrupted: views.filter((v) => v.status === 'interrupted').length,
      lower_bound: views.filter((v) => v.status === 'lower_bound').length,
      unknown: views.filter((v) => v.status === 'unknown').length,
      conflict: views.filter((v) => v.status === 'conflict').length,
      coverage: ratio(complete.length, views.length),
      sampled: views.filter((v) => (v.start.sample_rate ?? 1) < 1).length,
      unidentified: views.filter((v) => !v.subject).length,
      segments: visits.length - views.length,
      unresolved: views.filter((v) => !['resolved', 'static'].includes(v.page.mapping)).length,
    },
  };
}
function channel(v: Pick<Visit, 'start'>) {
  const value = v.start.context?.utm_source;
  return value && /^[\w.-]{1,64}$/.test(value) && !redactText(value).redacted ? value : null;
}
function matches(v: Pick<Visit, 'start' | 'page'>, q: OperationsReport) {
  return (
    (q.page_key === undefined || v.page.page_key === q.page_key) &&
    (q.page_url === undefined || v.page.page_url === q.page_url) &&
    (q.content_id === undefined || v.page.content_id === q.content_id) &&
    (!q.mapping || v.page.mapping === q.mapping) &&
    (!q.channel || channel(v) === q.channel)
  );
}
export async function operations(
  store: Pick<AnalyticsStore, 'facts'>,
  project: ProjectConfiguration,
  access: ProductAccess,
  op: OperationOptions,
  report: Report,
  input: OperationsReport,
  asOf: string,
  detail?: { secret: string; query: OperationsQuery },
) {
  const d = definitions(project, input.environment, input.definition_version);
  const goals = d.goals.filter((g) => !input.goal || input.goal === g.key);
  if (input.goal && !goals.length) throw new HttpError('invalid_request');
  const from = Date.parse(input.from),
    to = Date.parse(input.to);
  const horizon = Math.max(d.timeout_seconds, ...goals.map((g) => g.window_seconds));
  const populationScope =
    report === 'indicators' &&
    input.page_key === undefined &&
    input.content_id === undefined &&
    input.page_url === undefined &&
    !input.channel &&
    !input.mapping;
  const lifetimeSeconds = populationScope
    ? Math.max(
        0,
        ...goals
          .filter(
            (g) =>
              access.allowedServices.includes(g.service) &&
              (!input.service || g.service === input.service),
          )
          .map((g) => (g.ltv_days ?? 0) * 86400),
      )
    : 0;
  const facts = await store.facts(
    {
      from: new Date(from - d.timeout_seconds * 1000).toISOString(),
      to: new Date(to + Math.max(horizon, lifetimeSeconds) * 1000).toISOString(),
      time_field: 'occurred_at',
      service: input.service,
      as_of: asOf,
      max_bytes: byteLimit(project),
    },
    access,
    op,
  );
  const model = reconstruct(
    lifetimeSeconds > horizon
      ? facts.filter((f) => Date.parse(f.occurred_at) < to + horizon * 1000)
      : facts,
    input.rules,
    d,
    from,
    to,
    Date.parse(asOf),
  );
  const views = model.visits.filter((v) => model.inWindow(v.start) && matches(v, input));
  const errors = !!access.allowedKinds?.includes('error');
  const base = {
    as_of: asOf,
    definition_version: d.version,
    time_field: 'occurred_at',
    range: { from: input.from, to: input.to },
    watermark: model.watermark === null ? null : new Date(model.watermark).toISOString(),
    errors_available: errors,
  };
  const anchors = new Map<string, number>();
  const selectedViews = new Set(
    report === 'pages' ? model.visits.filter((v) => model.inWindow(v.start)) : views,
  );
  const journey = model.visits.filter((v) => {
    if (!v.session) return false;
    if (anchors.has(v.session)) return true;
    if (!selectedViews.has(v) || v.continuation || !model.sessions.get(v.session)?.anchored)
      return false;
    anchors.set(v.session, Date.parse(v.start.occurred_at));
    return true;
  });
  const results = goals.map((g) =>
    conversions(g, facts, journey, model.watermark, access, anchors, input.service),
  );
  const won = new Set<Visit>();
  for (const result of results)
    for (const [v, status] of result.outcomes) if (status.includes('success')) won.add(v);
  const flow = journeyFlow(
    model,
    Date.parse(asOf),
    results.some((r) => r.summary.available) ? won : undefined,
    (f) => isAction(f, d),
  );
  if (report === 'pages') {
    const content = input.group_by === 'content';
    function grouping(page: Visit['page']) {
      return {
        page_key: page.page_key,
        page_url: content ? page.page_url : undefined,
        content_id: content ? page.content_id : undefined,
        mapping: content || !page.page_key ? page.mapping : undefined,
      };
    }
    const byKey = group(model.orphan, (v) => v.key);
    let unkeyed = 0,
      conflicting = 0;
    const orphan = model.orphan.filter((v) => {
      if (!matches(v, input)) return false;
      if (!v.key) unkeyed++;
      else if (byKey.get(v.key)!.length > 1) conflicting++;
      else return true;
      return false;
    });
    const totals = { ...stats(views, model, errors, flow), flow: flow.report(views) };
    const alerts = [];
    if (
      d.min_coverage !== undefined &&
      totals.quality.coverage !== null &&
      totals.quality.coverage < d.min_coverage
    )
      alerts.push({
        metric: 'coverage',
        value: totals.quality.coverage,
        threshold: d.min_coverage,
      });
    const rows = Array.from(
      group(views, (v) => JSON.stringify(grouping(v.page))).values(),
      (list) => {
        const p = (list.findLast((v) => v.page.observed) ?? list[0]!).page;
        return {
          ...grouping(p),
          ...(content && { observed_title: p.observed, custom_name: p.override }),
          route: p.route,
          page_url: content || p.mapping === 'static' ? p.page_url : null,
          label: content ? p.title : p.label,
          ...stats(list, model, errors, flow),
          flow: flow.report(list),
        };
      },
    ).sort((a, b) => b.values.views - a.values.views);
    return {
      ...base,
      rows,
      totals,
      alerts,
      rules: input.rules,
      orphan_leaves: {
        count: orphan.length,
        unkeyed,
        conflicting,
        ...distribution(orphan.map((v) => v.duration)),
        pages: Array.from(
          group(orphan, (v) => JSON.stringify(grouping(v.page))).values(),
          (list) => ({
            label: content ? list[0]!.page.title : list[0]!.page.label,
            count: list.length,
            ...distribution(list.map((v) => v.duration)),
          }),
        ),
      },
    };
  }
  if (report === 'indicators') {
    const rows = results.map((r) => r.summary);
    const channels = Array.from(
      group(views, (v) => JSON.stringify(channel(v))).values(),
      (list) => ({ channel: channel(list[0]!), ...stats(list, model, errors, flow).values }),
    );
    const population = populationScope
      ? growth(
          facts,
          d,
          goals,
          model.inWindow,
          model.watermark,
          access.allowedServices,
          from,
          to,
          input.service,
        )
      : undefined;
    return {
      ...base,
      rows,
      totals: stats(views, model, errors, flow),
      channels,
      growth: population,
    };
  }
  if (!detail) throw new HttpError('forbidden');
  const { query: q, secret } = detail;
  function reference(type: string, id: string | null) {
    return id
      ? createHmac('sha256', secret)
          .update(JSON.stringify([type, access.jobScope, q.from, q.to, id]))
          .digest('hex')
          .slice(0, 32)
      : null;
  }
  function person(f: Fact) {
    return (
      (!q.subject_ref || q.subject_ref === reference('visitor', subject(f))) &&
      (!q.user_id || f.actor === 'u:' + q.user_id)
    );
  }
  function outcomes(v: Visit) {
    return results.flatMap((r) =>
      (r.outcomes.get(v) ?? []).map((status, index) => ({
        goal: r.summary.key,
        status,
        confirmation: r.confirmations?.get(v)?.get(index),
      })),
    );
  }
  if (q.has_error !== undefined && !errors) throw new HttpError('forbidden');
  const selection = (q.outcome ? journey : views).filter(
    (v) =>
      person(v.start) &&
      (!q.release || v.start.release === q.release) &&
      (!q.action ||
        v.related.some((f) => f.kind === 'event' && f.name === q.action && model.inWindow(f))) &&
      (q.has_error === undefined || v.related.some((f) => f.kind === 'error') === q.has_error) &&
      (!q.session_ref || q.session_ref === reference('session', v.session)) &&
      (!q.status || (!v.continuation && q.status === v.status)) &&
      (!q.outcome || outcomes(v).some((o) => o.status === q.outcome)),
  );
  if (report === 'visitors') {
    const rows = Array.from(group(selection, (v) => v.subject))
      .flatMap(([id, list]) => {
        const first = list.find((v) => !v.continuation);
        if (!first) return [];
        const last = list.findLast((v) => !v.continuation)!;
        return [
          {
            subject_ref: reference('visitor', id),
            identity: first.start.actor?.charAt(0),
            first_at: first.start.occurred_at,
            last_page: last.page.title,
            last_at: last.start.occurred_at,
            channel: channel(first),
            last_activity: list.reduce((at, v) => {
              const activity =
                (v.session && model.sessions.get(v.session)?.last_activity) || v.start.occurred_at;
              return activity > at ? activity : at;
            }, first.start.occurred_at),
            last_result: list.flatMap(outcomes).at(-1),
            ...stats(list, model, errors, flow),
          },
        ];
      })
      .sort((a, b) => b.last_at.localeCompare(a.last_at));
    return { ...base, rows };
  }
  const triggers = new Map<Fact, string>();
  function viewRef(v?: Visit) {
    return v ? reference('view', JSON.stringify([v.start.service, v.start.id])) : null;
  }
  function action(f: Fact) {
    return {
      at: f.occurred_at,
      request_ref: reference('request', f.context?.request_id ?? null),
      trigger_label: triggers.get(f),
      received_at: f.received_at,
      release: f.release,
      kind: f.kind,
      name: f.name,
      service: f.service,
      source: f.source,
      role: f.kind !== 'event' ? f.kind : isAction(f, d) ? 'action' : 'observed',
      label:
        (f.name === 'element_click' || f.name === 'element_expose') &&
        validPageTitle(f.properties.element_name)
          ? f.properties.element_name
          : (project.event_metadata?.[f.name]?.display_name ?? f.name),
      properties: f.kind === 'event' ? f.properties : undefined,
      destination: flow.destination(f),
      replay_event_id:
        access.readReplays && f.source === 'browser' && f.kind === 'event' ? f.id : undefined,
      error_id: f.kind === 'error' && errors ? f.id : undefined,
      fingerprint: f.kind === 'error' && errors ? f.fingerprint : undefined,
      trace_id: access.allowedKinds?.includes('span') ? f.context?.trace_id : undefined,
    };
  }
  const order = new Map<Visit, number>();
  const tabs = new Map<string, number>();
  const sessions = new Map<string, number>();
  function ordinal(map: Map<string, number>, key: string | null) {
    if (!key) return;
    if (!map.has(key)) map.set(key, map.size + 1);
    return map.get(key);
  }
  const rows = selection.map((v, index) => {
    order.set(v, index + 1);
    const parent = flow.parents.get(v);
    const tab = v.start.context?.tab_id ?? null;
    const s = v.session ? model.sessions.get(v.session) : undefined;
    const end = v.terminal;
    const clicks = new Map<string, string>();
    for (const f of v.related) {
      if (!model.inWindow(f) || f.source !== 'browser' || f.kind !== 'event') continue;
      if (f.name === 'element_click') {
        const name = f.properties.element_name ?? f.properties.element_id;
        if (validPageTitle(name)) clicks.set(f.id, name);
      }
      if (f.name === 'request_started' && typeof f.properties.trigger_event_id === 'string') {
        const label = clicks.get(f.properties.trigger_event_id);
        if (label) triggers.set(f, label);
      }
    }
    const segment = v.start.properties.segment_reason;
    return {
      identity: v.start.context?.user_id
        ? 'account'
        : v.start.actor?.startsWith('u:')
          ? 'linked'
          : 'anonymous',
      segment_reason:
        v.continuation &&
        typeof segment === 'string' &&
        ['login', 'logout', 'switch', 'session_rotate'].includes(segment)
          ? segment
          : undefined,
      view_ref: viewRef(v),
      parent_ref: viewRef(parent),
      step: index + 1,
      parent_step: parent && order.get(parent),
      session_number: ordinal(sessions, v.session),
      tab_number: ordinal(tabs, tab),
      parent_tab: parent && tabs.get(parent.start.context?.tab_id ?? ''),
      repeated_submissions: results.reduce((n, r) => n + (r.repeated?.get(v) ?? 0), 0),
      subject_ref: reference('visitor', v.subject),
      session_ref: reference('session', v.session),
      ...flow.details(v),
      replay_session_id: access.readReplays ? v.start.context?.session_id : undefined,
      tab_ref: reference('tab', v.start.context?.tab_id ?? null),
      service: v.start.service,
      label: v.page.title,
      page_key: v.page.page_key,
      content_id: v.page.content_id,
      route: v.page.route,
      page_url: v.page.page_url,
      mapping: v.page.mapping,
      continuation: v.continuation,
      entered_at: v.start.occurred_at,
      received_at: v.start.received_at,
      release: v.start.release,
      channel: channel(v),
      previous: v.previous?.page.title,
      elapsed_ms: end ? Date.parse(end.occurred_at) - Date.parse(v.start.occurred_at) : null,
      leave_received_at: end?.received_at ?? null,
      ended_at: end?.occurred_at ?? null,
      leave_reason:
        end &&
        ['pagehide', 'route_change', 'session_rotate', 'identity_change'].includes(
          String(end.properties.leave_reason),
        )
          ? end.properties.leave_reason
          : null,
      status: v.status,
      duration_ms: v.duration_ms,
      entry: v.entry,
      last: v.last,
      next: v.next?.page.title,
      session_status: s?.status,
      last_activity: s?.last_activity,
      logout_at: s?.logout_at,
      actions: v.related
        .filter((f) => model.inWindow(f) && !durationEvidence(f, input.rules))
        .map(action),
      outcomes: outcomes(v),
    };
  });
  const unassigned =
    report === 'journey'
      ? model.unassigned.filter(
          (f) =>
            person(f) && (!q.session_ref || q.session_ref === reference('session', session(f))),
        )
      : undefined;
  return {
    ...base,
    rows,
    summary: stats(selection, model, errors, flow),
    overview: {
      ...flow.overview(selection),
      ...(report === 'journey' &&
        selection.length && {
          first_at: rows[0]!.entered_at,
          recent_at: rows.at(-1)!.entered_at,
          tabs: tabs.size,
          session_count: sessions.size,
          returning_sessions: selection.filter(
            (v) =>
              v.entry &&
              v.session !== selection[0]?.session &&
              !v.continuation &&
              v.start.properties.navigation_type !== 'new_tab',
          ).length,
          repeated_submissions: rows.reduce((sum, r) => sum + r.repeated_submissions, 0),
          pending: rows.flatMap((r) => r.outcomes).filter((o) => o.status === 'pending').length,
          missing: rows.flatMap((r) => r.outcomes).filter((o) => o.status === 'unobserved').length,
          ended_without_goal:
            results.some((r) => r.summary.available) &&
            selection.every(
              (v) => !outcomes(v).length && v.session && model.sessions.get(v.session)?.mature,
            ),
          linked_views: rows.filter((r) => !r.continuation && r.identity === 'linked').length,
          first_page: selection[0]!.page.title,
          recent_page: selection.at(-1)!.page.title,
          successes: selection.filter((v) => won.has(v)).length,
          failures: selection.filter((v) => outcomes(v).some((o) => o.status === 'failure')).length,
          goals_available: results.some((r) => r.summary.available),
        }),
    },
    unassigned_total: unassigned?.length,
    unassigned: unassigned?.slice(0, q.limit).map(action),
  };
}
