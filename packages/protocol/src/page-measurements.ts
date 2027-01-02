import { pageRole, pageRules, type VisitRules } from './page.js';
import type { EventContext } from './types.js';
import { createVitalSamples } from './web-vitals.js';

type Fields = Record<string, unknown>;

export interface Moment {
  at: number;
  sequence?: number;
}

function precedes(a: Moment, b: Moment) {
  return (
    a.at <= b.at &&
    (a.sequence === undefined || b.sequence === undefined || a.sequence < b.sequence)
  );
}

const eventDetails = new Set([
  'duration_ms',
  'visible_ratio',
  'navigation_id',
  'navigation_target',
  'href_path',
  'href_host',
  'text',
  'element_name',
  'tag',
]);

export function controlKey(properties: Fields) {
  if (typeof properties.element_id !== 'string' || !properties.element_id) return;
  return JSON.stringify(
    Object.keys(properties)
      .filter((key) => !eventDetails.has(key))
      .sort()
      .map((key) => [key, properties[key]]),
  );
}

export function createPageMeasurements() {
  const samples = createVitalSamples();
  const exposures: { fields: Fields; clicked: boolean }[] = [];
  const unmatched: Fields[] = [];
  function visit(id: string, continuation: boolean) {
    const seen = new Map<string, { slot: (typeof exposures)[number]; first: Moment }>();
    return (name: string, fields: Fields, time: Moment) => {
      if (name !== 'element_click' && name !== 'element_expose') {
        if (!continuation) samples.add(id, name, fields, time);
        return;
      }
      const key = controlKey(fields);
      if (!key) return;
      const impression = seen.get(key);
      if (name === 'element_expose') {
        if (!impression) {
          const slot = { fields, clicked: false };
          seen.set(key, { slot, first: time });
          exposures.push(slot);
        } else if (impression.first.at === time.at && impression.first.sequence === undefined)
          impression.first = time;
        return;
      }
      if (
        impression &&
        precedes(impression.first, time) &&
        (impression.first.at < time.at ||
          (impression.first.sequence !== undefined && time.sequence !== undefined))
      )
        impression.slot.clicked = true;
      else unmatched.push(fields);
    };
  }
  return { visit, exposures, unmatched, summary: samples.summary };
}

type PageContext = Pick<EventContext, 'content_id' | 'page_key' | 'route' | 'page_url'>;

export function matchesPage(start?: PageContext, item?: PageContext, server = false) {
  return !(
    (item?.content_id && item.content_id !== start?.content_id) ||
    (item?.page_key && item.page_key !== start?.page_key) ||
    (!server && item?.route && item.route !== start?.route) ||
    (!server && item?.page_url && item.page_url !== start?.page_url)
  );
}
type Start = Moment & { name: string; id: string };
function comparePageStarts(a: Start, b: Start) {
  return (
    Number(a.name === 'page_segment') - Number(b.name === 'page_segment') ||
    a.at - b.at ||
    (a.sequence ?? 0) - (b.sequence ?? 0) ||
    a.id.localeCompare(b.id)
  );
}

export function pageSession(
  service: string,
  context?: Pick<EventContext, 'device_id' | 'session_id'>,
) {
  return context?.session_id
    ? JSON.stringify([service, context.device_id, context.session_id])
    : undefined;
}

function pageIdentity(session?: string, tab?: string, view?: string) {
  return session && tab && view ? JSON.stringify([session, tab, view]) : null;
}

interface Observation extends Start {
  context?: PageContext;
  session?: string;
  view?: string;
  tab?: string;
  user?: string;
  epoch?: string;
  kind?: string;
  pageConflict?: boolean;
  properties: Fields;
}

interface PageVisit<T> {
  start: T;
  key: string | null;
  conflict: boolean;
  related: T[];
  terminal?: T;
  floor: number | null;
}

export function assignPageVisits<T extends Observation>(
  rows: readonly T[],
  rules: VisitRules,
  detached?: (row: T, orphanKey?: string | null) => void,
) {
  const role = (row: T) =>
    row.kind === undefined || row.kind === 'event' ? pageRole(row.name, rules) : undefined;
  const keyed = new Map<string, PageVisit<T>>();
  const visits: PageVisit<T>[] = [];
  const key = (row: T) => pageIdentity(row.session, row.tab, row.view);
  for (const row of rows) {
    const type = role(row);
    if (type !== 'view' && type !== 'segment') continue;
    const id = key(row);
    const prior = id && keyed.get(id);
    if (prior) {
      prior.conflict = true;
      if (comparePageStarts(row, prior.start) < 0) prior.start = row;
      continue;
    }
    const visit: PageVisit<T> = {
      key: id,
      start: row,
      conflict: !!row.pageConflict,
      related: [],
      floor: null,
    };
    if (id) keyed.set(id, visit);
    visits.push(visit);
  }
  for (const row of rows) {
    const type = role(row);
    if (type === 'view' || type === 'segment') continue;
    const id = key(row);
    const v = id && keyed.get(id);
    if (!v || row.user !== v.start.user || (row.epoch ?? '0') !== (v.start.epoch ?? '0')) {
      if (type !== 'checkpoint') detached?.(row, type === 'leave' ? id : undefined);
      continue;
    }
    if (!matchesPage(v.start.context, row.context) || !precedes(v.start, row)) {
      if (type === 'leave' || type === 'checkpoint') v.conflict = true;
      detached?.(row);
      continue;
    }
    v.related.push(row);
  }
  const order = (row: T) => row.sequence ?? (role(row) === 'leave' ? Infinity : 0);
  function bound(row: T) {
    const ms = row.properties.duration_ms;
    return role(row) === 'checkpoint' && typeof ms === 'number' ? ms : 0;
  }
  for (const v of visits) {
    v.related.sort((a, b) => a.at - b.at || order(a) - order(b) || bound(a) - bound(b));
    if (v.conflict) continue;
    let seq = v.start.sequence;
    for (const row of v.related) {
      const type = role(row);
      if (type !== 'leave' && type !== 'checkpoint') continue;
      const duration = row.properties.duration_ms;
      if (
        (row.sequence !== undefined && seq !== undefined && row.sequence <= seq) ||
        typeof duration !== 'number' ||
        !Number.isSafeInteger(duration) ||
        duration < (v.floor ?? 0) ||
        duration > row.at - v.start.at + 1 ||
        v.terminal
      ) {
        v.conflict = true;
        v.terminal = undefined;
        v.floor = null;
        break;
      }
      seq = row.sequence ?? seq;
      if (type === 'leave') v.terminal = row;
      else v.floor = duration;
    }
    const terminal = v.terminal;
    if (terminal)
      v.related = v.related.filter((row) => {
        if (row === terminal || precedes(row, terminal)) return true;
        detached?.(row);
        return false;
      });
  }
  return visits;
}

export function pageMeasurements(
  rows: readonly Observation[],
  rules: VisitRules = pageRules(),
  from = -Infinity,
  to = Infinity,
) {
  const measurements = createPageMeasurements();
  const views = new Set<string>();
  for (const { start, key, related, conflict } of assignPageVisits(rows, rules)) {
    if (start.at < from || start.at >= to) continue;
    const continuation = start.name === 'page_segment';
    if (!continuation) views.add(start.id);
    if (!key || conflict) continue;
    const add = measurements.visit(key, continuation);
    for (const row of related) {
      if (row.at >= from && row.at < to) add(row.name, row.properties, row);
    }
  }
  return {
    views,
    exposures: measurements.exposures,
    unmatched: measurements.unmatched,
    performance: measurements.summary(),
  };
}
