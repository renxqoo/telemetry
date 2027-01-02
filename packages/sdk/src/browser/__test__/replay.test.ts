import { arb, forAllAsync } from '../../../../../tests/support/property.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayEnvelopeSchema, type ReplayEnvelope } from '../../../../protocol/src/replay.js';
import {
  createBrowserTelemetry,
  telemetry,
  type BrowserClient,
  type BrowserOptions,
} from '../../browser.js';
import { startSessionReplay } from '../replay.js';
import { createPageAnalytics } from '../analytics.js';

class Box {
  parentElement: Box | null = null;
  firstElementChild: Box | null = null;
  nextElementSibling: Box | null = null;
  reads = 0;
  constructor(
    readonly tagName: string,
    readonly mark?: string,
  ) {}
  append(...children: Box[]) {
    this.firstElementChild = children[0] ?? null;
    children.forEach((child, index) => {
      child.parentElement = this;
      child.nextElementSibling = children[index + 1] ?? null;
    });
  }
  matches(selector: string) {
    return (
      selector.split(',').includes(this.tagName.toLowerCase()) ||
      Boolean(this.mark && selector.includes(this.mark))
    );
  }
  closest(selector: string): Box | null {
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
  getBoundingClientRect() {
    this.reads++;
    return { left: -10.2, top: 5.8, right: 22, bottom: 500 };
  }
  get textContent(): never {
    throw new Error('text read');
  }
  get value(): never {
    throw new Error('value read');
  }
  get id(): never {
    throw new Error('id read');
  }
  get href(): never {
    throw new Error('url read');
  }
  getAttribute(): never {
    throw new Error('attribute read');
  }
}

function dom() {
  const documentElement = new Box('HTML');
  const body = new Box('BODY');
  documentElement.append(body);
  const button = new Box('BUTTON');
  const ignored = new Box('DIV', '[data-telemetry-ignore]');
  const secret = new Box('A');
  ignored.append(secret);
  const form = new Box('FORM');
  const input = new Box('INPUT');
  form.append(input);
  body.append(button, ignored, form);
  const location = new URL('https://app.example.org/');
  function changeRoute(_data: unknown, _unused: string, url?: string | URL | null) {
    if (url != null) location.href = new URL(url, location.href).href;
  }
  const history = { pushState: vi.fn(changeRoute), replaceState: vi.fn(changeRoute) };
  const original = history.pushState;
  const win = Object.assign(new EventTarget(), {
    location,
    innerWidth: 260,
    innerHeight: 100,
    scrollX: 0,
    scrollY: 0,
    history,
  });
  const doc = Object.assign(new EventTarget(), {
    documentElement,
    body,
    visibilityState: 'visible',
  });
  const disconnect = vi.fn();
  let mutation: () => void = () => undefined;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('Element', Box);
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(fn: () => void) {
        mutation = fn;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  function pointer(type: string, target: Box = button, x = 10) {
    const event = Object.assign(new Event(type), { clientX: x, clientY: 7 });
    Object.defineProperty(event, 'target', { value: target });
    doc.dispatchEvent(event);
  }
  return {
    win,
    doc,
    body,
    secret,
    button,
    input,
    history,
    original,
    pointer,
    disconnect,
    mutate: () => mutation(),
  };
}

const clients: BrowserClient[] = [];
const options = {
  endpoint: 'https://collector.example.org/prefix/v1/ingest/browser',
  projectKey: 'pub_demo',
  environment: 'production',
  service: 'web',
  autoContext: false,
  persistence: 'memory',
  limits: { retryBaseMs: 1, retryMaxMs: 1 },
} as const;
function bodyOf(request?: RequestInit) {
  if (typeof request?.body !== 'string') throw new Error('Expected a JSON string');
  return request.body;
}

function setup(
  answer?: (payload: ReplayEnvelope, attempt: number) => Response | Promise<Response>,
  extra: Partial<BrowserOptions> = {},
) {
  const page = dom();
  const requests: { url: string; init: RequestInit; payload: ReplayEnvelope }[] = [];
  const transport = (async (url: string, init: RequestInit) => {
    const payload = replayEnvelopeSchema.parse(JSON.parse(bodyOf(init)));
    requests.push({ url, init, payload });
    return answer ? answer(payload, requests.length) : ack(payload);
  }) as typeof fetch;
  const client = createBrowserTelemetry({ ...options, transport, ...extra });
  clients.push(client);
  return { client, requests, ...page };
}
function ack({ chunk }: ReplayEnvelope, status = 'stored') {
  return Response.json({ replay_id: chunk.replay_id, seq: chunk.seq, status });
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await telemetry.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('optional session replay', () => {
  it('property: upload delays and repeated acknowledgements cannot shift the replay clock or duplicate the terminal frame', async () => {
    vi.useFakeTimers();
    await forAllAsync(
      arb.record({
        elapsed: arb.int(0, 4000),
        failures: arb.int(0, 2),
        offset: arb.int(-86400000, 86400000),
      }),
      async ({ elapsed, failures, offset }) => {
        const start = Date.UTC(2026, 10, 1) + offset;
        vi.setSystemTime(start);
        const { client, requests } = setup((p, i) =>
          i <= failures ? new Response(null, { status: 503 }) : ack(p, 'already_present'),
        );
        const recording = startSessionReplay(client, { consent: true });
        await vi.advanceTimersByTimeAsync(elapsed);
        const flush = recording.flush();
        const end = recording.stop();
        await vi.advanceTimersByTimeAsync(100);
        await flush;
        expect(await end).toMatchObject({
          state: 'stopped',
          acknowledgedChunks: 2,
          pendingChunks: 0,
        });
        expect(requests).toHaveLength(failures + 2);
        for (const attempt of requests.slice(0, -1)) {
          expect(attempt.payload.chunk).toMatchObject({
            seq: 0,
            started_at: new Date(start).toISOString(),
            replay_id: recording.replayId,
          });
          expect(attempt.init.body).toEqual(requests[0]!.init.body);
        }
        const terminal = requests.at(-1)!.payload.chunk;
        expect(terminal.started_at).toBeUndefined();
        expect(terminal).toMatchObject({ seq: 1, frames: [{ type: 'end', t: elapsed }] });
        await client.close();
      },
      { seed: 315, runs: 16 },
    );
  });

  it('timestamps the start of recording once rather than the later upload or a retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-01T06:30:01.500Z'));
    const { client, requests } = setup();
    const recording = startSessionReplay(client, { consent: true });
    await vi.advanceTimersByTimeAsync(820);
    await recording.flush();
    await recording.stop();
    expect(requests[0]!.payload.chunk.started_at).toBe('2026-11-01T06:30:01.500Z');
    expect(requests[1]!.payload.chunk.started_at).toBeUndefined();
    expect(requests[1]!.payload.chunk.frames.at(-1)).toEqual({ type: 'end', t: 820 });
  });
  it('requires consent and a live browser client, rejects unsafe accounts, and leaves the default SDK inactive', async () => {
    const { client, requests, history, original } = setup();
    expect(() => startSessionReplay(client, { consent: false as true })).toThrow(/consent/i);
    for (const user of [
      'alice@example.org',
      'sk-1234567890abcdef',
      '13800138000',
      'secret_token',
    ]) {
      client.identify(user);
      expect(() => startSessionReplay(client, { consent: true })).toThrow(/identity/i);
    }
    client.identify(null);
    client.setEnabled(false);
    expect(() => startSessionReplay(client, { consent: true })).toThrow();
    expect(history.pushState).toBe(original);
    expect(requests).toHaveLength(0);
    await client.close();
    const dry = createBrowserTelemetry({ ...options, debug: 'dry_run' });
    clients.push(dry);
    expect(() => startSessionReplay(dry, { consent: true })).toThrow();
    const proxy = createBrowserTelemetry({
      ...options,
      endpoint: 'https://collector.example.org/unknown',
    });
    clients.push(proxy);
    expect(() => startSessionReplay(proxy, { consent: true })).toThrow(/endpoint/i);
    vi.stubGlobal('window', undefined);
    expect(() => startSessionReplay(proxy, { consent: true })).toThrow();
  });

  it('sends clipped viewport geometry and interactions only, coalesces layouts and restores navigation on stop', async () => {
    vi.useFakeTimers();
    const {
      client,
      requests,
      secret,
      input,
      win,
      doc,
      pointer,
      history,
      original,
      mutate,
      disconnect,
    } = setup();
    client.identify('user_123');
    const { sessionId, deviceId } = client.getIdentity();
    const replay = startSessionReplay(client, { consent: true });
    expect(() => startSessionReplay(client, { consent: true })).toThrow();
    pointer('click', secret, 77);
    pointer('click', input, 78);
    pointer('pointermove');
    pointer('pointermove', undefined, 30);
    pointer('click');
    history.pushState({}, '', '/private?email=secret');
    win.scrollY = 140;
    win.dispatchEvent(new Event('scroll'));
    win.innerHeight = 300;
    win.dispatchEvent(new Event('resize'));
    mutate();
    await vi.advanceTimersByTimeAsync(260);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://collector.example.org/prefix/v1/ingest/replay');
    expect(requests[0]!.init).toMatchObject({
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      keepalive: true,
      method: 'POST',
    });
    const { chunk } = requests[0]!.payload;
    expect(chunk).toMatchObject({
      seq: 0,
      replay_id: replay.replayId,
      user_id: 'user_123',
      session_id: sessionId,
      device_id: deviceId,
    });
    expect(chunk.frames[0]).toEqual({
      type: 'layout',
      t: 0,
      width: 260,
      height: 100,
      scroll_x: 0,
      scroll_y: 0,
      boxes: [{ kind: 'button', x: 0, y: 6, w: 22, h: 94 }],
    });
    expect(chunk.frames.map((f) => f.type)).toEqual([
      'layout',
      'move',
      'click',
      'navigate',
      'scroll',
      'layout',
      'hidden',
    ]);
    expect(chunk.frames[4]).toMatchObject({ x: 0, y: 140 });
    expect(chunk.frames[5]).toMatchObject({ height: 300, scroll_y: 140 });
    expect(secret.reads + input.reads).toBe(0);
    expect(bodyOf(requests[0]!.init)).not.toContain('private');
    pointer('click', undefined, 99);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(await replay.stop()).toMatchObject({
      state: 'stopped',
      acknowledgedChunks: 2,
      pendingChunks: 0,
      droppedFrames: 0,
    });
    expect(requests[1]!.payload.chunk.frames.map((f) => f.type)).toEqual(['visible', 'end']);
    expect(history.pushState).toBe(original);
    expect(disconnect).toHaveBeenCalledOnce();
    pointer('click');
    await vi.advanceTimersByTimeAsync(6000);
    await replay.stop();
    expect(requests).toHaveLength(2);
    const next = startSessionReplay(client, { consent: true });
    expect(next.replayId).not.toBe(replay.replayId);
    next.revoke();
  });

  it('retries unchanged bytes across endpoints, requires a matching acknowledgement and sends end in order', async () => {
    const { client, requests } = setup(
      (p, i) => {
        if (i === 1)
          return Response.json({ replay_id: p.chunk.replay_id, seq: 9, status: 'stored' });
        if (i === 2) return new Response(null, { status: 503 });
        return ack(p, 'already_present');
      },
      { endpoints: ['https://one.example.org', 'https://two.example.org'] },
    );
    const recording = startSessionReplay(client, { consent: true });
    const waiting = recording.flush();
    const stopping = recording.stop();
    await waiting;
    expect(await stopping).toMatchObject({ state: 'stopped', acknowledgedChunks: 2 });
    expect(requests.map((r) => r.payload.chunk.seq)).toEqual([0, 0, 0, 1]);
    expect(new Set(requests.slice(0, 3).map((r) => r.init.body)).size).toBe(1);
    expect(requests[1]!.url).toBe('https://two.example.org/v1/ingest/replay');
    expect(requests[3]!.payload.chunk.frames.at(-1)?.type).toBe('end');
  });

  it.each(['revoke', 'reset', 'identify', 'disable', 'close', 'session'])(
    'aborts in-flight and pending chunks and disconnects immediately on %s',
    async (action) => {
      const { client, requests, pointer, disconnect } = setup(
        () => new Promise<Response>(() => {}),
        { sessionTimeoutMs: 1 },
      );
      const replay = startSessionReplay(client, { consent: true });
      const sending = replay.flush();
      await Promise.resolve();
      pointer('click');
      if (action === 'revoke') replay.revoke();
      if (action === 'reset') client.reset();
      if (action === 'identify') client.identify('account-2');
      if (action === 'disable') client.setEnabled(false);
      if (action === 'close') await client.close();
      if (action === 'session') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        client.track('ignored');
      }
      expect(requests[0]!.init.signal?.aborted).toBe(true);
      expect(disconnect).toHaveBeenCalledOnce();
      expect(await sending).toMatchObject({
        state: 'revoked',
        acknowledgedChunks: 0,
        pendingChunks: 0,
        droppedFrames: 2,
      });
      expect(requests).toHaveLength(1);
    },
  );

