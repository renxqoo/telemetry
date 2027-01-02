import { automatedAgentPattern } from './browser-info.js';
import type { StoredEvent } from './types.js';

export interface TrafficExclusions {
  user_ids?: string[];
  device_ids?: string[];
}

export const trafficMarkers = ['automated', 'test', 'internal'] as const;
export const deploymentProbe = 'deploy.probe';
export const deploymentCheck = 'DeploymentVerification';

const internalAccount = Symbol('internalAccount');
type TrafficEvent = Pick<StoredEvent, 'name' | 'source' | 'context' | 'error' | 'kind'> & {
  properties: Record<string, unknown>;
  [internalAccount]?: boolean;
};
export function trafficEvents(page: { itemsJson: string; internalIndexes?: number[] }) {
  const events: (StoredEvent & TrafficEvent)[] = JSON.parse(page.itemsJson);
  for (const index of page.internalIndexes ?? []) events[index]![internalAccount] = true;
  return events;
}
export function excludedTraffic(
  event: TrafficEvent,
  rules?: TrafficExclusions,
): (typeof trafficMarkers)[number] | undefined {
  const { context, source, properties } = event;
  if (
    source === 'browser' &&
    (context?.device_type === 'bot' || automatedAgentPattern.test(context?.user_agent ?? ''))
  )
    return 'automated';
  if (source === 'server' && event.kind === 'event' && event.name === deploymentProbe)
    return 'test';
  const reason = trafficMarkers.find((item) => properties?.traffic_type === item);
  if (reason) return reason;
  if (source === 'server' && event.kind === 'error' && event.error?.type === deploymentCheck)
    return 'test';
  if (
    event[internalAccount] ||
    (context?.user_id && rules?.user_ids?.includes(context.user_id)) ||
    (context?.device_id && rules?.device_ids?.includes(context.device_id))
  )
    return 'internal';
  return undefined;
}

type Reason = (typeof trafficMarkers)[number];

export function partitionTraffic<T extends TrafficEvent & Pick<StoredEvent, 'service' | 'id'>>(
  rows: T[],
  businessKey?: (row: T) => string | null,
  exclusions?: TrafficExclusions,
) {
  const removed = { automated: 0, test: 0, internal: 0 };
  const reasons = rows.map((row) => excludedTraffic(row, exclusions));
  if (!reasons.some(Boolean)) return { included: rows, removed };
  function propagate(keyOf: (row: T) => string | null) {
    const marked = new Map<string, Reason>();
    rows.forEach((row, index) => {
      const reason = reasons[index];
      if (!reason) return;
      const key = keyOf(row);
      if (!key) return;
      const previous = marked.get(key);
      if (!previous || trafficMarkers.indexOf(reason) < trafficMarkers.indexOf(previous))
        marked.set(key, reason);
    });
    if (!marked.size) return;
    rows.forEach((row, index) => {
      reasons[index] ??= marked.get(keyOf(row) ?? '');
    });
  }
  const eventKey = (row: T) => (row.id ? JSON.stringify([row.service, row.source, row.id]) : null);
  propagate(eventKey);
  if (businessKey) {
    propagate(businessKey);
    propagate(eventKey);
  }
  const included = rows.filter((_, index) => {
    const reason = reasons[index];
    if (!reason) return true;
    removed[reason]++;
    return false;
  });
  return { included, removed };
}
