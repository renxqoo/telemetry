import { z } from 'zod';
import { replayLimits } from '../../protocol/src/replay.js';
import type { ProductAccess } from '../../storage-contract/src/index.js';
import type { ProductRoutesRuntime } from './product-routes.js';
import { HttpError } from './errors.js';
import { jsonResponse } from './http.js';

const scope = z.strictObject({
  service: z.string().min(1).max(64),
  environment: z.string().min(1).max(32),
});
const id = z.uuid();
const list = scope.extend({
  account_id: z
    .string()
    .min(1)
    .max(128)
    .refine((v) => !v.includes('\0'))
    .optional(),
  user_id: z.string().min(1).max(128).optional(),
  session_id: id.optional(),
  after: z.string().min(1).max(36).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .transform(Number)
    .pipe(z.int().max(replayLimits.listSize))
    .default(25),
});
const detail = scope.extend({
  after_seq: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,2})$/)
    .transform(Number)
    .pipe(z.int().lt(replayLimits.chunks))
    .optional(),
});

function parameters<T>(request: Request, schema: z.ZodType<T>): T {
  const search = new URL(request.url).searchParams;
  const raw = Object.fromEntries(search);
  if (search.size !== Object.keys(raw).length) throw new HttpError('invalid_request');
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError('invalid_request');
  return parsed.data;
}

export function registerReplayRoutes(
  runtime: ProductRoutesRuntime,
  authorize: (
    request: Request,
    environment: string,
    service: string,
    permission: 'read:replays' | 'delete:replays',
    additional?: 'read:errors' | 'read:events' | 'read:journeys',
  ) => ProductAccess,
) {
  const { app, store } = runtime;
  app.get('/v1/replays', async (c) => {
    const request = c.req.raw;
    const { environment, ...input } = parameters(request, list);
    if (input.user_id && input.account_id) throw new HttpError('invalid_request');
    const access = authorize(
      request,
      environment,
      input.service,
      'read:replays',
      input.account_id ? 'read:events' : undefined,
    );
    if (!store.replays) throw new HttpError('storage_unavailable');
    return jsonResponse(
      await runtime.operation(request, (op) => store.replays!.list(input, access, op)),
    );
  });
  app.get('/v1/replays/locate', async (c) => {
    const request = c.req.raw;
    const query = parameters(
      request,
      z.union([scope.extend({ error_id: id }), scope.extend({ event_id: id })]),
    );
    const { environment, service } = query;
    const input =
      'event_id' in query
        ? { service, kind: 'event' as const, id: query.event_id }
        : { service, kind: 'error' as const, id: query.error_id };
    const access = authorize(
      request,
      environment,
      service,
      'read:replays',
      input.kind === 'event' ? 'read:journeys' : 'read:errors',
    );
    if (!store.replays?.locate) throw new HttpError('storage_unavailable');
    return jsonResponse(
      await runtime.operation(request, (op) => store.replays!.locate(input, access, op)),
    );
  });
  app.get('/v1/replays/:id', async (c) => {
    const request = c.req.raw;
    const { environment, ...input } = parameters(request, detail);
    const access = authorize(request, environment, input.service, 'read:replays');
    const parsed = id.safeParse(c.req.param('id'));
    if (!parsed.success) throw new HttpError('invalid_request');
    if (!store.replays) throw new HttpError('storage_unavailable');
    return jsonResponse(
      await runtime.operation(request, (op) =>
        store.replays!.read({ ...input, replay_id: parsed.data }, access, op),
      ),
    );
  });
  app.delete('/v1/replays/:id', async (c) => {
    const request = c.req.raw;
    const { environment, service } = parameters(request, scope);
    const access = authorize(request, environment, service, 'delete:replays');
    const parsed = id.safeParse(c.req.param('id'));
    if (!parsed.success) throw new HttpError('invalid_request');
    if (!store.replays) throw new HttpError('storage_unavailable');
    const replay_id = parsed.data;
    await runtime.operation(
      request,
      (op) => store.replays!.remove({ service, replay_id }, access, op),
      true,
    );
    return jsonResponse({ replay_id, deleted: true });
  });
}
