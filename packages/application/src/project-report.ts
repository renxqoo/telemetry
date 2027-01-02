import type { VisitRules } from '../../protocol/src/page.js';
import { projectReport } from '../../protocol/src/project-report.js';
import {
  type ReportPeriod,
  type ReportLink,
  validReportPeriod,
  reportLateWindowMs,
} from '../../protocol/src/report-period.js';
import {
  partitionTraffic,
  reportEvidence,
  trafficEvents,
  excludedTraffic,
  rememberTraffic,
  type TrafficType,
} from '../../protocol/src/traffic.js';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { isValidInstant } from '../../protocol/src/index.js';
import type {
  EventQuery,
  OperationOptions,
  QueryAccess,
  TelemetryStore,
} from '../../storage-contract/src/index.js';
import { HttpError } from './errors.js';
import { pageDirectory } from './visits.js';
import { definitions, pageHorizon } from './definitions.js';
import type { ProjectConfiguration } from './config.js';
import { hash, sha256Hex } from './security.js';

const source = z.strictObject({
  service: z.string().min(1).max(128),
  source: z.enum(['browser', 'server']),
});
const binding = z.strictObject({
  project_id: z.uuid(),
  environment: z.string().min(1),
  module: z.string().refine(isAbsolute),
});
export interface ProjectReport {
  project_id: string;
  environment: string;
  sources: z.infer<typeof source>[];
  evidence?: readonly ReportLink[];
  trafficKey?: (event: unknown) => string | null;
  generate: (
    events: unknown[],
    range: ReportPeriod & { asOf: number },
    rules?: VisitRules,
  ) => unknown;
}
export function reportBindings(raw: string) {
  return z.array(binding).max(100).parse(JSON.parse(raw));
}
export async function loadProjectReports(raw: string | undefined): Promise<ProjectReport[]> {
  if (raw === undefined) return [];
  const entries = reportBindings(raw);
  const reports: ProjectReport[] = [];
  for (const entry of entries) {
    if (
      reports.some((r) => r.project_id === entry.project_id && r.environment === entry.environment)
    )
      throw Error('Duplicate report binding');
    const { sources, generate, trafficKey, evidence } = await import(
      pathToFileURL(entry.module).href
    );
    const inputs = z.array(source).min(1).max(16).parse(sources);
    if (
      typeof generate !== 'function' ||
      (trafficKey !== undefined && typeof trafficKey !== 'function') ||
      new Set(inputs.map((i) => JSON.stringify(i))).size !== inputs.length
    )
      throw Error('Invalid project report module');
    reports.push({
      project_id: entry.project_id,
      environment: entry.environment,
      sources: inputs,
      evidence: z
        .array(
          z.strictObject({
            names: z.array(z.string().min(1)).min(1),
            field: z.string().min(1),
          }),
        )
        .optional()
        .parse(evidence),
      trafficKey,
      generate,
    });
  }
  return reports;
}

const querySliceMs = 7 * 86400000;
function reportPeriod(input: Record<string, string>, now: number) {
  const from = Date.parse(input.from ?? ''),
    requestedTo = Date.parse(input.to ?? '');
  const to = input.as_of ? requestedTo : Math.min(now, requestedTo);
  const asOf = input.as_of ? Date.parse(input.as_of) : Math.min(now, to + reportLateWindowMs);
  if (
    !isValidInstant(input.from ?? '') ||
    !isValidInstant(input.to ?? '') ||
    (input.as_of && !isValidInstant(input.as_of)) ||
    !validReportPeriod({ from, to: requestedTo }) ||
    !validReportPeriod({ from, to, asOf }) ||
    asOf > now
  )
    throw new HttpError('invalid_request');
  return { from, to, asOf };
}

