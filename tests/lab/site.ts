import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBunHttpServer } from '../../packages/application/src/http.js';
import { renderReplay } from '../../packages/cli/src/replay-player.js';
import type {
  ReplayList,
  ReplayLocation,
  ReplayPage,
  ReplayFrame,
} from '../../packages/protocol/src/replay.js';
import type { SpanPage } from '../../packages/protocol/src/traces/types.js';
import type { EventPage } from '../../packages/protocol/src/types.js';
import type { createCheckoutFixture } from '../support/go-checkout.js';
import { draw, isModel } from './art.js';
const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/;
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const json = (v: unknown, status = 200) => Response.json(v, { headers, status });
interface Site {
  origin: string;
  collector: string;
  query: string;
  worker: string;
  fixture: ReturnType<typeof createCheckoutFixture>;
}

export async function serveSite(
  cleanup: AsyncDisposableStack,
  { origin, collector, query, worker, fixture }: Site,
) {
  const { readToken, writeToken, projectId } = fixture;
  const projectKey = fixture.configuration.projects[0].browser_keys[0].key;
  const { createTelemetry }: typeof import('../../packages/sdk/src/server.js') = await import(
    pathToFileURL(resolve('dist/telemetry-sdk/server.js')).href
  );
  const client = createTelemetry({
    endpoint: collector,
    projectId,
    writeToken,
    environment: 'test',
    service: 'api',
    release: 'lab-1',
    buildId: 'gateway-1',
    traceSampleRate: 1,
  });
  cleanup.defer(async () => {
    await client.close({ timeoutMs: 3000 });
  });
  const app = new Hono();
  const { httpApp } = createBunHttpServer(app, { keepAliveMs: 3000, maxRequestBodySize: 8192 });
  cleanup.defer(() => httpApp.close());
  const { host, hostname, port } = new URL(origin);
  app.use('*', async (c, next) => {
    if (c.req.header('host') !== host) return json({}, 403);
    await next();
  });
  app.onError((err) => {
    console.error(err.message);
    return json({ error: 'Local service unavailable' }, 502);
  });
  const html = (await readFile('tests/lab/index.html', 'utf8'))
    .replace('__COLLECTOR__', collector)
    .replace('__PROJECT__', projectKey);
  for (const path of ['/', '/studio', '/history'])
    app.get(
      path,
      () =>
        new Response(html, {
          headers: {
            ...headers,
            'Content-Type': 'text/html;charset=utf-8',
            'Content-Security-Policy':
              "default-src 'self'; img-src 'self' blob:; connect-src 'self' " +
              collector +
              "; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
          },
        }),
    );
  for (const [path, file] of Object.entries({
    '/browser.js': 'dist/telemetry-sdk/browser.js',
    '/visual.js': 'dist/telemetry-sdk/browser/visual.js',
    '/replay.js': 'dist/telemetry-sdk/browser/replay.js',
    '/lab.js': 'tests/lab/lab.js',
    '/lab.css': 'tests/lab/lab.css',
  })) {
    const content = await readFile(file, 'utf8');
    app.get(
      path,
      () =>
        new Response(content, {
          headers: {
            ...headers,
            'content-type': path.endsWith('.css') ? 'text/css' : 'text/javascript',
          },
        }),
    );
  }
  app.get('/ready', async () => {
    const checks = await Promise.all(
      [collector, query, worker].map(async (base) => {
        const res = await fetch(base + '/ready', { signal: AbortSignal.timeout(1500) });
        return res.ok && ((await res.json()) as { ready: boolean }).ready;
      }),
    );
    return json({ ready: checks.every(Boolean) });
  });
  app.get('/favicon.ico', () => new Response(null, { status: 204 }));
  app.get('/art.svg', (c) => {
    const model = c.req.query('model'),
      seed = Number(c.req.query('seed'));
    if (!isModel(model) || !Number.isInteger(seed) || seed < 0 || seed > 65535)
      return json({}, 400);
    return new Response(draw(model, seed), {
      headers: { ...headers, 'Content-Type': 'image/svg+xml' },
    });
  });
  async function api<T>(path: string): Promise<T> {
    const r = await fetch(query + '/v1/' + path, {
      headers: { authorization: 'Bearer ' + readToken },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw Error(path.split('?')[0] + ' ' + r.status);
    return (await r.json()) as T;
  }
  async function list<T extends EventPage | SpanPage>(kind: string) {
    const all: T['items'][number][] = [];
    const params = new URLSearchParams({ environment: 'test', limit: '100' });
    for (let i = 0; i < 10; i++) {
      const data = await api<T>(kind + '?' + params);
      if (data.consistency !== 'primary_committed' || !Array.isArray(data.items))
        throw Error('Invalid query page');
      all.push(...data.items);
      if (!data.next_cursor) return { items: all, partial: false };
      params.set('cursor', data.next_cursor);
    }
    return { items: all, partial: true };
  }
  app.get('/records', async () => {
    const [events, logs, spans, replays] = await Promise.all([
      list<EventPage>('events'),
      list<EventPage>('logs'),
      list<SpanPage>('spans'),
      api<ReplayList>('replays?environment=test&service=web&limit=100'),
    ]);
    const rows = [...events.items, ...logs.items];
    const sessions = new Map(
      rows
        .filter((x) => x.context?.trace_id)
        .map((x) => [x.context?.trace_id, x.context?.session_id]),
    );
    const signals = rows.map((x) => ({
      id: x.id,
      kind: x.kind,
      name: x.name,
      source: x.source,
      at: x.received_at,
      time: x.occurred_at,
      session: x.context?.session_id,
      user: x.context?.user_id,
      route: x.context?.route,
      device: x.context?.device_id,
      trace: x.context?.trace_id,
      request_id: x.context?.request_id,
      level: x.level,
      properties: x.properties,
      fingerprint: x.fingerprint,
    }));
    const traces = spans.items.map((x) => ({
      id: x.span_id,
      kind: 'trace',
      name: x.name,
      source: 'server',
      at: x.received_at,
      session: sessions.get(x.trace_id),
      trace: x.trace_id,
      properties: { duration_ms: Number(x.duration_ns) / 1e6, status_code: x.status.code },
    }));
    return json({
      signals: [...signals, ...traces].sort((a, b) => b.at.localeCompare(a.at)),
      replays: replays.items,
      partial: events.partial || logs.partial || spans.partial || !!replays.next_after,
      now: new Date().toISOString(),
    });
  });
  app.get('/play/:id', (c) => player(c.req.param('id'), false));
  app.get('/locate/:id', (c) => player(c.req.param('id'), true));
  async function player(id: string, byError: boolean) {
    if (!uuid.test(id)) return json({ error: 'ID' }, 400);
    let offset;
    if (byError) {
      const found = await api<ReplayLocation>(
        'replays/locate?environment=test&service=web&error_id=' + id,
      );
      if (found.status !== 'matched')
        return new Response(
          '尚未定位到录制片段。请在录制期间触发错误，完成录制后重试。' + found.reason,
          { headers: { ...headers, 'content-type': 'text/plain;charset=utf-8' }, status: 404 },
        );
      id = found.replay_id;
      offset = found.offset_ms;
    }
    const frames: ReplayFrame[] = [];
    let after: number | null = null,
      summary;
    do {
      const page: ReplayPage = await api<ReplayPage>(
        'replays/' +
          id +
          '?environment=test&service=web' +
          (after == null ? '' : '&after_seq=' + after),
      );
      summary = page.summary;
      for (const chunk of page.chunks) frames.push(...chunk.frames);
      after = page.next_after_seq;
    } while (after != null && after < 512);
    if (frames.length !== summary.frame_count) throw Error('Incomplete recording');
    return new Response(renderReplay(frames, summary.ended, offset), {
      headers: { ...headers, 'content-type': 'text/html;charset=utf-8' },
    });
  }
  app.post('/generate', async (c) => {
    const request = c.req.raw;
    if (
      request.headers.get('origin') !== origin ||
      request.headers.get('content-type') !== 'application/json'
    )
      return json({}, 403);
    const { model, actor, session, fail, requestId } =
      (await request.json().catch(() => null)) ?? {};
    if (
      !isModel(model) ||
      !['lab_alpha', 'lab_beta'].includes(actor) ||
      typeof session !== 'string' ||
      !uuid.test(session) ||
      typeof requestId !== 'string' ||
      !uuid.test(requestId) ||
      typeof fail !== 'boolean'
    )
      return json({ error: 'Bad input' }, 400);
    const ctx = { userId: actor, sessionId: session, requestId };
    const body = client.withSpan({ name: 'lab.gateway.render', kind: 2 }, (span) => {
      const trace = span.context.traceId;
      if (fail) {
        span.setStatus(2);
        client.track('generation_failed', { model, reason: 'test_rejection' }, ctx);
        client.warn('api_request_completed', { model, http_status: 422 }, ctx);
        return { trace, reason: 'test_rejection' };
      }
      const seed = crypto.getRandomValues(new Uint16Array(1))[0];
      const artwork = client.withSpan({ name: 'lab.artwork.draw' }, () => draw(model, seed));
      client.track('generation_succeeded', { model, seed }, ctx);
      client.info('api_request_completed', { model, http_status: 200 }, ctx);
      return { trace, seed, artwork };
    });
    const { events, traces } = await client.flush({ timeoutMs: 5000 });
    if (
      events.pendingIds.length ||
      events.droppedCount ||
      traces?.rejectedSpans ||
      traces?.unconfirmedSpans ||
      traces?.pendingSpans ||
      traces?.droppedSpans
    )
      throw Error('unconfirmed');
    return json(body, fail ? 422 : 200);
  });

  await httpApp.listen({ host: hostname, port: Number(port) });
}
