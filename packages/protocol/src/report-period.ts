export const reportLateWindowMs = 7 * 86400000;
export const reportMaxPeriodMs = 31 * 86400000;

export interface ReportPeriod {
  from: number;
  to: number;
  asOf?: number;
  pageFrom?: number;
  pageTo?: number;
}

export function validReportPeriod({ from, to, asOf = to }: ReportPeriod) {
  return (
    [from, to, asOf].every(
      (n) => Number.isSafeInteger(n) && Number.isFinite(new Date(n).getTime()),
    ) &&
    from < to &&
    to - from <= reportMaxPeriodMs &&
    to <= asOf &&
    asOf - to <= reportLateWindowMs
  );
}

export function inReportSnapshot(
  event: { at: number; received: number; server: boolean },
  period: ReportPeriod,
) {
  const from = event.server ? period.from : (period.pageFrom ?? period.from);
  return (
    event.received < (period.asOf ?? period.to) &&
    (event.received >= period.from || event.at >= from)
  );
}

export interface ReportLink {
  names: readonly string[];
  field: string;
}

type Identifiers = Record<string, Record<string, true>>;
export interface ReportEvidence {
  events: Identifiers;
  fields: Record<string, Identifiers>;
}

export function collectReportEvidence<T>(
  rows: readonly T[],
  links: readonly ReportLink[],
  fields: (row: T) =>
    | {
        name: string;
        service: string;
        id: string;
        user?: string;
        properties: Record<string, unknown>;
      }
    | undefined,
) {
  const result: ReportEvidence = { events: Object.create(null), fields: Object.create(null) };
  if (!links.length) return result;
  for (const row of rows) {
    const event = fields(row);
    if (!event) continue;
    (result.events[event.service] ??= Object.create(null))[event.id] = true;
    for (const { names, field } of links) {
      if (!names.includes(event.name)) continue;
      const value = field === 'context.user_id' ? event.user : event.properties[field];
      if (typeof value !== 'string' || !value) continue;
      for (const name of names) {
        const keys = (result.fields[name] ??= Object.create(null));
        (keys[field] ??= Object.create(null))[value] = true;
      }
    }
  }
  return result;
}

export function matchesReportEvidence(
  evidence: ReportEvidence,
  name: string,
  service: string,
  id: string,
  user: string | undefined,
  properties: Record<string, unknown>,
) {
  if (Object.hasOwn(evidence.events[service] ?? {}, id)) return true;
  return Object.entries(evidence.fields[name] ?? {}).some(([field, keys]) => {
    const value = field === 'context.user_id' ? user : properties[field];
    return typeof value === 'string' && Object.hasOwn(keys, value);
  });
}