  it('property: journeyFetch cannot keep recording the previous session without automatic page tracking', async () => {
    vi.useFakeTimers();
    await forAllAsync(
      arb.int(2, 1000),
      async (timeout) => {
        const { client, requests, pointer, win } = setup(() => new Promise<Response>(() => {}), {
          sessionTimeoutMs: timeout,
        });
        Object.assign(win, { fetch: async () => new Response(null, { status: 204 }) });
        const { sessionId } = client.getIdentity();
        const replay = startSessionReplay(client, { consent: true });
        const sending = replay.flush();
        pointer('click');
        for (const elapsed of [timeout - 1, timeout]) {
          await vi.advanceTimersByTimeAsync(elapsed);
          expect((await client.journeyFetch('/checkout')).status).toBe(204);
          expect(client.getIdentity().sessionId).toBe(sessionId);
          expect(replay.getDiagnostics().state).toBe('recording');
        }
        await vi.advanceTimersByTimeAsync(timeout + 1);
        expect((await client.journeyFetch('/checkout')).status).toBe(204);
        expect(client.getIdentity().sessionId).not.toBe(sessionId);
        expect(replay.getDiagnostics()).toMatchObject({
          state: 'revoked',
          reason: 'identity_changed',
          pendingChunks: 0,
          droppedFrames: 2,
        });
        expect(requests[0]!.init.signal?.aborted).toBe(true);
        await sending;
        expect(requests).toHaveLength(1);
        await client.close();
      },
      { seed: 2371, runs: 12 },
    );
  });

