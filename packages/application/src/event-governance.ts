import { trafficEvents } from '../../protocol/src/traffic.js';
import { z } from 'zod';
import { isValidInstant, redactProperties, validateEvent } from '../../protocol/src/index.js';
import type { StoredEvent, TelemetryEvent } from '../../protocol/src/types.js';
import type {
  OperationOptions,
  PageKey,
  ProductAccess,
  QueryAccess,
  TelemetryStore,
} from '../../storage-contract/src/index.js';
import { validateConfiguration, type Configuration, type ProjectConfiguration } from './config.js';
import { eventCatalogFields, validVisualTransition } from './event-catalog.js';
import { definitions } from './definitions.js';
import { qualityReport } from './event-quality.js';
import { calculate, matches } from './event-transform.js';
import { HttpError } from './errors.js';
import { catalogFailure, compiledProjectPolicy, hash, projectBusinessEvent } from './security.js';

const windowDays = 7;
const windowRows = 5000;
const maxDetails = 500;
const instant = z.string().refine(isValidInstant);
export const governanceQuery = z
  .strictObject({
    environment: z.string().min(1).max(32),
    service: z.string().min(1).max(64).optional(),
    from: instant,
    to: instant,
    include_events: z.boolean().optional(),
    candidate: z
      .strictObject({ ...eventCatalogFields, events: z.record(z.string(), z.unknown()).optional() })
      .optional(),
  })
  .refine((input) => {
    const span = Date.parse(input.to) - Date.parse(input.from);
    return span > 0 && span <= windowDays * 86400000;
  });
type Input = z.infer<typeof governanceQuery>;

export function candidateProject(
  configuration: Configuration,
  project: ProjectConfiguration,
  input: Input,
) {
  if (!input.candidate) return project;
  if (
    input.candidate.visual_rules &&
    !validVisualTransition(project.visual_rules, input.candidate.visual_rules)
  )
    throw new HttpError('invalid_request');
  try {
    return validateConfiguration({
      ...configuration,
      projects: [{ ...project, ...input.candidate }],
    }).projects[0]!;
  } catch {
    throw new HttpError('invalid_request');
  }
}
function checkDeadline(operation: OperationOptions) {
  if (operation.signal.aborted || Date.now() >= operation.deadlineAtMs)
    throw new HttpError('overloaded');
}

async function scan(
  store: TelemetryStore,
  access: ProductAccess,
  operation: OperationOptions,
  range: { from: string; to: string; service?: string },
) {
  const read: QueryAccess = { ...access, queryKind: 'events', allowedKinds: ['event'] };
  const rows: StoredEvent[] = [];
  let after: PageKey | undefined;
  do {
    checkDeadline(operation);
    const page = await store.reader.findEvents({ ...range, after, limit: 500 }, read, operation);
    const items = trafficEvents(page);
    if (
      items.some(
        (item) =>
          item.kind !== 'event' ||
          item.project_id !== access.projectId ||
          item.environment !== access.environment ||
          !access.allowedServices.includes(item.service) ||
          (range.service && item.service !== range.service),
      )
    )
      throw new HttpError('storage_integrity_error');
    rows.push(...items);
    after = page.nextCursor ?? undefined;
    if (rows.length > windowRows || (rows.length === windowRows && after))
      throw new HttpError('payload_too_large');
  } while (after);
  return rows;
}

type Row = TelemetryEvent & Pick<StoredEvent, 'source' | 'service'>;
function deduplicate(project: ProjectConfiguration, rows: Row[]) {
  const definitions = project.event_governance?.deduplicate;
  if (!definitions?.length) return rows;
  const keys = new Map(definitions.map((rule) => [rule.name, rule.key]));
  function key(row: Row) {
    const field = keys.get(row.name);
    if (!field || !Object.hasOwn(row.properties, field)) return undefined;
    const value = row.properties[field];
    if (
      typeof value !== 'number' &&
      (typeof value !== 'string' || !value.trim() || value.includes('[REDACTED'))
    )
      return undefined;
    return JSON.stringify([row.name, value]);
  }
  const server = new Set<string>();
  for (const row of rows) {
    const id = row.source === 'server' ? key(row) : undefined;
    if (id) server.add(id);
  }
  return rows.filter((row) => row.source === 'server' || !server.has(key(row) ?? ''));
}

