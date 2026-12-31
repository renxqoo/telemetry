import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runCli } from '../index.js';

const env = {
  TELEMETRY_TOKEN: `reader.${'z'.repeat(32)}`,
  TELEMETRY_ENDPOINTS: 'https://telemetry.example',
};
const id = 'aac49b38-85f9-4ba4-9c4b-f41539c41062';
const session = '6c5f22e9-7c44-46f7-846c-0557a77616d0';
const device = '12b6639b-27bf-4e13-b043-b06a491dad42';
const user = 'private.viewer:123';
const scope = ['--environment', 'production', '--service', 'shop-web'];
const detail = [...scope, '--id', id];
const summary = {
  replay_id: id,
  session_id: session,
  device_id: device,
  user_id: user,
  environment: 'production',
  service: 'shop-web',
  received_at: '2026-01-02T00:00:00.000Z',
  expires_at: '2026-01-09T00:00:00.000Z',
  duration_ms: 2000,
  chunk_count: 2,
  frame_count: 4,
  ended: true,
};
const layout = {
  type: 'layout',
  t: 0,
  width: 1366,
  height: 768,
  scroll_x: 0,
  scroll_y: 0,
  boxes: [{ kind: 'button', x: 30, y: 50, w: 180, h: 60 }],
};
const click = { type: 'click', x: 122, y: 74, t: 680 };
const scroll = { type: 'scroll', x: 0, y: 445, t: 1200 };
const end = { type: 'end', t: 2000 };
const first = { summary, chunks: [{ seq: 0, frames: [layout, click] }], next_after_seq: 0 };
const last = { summary, chunks: [{ seq: 1, frames: [scroll, end] }], next_after_seq: null };
let directory = '';
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = '';
});
async function outputPath() {
  directory = await mkdtemp(join(tmpdir(), 'replay-test-'));
  return join(directory, 'recording.html');
}

async function command(args: string[], ...responses: unknown[]) {
  const calls: { url: URL; method: string; body?: unknown }[] = [];
  let stdout = '',
    stderr = '';
  const code = await runCli(args, {
    env,
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
    fetch: async (url, options) => {
      const value = responses[calls.length];
      calls.push({
        url: url as URL,
        method: options!.method!,
        body: typeof options?.body === 'string' ? JSON.parse(options.body) : undefined,
      });
      if (value instanceof Response) return value;
      return Response.json(value ?? {});
    },
  });
  return { code, calls, stdout, stderr };
}

it('returns a filtered replay list and reads the following page even when the previous sequence is zero', async () => {
  const listing = { items: [summary], next_after: id };
  const list = await command(
    [
      'replays',
      'list',
      ...scope,
      '--limit',
      '10',
      '--session_id',
      session,
      '--user_id',
      user,
      '--after',
      device,
    ],
    listing,
  );
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual(listing);
  expect(list.calls[0].url.pathname).toBe('/v1/replays');
  expect(Object.fromEntries(list.calls[0].url.searchParams)).toEqual({
    environment: 'production',
    service: 'shop-web',
    limit: '10',
    session_id: session,
    user_id: user,
    after: device,
  });
  const get = await command(['replays', 'get', ...detail, '--after_seq', '0'], last);
  expect(get.code).toBe(0);
  expect(JSON.parse(get.stdout)).toEqual(last);
  expect(get.calls[0].url.pathname).toBe('/v1/replays/' + id);
  expect(Object.fromEntries(get.calls[0].url.searchParams)).toEqual({
    environment: 'production',
    service: 'shop-web',
    after_seq: '0',
  });
  const empty = await command(['replays', 'get', ...detail, '--after_seq', '1'], {
    ...last,
    chunks: [],
  });
  expect(empty.code).toBe(0);
  expect(JSON.parse(empty.stdout).chunks).toEqual([]);
});