  it('keeps initially hidden documents empty until the user returns', async () => {
    vi.useFakeTimers();
    const { client, requests, doc, button } = setup();
    doc.visibilityState = 'hidden';
    const recording = startSessionReplay(client, { consent: true });
    await vi.advanceTimersByTimeAsync(1200);
    expect(button.reads).toBe(0);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await recording.stop();
    expect(requests[0]!.payload.chunk.frames).toMatchObject([
      { type: 'layout', t: 0, boxes: [] },
      { type: 'hidden', t: 0 },
      { type: 'visible', t: 1200 },
      { type: 'layout', boxes: [{ kind: 'button' }] },
      { type: 'end' },
    ]);
  });

  it('keeps history state-only updates and duplicate signals on the same page', async () => {
    vi.useFakeTimers();
    const { client, requests, history, win } = setup();
    const recording = startSessionReplay(client, { consent: true });
    history.replaceState({ step: 2 }, '');
    await vi.advanceTimersByTimeAsync(300);
    history.pushState({}, '', '/');
    await vi.advanceTimersByTimeAsync(300);
    history.pushState({}, '', '/second');
    await vi.advanceTimersByTimeAsync(300);
    win.dispatchEvent(new Event('popstate'));
    await recording.stop();
    expect(requests[0]!.payload.chunk.frames.map((f) => f.type)).toEqual([
      'layout',
      'navigate',
      'layout',
      'end',
    ]);
  });