export async function runProjectReport(
  bindings: ProjectReport[],
  reader: TelemetryStore['reader'],
  access: QueryAccess,
  input: Record<string, string>,
  op: OperationOptions,
  clock: () => number,
  retentionDays: number,
  project: ProjectConfiguration,
) {
  const now = clock();
  const range = reportPeriod(input, now);
  const definition = definitions(project, access.environment);
  const identify = pageDirectory(definition);
  const period = {
    ...range,
    pageFrom: range.from - definition.timeout_seconds * 1000,
    pageTo: range.to + pageHorizon(definition) * 1000,
  };
  const exclusions = project.traffic_exclusions?.[access.environment];
  const { from, asOf } = period;
  const match = bindings.find(
    (r) => r.project_id === access.projectId && r.environment === access.environment,
  );
  if (!match) return { report: null };
  if (!match.sources.every((i) => access.allowedServices.includes(i.service)))
    throw new HttpError('forbidden');
  function checkDeadline() {
    if (op.signal.aborted || clock() >= op.deadlineAtMs) throw new HttpError('storage_unavailable');
  }
  const events: ReturnType<typeof trafficEvents> = [];
  let bytes = 0;
  function reserve(json: string) {
    bytes += Buffer.byteLength(json);
    if (bytes > 64 * 1024 * 1024) throw new HttpError('payload_too_large');
  }
  async function read(first: EventQuery, consume: (rows: typeof events) => void) {
    const historyDigest = first.reportHistory
      ? sha256Hex(JSON.stringify(first.reportHistory))
      : undefined;
    let query = first;
    const cursors = new Set<string>();
    for (;;) {
      checkDeadline();
      const page = await reader.findEvents(
        query,
        {
          ...access,
          trafficExclusions: exclusions,
          allowedKinds: ['event'],
          queryDigest: hash({
            report: input,
            query: historyDigest ? { ...query, reportHistory: historyDigest } : query,
          }),
        },
        op,
      );
      if (!query.reportHistory) reserve(page.itemsJson);
      const rows = trafficEvents(page);
      for (const { index, actor, epoch } of page.identities ?? [])
        Object.assign(rows[index]!, { actor, epoch });
      consume(rows);
      if (!page.nextCursor) break;
      const cursor = JSON.stringify(page.nextCursor);
      if (!rows.length || cursors.has(cursor)) throw new HttpError('storage_unavailable');
      cursors.add(cursor);
      query = { ...query, after: page.nextCursor };
    }
  }
  const history = new Map<string, TrafficType>();
  const { trafficKey } = match;
  const keys = new Set<string>();
  const streams = match.sources.map((stream) => ({
    ...stream,
    reportOccurrenceFrom: new Date(
      stream.source === 'browser' ? period.pageFrom : from,
    ).toISOString(),
  }));
  for (const { reportOccurrenceFrom, ...stream } of streams) {
    for (let start = from; start < asOf; start += querySliceMs) {
      await read(
        {
          ...stream,
          reportIdentity: true,
          from: new Date(start).toISOString(),
          ...(start === from ? { reportOccurrenceFrom } : {}),
          to: new Date(Math.min(start + querySliceMs, asOf)).toISOString(),
          limit: 500,
        },
        (rows) => {
          events.push(...rows);
          if (trafficKey)
            for (const row of rows) {
              const key = trafficKey(row);
              if (key) keys.add(key);
            }
        },
      );
    }
  }
  const evidence = reportEvidence(events, period, match.evidence ?? []);
  const hasEvidence = Object.keys(evidence.events).length > 0;
  if (keys.size || hasEvidence) {
    for (const stream of streams) {
      await read(
        {
          ...stream,
          from: input.from!,
          to: new Date(Math.min(from + querySliceMs, asOf)).toISOString(),
          reportHistory: stream.source === 'server' ? evidence : { events: {}, fields: {} },
          reportIdentity: true,
          limit: 500,
        },
        (rows) => {
          for (const row of rows) {
            const reason = excludedTraffic(row, exclusions);
            if (!reason) {
              if (row.source === 'server' && hasEvidence) {
                reserve(JSON.stringify(row));
                events.push(row);
              }
              continue;
            }
            const key = trafficKey?.(row);
            if (key && keys.has(key)) rememberTraffic(history, key, reason);
          }
        },
      );
    }
  }
  checkDeadline();
  const { included, removed } = partitionTraffic(
    events,
    period,
    trafficKey,
    exclusions,
    history,
    evidence,
  );
  checkDeadline();
  for (const row of included) {
    if (
      row.source === 'browser' &&
      (row.name === 'page_segment' || definition.rules.view.includes(row.name)) &&
      identify(row).mapping === 'conflict'
    )
      Object.assign(row, { page_conflict: true });
  }
  const aggregate = match.generate(included, period, definition.rules);
  checkDeadline();
  const report = projectReport.parse(aggregate);
  if (Buffer.byteLength(JSON.stringify(report)) > 4 * 1024 * 1024)
    throw new HttpError('payload_too_large');
  checkDeadline();
  return {
    report,
    excluded: removed,
    from: new Date(period.from).toISOString(),
    to: new Date(period.to).toISOString(),
    as_of: new Date(asOf).toISOString(),
    outside_retention: from < now - retentionDays * 86400000,
  };
}
