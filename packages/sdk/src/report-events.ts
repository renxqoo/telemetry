import { channels } from './browser/attribution.js';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  collectReportEvidence,
  matchesReportEvidence,
  type ReportLink,
  inReportSnapshot,
  validReportPeriod,
  type ReportPeriod,
} from '../../protocol/src/report-period.js';
import { pageMeasurements, pageSession } from '../../protocol/src/page-measurements.js';
import { pageRules, type VisitRules } from '../../protocol/src/page.js';

export type { ReportPeriod, ReportLink, VisitRules };
const instant = z.iso.datetime({ offset: true });
export function reportTimestamp(input: unknown) {
  const parsed = instant.safeParse(input);
  if (!parsed.success) return null;
  const value = Date.parse(parsed.data);
  return Number.isFinite(value) ? value : null;
}
function timestamp(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const parsed = reportTimestamp(value);
  if (parsed === null) throw Error('Invalid reporting period');
  return parsed;
}
export function parseReportPeriod(
  values: { from?: string; to?: string; 'as-of'?: string },
  now: number,
  defaultWindowMs: number,
) {
  const to = timestamp(values.to, now);
  const from = timestamp(values.from, to - defaultWindowMs);
  const asOf = values['as-of'] === undefined ? undefined : timestamp(values['as-of'], to);
  if (!validReportPeriod({ from, to, asOf })) throw Error('Invalid reporting period');
  return { from, to, asOf };
}
const event = z.object({
  id: z.string().min(1),
  kind: z.literal('event'),
  actor: z.string().optional(),
  epoch: z.string().optional(),
  page_conflict: z.boolean().optional(),
  release: z.string().optional(),
  environment: z.string().min(1),
  source: z.enum(['browser', 'server']),
  service: z.string().min(1),
  name: z.string(),
  occurred_at: z.string(),
  received_at: z.string(),
  sample_rate: z.number().nullish(),
  truncated: z.boolean().nullish(),
  context: z
    .object({
      user_id: z.string().optional(),
      device_id: z.string().optional(),
      session_id: z.string().optional(),
      page_view_id: z.string().optional(),
      tab_id: z.string().optional(),
      route: z.string().optional(),
      page_key: z.string().optional(),
      content_id: z.string().optional(),
      page_url: z.string().optional(),
      tab_seq: z.number().int().positive().optional(),
    })
    .default({}),
  properties: z.record(z.string(), z.unknown()).nullish(),
});
export type ReportEvent = ReturnType<ReturnType<typeof createReportParser>>;
export function createReportParser(
  environment: string,
  sources: readonly { service: string; source: 'browser' | 'server' }[],
  timestamps: readonly string[] = [],
) {
  return (raw: unknown) => {
    const result = event.safeParse(raw);
    if (!result.success) throw Error('Invalid event envelope');
    const e = result.data;
    const at = reportTimestamp(e.occurred_at);
    const received = reportTimestamp(e.received_at);
    if (
      at === null ||
      received === null ||
      e.environment !== environment ||
      !sources.some((i) => i.source === e.source && i.service === e.service)
    )
      throw Error('Invalid event scope or timestamp');
    const c = e.context;
    const p = e.properties ?? {};
    for (const key of timestamps) {
      if (!Object.hasOwn(p, key)) continue;
      const ms = reportTimestamp(p[key]);
      if (ms !== null) p[key] = new Date(ms).toISOString();
    }
    return {
      id: e.id,
      service: e.service,
      release: e.release && /^[a-zA-Z0-9._-]{1,128}$/.test(e.release) ? e.release : 'unknown',
      at,
      received,
      server: e.source === 'server',
      name: e.name,
      p,
      actor: e.actor,
      epoch: e.epoch,
      pageConflict: e.page_conflict,
      user: c.user_id,
      hasDevice: !!c.device_id,
      session: pageSession(e.service, c),
      context: {
        route: c.route,
        page_key: c.page_key,
        content_id: c.content_id,
        page_url: c.page_url,
      },
      view: c.page_view_id,
      tab: c.tab_id,
      sequence: c.tab_id ? c.tab_seq : undefined,
      partial: !!e.truncated || (e.sample_rate ?? 1) !== 1,
    };
  };
}
function assertSameReportEvent(a: ReportEvent, b: ReportEvent) {
  if (
    a.service !== b.service ||
    a.server !== b.server ||
    a.user !== b.user ||
    a.actor !== b.actor ||
    a.epoch !== b.epoch ||
    a.pageConflict !== b.pageConflict ||
    a.release !== b.release ||
    a.at !== b.at ||
    a.name !== b.name ||
    a.session !== b.session ||
    a.view !== b.view ||
    a.tab !== b.tab ||
    a.sequence !== b.sequence ||
    !isDeepStrictEqual(a.context, b.context) ||
    !isDeepStrictEqual(a.p, b.p)
  )
    throw Error('Conflicting business facts');
}

