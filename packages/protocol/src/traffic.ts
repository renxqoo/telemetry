import type { StoredEvent } from './types.js';

export interface TrafficExclusions {
  user_ids?: string[];
  device_ids?: string[];
}

export const trafficMarkers = ['automated', 'test', 'internal'] as const;
export const deploymentProbe = 'deploy.probe';
export const deploymentCheck = 'DeploymentVerification';

const internalAccount = Symbol('internalAccount');
type TrafficEvent = Pick<
  StoredEvent,
  'name' | 'source' | 'context' | 'properties' | 'error' | 'kind'
> & { [internalAccount]?: boolean };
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
  if (source === 'browser' && context?.device_type === 'bot') return 'automated';
  if (
    source === 'server' &&
    ((event.kind === 'event' && event.name === deploymentProbe) ||
      (event.kind === 'error' && event.error?.type === deploymentCheck))
  )
    return 'test';
  const declared = trafficMarkers.find((marker) => properties?.traffic_type === marker);
  if (declared) return declared;
  if (
    event[internalAccount] ||
    (context?.user_id && rules?.user_ids?.includes(context.user_id)) ||
    (context?.device_id && rules?.device_ids?.includes(context.device_id))
  )
    return 'internal';
  return undefined;
}
