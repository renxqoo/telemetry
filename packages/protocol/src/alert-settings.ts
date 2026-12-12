import { z } from 'zod';
import { isSensitiveKey, redactText } from './redact.js';
import { logLevels, type AlertRuleKind, type AlertRuleSource } from './types.js';

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const logMatch = z
  .record(
    key,
    z.union([
      z
        .number()
        .finite()
        .refine((v) => !Number.isInteger(v) || Number.isSafeInteger(v)),
      z
        .string()
        .max(256)
        .refine((v) => {
          const cleaned = redactText(v);
          return !cleaned.redacted && !cleaned.truncated;
        }),
      z.boolean(),
      z.null(),
    ]),
  )
  .refine(
    (p) =>
      Object.keys(p).length > 0 &&
      Object.keys(p).length <= 8 &&
      Object.keys(p).every((k) => !isSensitiveKey(k)),
  );
const baseline = z
  .strictObject({
    windows: z.int().min(2).max(24),
    min_samples: z.int().min(2),
    direction: z.enum(['above', 'below']),
    factor: z.number().gt(1).max(1000),
    min_delta: z.int().positive().max(2147483647),
  })
  .refine((b) => b.min_samples <= b.windows);
const correlation = z.strictObject({ group: key, seconds: z.int().min(1).max(86400) });
export const alertOptions = {
  log_level: z.enum(logLevels).optional(),
  log_match: logMatch.optional(),
  baseline: baseline.optional(),
  correlation: correlation.optional(),
};
export const alertPatches = {
  log_level: alertOptions.log_level.nullable(),
  log_match: alertOptions.log_match.nullable(),
  baseline: alertOptions.baseline.nullable(),
  correlation: alertOptions.correlation.nullable(),
};
const options = z.object(alertOptions);
export type AlertOptions = z.infer<typeof options>;
export type AlertPatches = { [K in keyof AlertOptions]?: AlertOptions[K] | null };
type Revision = AlertPatches & {
  kind: AlertRuleKind;
  source?: AlertRuleSource;
  event_name?: string | null;
  threshold_value?: number | null;
};
export function validateAlertOptions(input: Revision, redactKeys?: ReadonlySet<string>) {
  const { kind, log_level, log_match, baseline, correlation, event_name, threshold_value } = input;
  if (
    !options.safeParse({
      log_level: log_level ?? undefined,
      log_match: log_match ?? undefined,
      baseline: baseline ?? undefined,
      correlation: correlation ?? undefined,
    }).success
  )
    return false;
  if (log_match && Object.keys(log_match).some((k) => isSensitiveKey(k, redactKeys))) return false;
  if (kind === 'log_threshold') {
    if (!event_name && !log_level && !log_match) return false;
  } else if (log_level || log_match) return false;
  const counted =
    kind === 'log_threshold' || kind === 'event_threshold' || kind === 'error_threshold';
  if (
    correlation &&
    !counted &&
    kind !== 'behavior_anomaly' &&
    kind !== 'event_drop' &&
    kind !== 'trace_latency'
  )
    return false;
  if (kind === 'behavior_anomaly')
    return Boolean(
      event_name &&
      baseline &&
      (input.source ?? 'server') === 'server' &&
      Number.isSafeInteger(threshold_value) &&
      threshold_value! > 0,
    );
  if (baseline) return counted && threshold_value == null;
  if (counted)
    return (
      typeof threshold_value === 'number' && Number.isFinite(threshold_value) && threshold_value > 0
    );
  return true;
}
