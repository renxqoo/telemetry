import { cursorCodec, type CursorKey } from './cursor.js';
import { hash } from './security.js';
import { HttpError } from './errors.js';
import { z } from 'zod';
export const pageFields = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
};
export function pageFor(
  keys: CursorKey[],
  now: () => number,
  scope: unknown,
  input: { limit: number; cursor?: string },
) {
  const codec = cursorCodec<{ offset: number }>(keys, now);
  const { cursor, ...filters } = input;
  const binding = hash({ scope, input: filters });
  const token = cursor ? codec.decode(cursor) : undefined;
  if (token && token.binding !== binding) throw new HttpError('invalid_cursor');
  const offset = token?.after.offset ?? 0;
  const limit = input.limit;
  return {
    offset,
    limit,
    wrap<T>(items: T[]) {
      return {
        items: items.slice(0, limit),
        next_cursor:
          items.length > limit
            ? codec.encode({ binding, after: { offset: offset + limit }, from: '', to: '' })
            : null,
      };
    },
  };
}
export function parse<T>(schema: z.ZodType<T>, raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success) throw new HttpError('invalid_request');
  return result.data;
}
export function search(request: Request) {
  const params = new URL(request.url).searchParams;
  const obj = Object.fromEntries(params);
  if (Object.keys(obj).length !== params.size) throw new HttpError('invalid_request');
  return obj;
}