it('binds deletion to the scoped replay, rejects a different acknowledgement and does not retry a failed mutation', async () => {
  const args = ['replays', 'delete', ...detail];
  const deleted = await command(args, { replay_id: id, deleted: true });
  expect(deleted.code).toBe(0);
  expect(deleted.calls[0].method).toBe('DELETE');
  expect(deleted.calls[0].url.href).toBe(
    `https://telemetry.example/v1/replays/${id}?environment=production&service=shop-web`,
  );
  expect(JSON.parse(deleted.stdout)).toEqual({ replay_id: id, deleted: true });
  expect((await command(args, { replay_id: session, deleted: true })).code).toBe(1);
  const failed = await command(args, new Response(null, { status: 503 }));
  expect(failed.code).toBe(1);
  expect(failed.calls).toHaveLength(1);
});

it('keeps browser replay permission opt-in and sends explicit false as a boolean', async () => {
  const args = [
    'keys',
    'create-browser',
    '--project',
    id,
    ...scope,
    '--origins',
    'https://app.example.org',
  ];
  for (const value of ['true', 'false', undefined]) {
    const result = await command([...args, ...(value ? ['--allow_replay', value] : [])]);
    expect(result.code).toBe(0);
    expect(result.calls[0].body).toEqual({
      environment: 'production',
      service: 'shop-web',
      origins: ['https://app.example.org'],
      ...(value ? { allow_replay: value === 'true' } : {}),
    });
  }
  const visual = await command([
    ...args,
    '--allow_replay',
    'true',
    '--allow_visual_replay',
    'true',
  ]);
  expect(visual.calls[0].body).toMatchObject({ allow_replay: true, allow_visual_replay: true });
  expect((await command([...args, '--allow_visual_replay', 'true'])).code).toBe(2);
  const invalid = await command([...args, '--allow_replay', 'yes']);
  expect(invalid.code).toBe(2);
  expect(invalid.calls).toHaveLength(0);
});

it.each([
  ['list', '--environment', 'production'],
  ['get', ...scope],
  ['delete', ...scope, '--id', 'not-a-uuid'],
  ['list', ...scope, '--after', 'invalid'],
  ['list', ...scope, '--limit', '101'],
  ['list', ...scope, '--user_id', '<tag>'],
  ['get', ...detail, '--after_seq', '-1'],
  ['get', ...detail, '--after_seq', '512'],
  ['play', ...detail, '--out', 'relative.html'],
  ['play', ...detail, '--out', '/tmp/video.mp4'],
  ['play', ...detail, '--out', '/tmp/replay.html', '--after_seq', '1'],
])('rejects invalid replay arguments before requesting a recording: %s %s %s', async (...args) => {
  const result = await command(['replays', ...args]);
  expect(result.code).toBe(2);
  expect(result.calls).toHaveLength(0);
});

it('rejects out-of-scope and malformed replay responses before printing identifiers', async () => {
  for (const page of [
    { items: [{ ...summary, service: 'other' }], next_after: null },
    { items: [{ ...summary, session_id: device }], next_after: null },
    { items: [summary], next_after: 'invalid' },
  ]) {
    const result = await command(['replays', 'list', ...scope, '--session_id', session], page);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain(user);
  }
});

it('writes one private offline player containing the entire timeline but no session or account details', async () => {
  const out = await outputPath();
  const result = await command(['replays', 'play', ...detail, '--out', out], first, last);
  expect(result.code).toBe(0);
  expect(result.calls.map((call) => call.url.searchParams.get('after_seq'))).toEqual([null, '0']);
  expect(JSON.parse(result.stdout)).toEqual({
    output: out,
    frame_count: 4,
    duration_ms: 2000,
    ended: true,
  });
  expect((await stat(out)).mode & 0o777).toBe(0o600);
  const html = await readFile(out, 'utf8');
  expect(html).toContain('行为回放');
  expect(html).not.toContain('录制未结束');
  expect(html).toContain('播放进度');
  expect(html).toContain('播放速度');
  expect(html).toContain("default-src 'none'");
  expect(html).not.toMatch(/https?:|<script[^>]+src=/i);
  for (const value of [
    env.TELEMETRY_TOKEN,
    user,
    device,
    session,
    id,
    'shop-web',
    'production',
    summary.received_at,
  ])
    expect(html).not.toContain(value);
  const payload = html.match(/<script[^>]*type="application\/json"[^>]*>(.*?)<\/script>/s);
  expect(JSON.parse(payload![1]!)).toEqual([layout, click, scroll, end]);
});

