import { controlKey } from '../../protocol/src/page-measurements.js';
import type { OperationalFact as Fact } from '../../storage-contract/src/index.js';
import { navigationWindowMs, validPageTitle } from '../../protocol/src/page.js';
import { group, leaveReason, type JourneyModel, type Visit } from './visits.js';
import { ratio } from './revenue.js';

function text(v: unknown) {
  return validPageTitle(v) ? v : undefined;
}
function number(v: unknown) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}
function control(f: Fact) {
  const p = f.properties;
  return {
    element_id: text(p.element_id),
    label: text(p.element_name) ?? text(p.element_id) ?? f.name,
    position: number(p.position),
    region: text(p.region),
  };
}
function browser(f: Fact) {
  return f.source === 'browser' && f.kind === 'event';
}
type Transition = {
  source: Visit;
  click: Fact;
  target: Visit;
  status: 'confirmed' | 'inferred';
  type: string;
  duration_ms: number;
};
function describe(t: Transition) {
  return {
    ...control(t.click),
    source: t.source.page.title,
    target: t.target.page.title,
    type: t.type,
    status: t.status,
    duration_ms: t.duration_ms,
  };
}
function transitions(model: JourneyModel) {
  const arrivals = new Map<Visit, Transition>();
  const destinations = new Map<Fact, Transition>();
  const failed = new Set<Fact>();
  const clicks = new Map<string, { source: Visit; click: Fact }>();
  const references = group(model.visits, (v) => reference(v.start));
  function reference(f: Fact) {
    const id = textId(f.properties.trigger_event_id);
    return id ? JSON.stringify([f.service, id]) : null;
  }
  function textId(id: unknown) {
    return typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
      ? id
      : null;
  }
  for (const source of model.visits) {
    if (
      !source.subject ||
      !source.session ||
      source.status === 'conflict' ||
      !source.start.context?.page_view_id
    )
      continue;
    for (const f of source.related) {
      if (!browser(f)) continue;
      if (f.name === 'element_click' && textId(f.properties.navigation_id))
        clicks.set(JSON.stringify([f.service, f.id]), { source, click: f });
      if (f.name === 'navigation_failed') {
        const item = clicks.get(reference(f) ?? '');
        if (
          item?.source === source &&
          item.click.properties.navigation_id === f.properties.navigation_id &&
          Date.parse(f.occurred_at) - Date.parse(item.click.occurred_at) <= navigationWindowMs
        )
          failed.add(item.click);
      }
    }
  }
  for (const [id, items] of references) {
    const pair = clicks.get(id);
    if (!pair || items.length !== 1 || failed.has(pair.click)) continue;
    const { source, click } = pair;
    const target = items[0]!;
    const p = target.start.properties,
      c = click.properties;
    const type = p.navigation_type;
    const duration_ms = Date.parse(target.start.occurred_at) - Date.parse(click.occurred_at);
    const a = source.start.context,
      b = target.start.context;
    if (
      !a?.tab_id ||
      !b?.tab_id ||
      !b.page_view_id ||
      !target.session ||
      target.status === 'conflict' ||
      target.continuation ||
      source === target ||
      source.start.service !== target.start.service ||
      source.subject !== target.subject ||
      a.device_id !== b.device_id ||
      source.start.epoch !== target.start.epoch ||
      a.page_view_id !== p.source_page_view_id ||
      !text(c.element_id) ||
      c.element_id !== p.trigger_element_id ||
      c.navigation_id !== p.navigation_id ||
      duration_ms < 0 ||
      duration_ms > navigationWindowMs ||
      typeof type !== 'string' ||
      !['click', 'link', 'new_tab', 'document'].includes(type)
    )
      continue;
    if (type === 'new_tab') {
      if (a.tab_id === b.tab_id || !a.device_id || c.navigation_target !== 'new_tab') continue;
    } else if (
      source.session !== target.session ||
      a.tab_id !== b.tab_id ||
      c.navigation_target === 'new_tab' ||
      (source.next && source.next !== target) ||
      (click.context?.tab_seq !== undefined &&
        b.tab_seq !== undefined &&
        click.context.tab_seq >= b.tab_seq)
    )
      continue;
    const from = source.page.page_url;
    const to = target.page.page_url && new URL(target.page.page_url);
    if (from && to && new URL(from).origin !== to.origin) continue;
    if (
      (type !== 'click' || c.href_path !== undefined || c.href_host !== undefined) &&
      (!from || !to || to.host !== c.href_host || to.pathname !== c.href_path)
    )
      continue;
    const t: Transition = {
      source,
      click,
      target,
      type,
      status: type === 'click' ? 'confirmed' : 'inferred',
      duration_ms,
    };
    arrivals.set(target, t);
    destinations.set(click, t);
  }
  return { arrivals, destinations, failed };
}
function signals(v: Visit, inWindow: JourneyModel['inWindow'], impressions?: WeakSet<Fact>) {
  let depth: number | undefined,
    stalls = 0,
    blocked_ms = 0,
    api_errors = 0,
    api_count = 0,
    slowest_ms = 0,
    load_errors = 0,
    friction = 0,
    skipped = 0;
  const recent = new Map<string, number[]>();
  const seen = new Set<string>();
  for (const f of v.related) {
    if (!browser(f) || !inWindow(f)) continue;
    const p = f.properties;
    const ms = number(p.duration_ms);
    if (f.name === 'scroll_depth' && typeof p.depth === 'number' && p.depth >= 0 && p.depth <= 100)
      depth = Math.max(depth ?? 0, p.depth);
    if (f.name === 'ui_stall' && ms !== undefined) {
      stalls++;
      blocked_ms += ms;
    }
    if (f.name === 'api_timing' && ms !== undefined) {
      api_count++;
      if ((number(p.status_code) ?? 0) >= 400) api_errors++;
      slowest_ms = Math.max(ms, slowest_ms);
    }
    if (f.name === 'page_load_failure' || f.name === 'resource_failure') load_errors++;
    if (f.name === 'rage_click' || f.name === 'dead_click') friction++;
    if (f.name === 'journey_limit') skipped += number(p.skipped) ?? 0;
    if (
      impressions &&
      v.status !== 'conflict' &&
      v.start.context?.page_view_id &&
      f.name === 'element_expose'
    ) {
      const key = controlKey(p);
      if (key && !seen.has(key)) {
        seen.add(key);
        impressions.add(f);
      }
    }
    if (f.name === 'element_click' && text(p.element_id)) {
      const id = controlKey(p)!;
      const at = Date.parse(f.occurred_at);
      const times = (recent.get(id) ?? []).filter((t) => at - t <= 1000);
      times.push(at);
      if (times.length >= 3) {
        friction++;
        times.length = 0;
      }
      recent.set(id, times);
    }
  }
  return {
    depth,
    stalls,
    blocked_ms,
    api_count,
    api_errors,
    slowest_ms: api_count ? slowest_ms : null,
    load_errors,
    friction,
    skipped,
  };
}
function predecessors(visits: Visit[], arrivals: Map<Visit, Transition>) {
  const parents = new Map<Visit, Visit>();
  const roots = new Map<Visit, Visit>();
  const previous = new Map<string, Visit>();
  for (const v of visits) {
    const b = v.start.context;
    if (!v.session || !v.subject || !b?.tab_id) continue;
    const key = JSON.stringify([v.session, b.tab_id]);
    const prior = previous.get(key);
    previous.set(key, v);
    const direct = arrivals.get(v);
    if (direct) {
      parents.set(v, direct.source);
      continue;
    }
    const p = v.start.properties;
    if (
      !prior ||
      v.status === 'conflict' ||
      prior.status === 'conflict' ||
      !b.device_id ||
      !b.page_view_id ||
      !p.source_page_view_id ||
      p.source_page_view_id !== prior.start.context?.page_view_id ||
      (b.tab_seq !== undefined &&
        prior.terminal?.context?.tab_seq !== undefined &&
        b.tab_seq <= prior.terminal.context.tab_seq)
    )
      continue;
    const samePage =
      v.page.page_url === prior.page.page_url &&
      v.page.page_key === prior.page.page_key &&
      v.page.content_id === prior.page.content_id &&
      v.page.route === prior.page.route;
    const end = prior.terminal;
    if (!end) continue;
    const gap = Date.parse(v.start.occurred_at) - Date.parse(end.occurred_at);
    if (gap < 0 || gap > navigationWindowMs) continue;
    if (v.continuation) {
      if (
        samePage &&
        (v.page.page_key || v.page.page_url) &&
        leaveReason(end) === 'identity_change' &&
        p.segment_reason === 'login' &&
        b.user_id &&
        !prior.start.context?.user_id &&
        v.start.actor?.startsWith('u:')
      ) {
        parents.set(v, prior);
        roots.set(v, prior);
      }
    } else if (
      leaveReason(end) === 'pagehide' &&
      !p.trigger_event_id &&
      (p.navigation_type === 'document' ||
        p.navigation_type === 'history' ||
        (p.navigation_type === 'reload' && samePage))
    )
      parents.set(v, prior);
  }
  return { parents, roots };
}
export function journeyFlow(
  model: JourneyModel,
  asOf: number,
  converted: Set<Visit> | undefined,
  isAction: (f: Fact) => boolean,
) {
  const { arrivals, destinations, failed } = transitions(model);
  const { parents, roots } = predecessors(model.visits, arrivals);
  function combined(visits: Visit[]) {
    const parts = new Map<Visit, Visit>();
    for (const v of visits) {
      const root = roots.get(v);
      if (root) parts.set(root, v);
    }
    return (v: Visit) => {
      const part = parts.get(v);
      return part ? { ...v, related: [...v.related, ...part.related] } : v;
    };
  }
  const credited = new Set<Visit>();
  const assisted = new Set<Visit>();
  for (const visit of converted ?? []) {
    const landing = roots.get(visit) ?? visit;
    credited.add(landing);
    let current: Visit | undefined = landing;
    while (current && !assisted.has(current)) {
      assisted.add(current);
      const via: Transition | undefined = arrivals.get(current);
      current = via?.status === 'confirmed' ? (roots.get(via.source) ?? via.source) : undefined;
    }
  }
  const lastActions = new Map<Visit, string[]>();
  for (const session of model.sessions.values()) {
    const last = session.visits.find((v) => v.last);
    if (!last) continue;
    const actions = session.visits.flatMap((v) =>
      v.related.filter((f) => browser(f) && model.inWindow(f) && isAction(f)),
    );
    actions.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    if (actions.length)
      lastActions.set(
        last,
        actions.slice(-3).map((f) => (f.name === 'element_click' ? control(f).label : f.name)),
      );
  }
  const impressions = new WeakSet<Fact>();
  const metrics = new Map(model.visits.map((v) => [v, signals(v, model.inWindow, impressions)]));
  function destination(f: Fact) {
    const t = destinations.get(f);
    if (t) return describe(t);
    if (failed.has(f)) return { status: 'failed' };
    if (browser(f) && f.name === 'element_click' && f.properties.navigation_target)
      return {
        status: Date.parse(f.occurred_at) + navigationWindowMs > asOf ? 'observing' : 'unobserved',
      };
  }
  function details(v: Visit) {
    const arrival = arrivals.get(roots.get(v) ?? v);
    const type = v.start.properties.navigation_type;
    return {
      arrival: arrival ? describe(arrival) : undefined,
      signals: metrics.get(v),
      navigation_type: text(type),
      unmatched: !!v.start.properties.trigger_event_id && !arrival,
    };
  }
  function overview(visits: Visit[]) {
    let clicks = 0,
      exposures = 0,
      arrived = 0,
      inferred = 0,
      failed = 0,
      unobserved = 0,
      observing = 0,
      unmatched = 0,
      stalls = 0,
      api_errors = 0,
      load_errors = 0,
      friction = 0,
      skipped = 0,
      missing_controls = 0,
      checked = 0,
      missing_clicks = 0,
      sdk_drops = 0;
    for (const v of visits) {
      const expected = number(v.terminal?.properties.journey_clicks);
      if (expected !== undefined) {
        checked++;
        sdk_drops += number(v.terminal?.properties.journey_drops) ?? 0;
        missing_clicks += Math.max(
          0,
          expected - v.related.filter((f) => browser(f) && f.name === 'element_click').length,
        );
      }
      const m = metrics.get(v)!;
      stalls += m.stalls;
      api_errors += m.api_errors;
      load_errors += m.load_errors;
      friction += m.friction;
      skipped += m.skipped;
      if (v.start.properties.trigger_event_id && !arrivals.has(v)) unmatched++;
      for (const f of v.related) {
        if (!browser(f) || !model.inWindow(f)) continue;
        if (impressions.has(f)) exposures++;
        if (f.name !== 'element_click') continue;
        clicks++;
        if (!text(f.properties.element_id)) missing_controls++;
        switch (destination(f)?.status) {
          case 'confirmed':
            arrived++;
            break;
          case 'inferred':
            inferred++;
            break;
          case 'failed':
            failed++;
            break;
          case 'unobserved':
            unobserved++;
            break;
          case 'observing':
            observing++;
            break;
        }
      }
    }
    return {
      clicks,
      exposures,
      arrived,
      inferred,
      failed,
      unobserved,
      observing,
      unmatched,
      stalls,
      api_errors,
      load_errors,
      friction,
      skipped,
      missing_controls,
      checked,
      missing_clicks,
      sdk_drops,
    };
  }
  function report(views: Visit[]) {
    const join = combined(views);
    function row(source: Visit, f: Fact) {
      return {
        ...control(f),
        source: source.page.title,
        exposures: 0,
        clicks: 0,
        confirmed: 0,
        inferred: 0,
        failed: 0,
        unobserved: 0,
        observing: 0,
        converted: 0,
        assisted: 0,
      };
    }
    type RecordRow = ReturnType<typeof row>;
    const exits = new Map<string, RecordRow>(),
      entries = new Map<string, RecordRow>();
    function find(map: Map<string, RecordRow>, source: Visit, f: Fact) {
      const key = JSON.stringify([
        source.start.service,
        source.page.page_key,
        source.page.page_url,
        source.page.content_id,
        controlKey(f.properties),
      ]);
      let bucket = map.get(key);
      if (!bucket) {
        bucket = row(source, f);
        map.set(key, bucket);
      }
      return bucket;
    }
    const paths = new Map<string, { group: string; from: string; to: string; count: number }>();
    const pathTotals = new Map<string, number>();
    const tails = new Map<string, number>();
    let depth_count = 0,
      depth_sum = 0,
      deep = 0;
    const experiences = new Map<
      string,
      { label: string; views: number; last: number; eligible: number }
    >();
    function experience(label: string, v: Visit) {
      const bucket = experiences.get(label) ?? { label, views: 0, last: 0, eligible: 0 };
      bucket.views++;
      if (v.last) bucket.last++;
      if (v.session && model.sessions.get(v.session)?.bounce != null) bucket.eligible++;
      experiences.set(label, bucket);
    }
    for (const v of views) {
      if (v.status === 'conflict') continue;
      if (!v.continuation) {
        const arrival = arrivals.get(v);
        if (arrival) {
          const entry = find(entries, arrival.source, arrival.click);
          entry[arrival.status]++;
          if (arrival.status === 'confirmed' && credited.has(v)) entry.converted++;
          if (arrival.status === 'confirmed' && assisted.has(v)) entry.assisted++;
        }
        const full = join(v);
        const m = full === v ? metrics.get(v)! : signals(full, model.inWindow);
        if (m.depth !== undefined) {
          depth_count++;
          depth_sum += m.depth;
          if (m.depth >= 75) deep++;
        }
        experience('全部', v);
        if (m.load_errors) experience('加载失败', v);
        if (m.stalls) experience('主线程长任务', v);
        if (m.api_errors) experience('接口错误', v);
        if (m.slowest_ms !== null && m.slowest_ms >= 1000) experience('接口耗时 ≥ 1 秒', v);
        if (m.friction) experience('异常点击', v);
        const path = {
          group: v.start.actor?.startsWith('u:')
            ? '账号'
            : v.start.actor?.startsWith('d:')
              ? '匿名设备'
              : '其他',
          from: v.page.label,
          to: v.next?.page.label ?? (v.last ? '末页' : '去向未知'),
        };
        const pathKey = JSON.stringify([path.group, path.from]);
        pathTotals.set(pathKey, (pathTotals.get(pathKey) ?? 0) + 1);
        const key = JSON.stringify(path);
        const bucket = paths.get(key) ?? { ...path, count: 0 };
        bucket.count++;
        paths.set(key, bucket);
      }
      const actions = lastActions.get(v) ?? [];
      for (const f of v.related) {
        if (!browser(f) || !model.inWindow(f)) continue;

        if ((f.name !== 'element_click' && !impressions.has(f)) || !text(f.properties.element_id))
          continue;
        const exit = find(exits, v, f);
        if (f.name === 'element_expose') {
          exit.exposures++;
          continue;
        }
        exit.clicks++;
        const status = destination(f)?.status;
        if (
          status === 'confirmed' ||
          status === 'inferred' ||
          status === 'unobserved' ||
          status === 'observing' ||
          status === 'failed'
        )
          exit[status]++;
        const dest = destinations.get(f);
        if (dest?.status === 'confirmed' && credited.has(dest.target)) exit.converted++;
        if (dest?.status === 'confirmed' && assisted.has(dest.target)) exit.assisted++;
      }
      if (v.last && actions.length) {
        const tail = actions.slice(-3).join(' → ');
        tails.set(tail, (tails.get(tail) ?? 0) + 1);
      }
    }
    function rank(map: Map<string, RecordRow>, entry: boolean) {
      return [...map.values()]
        .sort((a, b) =>
          entry
            ? b.confirmed + b.inferred - a.confirmed - a.inferred
            : b.clicks - a.clicks || b.exposures - a.exposures,
        )
        .slice(0, 30)
        .map((r) => ({
          ...r,
          converted: converted ? r.converted : null,
          assisted: converted ? r.assisted : null,
          conversion_rate: converted ? ratio(r.converted, r.confirmed) : null,
        }));
    }
    return {
      ...overview(views),
      exits: rank(exits, false),
      entries: rank(entries, true),
      depth_count,
      depth_avg: ratio(depth_sum, depth_count),
      deep,
      paths: [...paths.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 50)
        .map((p) => ({
          ...p,
          share: ratio(p.count, pathTotals.get(JSON.stringify([p.group, p.from]))!),
        })),
      tails: [...tails]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([sequence, count]) => ({ sequence, count })),
      experiences: [...experiences.values()].map((m) => ({
        ...m,
        rate: ratio(m.last, m.eligible),
      })),
    };
  }
  return { destination, details, overview, report, parents, combined };
}
