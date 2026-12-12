import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { timestampSchema } from '../packages/protocol/src/schema.js';
import type { ReplayEnvelope, ReplayPage, ReplayFrame } from '../packages/protocol/src/replay.js';

export function replayLoad(
  origin: string,
  projectKey: string,
  token: string,
  fail: (reason: string) => void,
) {
  const write: number[] = [],
    read: number[] = [];
  let sessions = 0,
    bytes = 0,
    active = 0,
    peak = 0;
  const layout: Extract<ReplayFrame, { type: 'layout' }> = {
    type: 'layout',
    t: 0,
    width: 1440,
    height: 900,
    scroll_x: 0,
    scroll_y: 0,
    boxes: Array.from({ length: 144 }, (_, i) => ({
      kind: 'button',
      x: (i % 12) * 120,
      y: Math.floor(i / 12) * 75,
      w: 100,
      h: 50,
    })),
  };
  async function run(collector: string, query: string) {
    active++;
    peak = Math.max(peak, active);
    const replay_id = randomUUID(),
      session_id = randomUUID();
    const chunks = [
      { seq: 0, frames: [layout, { type: 'move', x: 100, y: 30, t: 100 }] },
      {
        seq: 1,
        frames: [
          { type: 'click', x: 99, y: 30, t: 120 },
          { ...layout, scroll_y: 10, t: 150 },
          { type: 'end', t: 200 },
        ],
      },
    ] satisfies ReplayPage['chunks'];
    try {
      for (const part of chunks) {
        const body = JSON.stringify({
          schema_version: '1',
          project_key: projectKey,
          environment: 'test',
          service: 'web',
          chunk: { replay_id, session_id, ...part },
        } satisfies ReplayEnvelope);
        bytes += Buffer.byteLength(body);
        const start = performance.now();
        const res = await fetch(collector + '/v1/ingest/replay', {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(5000),
        });
        const ack = await res.json().catch(() => null);
        if (res.status !== 200) return fail('replay_http_' + res.status);
        if (ack?.replay_id !== replay_id || ack.seq !== part.seq || ack.status !== 'stored')
          return fail('replay_invalid_ack');
        write.push(performance.now() - start);
      }
      sessions++;
      const start = performance.now();
      const res = await fetch(
        query + '/v1/replays/' + replay_id + '?environment=test&service=web',
        { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) },
      );
      const page = (await res.json().catch(() => null)) as ReplayPage | null;
      if (res.status !== 200) return fail('replay_query_http_' + res.status);
      if (
        page?.summary?.replay_id !== replay_id ||
        page.summary.session_id !== session_id ||
        page.summary.user_id !== undefined ||
        page.summary.device_id !== undefined ||
        page.summary.environment !== 'test' ||
        page.summary.service !== 'web' ||
        page.summary.chunk_count !== chunks.length ||
        page.summary.frame_count !==
          chunks.reduce((count, part) => count + part.frames.length, 0) ||
        page.summary.duration_ms !== chunks.at(-1)!.frames.at(-1)!.t ||
        !timestampSchema.safeParse(page.summary.received_at).success ||
        !timestampSchema.safeParse(page.summary.expires_at).success ||
        page.summary.expires_at <= page.summary.received_at ||
        page.summary.ended !== true ||
        page.next_after_seq !== null ||
        !isDeepStrictEqual(page.chunks, chunks)
      )
        return fail('replay_read_mismatch');
      read.push(performance.now() - start);
    } catch {
      fail('replay_transport');
    } finally {
      active--;
    }
  }
  return {
    run,
    write,
    read,
    stats: () => ({
      acknowledged_recordings: sessions,
      acknowledged_chunks: write.length,
      verified_recordings: read.length,
      peak_concurrent_recordings: peak,
      uploaded_bytes: bytes,
    }),
  };
}
