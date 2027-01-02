import {
  supportsTrafficType,
  trafficMarkers,
  validTrafficRule,
} from '../../protocol/src/traffic.js';
import { utf8Bytes } from '../../protocol/src/bytes.js';
import type { EventKind } from '../../protocol/src/types.js';
import type { PropertyRule } from './types.js';

export function propertyValues(
  key: string,
  rule: PropertyRule,
  kind: EventKind,
  redactKeys?: ReadonlySet<string>,
): PropertyRule['enum'] {
  if (
    !key ||
    key === '__proto__' ||
    key.includes('\0') ||
    utf8Bytes(key) > 128 ||
    !['string', 'number', 'boolean'].includes(rule.type)
  )
    throw new Error('Invalid property definition');
  if (
    rule.maxBytes !== undefined &&
    (!Number.isSafeInteger(rule.maxBytes) || rule.maxBytes < 1 || rule.maxBytes > 256)
  )
    throw new Error('Invalid property byte limit');
  if (rule.minimum !== undefined && !Number.isFinite(rule.minimum))
    throw new Error('Invalid property minimum');
  if (
    rule.maximum !== undefined &&
    (!Number.isFinite(rule.maximum) || (rule.minimum !== undefined && rule.maximum < rule.minimum))
  )
    throw new Error('Invalid property maximum');
  for (const value of rule.enum ?? []) {
    if (value !== null && typeof value !== rule.type) throw new Error('Invalid property enum');
    if (
      typeof value === 'string' &&
      (value.includes('\0') || utf8Bytes(value) > (rule.maxBytes ?? 256))
    )
      throw new Error('Invalid property enum');
  }
  if (key !== 'traffic_type' || !supportsTrafficType(kind)) return rule.enum;
  const { maxBytes } = rule;
  const values =
    rule.enum === undefined && maxBytes !== undefined
      ? trafficMarkers.filter((marker) => utf8Bytes(marker) <= maxBytes)
      : rule.enum;
  if (
    rule.minimum !== undefined ||
    rule.maximum !== undefined ||
    !validTrafficRule(rule, values, !!redactKeys?.has(key))
  )
    throw new Error('Invalid traffic_type definition');
  return values;
}
