import { createHmac, timingSafeEqual } from 'node:crypto';
import { isValidInstant, uuidSchema } from '../../protocol/src/index.js';
import { traceId } from '../../protocol/src/traces/context.js';
import type {
  ActivityCursor,
  IssuePageKey,
  PageKey,
  SpanPageKey,
} from '../../storage-contract/src/index.js';
import { HttpError } from './errors.js';

const maxCursorLength = 8192;

export interface CursorKey {
  id: string;
  secret: string;
}
interface Payload<T> {
  version: 1;
  binding: string;
  expires: number;
  after: T;
  from: string;
  to: string;
}
export function cursorCodec<
  T extends PageKey | SpanPageKey | IssuePageKey | ActivityCursor | { offset: number } = PageKey,
>(keys: CursorKey[], now: () => number) {
  if (
    !keys.length ||
    keys.some(
      (key) => !/^[A-Za-z0-9_-]{1,128}$/.test(key.id) || Buffer.byteLength(key.secret) < 32,
    ) ||
    new Set(keys.map((key) => key.id)).size !== keys.length
  )
    throw new Error('Invalid cursor signing keys');
  return {
    encode(payload: Omit<Payload<T>, 'version' | 'expires'>) {
      const key = keys[0]!;
      const body = Buffer.from(
        JSON.stringify({ ...payload, version: 1, expires: now() + 15 * 60 * 1000 }),
      ).toString('base64url');
      const signature = createHmac('sha256', key.secret)
        .update(`${key.id}.${body}`)
        .digest('base64url');
      const token = `${key.id}.${body}.${signature}`;
      if (token.length > maxCursorLength) throw new HttpError('storage_unavailable');
      return token;
    },
    decode(token: string): Payload<T> {
      try {
        if (token.length > maxCursorLength) throw new Error();
        const parts = token.split('.');
        if (parts.length !== 3) throw new Error();
        const key = keys.find((candidate) => candidate.id === parts[0]);
        if (!key) throw new Error();
        const expected = createHmac('sha256', key.secret)
          .update(`${parts[0]}.${parts[1]}`)
          .digest();
        const actual = Buffer.from(parts[2]!, 'base64url');
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
          throw new Error();
        const payload = JSON.parse(
          Buffer.from(parts[1]!, 'base64url').toString('utf8'),
        ) as Payload<T>;
        const isIssueCursor =
          payload.after &&
          typeof payload.after === 'object' &&
          'fingerprint' in payload.after &&
          'sort_value' in payload.after;
        if (
          payload.version !== 1 ||
          !Number.isSafeInteger(payload.expires) ||
          payload.expires <= now() ||
          typeof payload.binding !== 'string' ||
          typeof payload.from !== 'string' ||
          typeof payload.to !== 'string' ||
          !payload.after
        )
          throw new Error();
        if (typeof payload.after === 'object' && 'activity_key' in payload.after) {
          if (
            !isValidInstant(payload.from) ||
            !isValidInstant(payload.to) ||
            typeof payload.after.activity_key !== 'string' ||
            !payload.after.activity_key ||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(payload.after.received_at)
          )
            throw new Error();
          return payload;
        }
        if (typeof payload.after === 'object' && 'offset' in payload.after) {
          if (
            !Number.isSafeInteger(payload.after.offset) ||
            payload.after.offset < 0 ||
            payload.after.offset > 1000000
          )
            throw new Error();
          return payload;
        }
        if (isIssueCursor) {
          const issueAfter = payload.after as IssuePageKey;
          if (
            typeof issueAfter.fingerprint !== 'string' ||
            !issueAfter.fingerprint ||
            typeof issueAfter.sort_value !== 'string' ||
            !issueAfter.sort_value
          )
            throw new Error();
          return payload;
        }
        const paged = payload.after as PageKey | SpanPageKey;
        if (
          !isValidInstant(payload.from) ||
          !isValidInstant(payload.to) ||
          typeof paged.received_at !== 'string' ||
          !isValidInstant(paged.received_at) ||
          ('trace_id' in paged
            ? traceId(paged.trace_id) !== paged.trace_id ||
              !('span_id' in paged) ||
              traceId(paged.span_id, 16) !== paged.span_id
            : !('service' in paged) ||
              typeof paged.service !== 'string' ||
              !paged.service ||
              paged.service.includes('\0') ||
              !('source' in paged) ||
              !['browser', 'server'].includes(String(paged.source)) ||
              !('id' in paged) ||
              !uuidSchema.safeParse(paged.id).success)
        )
          throw new Error();
        return payload;
      } catch {
        throw new HttpError('invalid_cursor');
      }
    },
  };
}
