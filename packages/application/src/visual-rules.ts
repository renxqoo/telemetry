import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isTrafficType } from '../../protocol/src/traffic.js';
import type { TelemetryEvent } from '../../protocol/src/types.js';
import type { VisualChannel } from './event-catalog.js';

export const visualRequest = z.strictObject({
  project_key: z.string().min(1).max(128),
  device_id: z.string().min(1).max(128),
  version: z.number().int().nonnegative().optional(),
});
function selected(projectId: string, channel: VisualChannel | undefined, device: string) {
  const bucket =
    createHash('sha256')
      .update(projectId + '\0' + device)
      .digest()
      .readUInt32BE(0) % 100;
  return channel && channel.candidate_version && bucket < (channel.rollout_percent ?? 0)
    ? channel.candidate_version
    : (channel?.active_version ?? 0);
}
export function visualRelease(
  projectId: string,
  channel: VisualChannel | undefined,
  request: z.infer<typeof visualRequest>,
) {
  const version = selected(projectId, channel, request.device_id);
  if (request.version === version) return { version, changed: false };
  const rules = channel?.versions.find((release) => release.version === version)?.rules ?? [];
  return {
    version,
    changed: true,
    rules: rules.map(({ to: _target, ...publicFields }) => publicFields),
  };
}
export function visualSignal(projectId: string, channel: VisualChannel, event: TelemetryEvent) {
  const { rule_id, rule_version, status, success, depth, duration_ms } = event.properties;
  const device = event.context?.device_id;
  if (typeof rule_version !== 'number') return undefined;
  if (!channel.retained_versions?.includes(rule_version)) {
    const grey = !!channel.rollout_percent && channel.rollout_percent < 100;
    if ((grey && !device) || selected(projectId, channel, device ?? '') !== rule_version)
      return undefined;
  }
  const rule = channel.versions
    .find((item) => item.version === rule_version)
    ?.rules.find((entry) => entry.id === rule_id);
  if (!rule) return undefined;
  const { traffic_type, ...fields } = event.properties;
  if (traffic_type !== undefined && !isTrafficType(traffic_type)) return undefined;
  const size = Object.keys(fields).length;
  if (size === 3 && status === 'selector_missing') return event;
  let valid = false;
  switch (rule.kind) {
    case 'click':
      valid = size === 2;
      break;
    case 'form_result':
      valid = size === 3 && typeof success === 'boolean';
      break;
    case 'scroll_depth':
      valid = size === 3 && typeof depth === 'number' && depth >= rule.threshold && depth <= 100;
      break;
    case 'exposure':
      valid =
        size === 4 &&
        typeof event.properties.visible_ratio === 'number' &&
        event.properties.visible_ratio >= rule.threshold &&
        event.properties.visible_ratio <= 1 &&
        typeof duration_ms === 'number' &&
        Number.isSafeInteger(duration_ms) &&
        duration_ms >= rule.min_duration_ms;
      break;
    case 'visibility':
      valid =
        size === 3 &&
        typeof duration_ms === 'number' &&
        Number.isSafeInteger(duration_ms) &&
        duration_ms >= rule.min_duration_ms;
      break;
  }
  return valid ? { ...event, name: rule.to } : undefined;
}