it('exports an unfinished zero-duration snapshot and labels it without fabricating an end frame', async () => {
  const out = await outputPath();
  const result = await command(['replays', 'play', ...detail, '--out', out], {
    summary: { ...summary, duration_ms: 0, frame_count: 1, chunk_count: 1, ended: false },
    chunks: [{ seq: 0, frames: [layout] }],
    next_after_seq: null,
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ frame_count: 1, duration_ms: 0, ended: false });
  expect(await readFile(out, 'utf8')).toContain('录制未结束');
});

it('does not replace a previous export', async () => {
  const out = await outputPath();
  await writeFile(out, 'already exists');
  const result = await command(['replays', 'play', ...detail, '--out', out], first, last);
  expect(result.code).toBe(1);
  expect(await readFile(out, 'utf8')).toBe('already exists');
});

it('stops on a changed snapshot, interrupted response, bad ordering, malformed geometry or incorrect final counts before creating any file', async () => {
  const out = await outputPath();
  const extra = '</script><script>alert(1)</script>';
  const cases: Record<string, unknown[]> = {
    update: [
      first,
      {
        ...last,
        summary: { ...summary, ended: false },
        chunks: [{ seq: 1, frames: [scroll, { ...scroll, t: 2000 }] }],
      },
    ],
    swappedSession: [first, { ...last, summary: { ...summary, session_id: device } }],
    missingPage: [first, new Response(null, { status: 404 })],
    missingChunk: [{ ...first, next_after_seq: null }],
    badCursor: [first, { ...last, next_after_seq: 0 }],
    emptyPage: [first, { ...last, chunks: [] }],
    blankStart: [{ ...first, chunks: [{ seq: 0, frames: [click] }] }],
    seqGap: [first, { ...last, chunks: [{ seq: 2, frames: [scroll, end] }] }],
    timeReversal: [first, { ...last, chunks: [{ seq: 1, frames: [{ ...scroll, t: 670 }, end] }] }],
    prematureEnd: [{ ...first, chunks: [{ seq: 0, frames: [layout, end] }] }],
    missingEnd: [first, { ...last, chunks: [{ seq: 1, frames: [scroll, { ...click, t: 2000 }] }] }],
    extraField: [{ ...first, chunks: [{ seq: 0, frames: [{ ...layout, html: extra }, click] }] }],
    invalidGeometry: [
      {
        ...first,
        chunks: [
          { seq: 0, frames: [{ ...layout, boxes: [{ ...layout.boxes[0], kind: extra }] }, click] },
        ],
      },
    ],
    wrongDuration: [
      first,
      { ...last, chunks: [{ seq: 1, frames: [scroll, { ...end, t: 1900 }] }] },
    ],
    wrongCount: [first, { ...last, chunks: [{ seq: 1, frames: [end] }] }],
    excessiveCount: [{ ...first, summary: { ...summary, chunk_count: 513, frame_count: 513 } }],
    oversizedChunk: [
      {
        summary: { ...summary, chunk_count: 1, frame_count: 8, ended: false, duration_ms: 0 },
        chunks: [
          { seq: 0, frames: Array(8).fill({ ...layout, boxes: Array(160).fill(layout.boxes[0]) }) },
        ],
        next_after_seq: null,
      },
    ],
  };
  for (const [name, pages] of Object.entries(cases)) {
    const result = await command(['replays', 'play', ...detail, '--out', out], ...pages);
    expect(result.code, name).toBe(1);
    expect(result.calls.length, name).toBeLessThanOrEqual(pages.length);
    expect(result.stdout, name).toBe('');
    expect(result.stderr, name).not.toContain(extra);
    expect(await readdir(directory), name).toEqual([]);
  }
});
