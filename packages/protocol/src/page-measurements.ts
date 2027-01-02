import type { EventContext } from './types.js';
import { createVitalSamples } from './web-vitals.js';

type Fields = Record<string, unknown>;

export interface Moment {
  at: number;
  sequence?: number;
}

export function precedes(a: Moment, b: Moment) {
  return (
    a.at <= b.at &&
    (a.sequence === undefined || b.sequence === undefined || a.sequence < b.sequence)
  );
}

export function pageTimeline<T>(
  start: Moment,
  rows: readonly T[],
  evidence: (item: T) => (Moment & { leave: boolean; duration: unknown }) | undefined,
) {
  let floor: number | null = null;
  let seq = start.sequence;
  let terminal: T | undefined;
  for (const row of rows) {
    const item = evidence(row);
    if (!item) continue;
    const { sequence, duration } = item;
    if (sequence !== undefined && seq !== undefined && sequence <= seq) return null;
    if (sequence !== undefined) seq = sequence;
    const elapsed = item.at - start.at;
    if (
      typeof duration !== 'number' ||
      !Number.isSafeInteger(duration) ||
      duration < (floor ?? 0) ||
      duration > elapsed + 1 ||
      elapsed < 0 ||
      terminal !== undefined
    )
      return null;
    if (item.leave) terminal = row;
    else floor = duration;
  }
  return { terminal, floor };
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
export function comparePageStarts(a: Start, b: Start) {
  return (
    Number(a.name === 'page_segment') - Number(b.name === 'page_segment') ||
    a.at - b.at ||
    (a.sequence ?? 0) - (b.sequence ?? 0) ||
    a.id.localeCompare(b.id)
  );
}

export function pageIdentity(session?: string, tab?: string, view?: string) {
  return session && tab && view ? JSON.stringify([session, tab, view]) : null;
}

interface Observation extends Start {
  context?: PageContext;
  session?: string;
  view?: string;
  tab?: string;
  user?: string;
  properties: Fields;
}

export function pageMeasurements(rows: readonly Observation[]) {
  const measurements = createPageMeasurements();
  const groups = new Map<string, Observation[]>();
  const views = new Set<string>();
  for (const row of rows) {
    const id = pageIdentity(row.session, row.tab, row.view);
    if (!id) {
      if (row.name === 'page_viewed') views.add(row.id);
      continue;
    }
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  for (const [id, group] of groups) {
    const starts = group.filter((row) => row.name === 'page_viewed' || row.name === 'page_segment');
    const start = starts.sort(comparePageStarts)[0];
    if (start?.name === 'page_viewed') views.add(start.id);
    if (!start || starts.length !== 1) continue;
    const candidates = group.filter((row) => row !== start && row.user === start.user);
    const eligible = (row: Observation) =>
      matchesPage(start.context, row.context) && precedes(start, row);
    if (
      candidates.some(
        (row) => (row.name === 'page_leave' || row.name === 'page_checkpoint') && !eligible(row),
      )
    )
      continue;
    const related = candidates
      .filter(eligible)
      .sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0));
    const timeline = pageTimeline(start, related, (row) => {
      if (row.name !== 'page_leave' && row.name !== 'page_checkpoint') return;
      return {
        at: row.at,
        sequence: row.sequence,
        leave: row.name === 'page_leave',
        duration: row.properties.duration_ms,
      };
    });
    if (!timeline) continue;
    const add = measurements.visit(id, start.name === 'page_segment');
    for (const row of related) {
      if (timeline.terminal && !precedes(row, timeline.terminal)) continue;
      add(row.name, row.properties, row);
    }
  }
  return {
    views,
    exposures: measurements.exposures,
    unmatched: measurements.unmatched,
    performance: measurements.summary(),
  };
}
