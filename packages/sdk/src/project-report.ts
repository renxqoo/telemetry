import { z } from 'zod';
import { projectReport } from '../../protocol/src/project-report.js';
import { validReportPeriod, type ReportPeriod } from '../../protocol/src/report-period.js';
const count = z.int().nonnegative();
const instant = z.iso.datetime({ precision: 3 });
const snapshot = z.strictObject({
  report: projectReport,
  from: instant,
  to: instant,
  as_of: instant,
  outside_retention: z.boolean(),
  excluded: z.strictObject({ automated: count, internal: count, test: count }),
});

export async function readProjectReport(
  input: ReportPeriod & {
    endpoint: string;
    token: string;
    environment: string;
  },
) {
  const url = new URL('/v1/analytics/project-report', input.endpoint);
  const { token, environment, from, to, asOf } = input;
  if (!token || !environment || !validReportPeriod(input))
    throw Error('Invalid project report request');
  url.search = new URLSearchParams({
    environment,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    ...(asOf === undefined ? {} : { as_of: new Date(asOf).toISOString() }),
  }).toString();
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error('Project report query failed (HTTP ' + response.status + ')');
  const raw: unknown = await response.json();
  if (raw && typeof raw === 'object' && 'report' in raw && raw.report === null)
    throw Error('Project report is not configured');
  const result = snapshot.safeParse(raw);
  if (!result.success) throw Error('Invalid project report response');
  const data = result.data;
  const end = Date.parse(data.to);
  const cutoff = Date.parse(data.as_of);
  if (
    Date.parse(data.from) !== from ||
    !validReportPeriod({ from, to: end, asOf: cutoff }) ||
    end !== Math.min(to, cutoff) ||
    (asOf !== undefined && cutoff !== asOf)
  )
    throw Error('Unexpected project report range');
  return data;
}