function replay(
  project: ProjectConfiguration,
  rows: StoredEvent[],
  includeEvents: boolean,
  alreadyAppliedRevision: string | undefined,
  operation: OperationOptions,
) {
  const policy = compiledProjectPolicy(project);
  const impacts = new Map<
    string,
    { from: string; to: string | null; reason?: string; count: number; changed_properties: number }
  >();
  const projected: Row[] = [];
  for (const row of rows) {
    checkDeadline(operation);
    if (row.name === 'visual_signal' && project.visual_rules) continue;
    const raw: TelemetryEvent = {
      id: row.id,
      kind: 'event',
      occurred_at: row.occurred_at,
      name: row.name,
      properties: row.properties,
    };
    const event =
      row.policy_version === alreadyAppliedRevision
        ? raw
        : projectBusinessEvent(raw, project, row.source, policy);
    const reason = typeof event === 'string' ? event : undefined;
    const to = typeof event === 'string' ? null : event.name;
    const index = JSON.stringify([raw.name, to, reason]);
    const item = impacts.get(index) ?? {
      from: raw.name,
      to,
      reason,
      count: 0,
      changed_properties: 0,
    };
    item.count++;
    impacts.set(index, item);
    if (typeof event === 'string') continue;
    const properties = redactProperties(event.properties, policy.redactKeys).properties;
    if (hash(raw.properties) !== hash(properties)) item.changed_properties++;
    projected.push({ ...event, properties, source: row.source, service: row.service });
  }
  const distinct = deduplicate(project, projected);
  const virtual =
    project.event_governance?.virtual_events?.map((rule) => ({
      ...rule,
      conditions: Object.entries(rule.match ?? {}),
    })) ?? [];
  const counts = new Map<string, number>();
  const details: Row[] = [];
  let total = 0;
  let virtualRejected = 0;
  function add(event: Row) {
    counts.set(event.name, (counts.get(event.name) ?? 0) + 1);
    total++;
    if (includeEvents && details.length < maxDetails) details.push(event);
  }
  for (const row of distinct) {
    checkDeadline(operation);
    add(row);
    for (const rule of virtual) {
      if (!rule.from.includes(row.name) || !matches(row.properties, rule.conditions)) continue;
      const properties = { ...row.properties };
      if (!calculate(properties, rule.compute) || catalogFailure(project, rule.name, properties)) {
        virtualRejected++;
        continue;
      }
      try {
        const { source, service, ...original } = row;
        const derived = validateEvent({ ...original, name: rule.name, properties });
        add({ ...derived, source, service });
      } catch {
        virtualRejected++;
      }
    }
  }
  return {
    scanned: rows.length,
    impact: [...impacts.values()],
    deduplicated: projected.length - distinct.length,
    counts: Object.fromEntries(counts),
    total,
    virtual_rejected: virtualRejected,
    ...(includeEvents ? { events: details, events_truncated: total > details.length } : {}),
  };
}

export async function governanceReport(
  store: TelemetryStore,
  project: ProjectConfiguration,
  revision: number,
  input: Input,
  access: ProductAccess,
  operation: OperationOptions,
  retention: { days: number; now: number },
) {
  const { from, to, service } = input;
  const cutoff = retention.now - retention.days * 86400000;
  const start = Date.parse(from);
  const baselineStart = 2 * start - Date.parse(to);
  access.queryDigest = hash({ route: 'governance', input, services: access.allowedServices });
  const range = { from, to, service };
  const baseline = {
    from: new Date(baselineStart).toISOString(),
    to: from,
    service,
  };
  const rows = await scan(store, access, operation, range);
  const previous = baselineStart < cutoff ? null : await scan(store, access, operation, baseline);
  if (!store.diagnostics) throw new HttpError('storage_unavailable');
  const rejections = await store.diagnostics.listRejections(
    { ...range, limit: 200 },
    access,
    operation,
  );
  checkDeadline(operation);
  const quality = qualityReport(
    project,
    rows,
    previous,
    rejections.items,
    compiledProjectPolicy(project).redactKeys,
    start,
    input.candidate?.page_events ?? definitions(project, access.environment).rules,
  );
  const result = replay(
    project,
    rows,
    !!input.include_events,
    input.candidate ? undefined : String(revision),
    operation,
  );
  checkDeadline(operation);
  return {
    revision,
    range,
    partial: start < cutoff,
    baseline: { ...baseline, partial: previous === null },
    candidate: !!input.candidate,
    ...result,
    ...quality,
  };
}
