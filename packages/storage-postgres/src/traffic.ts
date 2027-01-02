import { automatedAgentPattern } from '../../protocol/src/browser-info.js';
import { deploymentCheck, deploymentProbe, trafficMarkers } from '../../protocol/src/traffic.js';
import type { ProductAccess } from '../../storage-contract/src/index.js';
import { accountIdSql } from './accounts-sql.js';

export function internalAccountSql(ids: string) {
  const list = 'ANY(' + ids + '::text[])';
  return `(e.ctx_user_id=${list} OR il.user_id=${list} OR ${accountIdSql}=${list})`;
}
export function businessTraffic(access: ProductAccess, params: unknown[]) {
  const rules = access.trafficExclusions;
  const excluded = [
    `(e.source='browser' AND (e.context->>'device_type'='bot' OR (e.context->>'user_agent') COLLATE "C" ~* '${automatedAgentPattern.source}'))`,
    `(e.source='server' AND e.kind='event' AND e.name='${deploymentProbe}')`,
    `(e.source='server' AND e.kind='error' AND e.error->>'type'='${deploymentCheck}')`,
    `e.properties->>'traffic_type' IN ('${trafficMarkers.join("','")}')`,
  ];
  if (rules?.user_ids?.length) {
    excluded.push(internalAccountSql('$' + params.push(rules.user_ids)));
  }
  if (rules?.device_ids?.length)
    excluded.push(`e.ctx_device_id=ANY($${params.push(rules.device_ids)}::text[])`);
  return `(${excluded.join(' OR ')}) IS NOT TRUE`;
}
