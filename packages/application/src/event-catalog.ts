import { z } from 'zod';
import { isTrafficType } from '../../protocol/src/traffic.js';
import type { PropertyRule } from './config.js';
import { canonicalize, isSensitiveKey, redactText, utf8Bytes } from '../../protocol/src/index.js';

const id = z
  .string()
  .regex(/^[a-z][a-z0-9_.-]*$/)
  .max(64);
const version = z.number().int().positive().safe();
const versions = z
  .array(version)
  .min(1)
  .max(32)
  .refine((items) => new Set(items).size === items.length);
function catalogText(max: number) {
  return z
    .string()
    .max(max)
    .refine((value) => value.trim().length > 0 && !value.includes('\0'));
}
const scalar = z.union([
  z
    .string()
    .refine(
      (value) => !value.includes('\0') && utf8Bytes(value) <= 256 && !redactText(value).redacted,
    ),
  z.number().refine((value) => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
  z.null(),
]);
const properties = z.record(id, scalar).refine((value) => Object.keys(value).length <= 32);
const match = properties.refine((value) => Object.keys(value).length > 0).optional();
const operand = z.union([id, z.number()]);
const compute = z
  .array(
    z.strictObject({
      to: id,
      left: operand,
      right: operand,
      op: z.enum(['add', 'subtract', 'multiply', 'divide']),
    }),
  )
  .min(1)
  .max(32)
  .optional();
const transform = z
  .strictObject({
    from: id,
    to: id,
    type: z.enum(['number', 'boolean', 'string']).optional(),
    scale: z.number().optional(),
  })
  .refine(
    (rule) =>
      rule.scale === undefined ||
      (rule.scale !== 0 && (rule.type === undefined || rule.type === 'number')),
  );
const mapping = z.strictObject({
  source: z.enum(['browser', 'server']),
  from: id,
  to: id,
  match,
  versions: versions.optional(),
  target_version: version.optional(),
  transforms: z.array(transform).min(1).max(32).optional(),
  compute,
});
const metricCount = z.number().int().positive().optional();
const rate = z.number().positive().max(1).optional();
const governance = z.strictObject({
  common_properties: properties.optional(),
  virtual_events: z
    .array(z.strictObject({ name: id, from: z.array(id).min(1).max(32), match, compute }))
    .max(32)
    .optional(),
  deduplicate: z
    .array(z.strictObject({ name: id, key: id }))
    .max(128)
    .optional(),
  quality: z
    .strictObject({
      missing_rate: rate,
      country_missing_rate: rate,
      page_url_missing_rate: rate,
      type_errors: metricCount,
      unknown_events: metricCount,
      unknown_properties: metricCount,
      drift_rate: rate,
      deprecated_events: metricCount,
      invalid_rules: metricCount,
      silent_rules: metricCount,
      rejected_events: metricCount,
    })
    .optional(),
});
const ruleBase = {
  id,
  to: id,
  selector: z
    .string()
    .max(128)
    .regex(/^[.#]?[A-Za-z][A-Za-z0-9_-]*$/),
};
const rule = z.discriminatedUnion('kind', [
  z.strictObject({ ...ruleBase, kind: z.literal('click') }),
  z.strictObject({ ...ruleBase, kind: z.literal('form_result') }),
  z.strictObject({
    ...ruleBase,
    kind: z.literal('exposure'),
    threshold: z.number().positive().max(1),
    min_duration_ms: z.number().int().positive(),
  }),
  z.strictObject({
    ...ruleBase,
    kind: z.literal('scroll_depth'),
    threshold: z.number().positive().max(100),
  }),
  z.strictObject({
    ...ruleBase,
    kind: z.literal('visibility'),
    min_duration_ms: z.number().int().positive(),
  }),
]);
const visual = z
  .strictObject({
    active_version: version,
    candidate_version: version.optional(),
    retained_versions: versions.optional(),
    rollout_percent: z.number().int().min(0).max(100).optional(),
    versions: z
      .array(z.strictObject({ version, rules: z.array(rule).max(128) }))
      .min(1)
      .max(16),
  })
  .refine((channel) => {
    const releases = new Set(channel.versions.map((item) => item.version));
    return (
      releases.size === channel.versions.length &&
      releases.has(channel.active_version) &&
      (!channel.retained_versions ||
        channel.retained_versions.every(
          (v) => releases.has(v) && v !== channel.candidate_version,
        )) &&
      (channel.candidate_version === undefined
        ? channel.rollout_percent === undefined
        : channel.rollout_percent !== undefined &&
          channel.candidate_version !== channel.active_version &&
          releases.has(channel.candidate_version)) &&
      channel.versions.every(
        (release) => new Set(release.rules.map((entry) => entry.id)).size === release.rules.length,
      )
    );
  });
export const technicalPageEvents = new Set(['page_checkpoint', 'page_segment']);
export function pageEventRules(eventName: z.ZodString) {
  const role = z.array(eventName).min(1).max(16);
  return z.strictObject({ view: role, leave: role }).refine(({ view, leave }) => {
    const names = [...view, ...leave];
    return (
      new Set(names).size === names.length && !names.some((name) => technicalPageEvents.has(name))
    );
  });
}
export const eventCatalogFields = {
  profile_rules: z
    .array(
      z.strictObject({
        event: id,
        service: id,
        field: id,
        op: z.enum(['count', 'first', 'last', 'add']),
        property: id.optional(),
      }),
    )
    .max(32)
    .optional(),

  page_events: pageEventRules(id).nullish(),
  event_metadata: z
    .record(
      id,
      z.strictObject({
        display_name: catalogText(128),
        owner: catalogText(128).optional(),
        trigger: catalogText(512).optional(),
        version: version.optional(),
        compatible_versions: versions.optional(),
        deprecated: z.boolean().optional(),
        retired: z.boolean().optional(),
      }),
    )
    .optional(),
  event_mappings: z.array(mapping).max(128).optional(),
  event_governance: governance.optional(),
  visual_rules: visual.optional(),
};
export type Mapping = z.infer<typeof mapping>;
export type Calculations = z.infer<typeof compute>;
export type VisualChannel = z.infer<typeof visual>;
const catalog = z.object(eventCatalogFields);
type Catalog = z.infer<typeof catalog> & {
  events: Record<string, Record<string, PropertyRule>>;
  redact_keys?: string[];
  policy_mode?: string;
};

export function permitsProperty(value: unknown, rule: PropertyRule): boolean {
  if (value === null) return rule.nullable;
  if (typeof value !== rule.type) return false;
  if (rule.values && !rule.values.includes(value as never)) return false;
  return (
    typeof value !== 'number' ||
    ((rule.min === undefined || value >= rule.min) && (rule.max === undefined || value <= rule.max))
  );
}

export function validCatalog(project: Catalog) {
  const registered = (name: string) => Object.hasOwn(project.events, name);
  const redacted = new Set(project.redact_keys?.map((key) => key.toLowerCase()));
  const safe = (name: string | number) =>
    typeof name === 'number' || !isSensitiveKey(name, redacted);
  const safeCompute = (steps: Calculations) =>
    !steps || steps.every((step) => safe(step.to) && safe(step.left) && safe(step.right));
  const settings = project.event_governance;
  if (
    project.visual_rules &&
    ![
      'rule_id',
      'rule_version',
      'status',
      'success',
      'depth',
      'duration_ms',
      'visible_ratio',
    ].every(safe)
  )
    return false;
  if (
    !safe('event_version') &&
    (Object.values(project.event_metadata ?? {}).some((item) => item.compatible_versions) ||
      project.event_mappings?.some((rule) => rule.versions || rule.target_version))
  )
    return false;
  const virtual = new Set(settings?.virtual_events?.map((definition) => definition.name));
  const physical = (name: string) => !virtual.has(name) && name !== 'visual_signal';
  if (
    project.page_events &&
    [...project.page_events.view, ...project.page_events.leave].some(
      (name) => !physical(name) || (project.policy_mode === 'strict' && !registered(name)),
    )
  )
    return false;
  if (Object.keys(project.event_metadata ?? {}).some((name) => !registered(name))) return false;
  if (settings) {
    const defaults = settings.common_properties;
    if (!Object.keys(defaults ?? {}).every(safe)) return false;
    if (defaults && Object.hasOwn(defaults, 'traffic_type')) {
      const marker = defaults.traffic_type;
      if (!isTrafficType(marker)) return false;
      for (const { traffic_type } of Object.values(project.events))
        if (traffic_type && !permitsProperty(marker, traffic_type)) return false;
    }
    if (
      settings.virtual_events &&
      (virtual.size !== settings.virtual_events.length ||
        settings.virtual_events.some(
          (definition) =>
            !registered(definition.name) ||
            definition.name === 'visual_signal' ||
            definition.from.some((name) => !physical(name)) ||
            !Object.keys(definition.match ?? {}).every(safe) ||
            !safeCompute(definition.compute),
        ))
    )
      return false;
    if (
      settings.deduplicate &&
      (new Set(settings.deduplicate.map((item) => item.name)).size !==
        settings.deduplicate.length ||
        settings.deduplicate.some(
          (item) => !registered(item.name) || !physical(item.name) || !safe(item.key),
        ))
    )
      return false;
  }
  if (
    project.visual_rules?.versions.some((release) =>
      release.rules.some((entry) => !registered(entry.to) || !physical(entry.to)),
    )
  )
    return false;
  for (const item of project.event_mappings ?? []) {
    if (
      (item.from === item.to &&
        (!item.versions || !item.target_version || item.versions.includes(item.target_version))) ||
      (item.target_version !== undefined &&
        project.event_metadata?.[item.to]?.compatible_versions?.includes(item.target_version) ===
          false) ||
      item.versions?.some(
        (v) => project.event_metadata?.[item.from]?.compatible_versions?.includes(v) === false,
      ) ||
      !physical(item.from) ||
      !physical(item.to) ||
      !registered(item.to) ||
      (project.policy_mode !== 'standard' && !registered(item.from)) ||
      !Object.keys(item.match ?? {}).every(safe) ||
      !safeCompute(item.compute) ||
      item.compute?.some((step) => step.to === 'traffic_type') ||
      item.transforms?.some(
        (step) =>
          step.from === 'traffic_type' ||
          step.to === 'traffic_type' ||
          !safe(step.from) ||
          !safe(step.to),
      )
    )
      return false;
  }
  return true;
}

export function validVisualTransition(
  previous: VisualChannel | undefined,
  next: VisualChannel | undefined,
) {
  if (!previous) return true;
  if (!next) return false;
  const highest = Math.max(...previous.versions.map((release) => release.version));
  if (!next.versions.some((release) => release.version >= highest)) return false;
  return next.versions.every((release) => {
    const old = previous.versions.find((item) => item.version === release.version);
    return old ? canonicalize(old) === canonicalize(release) : release.version > highest;
  });
}
