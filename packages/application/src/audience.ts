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
const profileTag = z.strictObject({ name, kind: z.literal('profile'), property, value });
const eventTag = z
  .strictObject({
    name,
    kind: z.literal('event'),
    event_name: name,
    service: z.string().min(1).max(64).optional(),
    source: z.enum(['server', 'browser']).optional(),
    properties: z
      .record(property, value.nullable())
      .refine((v) => Object.keys(v).length <= 8)
      .optional(),
    metric: z.enum(['count', 'active_days']).optional(),
    min: z.int().nonnegative().optional(),
    max: z.int().nonnegative().optional(),
  })
  .refine(
    ({ min, max }) => (min !== undefined || max !== undefined) && (min ?? 0) <= (max ?? Infinity),
  );
const references = z
  .array(name)
  .min(1)
  .max(32)
  .refine((items) => new Set(items).size === items.length)
  .optional();
const segment = z
  .strictObject({ name, all: references, any: references, none: references })
  .refine((definition) => Boolean(definition.all || definition.any || definition.none));

export const audienceDefinitionSchema: z.ZodType<AudienceDefinition> = z
  .strictObject({
    tags: z.array(z.discriminatedUnion('kind', [profileTag, eventTag])).max(32),
    segments: z.array(segment).max(32),
  })
  .refine(({ tags, segments }) => {
    const names = new Set(tags.map((tag) => tag.name));
    if (names.size !== tags.length || new Set(segments.map((s) => s.name)).size !== segments.length)
      return false;
    return segments.every(
      ({ all = [], any = [], none = [] }) =>
        [...all, ...any, ...none].every((tag) => names.has(tag)) &&
        !all.some((tag) => none.includes(tag)) &&
        (!any.length || any.some((tag) => !none.includes(tag))),
    );
  });

const accountId = z
  .string()
  .min(1)
  .refine((id) => !id.includes('\0') && utf8Bytes(id) <= 128);
export const audienceFields = {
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
