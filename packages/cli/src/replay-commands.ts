import { isDeepStrictEqual } from 'node:util';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isValidInstant, utf8Bytes } from '../../protocol/src/index.js';
import {
  replayChunkSchema,
  replayEnvelopeSchema,
  replayLimits,
  type ReplayLocation,
  type ReplayFrame,
  type ReplayList,
  type ReplayPage,
  type ReplaySummary,
} from '../../protocol/src/replay.js';
import type { ProductCliAuth, ProductCliHelpers } from './product-commands.js';
import { renderReplay } from './replay-player.js';

type Options = Record<string, string>;
const identity = replayChunkSchema.shape;
const scope = replayEnvelopeSchema.shape;
const summaryKeys = [
  'started_at',
  'replay_id',
  'session_id',
  'device_id',
  'user_id',
  'service',
  'environment',
  'received_at',
  'expires_at',
  'duration_ms',
  'chunk_count',
  'frame_count',
  'ended',
];

function hasOnly(value: unknown, keys: string[]): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

function bounded(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validSummary(item: ReplaySummary, options: Options): boolean {
  return (
    hasOnly(item, summaryKeys) &&
    identity.replay_id.safeParse(item.replay_id).success &&
    identity.session_id.safeParse(item.session_id).success &&
    identity.device_id.safeParse(item.device_id).success &&
    identity.user_id.safeParse(item.user_id).success &&
    item.environment === options.environment &&
    item.service === options.service &&
    (!options.id || item.replay_id.toLowerCase() === options.id.toLowerCase()) &&
    (!options.session_id || item.session_id.toLowerCase() === options.session_id.toLowerCase()) &&
    (!options.user_id || item.user_id === options.user_id) &&
    identity.started_at.safeParse(item.started_at).success &&
    typeof item.received_at === 'string' &&
    isValidInstant(item.received_at) &&
    typeof item.expires_at === 'string' &&
    isValidInstant(item.expires_at) &&
    item.expires_at > item.received_at &&
    typeof item.ended === 'boolean' &&
    bounded(item.duration_ms, 0, replayLimits.durationMs) &&
    bounded(item.chunk_count, 1, replayLimits.chunks) &&
    bounded(item.frame_count, item.chunk_count, item.chunk_count * replayLimits.frames)
  );
}

function validList(value: unknown, options: Options): value is ReplayList {
  const list = value as ReplayList;
  return (
    hasOnly(list, ['items', 'next_after']) &&
    Array.isArray(list.items) &&
    list.items.length <= Number(options.limit ?? replayLimits.listSize) &&
    list.items.every((item) => validSummary(item, options)) &&
    (list.next_after === null ||
      (identity.replay_id.safeParse(list.next_after).success &&
        list.next_after !== options.after &&
        list.next_after === list.items.at(-1)?.replay_id))
  );
}

function readPage(
  value: unknown,
  options: Options,
  firstSeq: number,
  previousTime: number,
  helpers: ProductCliHelpers,
): ReplayPage {
  const page = value as ReplayPage;
  if (
    !hasOnly(page, ['summary', 'chunks', 'next_after_seq']) ||
    !validSummary(page.summary, options) ||
    !Array.isArray(page.chunks) ||
    page.chunks.length > replayLimits.pageSize
  )
    helpers.fail('Invalid replay page.');
  const { summary, chunks, next_after_seq } = page;
  const nextSeq = firstSeq + chunks.length;
  if (
    (!chunks.length && firstSeq < summary.chunk_count) ||
    (chunks.length && nextSeq > summary.chunk_count) ||
    next_after_seq !== (nextSeq < summary.chunk_count ? nextSeq - 1 : null)
  )
    helpers.fail('Invalid replay pagination.');
  let time = previousTime;
  let frameCount = 0;
  for (const [index, chunk] of chunks.entries()) {
    if (
      !hasOnly(chunk, ['seq', 'frames']) ||
      chunk.seq !== firstSeq + index ||
      utf8Bytes(JSON.stringify(chunk)) > replayLimits.chunkBytes
    )
      helpers.fail('Invalid replay chunk.');
    const parsed = replayChunkSchema.safeParse({
      replay_id: summary.replay_id,
      session_id: summary.session_id,
      seq: chunk.seq,
      frames: chunk.frames,
    });
    if (!parsed.success) helpers.fail('Invalid replay frames.');
    const frames = parsed.data.frames;
    const last = frames.at(-1)!;
    const finalChunk = chunk.seq + 1 === summary.chunk_count;
    if (
      frames[0]!.t < time ||
      last.t > summary.duration_ms ||
      (finalChunk && last.t !== summary.duration_ms) ||
      (last.type === 'end') !== (finalChunk && summary.ended)
    )
      helpers.fail('Inconsistent replay timeline.');
    time = last.t;
    frameCount += frames.length;
    chunk.frames = frames;
  }
  const otherChunks = summary.chunk_count - chunks.length;
  if (!bounded(summary.frame_count - frameCount, otherChunks, otherChunks * replayLimits.frames))
    helpers.fail('Inconsistent replay frame count.');
  return page;
}

async function saveReplay(path: string, html: string, helpers: ProductCliHelpers): Promise<void> {
  const handle = await open(path, 'wx', 0o600).catch(() =>
    helpers.fail('Cannot create replay file. Choose a new path.'),
  );
  try {
    try {
      await handle.writeFile(html);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    await unlink(path).catch(() => undefined);
    helpers.fail('Cannot write replay file.');
  }
}

function validateOptions(command: string, options: Options, helpers: ProductCliHelpers): void {
  helpers.ensure(options, ['environment', 'service']);
  if (
    !scope.environment.safeParse(options.environment).success ||
    !scope.service.safeParse(options.service).success ||
    !options.environment.trim() ||
    !options.service.trim()
  )
    helpers.fail('Invalid replay scope.', 2);
  if (command === 'replays list') {
    if (
      (options.account_id &&
        (options.user_id ||
          utf8Bytes(options.account_id) > 128 ||
          options.account_id.includes('\0'))) ||
      (options.session_id && !identity.session_id.safeParse(options.session_id).success) ||
      !identity.user_id.safeParse(options.user_id).success ||
      (options.after && !identity.replay_id.safeParse(options.after).success) ||
      (options.limit &&
        (!/^[1-9]\d*$/.test(options.limit) || Number(options.limit) > replayLimits.listSize))
    )
      helpers.fail('Invalid replay filters.', 2);
    return;
  }
  if (command === 'replays locate' || options.error_id) {
    if (options.id || !identity.replay_id.safeParse(options.error_id).success)
      helpers.fail('Provide one valid --error_id.', 2);
  } else {
    helpers.ensure(options, ['id']);
    if (!identity.replay_id.safeParse(options.id).success) helpers.fail('Invalid replay ID.', 2);
  }
  if (
    options.after_seq &&
    (!/^(0|[1-9]\d*)$/.test(options.after_seq) ||
      !identity.seq.safeParse(Number(options.after_seq)).success)
  )
    helpers.fail('Invalid --after_seq.', 2);
  if (command === 'replays play') {
    helpers.ensure(options, ['out']);
    if (!isAbsolute(options.out) || !/\.html$/i.test(options.out))
      helpers.fail('Provide an absolute .html output path.', 2);
  }
}

export async function runReplayCommand(
  command: string,
  options: Options,
  auth: ProductCliAuth,
  helpers: ProductCliHelpers,
): Promise<number> {
  validateOptions(command, options, helpers);
  const params = new URLSearchParams({
    environment: options.environment,
    service: options.service,
  });
  if (command === 'replays list') {
    for (const key of ['session_id', 'user_id', 'account_id', 'after', 'limit'])
      if (options[key]) params.set(key, options[key]);
    const list = await helpers.request(`/v1/replays?${params}`, auth);
    if (!validList(list, options)) helpers.fail('Invalid replay list.');
    await helpers.writeJson(list);
    return 0;
  }
  let location: Extract<ReplayLocation, { status: 'matched' }> | undefined;
  if (options.error_id) {
    const pos = (await helpers.request(
      `/v1/replays/locate?${params}&error_id=${options.error_id.toLowerCase()}`,
      auth,
    )) as ReplayLocation;
    if (
      pos?.status === 'unavailable' &&
      hasOnly(pos, ['status', 'reason']) &&
      [
        'missing_session',
        'missing_start',
        'outside_recording',
        'ambiguous',
        'no_recording',
      ].includes(pos.reason)
    ) {
      if (command === 'replays locate') {
        await helpers.writeJson(pos);
        return 0;
      }
      helpers.fail('Cannot locate error in a recording (' + pos.reason + ').');
    }
    if (
      pos?.status !== 'matched' ||
      !hasOnly(pos, ['status', 'basis', 'offset_ms', 'replay_id', 'session_id', 'started_at']) ||
      pos.basis !== 'client_clock' ||
      !bounded(pos.offset_ms, 0, replayLimits.durationMs) ||
      !identity.replay_id.safeParse(pos.replay_id).success ||
      !identity.session_id.safeParse(pos.session_id).success ||
      typeof pos.started_at !== 'string' ||
      !isValidInstant(pos.started_at)
    )
      helpers.fail('Invalid error location.');
    if (command === 'replays locate') {
      await helpers.writeJson(pos);
      return 0;
    }
    location = pos;
    options = { ...options, id: pos.replay_id, session_id: pos.session_id };
  }
  const route = `/v1/replays/${options.id.toLowerCase()}`;
  if (command === 'replays delete') {
    const result = (await helpers.request(`${route}?${params}`, auth, { method: 'DELETE' })) as {
      replay_id: string;
      deleted: boolean;
    };
    if (
      !hasOnly(result, ['replay_id', 'deleted']) ||
      result.replay_id !== options.id.toLowerCase() ||
      result.deleted !== true
    )
      helpers.fail('Invalid replay deletion acknowledgement.');
    await helpers.writeJson(result);
    return 0;
  }
  const frames: ReplayFrame[] = [];
  let summary: ReplaySummary | undefined;
  let after = Number(options.after_seq ?? -1);
  for (;;) {
    if (after >= 0) params.set('after_seq', String(after));
    const page = readPage(
      await helpers.request(`${route}?${params}`, auth),
      options,
      after + 1,
      frames.at(-1)?.t ?? 0,
      helpers,
    );
    if (command === 'replays get') {
      await helpers.writeJson(page);
      return 0;
    }
    summary ??= page.summary;
    if (!isDeepStrictEqual(page.summary, summary))
      helpers.fail('Replay changed during download. Retry when recording is stable.');
    for (const chunk of page.chunks) frames.push(...chunk.frames);
    if (page.next_after_seq === null) break;
    after = page.next_after_seq;
  }
  if (frames.length !== summary.frame_count) helpers.fail('Inconsistent replay frame count.');
  if (
    location &&
    (location.started_at !== summary.started_at || location.offset_ms > summary.duration_ms)
  )
    helpers.fail('Replay no longer matches the error.');
  await saveReplay(options.out, renderReplay(frames, summary.ended, location?.offset_ms), helpers);
  await helpers.writeJson({
    ...(location ? { offset_ms: location.offset_ms, basis: location.basis } : {}),
    output: options.out,
    frame_count: frames.length,
    duration_ms: summary.duration_ms,
    ended: summary.ended,
  });
  return 0;
}
