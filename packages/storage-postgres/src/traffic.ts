import { automatedAgentPattern } from '../../protocol/src/browser-info.js';
import { deploymentCheck, deploymentProbe, trafficMarkers } from '../../protocol/src/traffic.js';
import type { ProductAccess } from '../../storage-contract/src/index.js';
import { accountIdSql } from './accounts-sql.js';

type TrafficScope = Pick<ProductAccess, 'trafficExclusions'>;
export function excludedAccounts(access: TrafficScope) {
  const rules = access.trafficExclusions;
  return [...(rules?.user_ids ?? []), ...(rules?.test_user_ids ?? [])];
}

export function excludedAccountSql(ids: string) {
  const list = 'ANY(' + ids + '::text[])';
  return `(e.ctx_user_id=${list} OR il.user_id=${list} OR ${accountIdSql}=${list})`;
}
export function excludedDevices(access: TrafficScope) {
  const rules = access.trafficExclusions;
  return [...(rules?.device_ids ?? []), ...(rules?.test_device_ids ?? [])];
}
export function businessTraffic(access: TrafficScope, params: unknown[]) {
  const accounts = excludedAccounts(access);
  const devices = excludedDevices(access);
  return businessTrafficSql(
    accounts.length ? '$' + params.push(accounts) : undefined,
    devices.length ? '$' + params.push(devices) : undefined,
  );
}
export function businessTrafficSql(accounts?: string, devices?: string) {
  const excluded = [
    `(e.source='browser' AND (e.context->>'device_type'='bot' OR (e.context->>'user_agent') COLLATE "C" ~* '${automatedAgentPattern.source}'))`,
    `(e.source='server' AND e.kind='event' AND e.name='${deploymentProbe}')`,
    `(e.source='server' AND e.kind='error' AND e.error->>'type'='${deploymentCheck}')`,
    `e.properties->>'traffic_type' IN ('${trafficMarkers.join("','")}')`,
  ];
  if (accounts) excluded.push(excludedAccountSql(accounts));
  if (devices) excluded.push(`e.ctx_device_id=ANY(${devices}::text[])`);
  return `(${excluded.join(' OR ')}) IS NOT TRUE`;
}
