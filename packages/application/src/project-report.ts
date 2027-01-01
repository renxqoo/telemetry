import {
  excludedTraffic,
  trafficEvents,
  type TrafficExclusions,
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
import { hash } from './security.js';

const source = z.strictObject({
  service: z.string().min(1).max(128),
  source: z.enum(['browser', 'server']),
});
const binding = z.strictObject({
  project_id: z.uuid(),
  environment: z.string().min(1),
  module: z.string().refine(isAbsolute),
});
const text = z.string().min(1).max(512);
const cell = z.union([text, z.number(), z.null()]);
const output = z.strictObject({
  title: text,
  summary: z.array(z.tuple([text, cell])).max(24),
  notices: z.array(text).max(16),
  sections: z
    .array(
      z
        .strictObject({
          title: text,
          note: text.optional(),
          columns: z.array(text).min(1).max(24),
          rows: z.array(z.array(cell).max(24)).max(10000),
        })
        .refine((s) => s.rows.every((row) => row.length === s.columns.length)),
    )
    .min(1)
    .max(48),
});
export interface ProjectReport {
  project_id: string;
  environment: string;
  sources: z.infer<typeof source>[];
  generate: (events: unknown[], range: { from: number; to: number; asOf: number }) => unknown;
}
export async function loadProjectReports(raw: string | undefined): Promise<ProjectReport[]> {
  if (raw === undefined) return [];
  const entries = z.array(binding).max(100).parse(JSON.parse(raw));
  const reports: ProjectReport[] = [];
  for (const entry of entries) {
    if (
      reports.some((r) => r.project_id === entry.project_id && r.environment === entry.environment)
    )
      throw Error('Duplicate report binding');
    const { sources, generate } = await import(pathToFileURL(entry.module).href);
    const inputs = z.array(source).min(1).max(16).parse(sources);
    if (
      typeof generate !== 'function' ||
      new Set(inputs.map((i) => JSON.stringify(i))).size !== inputs.length
    )
      throw Error('Invalid project report module');
    reports.push({
      project_id: entry.project_id,
      environment: entry.environment,
      sources: inputs,
      generate,
    });
  }
  return reports;
}

const week = 7 * 86400000;
function reportPeriod(input: Record<string, string>, now: number) {
  const from = Date.parse(input.from ?? ''),
    requestedTo = Date.parse(input.to ?? '');
  const to = input.as_of ? requestedTo : Math.min(now, requestedTo);
  const asOf = input.as_of ? Date.parse(input.as_of) : Math.min(now, to + week);
  if (
    !isValidInstant(input.from ?? '') ||
    !isValidInstant(input.to ?? '') ||
    (input.as_of && !isValidInstant(input.as_of)) ||
    from >= to ||
    requestedTo - from > 31 * 86400000 ||
    to > asOf ||
    asOf > now ||
    asOf - to > week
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
  exclusions?: TrafficExclusions,
) {
  const now = clock();
  const period = reportPeriod(input, now);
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
  const events: unknown[] = [];
  let bytes = 0;
  const excluded = { automated: 0, test: 0, internal: 0 };
  for (const stream of match.sources) {
    for (let start = from; start < asOf; start += week) {
      let query: EventQuery = {
        ...stream,
        from: new Date(start).toISOString(),
        to: new Date(Math.min(start + week, asOf)).toISOString(),
        limit: 500,
      };
      const cursors = new Set<string>();
      for (;;) {
        checkDeadline();
        const page = await reader.findEvents(
          query,
          {
            ...access,
            trafficExclusions: exclusions,
            allowedKinds: ['event'],
            queryDigest: hash({ report: input, query }),
          },
          op,
        );
        bytes += Buffer.byteLength(page.itemsJson);
        if (bytes > 64 * 1024 * 1024) throw new HttpError('payload_too_large');
        const rows = trafficEvents(page);
        for (const row of rows) {
          const reason = excludedTraffic(row, exclusions);
          if (reason) excluded[reason]++;
          else events.push(row);
        }
        if (!page.nextCursor) break;
        const cursor = JSON.stringify(page.nextCursor);
        if (!rows.length || cursors.has(cursor)) throw new HttpError('storage_unavailable');
        cursors.add(cursor);
        query = { ...query, after: page.nextCursor };
      }
    }
  }
  checkDeadline();
  const aggregate = match.generate(events, period);
  checkDeadline();
  const report = output.parse(aggregate);
  if (Buffer.byteLength(JSON.stringify(report)) > 4 * 1024 * 1024)
    throw new HttpError('payload_too_large');
  checkDeadline();
  return {
    report,
    excluded,
    as_of: new Date(asOf).toISOString(),
    outside_retention: from < now - retentionDays * 86400000,
  };
}
