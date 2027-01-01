import { sha256Hex } from './security.js';
import type { OperationalFact as Fact } from '../../storage-contract/src/index.js';
import { pageUrl, type Definitions } from './definitions.js';

import type { VisitRules } from '../../protocol/src/page.js';
export function subject(f: Fact) {
  if (!f.actor) return null;
  if (f.actor.startsWith('u:')) return f.actor;
  return JSON.stringify([f.actor, f.epoch ?? '0', f.actor.startsWith('s:') ? f.service : null]);
}
export function session(f: Fact) {
  const ctx = f.context;
  return ctx?.session_id
    ? JSON.stringify([subject(f), f.service, ctx.session_id, ctx.device_id, f.epoch ?? '0'])
    : null;
}
function key(f: Fact) {
  const c = f.context;
  return c?.page_view_id && c.tab_id && c.session_id
    ? JSON.stringify([f.service, c.session_id, c.tab_id, c.page_view_id])
    : null;
}
export function duration(f: Fact) {
  const n = f.properties.duration_ms;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}
export function pageDirectory(defs: Definitions) {
  const byName = new Map(defs.pages.map((p) => [p.key, p]));
  const routes = new Map(defs.pages.map((p) => [p.route, p]));
  return (event: Fact) => {
    const ctx = event.context;
    const route =
      ctx?.route ?? (defs.route_property ? event.properties[defs.route_property] : null);
    const page = ctx?.page_key
      ? byName.get(ctx.page_key)
      : typeof route === 'string'
        ? routes.get(route)
        : undefined;
    const id =
      ctx?.content_id ?? (page?.content_property ? event.properties[page.content_property] : null);
    const conflict = !!page && route != null && route !== page.route;
    if (ctx?.page_url && !conflict) {
      const address = new URL(ctx.page_url);
      const template = ctx.route || address.pathname;
      const label = page?.label ?? template;
      const content = ctx.content_id ?? null;
      const configured =
        content && page && Object.hasOwn(page.contents, content) ? page.contents[content] : null;
      const override = defs.names?.[ctx.page_url];
      return {
        page_key: 'auto_' + sha256Hex(JSON.stringify([address.origin, template])).slice(0, 32),
        page_url: ctx.page_url,
        route: template,
        content_id: content,
        mapping: content ? 'resolved' : 'static',
        label,
        title: override ?? configured ?? ctx.page_title ?? content ?? label,
        override,
        observed: ctx.page_title,
      };
    }
    const content_id =
      page?.dynamic && typeof id === 'string' && Object.hasOwn(page.contents, id) ? id : null;
    const mapping = conflict
      ? 'conflict'
      : !page
        ? 'unmapped'
        : !page.dynamic
          ? 'static'
          : content_id
            ? 'resolved'
            : id
              ? 'unlisted'
              : 'missing';
    const label = conflict ? '页面定义冲突' : (page?.label ?? '未登记页面');
    const title =
      page?.dynamic && !conflict
        ? label +
          ' · ' +
          (content_id ? page.contents[content_id] : id ? '未登记内容' : '未采集内容')
        : label;
    const page_url = page && !conflict ? pageUrl(page, content_id) : null;
    const override = page_url ? defs.names?.[page_url] : undefined;
    return {
      page_key: conflict ? null : (page?.key ?? null),
      page_url,
      route: conflict ? null : (page?.route ?? null),
      content_id: conflict ? null : content_id,
      mapping,
      label,
      override,
      observed: undefined,
      title: override ?? title,
    };
  };
}
type Status = 'interrupted' | 'complete' | 'lower_bound' | 'conflict' | 'unknown';
export interface Visit {
  start: Fact;
  page: ReturnType<ReturnType<typeof pageDirectory>>;
  continuation: boolean;
  subject: string | null;
  session: string | null;
  related: Fact[];
  terminal?: Fact;
  status: Status;
  duration_ms: number | null;
  entry: boolean;
  last: boolean;
  previous?: Visit;
  next?: Visit;
}
export function isAction(f: Fact, d: Definitions) {
  if (f.kind !== 'event') return false;
  const role = d.actions[f.name];
  if (!role && f.name === 'element_click') return true;
  return (
    (role !== undefined && role !== 'diagnostic' && Object.hasOwn(d.actions, f.name)) ||
    d.goals.some((g) => g.entry === f.name)
  );
}
function compareTab(a: Fact, b: Fact) {
  return (
    a.occurred_at.localeCompare(b.occurred_at) ||
    (a.context?.tab_seq ?? 0) - (b.context?.tab_seq ?? 0)
  );
}
function precedes(a: Fact, b: Fact) {
  const first = a.context?.tab_seq;
  const second = b.context?.tab_seq;
  return (
    a.occurred_at <= b.occurred_at &&
    (first === undefined || second === undefined || first < second)
  );
}
type PageEvent = Pick<Fact, 'kind' | 'source' | 'name'>;
export function isVisitStart(f: PageEvent, rules: VisitRules) {
  return (
    f.kind === 'event' &&
    f.source === 'browser' &&
    (rules.view.includes(f.name) || f.name === 'page_segment')
  );
}
export function durationEvidence(f: PageEvent, rules: VisitRules) {
  if (f.kind !== 'event' || f.source !== 'browser') return;
  if (f.name === 'page_checkpoint') return 'checkpoint';
  if (rules.leave.includes(f.name)) return 'leave';
}
function reconcile(v: Visit, rules: VisitRules) {
  let floor: number | null = null;
  v.related.sort(compareTab);
  let seq = v.start.context?.tab_seq;
  for (const f of v.related) {
    const evidence = durationEvidence(f, rules);
    if (!evidence) continue;
    const current = f.context?.tab_seq;
    if (current !== undefined && seq !== undefined && current <= seq) v.status = 'conflict';
    if (current !== undefined) seq = current;
    const n = duration(f);
    const elapsed = Date.parse(f.occurred_at) - Date.parse(v.start.occurred_at);
    if (n === null || n > elapsed + 1 || n < (floor ?? 0) || v.terminal || elapsed < 0) {
      v.status = 'conflict';
      continue;
    }
    if (evidence === 'checkpoint') floor = n;
    else v.terminal = f;
  }
  if (v.status === 'conflict') {
    v.terminal = undefined;
    return;
  }
  if (v.terminal) {
    const reason = v.terminal.properties.leave_reason;
    v.status =
      v.continuation || reason === 'identity_change' || reason === 'session_rotate'
        ? 'interrupted'
        : 'complete';
    v.duration_ms = duration(v.terminal);
  } else if (floor !== null) {
    v.status = 'lower_bound';
    v.duration_ms = floor;
  }
}
export function group<T>(items: T[], index: (item: T) => string | null) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = index(item);
    if (id === null) continue;
    const values = groups.get(id);
    if (values) values.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}
