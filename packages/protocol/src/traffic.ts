import {
  collectReportEvidence,
  type ReportLink,
  inReportSnapshot,
  matchesReportEvidence,
  type ReportEvidence,
  type ReportPeriod,
} from './report-period.js';
import { automatedAgentPattern } from './browser-info.js';
import type { EventKind, StoredEvent } from './types.js';

export interface TrafficExclusions {
  user_ids?: string[];
  device_ids?: string[];
  test_user_ids?: string[];
  test_device_ids?: string[];
}

export const trafficMarkers = Object.freeze(['automated', 'test', 'internal'] as const);
export type TrafficType = (typeof trafficMarkers)[number];
export function supportsTrafficType(kind: EventKind | 'profile') {
  return kind === 'event' || kind === 'error';
}
export function isTrafficType(value: unknown): value is TrafficType {
  return trafficMarkers.some((marker) => marker === value);
}
export function validTrafficRule(
  rule: { type: string; required?: boolean; nullable?: boolean },
  values: readonly unknown[] | undefined,
  redacted: boolean,
) {
  return (
    rule.type === 'string' &&
    !rule.nullable &&
    !(rule.required && redacted) &&
    (values === undefined ||
      (Array.isArray(values) && values.length > 0 && values.every(isTrafficType)))
  );
}
export const deploymentProbe = 'deploy.probe';
export const deploymentCheck = 'DeploymentVerification';

export interface AccountExclusion {
  index: number;
  reason: 'internal' | 'test';
}
const accountReason = Symbol('accountReason');
type TrafficEvent = Pick<StoredEvent, 'name' | 'source' | 'context' | 'error' | 'kind'> & {
  properties: Record<string, unknown>;
  [accountReason]?: AccountExclusion['reason'];
};
export function trafficEvents(page: { itemsJson: string; accountExclusions?: AccountExclusion[] }) {
  const events: (StoredEvent & TrafficEvent)[] = JSON.parse(page.itemsJson);
  for (const { index, reason } of page.accountExclusions ?? [])
    events[index]![accountReason] = reason;
  return events;
}
export function excludedTraffic(
  event: TrafficEvent,
  rules?: TrafficExclusions,
): TrafficType | undefined {
  const { context, source, properties } = event;
  if (
    source === 'browser' &&
    (context?.device_type === 'bot' || automatedAgentPattern.test(context?.user_agent ?? ''))
  )
    return 'automated';
  if (source === 'server' && event.kind === 'event' && event.name === deploymentProbe)
    return 'test';
  if (isTrafficType(properties?.traffic_type)) return properties.traffic_type;
  if (source === 'server' && event.kind === 'error' && event.error?.type === deploymentCheck)
    return 'test';
  if (
    event[accountReason] === 'test' ||
    (context?.user_id && rules?.test_user_ids?.includes(context.user_id)) ||
    (context?.device_id && rules?.test_device_ids?.includes(context.device_id))
  )
    return 'test';
  if (
    event[accountReason] === 'internal' ||
    (context?.user_id && rules?.user_ids?.includes(context.user_id)) ||
    (context?.device_id && rules?.device_ids?.includes(context.device_id))
  )
    return 'internal';
  return undefined;
}

export function rememberTraffic(
  marked: Map<string, TrafficType>,
  key: string,
  reason: TrafficType,
) {
  const previous = marked.get(key);
  if (!previous || trafficMarkers.indexOf(reason) < trafficMarkers.indexOf(previous))
    marked.set(key, reason);
}

export function reportEvidence(
  events: (TrafficEvent & Pick<StoredEvent, 'service' | 'id' | 'received_at' | 'occurred_at'>)[],
  period: ReportPeriod,
  links: readonly ReportLink[],
) {
  return collectReportEvidence(events, links, (row) =>
    row.source === 'server' &&
    inReportSnapshot(
      { server: true, at: Date.parse(row.occurred_at), received: Date.parse(row.received_at) },
      period,
    )
      ? {
          name: row.name,
          service: row.service,
          id: row.id,
          user: row.context?.user_id,
          properties: row.properties,
        }
      : undefined,
  );
}
export function partitionTraffic<
  T extends TrafficEvent & Pick<StoredEvent, 'service' | 'id' | 'received_at' | 'occurred_at'>,
>(
  input: T[],
  period: ReportPeriod,
  businessKey?: (row: T) => string | null,
  exclusions?: TrafficExclusions,
  history?: ReadonlyMap<string, TrafficType>,
  evidence?: ReportEvidence,
) {
  const removed = { automated: 0, test: 0, internal: 0 };
  const snapshot = new Set<T>();
  const rows = input.filter((row) => {
    const received = Date.parse(row.received_at);
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(received) || !Number.isFinite(at))
      throw Error('Invalid report event timestamp');
    if (received >= (period.asOf ?? period.to)) return false;
    if (
      inReportSnapshot({ at, received, server: row.source === 'server' }, period) ||
      (evidence &&
        row.source === 'server' &&
        matchesReportEvidence(
          evidence,
          row.name,
          row.service,
          row.id,
          row.context?.user_id,
          row.properties,
        ))
    )
      snapshot.add(row);
    return true;
  });
  const reasons = rows.map((row) => excludedTraffic(row, exclusions));
  if (!history?.size && !reasons.some(Boolean))
    return { included: rows.filter((row) => snapshot.has(row)), removed };
  function propagate(keyOf: (row: T) => string | null, prior?: ReadonlyMap<string, TrafficType>) {
    const marked = new Map(prior);
    rows.forEach((row, index) => {
      const reason = reasons[index];
      if (!reason) return;
      const key = keyOf(row);
      if (!key) return;
      rememberTraffic(marked, key, reason);
    });
    if (!marked.size) return;
    rows.forEach((row, index) => {
      reasons[index] ??= marked.get(keyOf(row) ?? '');
    });
  }
  const eventKey = (row: T) => (row.id ? JSON.stringify([row.service, row.source, row.id]) : null);
  propagate(eventKey);
  if (businessKey) {
    propagate(businessKey, history);
    propagate(eventKey);
  }
  const included = rows.filter((row, index) => {
    if (!snapshot.has(row)) return false;
    const reason = reasons[index];
    if (!reason) return true;
    if (Date.parse(row.received_at) >= period.from || Date.parse(row.occurred_at) >= period.from)
      removed[reason]++;
    return false;
  });
  return { included, removed };
}