  it.each([true, false])(
    'does not strand a rapid navigation behind the player overlay (click %s)',
    async (click) => {
      vi.useFakeTimers();
      const { client, requests, history, pointer, body } = setup();
      const recording = startSessionReplay(client, { consent: true });
      history.pushState({}, '', '/page-2');
      const link = new Box('A');
      body.append(link);
      if (click) pointer('click', link);
      await recording.stop();
      expect(requests[0]!.payload.chunk.frames).toMatchObject([
        { type: 'layout' },
        { type: 'navigate' },
        { type: 'layout', boxes: [{ kind: 'link' }] },
        ...(click ? [{ type: 'click' }] : []),
        { type: 'end' },
      ]);
    },
  );

  it('does not upload unchanged layouts when only ignored content mutates', async () => {
    vi.useFakeTimers();
    const { client, requests, secret, mutate } = setup();
    const recording = startSessionReplay(client, { consent: true });
    secret.append(new Box('SPAN'));
    mutate();
    await vi.advanceTimersByTimeAsync(300);
    await recording.stop();
    expect(requests[0]!.payload.chunk.frames.map((f) => f.type)).toEqual(['layout', 'end']);
  });

  it('bounds retries even when a transport ignores cancellation and reports rejection without a fake success', async () => {
    const { client, requests } = setup(() => new Promise<Response>(() => {}), {
      limits: { maxAttempts: 2, retryBaseMs: 1, requestTimeoutMs: 10 },
    });
    const recording = startSessionReplay(client, { consent: true });
    expect(await recording.stop()).toMatchObject({
      state: 'failed',
      acknowledgedChunks: 0,
      pendingChunks: 0,
      droppedFrames: 2,
    });
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.init.signal?.aborted)).toBe(true);
    const rejected = setup(() => new Response(null, { status: 403 }));
    expect(await startSessionReplay(rejected.client, { consent: true }).stop()).toMatchObject({
      state: 'failed',
      reason: 'rejected',
    });
    expect(rejected.requests).toHaveLength(1);
  });

  it.each([1, 512, 1000])(
    'property: a shared device is budgeted before sealing %i layout elements',
    async (count) => {
      vi.useFakeTimers();
      const deviceId = 'a'.repeat(64);
      const { body, client, requests, mutate, win, pointer } = setup();
      body.append(...Array.from({ length: count }, () => new Box('BUTTON')));
      const recording = startSessionReplay(client, {
        consent: true,
        visual: true,
        deviceId,
        layoutIntervalMs: 100,
        flushIntervalMs: 60000,
      });
      for (let i = 1; i <= 10; i++) {
        win.scrollY = i;
        mutate();
        await vi.advanceTimersByTimeAsync(100);
        pointer('click', undefined, 10 + i);
      }
      const result = await recording.stop();
      expect(result.droppedFrames).toBe(0);
      expect(requests.length).toBeGreaterThan(count === 1 ? 0 : 1);
      for (const { init, payload } of requests) {
        expect(payload.chunk.device_id).toBe(deviceId);
        expect(new TextEncoder().encode(bodyOf(init)).length).toBeLessThanOrEqual(32768);
      }
      const frames = requests.flatMap((r) => r.payload.chunk.frames);
      expect(frames.filter((x) => x.type === 'click')).toHaveLength(10);
      expect(frames.at(-1)?.type).toBe('end');
      const before = client.getIdentity();
      const concurrent = startSessionReplay(client, { consent: true, deviceId });
      client.logout();
      expect(concurrent.getDiagnostics()).toMatchObject({
        state: 'revoked',
        reason: 'identity_changed',
      });
      const after = client.getIdentity();
      expect(after.deviceId).not.toBe(before.deviceId);
      expect(after.deviceId).not.toBe(deviceId);
      expect(after.sessionId).not.toBe(before.sessionId);
    },
  );

  it('keeps chunks within the byte budget on large layouts and bounds buffered work while offline', async () => {
    vi.useFakeTimers();
    const { body, client, requests, mutate, win } = setup(() => new Promise<Response>(() => {}));
    body.append(...Array.from({ length: 1000 }, () => new Box('BUTTON')));
    const replay = startSessionReplay(client, {
      consent: true,
      layoutIntervalMs: 100,
      flushIntervalMs: 60000,
    });
    for (let i = 0; i < 50; i++) {
      win.scrollY = i + 1;
      mutate();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(replay.getDiagnostics()).toMatchObject({
      state: 'stopping',
      pendingChunks: 8,
      reason: 'queue_limit',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.payload.chunk.frames[0]).toMatchObject({ boxes: expect.any(Array) });
    expect(new TextEncoder().encode(bodyOf(requests[0]!.init)).length).toBeLessThanOrEqual(32768);
    replay.revoke();
    expect((await replay.stop()).pendingChunks).toBe(0);
  });

  it('supports the default singleton, periodic delivery and pagehide cleanup', async () => {
    vi.useFakeTimers();
    const { win, disconnect } = dom();
    const transport = vi.fn(async (_url: unknown, init?: RequestInit) =>
      ack(replayEnvelopeSchema.parse(JSON.parse(bodyOf(init)))),
    );
    telemetry.init({ ...options, transport: transport as unknown as typeof fetch });
    const replay = startSessionReplay(telemetry, { consent: true, flushIntervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(replay.getDiagnostics().acknowledgedChunks).toBe(1);
    win.dispatchEvent(new Event('pagehide'));
    expect(await replay.stop()).toMatchObject({ state: 'stopped', acknowledgedChunks: 2 });
    expect(disconnect).toHaveBeenCalledOnce();
    expect(transport.mock.calls[1]![1]?.keepalive).toBe(true);
  });
  it('delivers a just-filled hidden chunk with keepalive and keeps the end marker last', async () => {
    vi.useFakeTimers();
    const { pointer, doc, client, requests } = setup();
    const replay = startSessionReplay(client, { consent: true });
    for (let i = 0; i < 61; i++) {
      pointer('click');
      await vi.advanceTimersByTimeAsync(25);
    }
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    await replay.stop();
    expect(requests[0]!.payload.chunk.frames).toHaveLength(63);
    expect(requests[0]!.payload.chunk.frames.at(-1)?.type).toBe('hidden');
    expect(requests[0]!.init.keepalive).toBe(true);
    expect(requests.at(-1)!.payload.chunk.frames.at(-1)?.type).toBe('end');
  });

  it('restores history and disconnects observers after a partially blocked registration', async () => {
    const { history, original, client, disconnect } = setup();
    Object.defineProperty(history, 'replaceState', { writable: false, configurable: true });
    expect(() => startSessionReplay(client, { consent: true })).toThrow();
    expect(history.pushState).toBe(original);
    expect(disconnect).toHaveBeenCalledOnce();
    Object.defineProperty(history, 'replaceState', { writable: true });
    const next = startSessionReplay(client, { consent: true });
    expect(await next.stop()).toMatchObject({ state: 'stopped', acknowledgedChunks: 1 });
  });

  it('drops pre-flush data on revocation and restarts with only the fresh account and fresh session', async () => {
    vi.useFakeTimers();
    const { client, requests, mutate, pointer } = setup();
    client.identify('user_1');
    const previousSession = client.getIdentity().sessionId;
    const first = startSessionReplay(client, { consent: true });
    mutate();
    pointer('click');
    first.revoke();
    await vi.advanceTimersByTimeAsync(10000);
    expect(first.getDiagnostics()).toMatchObject({
      state: 'revoked',
      droppedFrames: 2,
      reason: 'consent_revoked',
    });
    expect(requests).toHaveLength(0);
    client.reset();
    client.identify('user_2');
    const next = startSessionReplay(client, { consent: true });
    await next.stop();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.payload.chunk.user_id).toBe('user_2');
    expect(requests[0]!.payload.chunk.session_id).not.toBe(previousSession);
    expect(requests[0]!.payload.chunk.frames.map((f) => f.type)).toEqual(['layout', 'end']);
  });

  it('terminates on the final allowed chunk and duration without leaking timers', async () => {
    vi.useFakeTimers();
    const { client, requests, pointer } = setup();
    const recording = startSessionReplay(client, { consent: true });
    for (let seq = 0; seq < 512; seq++) {
      pointer('click');
      await recording.flush();
      await vi.advanceTimersByTimeAsync(25);
    }
    expect(recording.getDiagnostics()).toMatchObject({
      state: 'stopped',
      reason: 'chunk_limit',
      acknowledgedChunks: 512,
    });
    expect(requests.at(-1)!.payload.chunk).toMatchObject({ seq: 511 });
    expect(requests.at(-1)!.payload.chunk.frames.at(-1)?.type).toBe('end');
    const next = startSessionReplay(client, { consent: true, flushIntervalMs: 60000 });
    await vi.advanceTimersByTimeAsync(1800000);
    expect(next.getDiagnostics()).toMatchObject({ state: 'stopped', reason: 'duration_limit' });
    expect(requests.at(-1)!.payload.chunk.frames.at(-1)).toEqual({ t: 1800000, type: 'end' });
    await client.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
it('keeps fixed shapes and coarse color in consented replay without serializing styles or text', async () => {
  const { client, win, requests } = setup();
  Object.assign(win, {
    getComputedStyle() {
      return {
        position: 'fixed',
        backgroundColor: 'rgb(170, 85, 255)',
        borderTopLeftRadius: '12px',
        backgroundImage: 'url(/private)',
      };
    },
  });
  const replay = startSessionReplay(client, { consent: true });
  await replay.stop();
  const frame = requests[0]!.payload.chunk.frames[0];
  expect(frame).toMatchObject({ boxes: [{ kind: 'button', tone: 39, radius: 12, fixed: true }] });
  expect(JSON.stringify(frame)).not.toMatch(/private|rgb|background/);
});

it.each(['click', 'retry', 'pagehide', 'error'])(
  'property: revoked page replay cannot capture, flush or retry after permission changes on %s',
  async (mode) => {
    const { win, doc, pointer, button, mutate, disconnect } = dom();
    vi.stubGlobal('location', win.location);
    Object.assign(doc, { cookie: '' });
    let authorized = true;
    const chunks: ReplayEnvelope[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/replay')) return new Response(null, { status: 400 });
      const payload = replayEnvelopeSchema.parse(JSON.parse(bodyOf(init)));
      chunks.push(payload);
      if (mode === 'retry') {
        authorized = false;
        return new Response(null, { status: 503 });
      }
      return ack(payload);
    });
    const tracker = pageRecorder();
    try {
      tracker.visit('en', '/');
      tracker.replay(() => {
        if (!authorized && mode === 'error') throw Error('permission unavailable');
        return authorized;
      });
      await vi.waitFor(() => expect(chunks).toHaveLength(1));
      const reads = button.reads;
      authorized = false;
      if (mode === 'click' || mode === 'error') {
        mutate();
        pointer('click');
        expect(button.reads).toBe(reads);
      }
      if (mode !== 'retry') win.dispatchEvent(new Event('pagehide'));
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalled(), { timeout: 1400 });
      expect(chunks).toHaveLength(1);
      expect(chunks[0]!.chunk.frames.map((f) => f.type)).toEqual(['layout']);
    } finally {
      tracker.stop();
      await vi.dynamicImportSettled();
    }
  },
);

function pageRecorder() {
  return createPageAnalytics({
    dsn: 'https://pub_replay@collector.example/test/web',
    deviceCookie: 'device',
    allowed: () => true,
    events: {},
    errorCodes: [],
    monitor: () => ({ start: vi.fn(), clear: vi.fn(), suspend: vi.fn() }),
    journey: {
      scope: 'shop',
      pagePath: (page) => page.page_path,
      destination: (url) => url.pathname,
    },
    dimensions: [],
    resolvePage: (locale, path) => ({ page_type: 'home', page_path: path, locale }),
    content: () => ({}),
    replayAllowed: () => true,
  });
}
it.each([true, false])(
  'property: a delayed acknowledgement on back-forward cache restore restarts recording only with current consent (%s)',
  async (allowed) => {
    const { win, doc } = dom();
    vi.stubGlobal('location', win.location);
    Object.assign(doc, { cookie: '' });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chunks: ReplayEnvelope[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/replay')) return new Response(null, { status: 400 });
      const payload = replayEnvelopeSchema.parse(JSON.parse(bodyOf(init)));
      chunks.push(payload);
      if (chunks.length === 2) await pending;
      return ack(payload);
    });
    const tracker = pageRecorder();
    let consent = true;
    try {
      tracker.visit('en', '/');
      const revoke = tracker.replay(() => consent);
      await vi.waitFor(() => expect(chunks).toHaveLength(1));
      win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
      await vi.waitFor(() => expect(chunks).toHaveLength(2));
      win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      await vi.dynamicImportSettled();
      consent = allowed;
      if (!allowed) revoke();
      release();
      if (allowed) await vi.waitFor(() => expect(chunks).toHaveLength(3));
      await vi.dynamicImportSettled();
      expect(chunks.map((c) => c.chunk.seq)).toEqual(allowed ? [0, 1, 0] : [0, 1]);
    } finally {
      release();
      tracker.stop();
      await vi.dynamicImportSettled();
    }
  },
);

it.each([-52000, 52000])(
  'property: a %i ms clock skew cannot put errors outside their replay',
  async (skew) => {
    const server = Date.now();
    let now = 150;
    vi.stubGlobal('performance', {
      now: () => now,
      timeOrigin: server + skew - 100,
      getEntriesByType: () => [
        {
          name: 'https://app.example.org/',
          transferSize: 300,
          requestStart: 80,
          responseStart: 100,
          serverTiming: [{ name: 'oneaster-clock', description: String(server) }],
        },
      ],
    });
    const errors: number[] = [];
    const { client, requests } = setup(undefined, {
      eventFilter(event) {
        if (event.kind === 'error') errors.push(Date.parse(event.occurred_at));
        return false;
      },
    });
    const recording = startSessionReplay(client, { consent: true });
    now += 1000;
    client.captureError(new Error('probe'));
    now += 1000;
    await recording.stop();
    const first = requests[0]!.payload.chunk;
    expect(Date.parse(first.started_at!)).toBe(server + 50);
    expect(errors).toEqual([server + 1050]);
    expect(first.frames.at(-1)).toMatchObject({ type: 'end', t: 2000 });
  },
);
