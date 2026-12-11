import * as z from 'zod/mini';
import { projectIdSchema, timestampSchema, uuidSchema } from './schema.js';
import type { Envelope, IngestResponse, Source } from './types.js';

const identity = {
  request_id: uuidSchema,
  project_id: projectIdSchema,
  environment: z.string(),
  service: z.string(),
  source: z.enum(['browser', 'server']),
};
const receipt = z
  .strictObject({
    id: uuidSchema,
    status: z.enum(['stored', 'already_present']),
    received_at: timestampSchema,
    retain_until: timestampSchema,
  })
  .check(z.refine((value) => value.retain_until > value.received_at));
const response = z.strictObject({
  ...identity,
  acknowledged: z.array(receipt).check(z.maxLength(20)),
});
const count = z.number().check(z.gte(0), z.lte(20), z.refine(Number.isSafeInteger));
const dryRunResponse = z.strictObject({
  ...identity,
  dry_run: z.literal(true),
  valid: z.boolean(),
  accepted_count: count,
  rejected_count: count,
  projected_events: z.array(z.object({ id: uuidSchema })).check(z.maxLength(20)),
  errors: z
    .array(
      z.strictObject({
        index: count,
        id: z.optional(uuidSchema),
        reason: z.string().check(z.maxLength(64)),
      }),
    )
    .check(z.maxLength(20)),
});

type Scope = Pick<Envelope, 'environment' | 'service' | 'events'>;

function matchesScope(
  value: z.infer<typeof response> | z.infer<typeof dryRunResponse>,
  scope: Scope,
  source: Source,
  projectId?: string,
): boolean {
  return (
    value.environment === scope.environment &&
    value.service === scope.service &&
    value.source === source &&
    (projectId === undefined || value.project_id === projectId)
  );
}

function matchesEvents(items: readonly { id: string }[], events: Scope['events']): boolean {
  if (items.length !== events.length) return false;
  const ids = new Set(events.map((event) => event.id));
  return ids.size === events.length && items.every(({ id }) => ids.delete(id));
}

export function parseIngestAcknowledgement(
  raw: unknown,
  scope: Scope,
  source: Source,
  projectId?: string,
): IngestResponse | undefined {
  const parsed = response.safeParse(raw);
  if (
    parsed.success &&
    matchesScope(parsed.data, scope, source, projectId) &&
    matchesEvents(parsed.data.acknowledged, scope.events)
  )
    return parsed.data;
}

export function parseIngestDryRun(
  raw: unknown,
  scope: Scope,
  source: Source,
  projectId?: string,
): z.infer<typeof dryRunResponse> | undefined {
  const parsed = dryRunResponse.safeParse(raw);
  if (!parsed.success || !matchesScope(parsed.data, scope, source, projectId)) return;
  const data = parsed.data;
  if (data.valid) {
    if (
      data.accepted_count === scope.events.length &&
      data.rejected_count === 0 &&
      data.errors.length === 0 &&
      matchesEvents(data.projected_events, scope.events)
    )
      return data;
    return;
  }
  if (
    data.accepted_count !== 0 ||
    data.rejected_count < 1 ||
    data.rejected_count > scope.events.length ||
    data.projected_events.length ||
    !data.errors.length ||
    data.errors.length > data.rejected_count
  )
    return;
  if (
    data.errors.length !== data.rejected_count &&
    (data.rejected_count !== scope.events.length ||
      data.errors.length !== 1 ||
      data.errors[0]!.index !== 0 ||
      data.errors[0]!.id !== undefined)
  )
    return;
  const indexes = new Set<number>();
  for (const item of data.errors) {
    const event = scope.events[item.index];
    if (!event || indexes.has(item.index) || (item.id !== undefined && item.id !== event.id))
      return;
    indexes.add(item.index);
  }
  return data;
}