function byOccurrence(a: ReportEvent, b: ReportEvent) {
  if (a.at !== b.at) return a.at - b.at;
  const left = a.tab ?? '',
    right = b.tab ?? '';
  if (left !== right) return left < right ? -1 : 1;
  return (
    (a.sequence ?? 0) - (b.sequence ?? 0) || a.received - b.received || a.id.localeCompare(b.id)
  );
}

function eventKey(row: ReportEvent) {
  return JSON.stringify([row.service, row.server, row.id]);
}

export function reportSnapshot(
  rows: ReportEvent[],
  period: ReportPeriod,
  links: readonly ReportLink[] = [],
) {
  if (!validReportPeriod(period)) throw Error('Invalid reporting period');
  const current = rows.filter((e) => inReportSnapshot(e, period));
  if (!links.length || rows.length === current.length) return current;
  const evidence = collectReportEvidence(current, links, (e) =>
    e.server
      ? { name: e.name, service: e.service, id: e.id, user: e.user, properties: e.p }
      : undefined,
  );
  return rows.filter(
    (e) =>
      inReportSnapshot(e, period) ||
      (e.server &&
        e.received < period.from &&
        matchesReportEvidence(evidence, e.name, e.service, e.id, e.user, e.p)),
  );
}

export function relatedReportEvents(
  snapshot: ReportEvent[],
  anchors: ReportEvent[],
  relations: (row: ReportEvent) => readonly string[],
) {
  const ids = new Set(anchors.map(eventKey));
  const keys = new Set(anchors.flatMap(relations));
  return snapshot.filter(
    (row) => ids.has(eventKey(row)) || relations(row).some((key) => keys.has(key)),
  );
}

export function reportAccount(event: ReportEvent) {
  return event.actor?.startsWith('u:') ? event.actor.slice(2) : event.user;
}

function sessionChannels(rows: ReportEvent[], views: Set<ReportEvent>) {
  const sessions = new Map<
    string,
    { accounts: Set<string>; epochs: Set<string>; logout: boolean }
  >();
  for (const row of rows) {
    if (!row.session || !row.hasDevice) continue;
    const entry = sessions.get(row.session) ?? {
      accounts: new Set<string>(),
      epochs: new Set<string>(),
      logout: false,
    };
    const account = reportAccount(row);
    if (account) entry.accounts.add(account);
    entry.epochs.add(row.epoch ?? '0');
    entry.logout ||= row.name === 'account_logout';
    sessions.set(row.session, entry);
  }
  const result = new Map<string, string>();
  for (const row of Array.from(views).sort(byOccurrence)) {
    const session = row.session;
    if (!session || result.has(session)) continue;
    const entry = sessions.get(session);
    if (!entry || entry.accounts.size !== 1 || entry.epochs.size !== 1 || entry.logout) continue;
    result.set(session, channels.find((c) => c === row.p.channel) ?? 'unknown');
  }
  return result;
}
export function uniqueReportEvents(
  rows: ReportEvent[],
  businessKey: (e: ReportEvent) => string | null,
) {
  const events = new Map<string, ReportEvent>();
  const business = new Map<string, ReportEvent>();
  const accepted: ReportEvent[] = [];
  for (const e of rows.toSorted((a, b) => a.received - b.received || a.id.localeCompare(b.id))) {
    const id = eventKey(e);
    const key = businessKey(e);
    const existing = events.get(id) ?? (key ? business.get(key) : undefined);
    if (existing) {
      assertSameReportEvent(existing, e);
      existing.partial ||= e.partial;
      events.set(id, existing);
      continue;
    }
    const item = { ...e };
    if (key) business.set(key, item);
    events.set(id, item);
    accepted.push(item);
  }
  return accepted.sort(byOccurrence);
}

export function reportPageMeasurements(
  rows: ReportEvent[],
  rules: VisitRules = pageRules(),
  comparison?: { snapshot: ReportEvent[]; period: ReportPeriod },
) {
  const viewNames = new Set(rules.view);
  const current = rows.filter((e) => !e.server);
  const period = comparison?.period;
  const outside =
    comparison?.snapshot.filter(
      (e) =>
        !e.server &&
        period &&
        ((e.at >= (period.pageFrom ?? period.from) && e.at < period.from) ||
          (e.at >= period.to && e.at < (period.pageTo ?? Infinity))),
    ) ?? [];
  const evidence = uniqueReportEvents(outside, () => null);
  const result = pageMeasurements(
    [...evidence, ...current].map((e) => ({
      id: eventKey(e),
      context: e.context,
      name: e.name,
      session: e.session,
      tab: e.tab,
      view: e.view,
      user: e.actor ?? e.user,
      epoch: e.epoch,
      pageConflict: e.pageConflict,
      at: e.at,
      sequence: e.sequence,
      properties: e.p,
    })),
    rules,
    period?.from,
    period?.to,
  );
  const views = new Set(current.filter((e) => result.views.has(eventKey(e))));
  const entries = new Set(views);
  if (period)
    for (const row of evidence)
      if (row.at < period.from && viewNames.has(row.name)) entries.add(row);
  return {
    ...result,
    viewNames,
    views,
    channels: sessionChannels([...evidence, ...current], entries),
  };
}
