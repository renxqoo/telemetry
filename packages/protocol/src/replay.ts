import * as z from 'zod/mini';
import { isValidInstant } from './schema.js';
import { redactText } from './redact.js';

export const replayLimits = {
  chunkBytes: 32768,
  chunks: 512,
  frames: 64,
  boxes: 160,
  durationMs: 1800000,
  viewport: 32768,
  scroll: 100000000,
  retentionDays: 7,
  listSize: 100,
  pageSize: 16,
} as const;

const offset = z.int().check(z.gte(0), z.lte(replayLimits.durationMs));
const coord = z.int().check(z.gte(0), z.lte(replayLimits.viewport));
const scroll = z.int().check(z.gte(0), z.lte(replayLimits.scroll));
const size = z.int().check(z.gte(1), z.lte(replayLimits.viewport));
export const replayBoxSchema = z.strictObject({
  kind: z.enum(['block', 'text', 'button', 'link', 'media', 'field', 'nav', 'heading', 'masked']),
  tone: z.optional(z.int().check(z.gte(0), z.lte(63))),
  radius: z.optional(z.int().check(z.gte(0), z.lte(64))),
  fixed: z.optional(z.literal(true)),
  x: coord,
  y: coord,
  w: size,
  h: size,
});
export const replayFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('layout'),
    t: offset,
    width: size,
    height: size,
    scroll_x: scroll,
    scroll_y: scroll,
    boxes: z.array(replayBoxSchema).check(z.maxLength(replayLimits.boxes)),
  }),
  z.strictObject({ type: z.enum(['move', 'click']), t: offset, x: coord, y: coord }),
  z.strictObject({ type: z.literal('scroll'), t: offset, x: scroll, y: scroll }),
  z.strictObject({ type: z.enum(['navigate', 'hidden', 'visible', 'end']), t: offset }),
]);
const seq = z.int().check(z.gte(0), z.lt(replayLimits.chunks));
const uuid = z.uuid();
const user = z.string().check(
  z.regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  z.refine(
    (id) =>
      !redactText(id).redacted &&
      !/(?:secret|password|token|cookie|bearer|api[_-]?key)/i.test(id) &&
      !/^[0-9.-]{10,19}$/.test(id),
  ),
);
export const replayChunkSchema = z
  .strictObject({
    replay_id: uuid,
    started_at: z.optional(z.string().check(z.refine(isValidInstant))),
    session_id: uuid,
    device_id: z.optional(uuid),
    user_id: z.optional(user),
    seq,
    frames: z.array(replayFrameSchema).check(z.minLength(1), z.maxLength(replayLimits.frames)),
  })
  .check(
    z.refine(
      (c) =>
        (c.started_at === undefined || c.seq === 0) &&
        (c.seq !== 0 || (c.frames[0]?.type === 'layout' && c.frames[0].t === 0)) &&
        c.frames.every(
          (f, i) =>
            (!i || f.t >= c.frames[i - 1]!.t) && (f.type !== 'end' || i === c.frames.length - 1),
        ),
    ),
  );
export const replayEnvelopeSchema = z.strictObject({
  schema_version: z.literal('1'),
  project_key: z.string().check(z.minLength(1), z.maxLength(256)),
  environment: z.string().check(z.minLength(1), z.maxLength(32)),
  service: z.string().check(z.minLength(1), z.maxLength(64)),
  chunk: replayChunkSchema,
});
export type ReplayBox = z.infer<typeof replayBoxSchema>;
export type ReplayFrame = z.infer<typeof replayFrameSchema>;
export type ReplayChunk = z.infer<typeof replayChunkSchema>;
export type ReplayEnvelope = z.infer<typeof replayEnvelopeSchema>;
export type ReplayLocation =
  | {
      status: 'matched';
      basis: 'client_clock';
      offset_ms: number;
      replay_id: string;
      session_id: string;
      started_at: string;
    }
  | {
      status: 'unavailable';
      reason:
        | 'missing_session'
        | 'missing_start'
        | 'outside_recording'
        | 'ambiguous'
        | 'no_recording';
    };
export interface ReplaySummary {
  started_at?: string;
  replay_id: string;
  session_id: string;
  user_id?: string;
  device_id?: string;
  service: string;
  environment: string;
  received_at: string;
  expires_at: string;
  duration_ms: number;
  chunk_count: number;
  frame_count: number;
  ended: boolean;
}
export interface ReplayList {
  items: ReplaySummary[];
  next_after: string | null;
}
export interface ReplayPage {
  summary: ReplaySummary;
  chunks: { seq: number; frames: ReplayFrame[] }[];
  next_after_seq: number | null;
}