export function reconstruct(
  facts: Fact[],
  rules: VisitRules,
  defs: Definitions,
  from: number,
  to: number,
  asOf: number,
) {
  const identify = pageDirectory(defs);
  const visits: Visit[] = [];
  const index = new Map<string, Visit>();
  const starts = new Set<Fact>();
  const inWindow = (f: Fact) => Date.parse(f.occurred_at) >= from && Date.parse(f.occurred_at) < to;
  for (const f of facts) {
    if (!isVisitStart(f, rules)) continue;
    starts.add(f);
    const id = key(f);
    const previous = id && index.get(id);
    const continuation = f.name === 'page_segment';
    if (previous) {
      previous.status = 'conflict';
      if (previous.continuation === continuation) {
        const order = compareTab(previous.start, f) || previous.start.id.localeCompare(f.id);
        if (order <= 0) continue;
      } else if (continuation) continue;
    }
    const page = identify(f);
    const v: Visit = {
      start: f,
      page,
      continuation,
      subject: subject(f),
      session: session(f),
      related: [],
      duration_ms: null,
      status: previous || page.mapping === 'conflict' ? 'conflict' : 'unknown',
      entry: false,
      last: false,
    };
    if (id) index.set(id, v);
    else visits.push(v);
  }
  for (const visit of index.values()) visits.push(visit);
  const byView = group(visits, (v) => v.start.context?.page_view_id ?? null);
  visits.sort(
    (a, b) =>
      a.start.occurred_at.localeCompare(b.start.occurred_at) ||
      (a.start.context?.tab_id ?? '').localeCompare(b.start.context?.tab_id ?? '') ||
      compareTab(a.start, b.start),
  );
  const orphan: { start: Fact; page: Visit['page']; duration: number }[] = [];
  const unassigned: Fact[] = [];
  for (const f of facts) {
    if (starts.has(f)) continue;
    const id = key(f);
    const candidates =
      f.source === 'server' && f.context?.page_view_id && f.actor?.startsWith('u:')
        ? byView.get(f.context.page_view_id)
        : undefined;
    const serverView = candidates?.length === 1 ? candidates[0] : undefined;
    const v = f.source === 'server' ? serverView : id ? index.get(id) : undefined;
    const evidence = durationEvidence(f, rules);
    if (
      !v ||
      v.subject !== subject(f) ||
      (!serverView && v.session !== session(f)) ||
      (serverView &&
        (v.status === 'conflict' ||
          (f.context?.session_id && f.context.session_id !== v.start.context?.session_id) ||
          Date.parse(f.occurred_at) - Date.parse(v.start.occurred_at) >
            defs.timeout_seconds * 1000))
    ) {
      if (inWindow(f)) {
        if (evidence === 'leave') {
          const n = duration(f);
          if (n !== null) orphan.push({ start: f, page: identify(f), duration: n });
        } else if (!evidence) unassigned.push(f);
      }
      continue;
    }
    const ctx = f.context,
      a = v.start.context;
    if (
      (ctx?.content_id && ctx.content_id !== a?.content_id) ||
      (ctx?.page_key && ctx.page_key !== a?.page_key) ||
      (!serverView && ctx?.route && ctx.route !== a?.route) ||
      (!serverView && ctx?.page_url && ctx.page_url !== a?.page_url) ||
      (serverView ? f.occurred_at < v.start.occurred_at : !precedes(v.start, f))
    ) {
      if (evidence) v.status = 'conflict';
      if (inWindow(f)) unassigned.push(f);
      continue;
    }
    v.related.push(f);
  }
  for (const v of visits) {
    reconcile(v, rules);
    const end = v.terminal;
    if (end)
      v.related = v.related.filter((f) => {
        if (f.source !== 'browser' || f === end || precedes(f, end)) return true;
        if (inWindow(f)) unassigned.push(f);
        return false;
      });
    const latest = v.related.findLast(
      (f) =>
        f.source === 'browser' && f.context?.page_url === v.page.page_url && f.context?.page_title,
    );
    if (latest)
      v.page = identify({
        ...v.start,
        context: { ...v.start.context, page_title: latest.context!.page_title },
      });
  }
  const sessions = new Map<
    string,
    {
      visits: Visit[];
      mature: boolean;
      anchored: boolean;
      bounce: boolean | null;
      last_activity: string;
      status: string;
      logout_at?: string;
    }
  >();
  const timeout = defs.timeout_seconds * 1000;
  const watermark = defs.grace_seconds === undefined ? null : asOf - defs.grace_seconds * 1000;
  for (const [id, items] of group(visits, (v) => v.session)) {
    const real = items.filter((v) => !v.continuation);
    const activity = items
      .flatMap((v) => [
        v.start,
        ...v.related.filter((f) => f.source === 'browser' && isAction(f, defs)),
      ])
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    const last = activity.at(-1)!;
    const logout = activity.find((f) => defs.actions[f.name] === 'logout');
    const mature =
      !!logout || (watermark !== null && Date.parse(last.occurred_at) + timeout <= watermark);
    const atStart = real[0];
    const atEnd = real.at(-1);
    const anchored = !!atStart && inWindow(atStart.start);
    if (anchored) atStart.entry = true;

    for (const tab of group(real, (v) => v.start.context?.tab_id ?? null).values()) {
      tab.sort((a, b) => compareTab(a.start, b.start));
      for (let i = 1; i < tab.length; i++) {
        const prior = tab[i - 1]!,
          next = tab[i]!;
        if (
          prior.status !== 'conflict' &&
          next.status !== 'conflict' &&
          compareTab(prior.start, next.start) < 0 &&
          prior.status !== 'interrupted'
        ) {
          prior.next = next;
          next.previous = prior;
        }
      }
    }
    const status = logout
      ? 'logout'
      : mature
        ? 'inferred_timeout'
        : watermark === null
          ? 'unknown'
          : 'observing';
    const eligible =
      !!atStart &&
      atStart.entry &&
      mature &&
      items.every(
        (v) =>
          !v.continuation &&
          v.status !== 'interrupted' &&
          v.status !== 'conflict' &&
          (v.start.sample_rate ?? 1) === 1,
      );
    if (eligible && atEnd) atEnd.last = true;
    const bounce = eligible ? real.length === 1 && !activity.some((f) => isAction(f, defs)) : null;
    sessions.set(id, {
      anchored,
      visits: items,
      mature,
      bounce,
      last_activity: last.occurred_at,
      status,
      logout_at: logout?.occurred_at,
    });
  }
  return {
    visits,
    sessions,
    orphan,
    unassigned,
    inWindow,
    watermark,
    engaged_ms: defs.engaged_seconds ? defs.engaged_seconds * 1000 : null,
  };
}
export type JourneyModel = ReturnType<typeof reconstruct>;
