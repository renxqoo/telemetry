import { z } from 'zod';
import { isValidInstant, utf8Bytes } from '../../protocol/src/index.js';
import type { AudienceDefinition } from '../../protocol/src/types.js';

const name = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
const property = z
  .string()
  .min(1)
  .refine((v) => !v.includes('\0') && utf8Bytes(v) <= 128);
const value = z.union([
  z.string().refine((v) => !v.includes('\0') && utf8Bytes(v) <= 256),
  z.number().finite(),
  z.boolean(),
]);

const base = { name, expires_at: z.string().refine(isValidInstant).optional() };
const condition = {
  property,
  op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'prefix', 'between']).optional(),
  value: z.union([value, z.array(z.number().finite()).length(2)]),
};
const wellTyped = (item: z.infer<typeof conditionSchema>) => {
  if (item.op === 'between') return Array.isArray(item.value) && item.value[0]! <= item.value[1]!;
  if (Array.isArray(item.value)) return false;
  if (item.op === 'contains' || item.op === 'prefix')
    return typeof item.value === 'string' && item.value.length > 0;
  if (item.op && !['eq', 'neq'].includes(item.op)) return typeof item.value === 'number';
  return true;
};
const conditionSchema = z.strictObject(condition);
const signal = {
  service: z.string().min(1).max(64).optional(),
  window_seconds: z
    .int()
    .positive()
    .max(30 * 86400)
    .optional(),
};
const bounds = { min: z.number().finite().optional(), max: z.number().finite().optional() };
const inOrder = ({ min, max }: { min?: number; max?: number }) =>
  (min !== undefined || max !== undefined) && (min ?? -Infinity) <= (max ?? Infinity);
const countLimits = ({ min, max }: { min?: number; max?: number }) =>
  [min, max].every((n) => n === undefined || (n >= 0 && Number.isSafeInteger(n)));
const eventTag = z
  .strictObject({
    ...base,
    ...signal,
    ...bounds,
    kind: z.enum(['event', 'error']),
    event_name: name.optional(),
    source: z.enum(['server', 'browser']).optional(),
    properties: z
      .record(property, value.nullable())
      .refine((v) => Object.keys(v).length <= 8)
      .optional(),
    where: z.array(conditionSchema.refine(wellTyped)).min(1).max(8).optional(),
    measure: property.optional(),
    metric: z
      .enum([
        'count',
        'active_days',
        'sum',
        'avg',
        'min',
        'max',
        'first_age_seconds',
        'last_age_seconds',
      ])
      .optional(),
  })
  .refine((tag) => {
    if (!inOrder(tag) || (tag.kind === 'event' && !tag.event_name)) return false;
    const numeric = ['sum', 'avg', 'min', 'max'].includes(tag.metric ?? 'count');
    return numeric ? Boolean(tag.measure) : !tag.measure && countLimits(tag);
  });
const accountId = z
  .string()
  .min(1)
  .refine((id) => !id.includes('\0') && utf8Bytes(id) <= 128);
const unique = (items: string[]) => new Set(items).size === items.length;
const tag = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('profile'), ...condition }).refine(wellTyped),
  z.strictObject({
    ...base,
    kind: z.literal('list'),
    environment: property,
    user_ids: z.array(accountId).min(1).max(1000).refine(unique),
  }),
  z.strictObject({
    ...base,
    ...signal,
    kind: z.literal('sequence'),
    steps: z.array(name).min(2).max(12),
  }),
  z
    .strictObject({
      ...base,
      ...signal,
      ...bounds,
      kind: z.literal('trace'),
      span_name: property.optional(),
      status_code: z.int().min(0).max(2).optional(),
      min_duration_ms: z.number().nonnegative().optional(),
    })
    .refine((t) => inOrder(t) && countLimits(t)),
  eventTag,
]);
const references = z
  .array(z.string().regex(/^@?[a-z][a-z0-9_.-]{0,63}$/))
  .min(1)
  .max(32)
  .refine(unique)
  .optional();
const segment = z
  .strictObject({ name, all: references, any: references, none: references })
  .refine(
    ({ all = [], any = [], none = [] }) =>
      Boolean(all.length || any.length || none.length) &&
      !all.some((t) => none.includes(t)) &&
      (!any.length || any.some((t) => !none.includes(t))),
  );
export const audienceDefinitionSchema = z
  .strictObject({
    tags: z.array(tag).max(32),
    segments: z.array(segment).max(32),
  })
  .refine(({ tags, segments }) => {
    const names = new Set(tags.map((t) => t.name));
    if (names.size !== tags.length || !unique(segments.map((s) => s.name))) return false;
    const ready = new Set<string>();
    for (let pass = 0; pass < segments.length; pass++) {
      const previous = ready.size;
      for (const { name, all = [], any = [], none = [] } of segments)
        if ([...all, ...any, ...none].every((x) => names.has(x) || ready.has(x)))
          ready.add('@' + name);
      if (ready.size === previous) break;
    }
    return ready.size === segments.length;
  })
  .transform((v) => v as AudienceDefinition);
export const audienceFields = {
  snapshot_id: z.uuid().optional(),
  snapshot_version: z
    .union([
      z.int().positive(),
      z
        .string()
        .regex(/^[1-9][0-9]{0,8}$/)
        .transform(Number),
    ])
    .refine((v) => v <= 2147483647)
    .optional(),
  time_field: z.enum(['received_at', 'occurred_at']).optional(),
  time_zone: z.string().min(1).max(64).optional(),
  tag: name.optional(),
  segment: name.optional(),
};

export const audienceQuerySchema = z
  .strictObject({
    environment: z.string().min(1).max(32),
    from: z.string().refine(isValidInstant).optional(),
    to: z.string().refine(isValidInstant).optional(),
    user_id: accountId.optional(),
    after_user_id: accountId.optional(),
    ...audienceFields,
    limit: z.int().min(1).max(200).default(50),
  })
  .refine((body) => !(body.user_id && body.after_user_id));
