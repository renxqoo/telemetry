import { sampleCases, arb, samples } from '../../../../tests/support/property.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBrowserClient } from '../browser.js';
import { createServerClient } from '../server.js';
import {
  initializeNextClient,
  captureHandledResult as captureClientHandledResult,
} from '../next/client.js';
import { captureHandledResult, createOnRequestError } from '../next/server.js';
import type { Envelope } from '../../../protocol/src/types.js';
import type { BrowserOptions, TelemetryClient } from '../types.js';
import { decodeWireBody } from '../../../../tests/support/wire.js';

const projectId = '0fcff045-b764-4f86-a82d-5b999b4b8a4f';
const requestId = 'ee31edb7-81b7-4c6d-afba-225a54f1c4b5';
const clients: TelemetryClient[] = [];
function options(overrides: Partial<BrowserOptions> = {}): BrowserOptions {
  return {
    endpoints: [
      'https://first.example/v1/ingest/browser',
      'https://second.example/v1/ingest/browser',
    ],
    projectKey: 'pub_example',
    environment: 'production',
    service: 'web',
    release: '1',
    buildId: 'web-1',
    projectId,
    events: {
      model_viewed: {
        model_id: { type: 'string' },
        amount: { type: 'number', minimum: 0 },
        status: { type: 'string', enum: ['ok', 'failed'] },
      },
    },
    errorProperties: { operation: { type: 'string', enum: ['generate'] } },
    captureGlobalErrors: false,
    ...overrides,
  };
}
function browser(overrides: Partial<BrowserOptions> = {}) {
  const client = createBrowserClient(options(overrides));
  clients.push(client);
  return client;
}
function wireBody(init: RequestInit | undefined): string {
  return decodeWireBody(init);
}
function payload(init: RequestInit | undefined): Envelope {
  return JSON.parse(wireBody(init)) as Envelope;
}
function acknowledgement(body: Envelope, overrides: Record<string, unknown> = {}): Response {
  return Response.json({
    request_id: requestId,
    project_id: projectId,
    environment: body.environment,
    source: body.project_key ? 'browser' : 'server',
    service: body.service,
    acknowledged: body.events.map((event) => ({
      id: event.id,
      status: 'stored',
      received_at: '2026-11-01T02:00:01.000Z',
      retain_until: '2026-12-01T02:00:01.000Z',
    })),
    ...overrides,
  });
}
function failure(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return Response.json(
    {
      request_id: requestId,
      error: {
        code,
        message: 'Request failed.',
        retryable: status >= 429,
        outcome: 'not_committed',
        ...extra,
      },
    },
    { status, headers },
  );
}
const accept = () => vi.fn<typeof fetch>(async (_url, init) => acknowledgement(payload(init)));
async function settle(ms = 1) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T02:00:00.000Z'));
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close({ timeoutMs: 0 });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SDK capture and immutable context', () => {
  it('rejects invalid configuration during construction', () => {
    expect(() => browser({ projectKey: '' })).toThrow();
    expect(() => browser({ endpoints: [] })).toThrow();
    expect(() => browser({ endpoints: ['https://user:secret@example.com/ingest'] })).toThrow();
    expect(() => browser({ limits: { queueCapacity: 201 } })).toThrow();
    expect(() => browser({ sampleRate: { event: -0.1 } })).toThrow();
    expect(() => browser({ events: { Invalid: {} } })).toThrow();
    expect(() =>
      browser({ events: { test: JSON.parse('{"__proto__":{"type":"string"}}') } }),
    ).toThrow();
    expect(() => createServerClient({ ...options(), writeToken: 'secret' })).toThrow();
  });
  it.each([
    ['browser', 'http://collector.example/v1/ingest/browser'],
    ['browser', 'http://10.0.0.1/v1/ingest/browser'],
    ['server', 'http://collector.example/v1/ingest/server'],
    ['server', 'http://localhost.example/v1/ingest/server'],
  ])('regression: %s clients must reject remote plaintext endpoint %s', (source, endpoint) => {
    const transport = accept();
    const base = options({ endpoints: [endpoint], transport });
    const { projectKey: _key, captureGlobalErrors: _capture, ...server } = base;
    expect(() =>
      source === 'browser'
        ? createBrowserClient(base)
        : createServerClient({ ...server, writeToken: 'writer.' + 's'.repeat(32) }),
    ).toThrow('Invalid telemetry endpoint');
    expect(transport).not.toHaveBeenCalled();
  });
  it.each([
    '/api/ingest',
    'https://collector.example/v1/ingest/browser',
    'http://localhost/v1/ingest/browser',
    'http://127.0.0.1/v1/ingest/browser',
    'http://[::1]/v1/ingest/browser',
  ])('sends to a permitted browser endpoint %s', async (endpoint) => {
    vi.stubGlobal('location', { origin: 'https://application.example' });
    const transport = accept();
    const client = browser({ endpoints: [endpoint], transport });
    const id = client.track('model_viewed');
    const pending = client.flush();
    await settle();
    expect((await pending).acknowledgedIds).toEqual([id]);
    expect(transport.mock.calls[0][0]).toBe(
      endpoint === '/api/ingest' ? 'https://application.example/api/ingest' : endpoint,
    );
  });
  it.each([undefined, 'null'])(
    'rejects relative endpoints without a usable page origin: %s',
    (origin) => {
      vi.stubGlobal('location', origin === undefined ? undefined : { origin });
      const transport = accept();
      expect(() => createBrowserClient(options({ endpoints: ['/api/ingest'], transport }))).toThrow(
        'Invalid telemetry endpoint',
      );
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it('fixes a same-origin relative endpoint to the HTTP page origin', async () => {
    vi.stubGlobal('location', { origin: 'http://application.example' });
    const transport = accept();
    const client = browser({ endpoints: ['/api/ingest'], transport });
    const id = client.track('model_viewed');
    const pending = client.flush();
    await settle();
    expect((await pending).acknowledgedIds).toEqual([id]);
    expect(transport.mock.calls[0][0]).toBe('http://application.example/api/ingest');
  });
  it.each([
    '/\\collector.example/v1/ingest/browser',
    '/\t/collector.example/v1/ingest/browser',
    '/\n/collector.example/v1/ingest/browser',
    '/\r/collector.example/v1/ingest/browser',
  ])(
    'regression: a browser relative endpoint must not escape the application origin: %j',
    (endpoint) => {
      const transport = accept();
      expect(() => createBrowserClient(options({ endpoints: [endpoint], transport }))).toThrow(
        'Invalid telemetry endpoint',
      );
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it('accepts only registered event properties and safe values', async () => {
    const transport = accept();
    const client = browser({ transport });
    expect(client.track('unknown')).toBeNull();
    expect(client.track('model_viewed', { prompt: 'private' })).toBeNull();
    expect(client.track('model_viewed', { amount: -1 })).toBeNull();
    expect(client.track('model_viewed', { status: 'other' })).toBeNull();
    expect(client.track('model_viewed', { model_id: '汉'.repeat(86) })).toBeNull();
    const id = client.track('model_viewed', { amount: 1.5, status: 'ok' });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(client.getDiagnostics().dropped).toEqual({
      unregistered_event: 1,
      invalid_properties: 4,
    });
  });
  it('keeps capture-time user/session and properties after caller mutation and reset', async () => {
    const transport = accept();
    const client = browser({ transport });
    client.identify('first-user');
    const properties = { model_id: 'first-model' };
    const context = { requestId: 'first-request', route: '/models?token=private#fragment' };
    const first = client.track('model_viewed', properties, context);
    properties.model_id = 'mutated';
    context.requestId = 'mutated';
    client.reset();
    client.identify('second-user');
    const second = client.track('model_viewed', { model_id: 'second-model' });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([first, second]);
    const events = payload(transport.mock.calls[0][1]).events;
    expect(events[0].properties).toEqual({ model_id: 'first-model' });
    expect(events[0].context).toMatchObject({
      user_id: 'first-user',
      request_id: 'first-request',
      route: '/models',
    });
    expect(events[1].context?.user_id).toBe('second-user');
    expect(events[0].context?.session_id).not.toBe(events[1].context?.session_id);
    expect(events[0].truncated).toBe(true);
  });
  it('contains arbitrary thrown values, malicious getters, circular data and invalid properties', async () => {
    const transport = accept();
    const client = browser({ transport });
    const malicious = new Proxy(
      {},
      {
        get() {
          throw new Error('private');
        },
      },
    );
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const error of [undefined, null, Symbol('private'), 1n, cycle, malicious])
      expect(() => client.captureError(error)).not.toThrow();
    const properties = Object.defineProperty({}, 'model_id', {
      enumerable: true,
      get() {
        throw new Error('private');
      },
    });
    expect(client.track('model_viewed', properties)).toBeNull();
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(6);
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('private');
  });
  it('uploads safe registered code/message without parsing raw stack text or URL secrets', async () => {
    const transport = accept();
    const client = browser({
      transport,
      errorCodes: ['MODEL_FAILED'],
      safeMessages: { MODEL_FAILED: 'Model failed.' },
    });
    const error = Object.assign(new Error('private-prompt'), {
      code: 'MODEL_FAILED',
      stack:
        'Error: private-prompt\n    at run (https://example.com/app.js?secret=private:120:9)\n    at /srv/server.js:1:1',
    });
    client.captureError(error, { operation: 'generate' });
    const result = client.flush();
    await settle();
    await result;
    const event = payload(transport.mock.calls[0][1]).events[0];
    expect(event.error).toEqual({
      type: 'Error',
      mechanism: 'manual',
      handled: true,
      code: 'MODEL_FAILED',
      safe_message: 'Model failed.',
      frames: [],
    });
    expect(event.properties).toEqual({ operation: 'generate' });
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('private');
  });
  it('does not upload inline module source or credentialed special URLs as error frames', async () => {
    const transport = accept();
    const client = browser({ transport });
    const moduleUrl = 'data:text/javascript,throw new Error("PRIVATE_INLINE_SOURCE")';
    try {
      await import(moduleUrl);
    } catch (error) {
      client.captureError(error);
    }
    client.captureError({
      stack:
        'Error: private\n    at run (blob:https://user:PRIVATE_PASSWORD@example.com/source:12:4)',
    });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(2);
    const bodies = transport.mock.calls.map((call) => wireBody(call[1])).join('');
    expect(bodies).not.toContain('PRIVATE_INLINE_SOURCE');
    expect(bodies).not.toContain('PRIVATE_PASSWORD');
    expect(bodies).not.toContain('data:text/javascript');
    expect(bodies).not.toContain('blob:https:');
  });
  it('does not misidentify a multiline private error message as stack frames', async () => {
    const transport = accept();
    const client = browser({ transport });
    const error = new Error('private\n    at secretPrompt (/user/customer-secret.txt:123:4)');
    client.captureError(error);
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(1);
    const body = wireBody(transport.mock.calls[0][1]);
    expect(body).not.toContain('secretPrompt');
    expect(body).not.toContain('customer-secret.txt');
    expect(payload(transport.mock.calls[0][1]).events[0].error!.frames).toEqual([]);
  });
  it('regression: strict privacy must not read raw message or stack getters while preserving safe error identity and span association', async () => {
    const reads = { message: 0, stack: 0 };
    const transport = accept();
    const client = browser({
      transport,
      errorCodes: ['MODEL_FAILED'],
      safeMessages: { MODEL_FAILED: 'Model failed.' },
    });
    const error = {
      name: 'TypeError',
      code: 'MODEL_FAILED',
      get message() {
        reads.message++;
        return 'PRIVATE_MESSAGE';
      },
      get stack() {
        reads.stack++;
        return 'TypeError: PRIVATE_MESSAGE\n    at PRIVATE_FRAME (/customer/PRIVATE_ACCOUNT.js:123:4)';
      },
    };
    const id = client.captureError(error, {
      requestId: 'strict-privacy',
      traceId: '11111111111111111111111111111111',
      spanId: '2222222222222222',
    });
    const pending = client.flush();
    await settle();
    expect((await pending).acknowledgedIds).toEqual([id]);
    expect(reads).toEqual({ message: 0, stack: 0 });
    expect(payload(transport.mock.calls[0][1]).events[0]).toMatchObject({
      error: {
        type: 'TypeError',
        code: 'MODEL_FAILED',
        safe_message: 'Model failed.',
        frames: [],
      },
      context: {
        request_id: 'strict-privacy',
        trace_id: '11111111111111111111111111111111',
        span_id: '2222222222222222',
      },
    });
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('PRIVATE');
  });
  it('regression: materialized native Error messages with empty names or shortened text must not become uploaded frames', async () => {
    const module = new URL('../server.ts', import.meta.url).href;
    const source = `
import { gunzipSync } from 'node:zlib';
import { createServerClient } from ${JSON.stringify(module)};
const bodies = [];
const client = createServerClient({ endpoints: ['https://collector.example/v1/ingest/server'], environment: 'test', service: 'api', release: '1', buildId: '1', writeToken: 'writer.' + 's'.repeat(32), transport: async (_url, init) => {
  const raw = init.body instanceof Uint8Array ? gunzipSync(init.body).toString('utf8') : init.body;
  const body = JSON.parse(raw); bodies.push(body);
  return Response.json({ request_id: 'ee31edb7-81b7-4c6d-afba-225a54f1c4b5', project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f', environment: 'test', service: 'api', source: 'server', acknowledged: body.events.map((event) => ({ id: event.id, status: 'stored', received_at: '2026-11-01T02:00:01.000Z', retain_until: '2026-12-01T02:00:01.000Z' })) });
} });
for (const name of ['', 'Custom Error']) {
  const error = new Error('PRIVATE_MESSAGE@/customer/PRIVATE_ACCOUNT.txt:123:4');
  error.name = name; void error.stack; error.name = 'RenamedError'; client.captureError(error);
}
const shortened = new Error('safe\\n    at PRIVATE_MESSAGE (/customer/PRIVATE_ACCOUNT.txt:123:4)');
void shortened.stack; shortened.message = 'safe'; client.captureError(shortened);
const result = await client.flush(); await client.close();
console.log(JSON.stringify({ acknowledged: result.acknowledgedIds.length, leaked: JSON.stringify(bodies).includes('PRIVATE'), frames: bodies.flatMap((body) => body.events.map((event) => event.error.frames)) }));
`;
    const result = await promisify(execFile)(process.execPath, ['-e', source], { timeout: 3000 });
    expect(JSON.parse(result.stdout)).toEqual({
      acknowledged: 3,
      leaked: false,
      frames: [[], [], []],
    });
  });
  it.each(['name', 'message'] as const)(
    'regression: changing Error %s after stack materialization must not upload the original private message',
    async (field) => {
      const transport = accept();
      const client = browser({ transport });
      const error = new Error(
        'private\n    at PRIVATE_MESSAGE (/customer/PRIVATE_ACCOUNT.txt:123:4)',
      );
      void error.stack;
      error[field] = field === 'name' ? 'RenamedError' : 'Changed message';
      const id = client.captureError(error);
      const result = client.flush();
      await settle();
      expect((await result).acknowledgedIds).toEqual([id]);
      const body = wireBody(transport.mock.calls[0][1]);
      expect(body).not.toContain('PRIVATE_MESSAGE');
      expect(body).not.toContain('PRIVATE_ACCOUNT');
      expect(payload(transport.mock.calls[0][1]).events[0]).toMatchObject({
        error: { frames: [] },
      });
    },
  );
  it.each(['name', 'message'] as const)(
    'regression: a parseable stale Error header must not become a browser frame after %s changes',
    async (field) => {
      const transport = accept();
      const client = browser({ transport });
      const error = new Error('PRIVATE_MESSAGE@/customer/PRIVATE_ACCOUNT.txt:123:4');
      void error.stack;
      error[field] = field === 'name' ? 'RenamedError' : 'Changed message';
      const id = client.captureError(error);
      const result = client.flush();
      await settle();
      expect((await result).acknowledgedIds).toEqual([id]);
      expect(wireBody(transport.mock.calls[0][1])).not.toContain('PRIVATE');
      expect(payload(transport.mock.calls[0][1]).events[0]).toMatchObject({
        error: { frames: [] },
      });
    },
  );
  it('ignores V8 and Firefox text frames without inventing or uploading positions', async () => {
    const transport = accept();
    const client = browser({ transport });
    client.captureError({
      name: 'Error',
      message: 'private',
      stack: [
        'Error: private',
        '    at async run (https://example.com/chunk.js?secret=value#fragment:12:4)',
        '    at async file:///srv/worker.js:2:1',
        'render@webpack-internal:///./src/view.tsx:30:9',
        '@webpack:///src/index.js:1:1',
        '    at execute (C:\\build\\app.js:8:2)',
        '    at node:internal/modules/run_main:10:1',
        '    at unknown (/srv/unknown.js)',
        '    at invalid (/srv/zero.js:0:1)',
        '    at invalid (/srv/zero-column.js:1:0)',
        '    at invalid (/srv/unsafe.js:9007199254740992:1)',
        '    at unsafe (https://user:PRIVATE_PASSWORD@example.com/app.js:1:1)',
        '    at unsafe (javascript:PRIVATE_INLINE_SOURCE:1:1)',
      ].join('\n'),
    });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(1);
    expect(payload(transport.mock.calls[0][1]).events[0].error!.frames).toEqual([]);
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('PRIVATE');
  });
  it('ignores headerless browser text frames without including the error message', async () => {
    const transport = accept();
    const client = browser({ transport });
    client.captureError({
      name: 'Error',
      message: 'PRIVATE_MESSAGE',
      stack: 'render@https://example.com/view.js?token=PRIVATE_QUERY:12:4',
    });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(1);
    expect(payload(transport.mock.calls[0][1]).events[0].error!.frames).toEqual([]);
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('PRIVATE');
  });
  it('contains a throwing message getter and does not parse a stack-length message prefix', async () => {
    const transport = accept();
    const client = browser({ transport });
    const unreadable = Object.defineProperty({ name: 'Error', stack: '' }, 'message', {
      get() {
        throw new Error('private');
      },
    });
    expect(() => client.captureError(unreadable)).not.toThrow();
    client.captureError(new Error('private'.repeat(10000)));
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(2);
    const events = payload(transport.mock.calls[0][1]).events;
    expect(events.map((event) => event.error!.frames)).toEqual([[], []]);
    expect(wireBody(transport.mock.calls[0][1])).not.toContain('private');
  });
  it('bounds error context without parsing stack text and deduplicates only the same Error in a finite window', async () => {
    const transport = accept();
    const client = browser({ transport });
    const error = new Error('same');
    error.stack = `Error: same\n${Array.from({ length: 50 }, (_, index) => ` at fn (/long/${'a'.repeat(490)}.js:${index + 1}:2)`).join('\n')}`;
    const first = client.captureError(error, { route: '/route/' + 'a'.repeat(512) });
    expect(client.captureError(error)).toBe(first);
    expect(client.captureError(new Error('same'))).not.toBe(first);
    await settle(1001);
    expect(client.captureError(error)).not.toBe(first);
    const result = client.flush();
    await settle();
    await result;
    const firstEvent = payload(transport.mock.calls[0][1]).events[0];
    expect(new TextEncoder().encode(JSON.stringify(firstEvent)).byteLength).toBeLessThanOrEqual(
      8192,
    );
    expect(firstEvent.truncated).toBe(true);
    expect(firstEvent.error?.frames).toEqual([]);
  });
  it('samples only when configured and marks the retained event ratio', async () => {
    const transport = accept();
    const client = browser({ transport, sampleRate: { event: 0.25 } });
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    expect(client.track('model_viewed')).toBeNull();
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const id = client.track('model_viewed');
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(payload(transport.mock.calls[0][1]).events[0].sample_rate).toBe(0.25);
  });
  it('keeps server user context per call and excludes browser credentials and global user methods', async () => {
    const transport = accept();
    const { projectKey: _key, captureGlobalErrors: _capture, ...base } = options();
    const client = createServerClient({ ...base, writeToken: 'private-write-token', transport });
    clients.push(client);
    expect('identify' in client).toBe(false);
    expect('reset' in client).toBe(false);
    client.track('model_viewed', {}, { userId: 'request-user' });
    client.track('model_viewed');
    const result = client.flush();
    await settle();
    await result;
    const sent = payload(transport.mock.calls[0][1]);
    expect(sent.project_key).toBeUndefined();
    expect(sent.events[1].context).toEqual({});
    expect(transport.mock.calls[0][1]?.headers).toMatchObject({
      authorization: 'Bearer private-write-token',
    });
  });
});

describe('SDK bounded scheduling and delivery', () => {
  it.each(['flush', 'close'] as const)(
    'regression: wall-clock rollback must not extend the %s deadline',
    async (operation) => {
      let resolveRequest: (() => void) | undefined;
      let signal: AbortSignal | undefined;
      const transport = vi.fn<typeof fetch>(
        async (_url, init) =>
          await new Promise<Response>((resolve) => {
            signal = init?.signal as AbortSignal;
            resolveRequest = () => resolve(acknowledgement(payload(init)));
          }),
      );
      const client = browser({ transport });
      const id = client.track('model_viewed');
      const wall = Date.now();
      let completed = false;
      const pending = client[operation]({ timeoutMs: 30 }).then((result) => {
        completed = true;
        return result;
      });
      try {
        await settle(1);
        vi.setSystemTime(wall - 3600000);
        await settle(30);
        expect(completed).toBe(true);
        expect(await pending).toMatchObject({ pendingIds: [id], timedOut: true });
        expect(signal?.aborted).toBe(operation === 'close');
        if (operation === 'close') {
          expect(client.getDiagnostics()).toMatchObject({ state: 'closed', queuedEvents: 0 });
          expect(vi.getTimerCount()).toBe(0);
        }
      } finally {
        vi.setSystemTime(wall + 31);
        resolveRequest?.();
        await settle(1);
        await client.close({ timeoutMs: 0 });
        await pending;
      }
    },
  );
  it('regression: wall-clock rollback must not postpone an automatic event send', async () => {
    const transport = accept();
    const client = browser({ transport });
    client.track('model_viewed');
    vi.setSystemTime(Date.now() - 3600000);
    await settle(1000);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(client.getDiagnostics().queuedEvents).toBe(0);
  });
  it('regression: wall-clock rollback must not restart or stall the event retry budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const transport = vi.fn<typeof fetch>(async () => failure(503, 'storage_unavailable'));
    const client = browser({
      transport,
      limits: { retryBaseMs: 5, retryMaxMs: 5, retryBudgetMs: 20 },
    });
    client.track('model_viewed');
    let completed = false;
    const pending = client.flush({ timeoutMs: 30 }).then((result) => {
      completed = true;
      return result;
    });
    await settle(1);
    vi.setSystemTime(Date.now() - 3600000);
    await settle(30);
    expect(completed).toBe(true);
    expect(await pending).toMatchObject({ pendingIds: [], droppedCount: 1, timedOut: false });
    expect(transport).toHaveBeenCalledTimes(5);
  });
  it('regression: wall-clock rollback must not extend Error object deduplication', async () => {
    const transport = accept();
    const client = browser({ transport });
    const error = new Error('private');
    const first = client.captureError(error);
    await settle(1);
    vi.setSystemTime(Date.now() - 3600000);
    await settle(1001);
    const second = client.captureError(error);
    expect(second).not.toBe(first);
    await settle(1);
    expect(
      transport.mock.calls.flatMap((call) => payload(call[1]).events.map((event) => event.id)),
    ).toEqual([first, second]);
  });
  it('reserves error capacity and sends errors before ordinary events in one request at a time', async () => {
    const transport = accept();
    const client = browser({ transport, limits: { queueCapacity: 4, errorReserve: 2 } });
    client.track('model_viewed');
    client.track('model_viewed');
    expect(client.track('model_viewed')).toBeNull();
    const errorId = client.captureError(new Error('failure'));
    await settle();
    expect(payload(transport.mock.calls[0][1]).events.map((event) => event.id)).toEqual([errorId]);
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toHaveLength(2);
    expect(client.getDiagnostics().queuedEvents).toBe(0);
  });
  it('prioritizes error admission by evicting ordinary events while respecting total bytes', async () => {
    const transport = accept();
    const client = browser({
      transport,
      limits: { queueCapacity: 3, errorReserve: 0, queueBytes: 1000 },
    });
    client.track('model_viewed', { model_id: 'a'.repeat(200) });
    client.track('model_viewed', { model_id: 'b'.repeat(200) });
    expect(client.captureError({ name: 'Error', stack: 'Error: failure' })).not.toBeNull();
    expect(client.getDiagnostics().queuedBytes).toBeLessThanOrEqual(1000);
    expect(client.getDiagnostics().dropped.evicted_event).toBeGreaterThan(0);
    const result = client.flush();
    await settle();
    await result;
  });
  it('bounds queue memory including events already in flight', async () => {
    const transport = vi.fn<typeof fetch>(() => new Promise(() => undefined));
    const client = browser({ transport, limits: { queueCapacity: 2, errorReserve: 0 } });
    client.track('model_viewed');
    const result = client.flush({ timeoutMs: 10 });
    await settle();
    client.track('model_viewed');
    expect(client.track('model_viewed')).toBeNull();
    expect(client.getDiagnostics().queuedEvents).toBe(2);
    expect(transport).toHaveBeenCalledTimes(1);
    await settle(10);
    expect((await result).timedOut).toBe(true);
  });
  it('retries the same calibrated event on another endpoint after a clock jump and unknown network outcome', async () => {
    const location = new URL('https://app.example/');
    vi.stubGlobal('window', Object.assign(new EventTarget(), { location }));
    await settle(100);
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      Object.assign(new PerformanceMark(location.href), {
        transferSize: 300,
        requestStart: 30,
        responseStart: 80,
        serverTiming: [{ name: 'oneaster-clock', description: String(Date.now() - 50000) }],
      }),
    ]);
    let first = true;
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      if (first) {
        first = false;
        vi.setSystemTime(Date.now() + 60000);
        throw new Error('offline');
      }
      return acknowledgement(payload(init));
    });
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const id = client.track('model_viewed', { model_id: 'm' });
    const result = client.flush();
    await settle(30);
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(payload(transport.mock.calls[0][1]).events[0]?.occurred_at).toBe(
      '2026-11-01T01:59:10.120Z',
    );
    expect(transport.mock.calls[0][1]?.body).toBe(transport.mock.calls[1][1]?.body);
    expect(transport.mock.calls.map((call) => call[0])).toEqual([
      'https://first.example/v1/ingest/browser',
      'https://second.example/v1/ingest/browser',
    ]);
  });
  it.each([
    'missing',
    'duplicate',
    'foreign',
    'wrong-source',
    'wrong-project',
    'wrong-environment',
    'wrong-service',
    'extra-field',
    'bad-retention',
  ])('rejects invalid successful ACK: %s', async (mode) => {
    let attempts = 0;
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const body = payload(init);
      attempts += 1;
      if (attempts > 1) return acknowledgement(body);
      const valid = (await acknowledgement(body).json()) as Record<string, unknown>;
      if (mode === 'missing') valid.acknowledged = [];
      if (mode === 'duplicate') valid.acknowledged = [body.events[0], body.events[0]];
      if (mode === 'foreign')
        valid.acknowledged = [
          {
            id: requestId,
            status: 'stored',
            received_at: '2026-11-01T02:00:01.000Z',
            retain_until: '2026-12-01T02:00:01.000Z',
          },
        ];
      if (mode === 'wrong-source') valid.source = 'server';
      if (mode === 'wrong-project') valid.project_id = requestId;
      if (mode === 'wrong-environment') valid.environment = 'staging';
      if (mode === 'wrong-service') valid.service = 'other-service';
      if (mode === 'extra-field') valid.secret = 'unexpected';
      if (mode === 'bad-retention')
        valid.acknowledged = [
          {
            id: body.events[0].id,
            status: 'stored',
            received_at: '2026-11-01T02:00:01.000Z',
            retain_until: '2026-10-01T02:00:01.000Z',
          },
        ];
      return Response.json(valid);
    });
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const id = client.track('model_viewed');
    const result = client.flush();
    await settle(30);
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('rejects structurally valid duplicate ACK IDs even when the ACK count matches the batch', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const body = payload(init);
      if (transport.mock.calls.length > 1) return acknowledgement(body);
      const valid = (await acknowledgement(body).json()) as { acknowledged: unknown[] };
      valid.acknowledged = [valid.acknowledged[0], valid.acknowledged[0]];
      return Response.json(valid);
    });
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const ids = [client.track('model_viewed'), client.track('model_viewed')];
    const result = client.flush();
    await settle(1);
    expect(await client.flush({ timeoutMs: 0 })).toMatchObject({
      acknowledgedIds: [],
      pendingIds: ids,
      droppedCount: 0,
      timedOut: true,
    });
    await settle(30);
    expect((await result).acknowledgedIds).toEqual(ids);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(wireBody(transport.mock.calls[0][1])).toBe(wireBody(transport.mock.calls[1][1]));
  });
  it('accepts reordered stored and already-present ACKs for exactly the submitted IDs', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const valid = (await acknowledgement(payload(init)).json()) as {
        acknowledged: { id: string; status: string }[];
      };
      valid.acknowledged.reverse();
      valid.acknowledged[0].status = 'already_present';
      return Response.json(valid);
    });
    const client = browser({ transport });
    const ids = [client.track('model_viewed'), client.track('model_viewed')];
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual(ids);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(client.getDiagnostics()).toMatchObject({ queuedEvents: 0, queuedBytes: 0, dropped: {} });
  });
  it('keeps the first acknowledged project identity when later responses switch projects', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      acknowledgement(
        payload(init),
        transport.mock.calls.length === 2 ? { project_id: requestId } : {},
      ),
    );
    const client = browser({ transport, projectId: undefined, limits: { retryBaseMs: 10 } });
    const firstId = client.track('model_viewed');
    const first = client.flush();
    await settle();
    expect((await first).acknowledgedIds).toEqual([firstId]);
    const secondId = client.track('model_viewed');
    const second = client.flush();
    await settle(1);
    expect(await client.flush({ timeoutMs: 0 })).toMatchObject({
      acknowledgedIds: [],
      pendingIds: [secondId],
      timedOut: true,
    });
    await settle(30);
    expect((await second).acknowledgedIds).toEqual([secondId]);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(wireBody(transport.mock.calls[1][1])).toBe(wireBody(transport.mock.calls[2][1]));
  });
  it('honors Retry-After on the same endpoint and never overlaps requests', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(429, 'quota_exceeded', { retry_after_ms: 1500 }, { 'retry-after': '2' })
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport });
    client.track('model_viewed');
    const result = client.flush();
    await settle(1999);
    expect(transport).toHaveBeenCalledTimes(1);
    await settle(2);
    expect((await result).acknowledgedIds).toHaveLength(1);
    expect(transport.mock.calls[1][0]).toBe(transport.mock.calls[0][0]);
  });
  it.each(['text', 'invalid-schema', 'invalid-items', 'empty'])(
    'regression: a %s 429 body must not bypass Retry-After or rotate endpoints',
    async (mode) => {
      const transport = vi.fn<typeof fetch>(async (_url, init) => {
        if (transport.mock.calls.length > 1) return acknowledgement(payload(init));
        const headers = { 'retry-after': '1' };
        if (mode === 'text') return new Response('Rate limited', { status: 429, headers });
        if (mode === 'empty') return new Response(null, { status: 429, headers });
        if (mode === 'invalid-schema')
          return Response.json({ message: 'Rate limited' }, { status: 429, headers });
        return failure(
          429,
          'quota_exceeded',
          { items: [{ index: 99, reason: 'invalid' }] },
          headers,
        );
      });
      const client = browser({ transport, limits: { retryBaseMs: 10, retryMaxMs: 10 } });
      const original = client.track('model_viewed');
      const result = client.flush();
      await settle();
      const added = client.captureError(new Error('new error'));
      await client.flush({ timeoutMs: 0 });
      await settle(998);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(2);
      expect((await result).acknowledgedIds).toEqual([added, original]);
      expect(transport.mock.calls.map((call) => call[0])).toEqual([
        'https://first.example/v1/ingest/browser',
        'https://first.example/v1/ingest/browser',
      ]);
    },
  );
  it.each([
    { seconds: 1, requestTimeoutMs: 10 },
    { seconds: 2, requestTimeoutMs: 25 },
    { seconds: 3, requestTimeoutMs: 50 },
    ...samples(913, 8, arb.record({ seconds: arb.int(1, 3), requestTimeoutMs: arb.int(5, 180) })),
  ])(
    'property: stalled 429 bodies preserve same-endpoint retry after $seconds seconds',
    async ({ seconds, requestTimeoutMs }) => {
      const cancel = vi.fn();
      const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
        transport.mock.calls.length === 1
          ? new Response(new ReadableStream({ cancel }), {
              status: 429,
              headers: { 'retry-after': String(seconds) },
            })
          : acknowledgement(payload(init)),
      );
      const client = browser({
        transport,
        limits: { requestTimeoutMs, retryBaseMs: 1, retryMaxMs: 1 },
      });
      const id = client.track('model_viewed');
      const pending = client.flush();
      await settle(seconds * 1000);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      await settle(requestTimeoutMs + 10);
      expect((await pending).acknowledgedIds).toEqual([id]);
      expect(transport.mock.calls[1][0]).toBe(transport.mock.calls[0][0]);
      expect(transport.mock.calls[1][1]?.body).toBe(transport.mock.calls[0][1]?.body);
    },
  );
  it.each([2147484, 5000000, 9999999999, ...samples(914, 5, arb.int(2147485, 9999999998))])(
    'property: Retry-After %i seconds cannot overflow timers into a busy loop',
    async (seconds) => {
      const module = new URL('../browser.ts', import.meta.url).href;
      const source = `
import { createBrowserClient } from ${JSON.stringify(module)};
import { setImmediate } from 'node:timers/promises';
let overflowWarnings = 0;
let requests = 0;
process.on('warning', (warning) => { if (warning.name === 'TimeoutOverflowWarning') overflowWarnings++; });
const client = createBrowserClient({ endpoints: ['https://first.example/ingest'], projectKey: 'pub_example', environment: 'test', service: 'web', release: '1', buildId: '1', events: { viewed: {} }, captureGlobalErrors: false,
  transport: async () => { requests++; return new Response('quota', { status: 429, headers: { 'retry-after': ${JSON.stringify(String(seconds))} } }); }
});
client.track('viewed');
await client.flush({ timeoutMs: 100 });
client.track('viewed');
await setImmediate();
await client.close({ timeoutMs: 0 });
console.log(JSON.stringify({ requests, overflowWarnings }));
`;
      const result = await promisify(execFile)(process.execPath, ['-e', source], { timeout: 3000 });
      expect(JSON.parse(result.stdout)).toEqual({ requests: 1, overflowWarnings: 0 });
    },
  );
  it.each(
    ([400, 401, 403, 404, 413, 415] as const).flatMap((status) =>
      sampleCases(7042, 2, arb.int(5, 70), 25).map((timeout) => [status, timeout] as const),
    ),
  )(
    'property: a stalled HTTP %i body cannot cause blind replay or endpoint rotation (%s)',
    async (status, timeout) => {
      const cancel = vi.fn();
      const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
        transport.mock.calls.length === 1
          ? new Response(new ReadableStream({ cancel }), { status })
          : acknowledgement(payload(init)),
      );
      const client = browser({
        transport,
        limits: { requestTimeoutMs: timeout, retryBaseMs: 1, retryMaxMs: 1 },
      });
      const ids = [client.track('model_viewed'), client.track('model_viewed')];
      const pending = client.flush();
      await settle(100);
      const result = await pending;
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls.map((call) => payload(call[1]).events.length)).toEqual(
        status === 413 ? [2, 1, 1] : [2],
      );
      expect(new Set(transport.mock.calls.map(([url]) => url)).size).toBe(1);
      expect(result.acknowledgedIds).toEqual(status === 413 ? ids : []);
      expect(result.droppedCount).toBe(status === 413 ? 0 : 2);
    },
  );

  it.each(
    (['pagehide', 'visibilitychange'] as const).flatMap((event) =>
      sampleCases(7043, 2, arb.int(20, 1600), 10).map((elapsed) => [event, elapsed] as const),
    ),
  )(
    'property: %s cannot bypass a 429 while the ordinary response body is stalled (%s)',
    async (event, elapsed) => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      vi.stubGlobal('document', Object.assign(target, { visibilityState: 'hidden' }));
      const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
        transport.mock.calls.length === 1
          ? new Response(new ReadableStream(), { status: 429, headers: { 'retry-after': '2' } })
          : acknowledgement(payload(init)),
      );
      const client = browser({
        transport,
        limits: { requestTimeoutMs: 50, retryBaseMs: 10, retryMaxMs: 10 },
      });
      const id = client.track('model_viewed');
      const pending = client.flush();
      await settle(elapsed);
      target.dispatchEvent(new Event(event));
      await settle(1990 - elapsed);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(100);
      expect((await pending).acknowledgedIds).toEqual([id]);
    },
  );

  it.each(
    ([1, 2, 3] as const).flatMap((seconds) =>
      sampleCases(7044, 2, arb.int(30, 920), 20).map((elapsed) => [seconds, elapsed] as const),
    ),
  )(
    'property: a keepalive Retry-After of %i seconds delays ordinary retries and later supplements (%s)',
    async (seconds, elapsed) => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
        transport.mock.calls.length === 1
          ? new Response(null, { status: 429, headers: { 'retry-after': String(seconds) } })
          : acknowledgement(payload(init)),
      );
      const client = browser({ transport, limits: { retryBaseMs: 10, retryMaxMs: 10 } });
      const id = client.track('model_viewed');
      target.dispatchEvent(new Event('pagehide'));
      expect(transport.mock.calls[0]?.[1]?.keepalive).toBe(true);
      await settle(elapsed);
      const pending = client.flush();
      target.dispatchEvent(new Event('pagehide'));
      await settle(seconds * 1000 - elapsed - 1);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(10);
      expect((await pending).acknowledgedIds).toEqual([id]);
    },
  );

  it.each(
    (['disable', 'close'] as const).flatMap((action) =>
      sampleCases(7045, 2, arb.int(1, 30000), 60).map((delay) => [action, delay] as const),
    ),
  )(
    'property: %s cancels a pending keepalive and its late quota response cannot delay a fresh capture (%s)',
    async (action, delay) => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      let release!: (response: Response) => void;
      const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
        init?.keepalive
          ? new Promise((resolve) => {
              release = resolve;
            })
          : acknowledgement(payload(init)),
      );
      const client = browser({ transport });
      client.track('model_viewed');
      target.dispatchEvent(new Event('pagehide'));
      const signal = transport.mock.calls[0]?.[1]?.signal;
      if (action === 'disable') {
        client.setEnabled(false);
        client.setEnabled(true);
      } else {
        await client.close({ timeoutMs: 0 });
      }
      release(new Response(null, { status: 429, headers: { 'retry-after': String(delay) } }));
      await settle(1);
      expect(signal?.aborted).toBe(true);
      if (action === 'disable') {
        const next = client.track('model_viewed');
        const pending = client.flush({ timeoutMs: 100 });
        await settle(100);
        expect((await pending).acknowledgedIds).toEqual([next]);
      }
    },
  );

  it('does not bypass instance Retry-After with a new error, flush, or Beacon', async () => {
    const listeners = new Map<string, EventListener>();
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('document', {
      visibilityState: 'hidden',
      addEventListener(name: string, callback: EventListener) {
        listeners.set(name, callback);
      },
      removeEventListener(name: string) {
        listeners.delete(name);
      },
    });
    const beacon = vi.fn(() => true);
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(429, 'quota_exceeded', { retry_after_ms: 2000 }, { 'retry-after': '2' })
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, captureGlobalErrors: true });
    const original = client.track('model_viewed');
    const result = client.flush();
    await settle(28);
    const added = client.captureError(new Error('new error'));
    listeners.get('visibilitychange')?.({} as Event);
    expect(beacon).not.toHaveBeenCalled();
    const additionalFlush = client.flush();
    await settle(100);
    listeners.get('visibilitychange')?.({} as Event);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(beacon).not.toHaveBeenCalled();
    await settle(1873);
    expect((await result).acknowledgedIds).toEqual([added, original]);
    expect((await additionalFlush).acknowledgedIds).toEqual([added, original]);
    expect(transport.mock.calls[1][0]).toBe(transport.mock.calls[0][0]);
  });
  it('does not bypass instance quota backoff when Retry-After is absent', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(429, 'quota_exceeded')
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport });
    const original = client.captureError(new Error('original'));
    const result = client.flush();
    await settle(10);
    const added = client.captureError(new Error('new error'));
    await settle(989);
    expect(transport).toHaveBeenCalledTimes(1);
    await settle(2);
    expect((await result).acknowledgedIds).toEqual([original, added]);
    expect(transport.mock.calls[1][0]).toBe(transport.mock.calls[0][0]);
  });
  it('drops conflicts by validated index then regroups unchanged survivors once', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(409, 'event_conflict', {
            items: [{ index: 0, id: payload(init).events[0].id, reason: 'payload_mismatch' }],
          })
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const conflict = client.track('model_viewed');
    const kept = client.track('model_viewed');
    const result = client.flush();
    await settle(30);
    expect(await result).toEqual({
      acknowledgedIds: [kept],
      pendingIds: [],
      droppedCount: 1,
      timedOut: false,
    });
    expect(payload(transport.mock.calls[1][1]).events.map((event) => event.id)).toEqual([kept]);
    expect(kept).not.toBe(conflict);
  });
  it('does not trust mismatched item IDs to delete unrelated input events', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(422, 'invalid_event', { items: [{ index: 0, id: requestId, reason: 'policy' }] })
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const id = client.track('model_viewed');
    const result = client.flush();
    await settle(30);
    expect(await result).toMatchObject({ acknowledgedIds: [id], droppedCount: 0 });
  });
  it('splits a rejected batch once without recreating event identities', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(413, 'payload_too_large')
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, limits: { retryBaseMs: 10 } });
    const ids = [
      client.track('model_viewed'),
      client.track('model_viewed'),
      client.track('model_viewed'),
      client.track('model_viewed'),
    ];
    const result = client.flush();
    await settle(30);
    expect((await result).acknowledgedIds.sort((a, b) => a.localeCompare(b))).toEqual(
      ids.sort((a, b) => (a ?? '').localeCompare(b ?? '')),
    );
    expect(transport.mock.calls.slice(1).map((call) => payload(call[1]).events.length)).toEqual([
      2, 2,
    ]);
  });
  it('exhausts the HTTP attempt budget and reports unconfirmed drops', async () => {
    const transport = vi.fn<typeof fetch>(async () => {
      throw new Error('offline');
    });
    const client = browser({
      transport,
      limits: { maxAttempts: 3, retryBaseMs: 10, retryMaxMs: 20 },
    });
    client.track('model_viewed');
    const result = client.flush();
    await settle(100);
    expect(await result).toEqual({
      acknowledgedIds: [],
      pendingIds: [],
      droppedCount: 1,
      timedOut: false,
    });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(client.getDiagnostics().dropped.retry_attempts).toBe(1);
  });
  it('terminates retries when the server rejects credentials', async () => {
    const transport = vi.fn<typeof fetch>(async () => failure(401, 'unauthenticated'));
    const client = browser({ transport });
    client.track('model_viewed');
    const result = client.flush();
    await settle();
    expect((await result).droppedCount).toBe(1);
    expect(client.track('model_viewed')).toBeNull();
    await settle(60000);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('cancels unresolved requests at close deadline, clears timers, and rejects future capture', async () => {
    let signal: AbortSignal | undefined;
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      signal = init?.signal as AbortSignal;
      return await new Promise(() => undefined);
    });
    const client = browser({ transport });
    const id = client.track('model_viewed');
    const closing = client.close({ timeoutMs: 20 });
    await settle();
    expect(client.captureError(new Error())).toBeNull();
    await settle(20);
    expect(await closing).toMatchObject({ pendingIds: [id], droppedCount: 2, timedOut: true });
    expect(signal?.aborted).toBe(true);
    expect(client.getDiagnostics()).toMatchObject({
      queuedEvents: 0,
      queuedBytes: 0,
      state: 'closed',
    });
    await settle(100000);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(client.track('model_viewed')).toBeNull();
  });
});

describe('additional delivery boundaries', () => {
  it.each(sampleCases(7096, 6, arb.int(1, 19), 5))(
    'flushes full batches immediately while deferring partial batches to the configured interval (%i)',
    async (partial) => {
      const transport = accept();
      const client = browser({ transport });
      for (let index = 0; index < 20 + partial; index += 1) client.track('model_viewed');
      await settle(999);
      expect(transport.mock.calls.map((call) => payload(call[1]).events.length)).toEqual([20]);
      await settle(1);
      expect(transport.mock.calls.map((call) => payload(call[1]).events.length)).toEqual([
        20,
        partial,
      ]);
    },
  );
  it('caps final JSON batch bytes even when all individual events are legal', async () => {
    const transport = accept();
    const client = browser({ transport, limits: { batchBytes: 900 } });
    const ids = [
      client.track('model_viewed', { model_id: 'a'.repeat(256) }),
      client.track('model_viewed', { model_id: 'b'.repeat(256) }),
    ];
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual(ids);
    expect(transport).toHaveBeenCalledTimes(2);
    for (const call of transport.mock.calls)
      expect(new TextEncoder().encode(wireBody(call[1])).byteLength).toBeLessThanOrEqual(900);
  });
  it('bounds a hung response body by the request deadline then retries with original IDs', async () => {
    const cancel = vi.fn();
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? new Response(new ReadableStream({ start() {}, cancel }))
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, limits: { requestTimeoutMs: 10, retryBaseMs: 1 } });
    const id = client.track('model_viewed');
    const result = client.flush();
    await settle(30);
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it('drops malformed requests and expired IDs without retrying or recreating them', async () => {
    const transport = vi.fn<typeof fetch>(async () => failure(400, 'invalid_request'));
    const client = browser({ transport });
    client.track('model_viewed');
    const result = client.flush();
    await settle();
    expect((await result).droppedCount).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
    const expiredTransport = vi.fn<typeof fetch>(async () => failure(410, 'event_expired'));
    const expired = browser({ transport: expiredTransport });
    expired.track('model_viewed');
    const expiredResult = expired.flush();
    await settle();
    expect((await expiredResult).droppedCount).toBe(1);
    expect(expired.getDiagnostics().dropped.event_expired).toBe(1);
  });
  it('stops quota retry rather than violating the total retry budget', async () => {
    const transport = vi.fn<typeof fetch>(async () =>
      failure(429, 'quota_exceeded', { retry_after_ms: 61000 }),
    );
    const client = browser({ transport });
    client.track('model_viewed');
    const result = client.flush();
    await settle();
    expect((await result).droppedCount).toBe(1);
    expect(client.getDiagnostics().dropped.retry_budget).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('treats Beacon acceptance as unconfirmed and closes with an explicit unconfirmed drop', async () => {
    const listeners = new Map<string, EventListener>();
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('document', {
      visibilityState: 'hidden',
      addEventListener(name: string, callback: EventListener) {
        listeners.set(name, callback);
      },
      removeEventListener(name: string) {
        listeners.delete(name);
      },
    });
    const transport = accept();
    const client = browser({ captureGlobalErrors: true, transport });
    const id = client.track('model_viewed');
    listeners.get('visibilitychange')?.({} as Event);
    expect(transport).toHaveBeenCalledTimes(1);
    const keepaliveInit = transport.mock.calls[0]![1]!;
    expect(keepaliveInit.keepalive).toBe(true);
    expect(keepaliveInit.credentials).toBe('omit');
    expect(payload(keepaliveInit).events[0].id).toBe(id);
    const result = await client.close({ timeoutMs: 0 });
    expect(result.acknowledgedIds).toEqual([]);
    expect(result.pendingIds).toEqual([id]);
    expect(result.droppedCount).toBe(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });
});

describe('durable browser delivery', () => {
  function network() {
    const values = new Map<string, string>();
    const target = Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    const connection = { onLine: false };
    vi.stubGlobal('window', target);
    vi.stubGlobal('navigator', connection);
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      if (!connection.onLine) throw new Error('offline');
      return acknowledgement(payload(init));
    });
    const create = (maxAttempts = 2) =>
      browser({
        transport,
        persistence: 'localStorage',
        offlineQueue: true,
        limits: { flushIntervalMs: 20, maxAttempts, retryBaseMs: 10 },
      });
    return { target, connection, transport, create };
  }

  it.each(['online', 'reload', 'disabled'])(
    'property: offline attempts cannot erase a queued batch before %s',
    async (mode) => {
      const { target, connection, transport, create } = network();
      const client = create();
      client.identify('original');
      const ids = samples(7192, 7, arb.int(1, 99)).map((amount) =>
        client.track('model_viewed', { amount }),
      );
      client.identify('other');
      target.dispatchEvent(new Event('pagehide'));
      await settle(61000);
      if (mode === 'disabled') client.setEnabled(false);
      if (mode !== 'online') await client.close({ timeoutMs: 0 });
      const active = mode === 'online' ? client : create();
      expect(transport).not.toHaveBeenCalled();
      connection.onLine = true;
      target.dispatchEvent(new Event('online'));
      target.dispatchEvent(new Event('online'));
      await settle(100);
      const sent = transport.mock.calls.flatMap((call) => payload(call[1]).events);
      expect(sent.map((event) => event.id)).toEqual(mode === 'disabled' ? [] : ids);
      for (const item of sent) expect(item.context?.user_id).toBe('original');
      expect(active.getDiagnostics().queuedEvents).toBe(0);
      expect(create().getDiagnostics().queuedEvents).toBe(0);
    },
  );

  it.each([1, 2, 5])(
    'property: repeatedly reopening an unconfirmed batch cannot grant more than %i attempts',
    async (attempts) => {
      const { create, connection, transport } = network();
      connection.onLine = true;
      transport.mockImplementation(() => new Promise(() => {}));
      const first = create(attempts);
      const id = first.track('model_viewed');
      for (let i = 0; i < attempts + 2; i++) {
        const result = (i === 0 ? first : create(attempts)).close({ timeoutMs: 5 });
        await settle(5);
        expect((await result).acknowledgedIds).toEqual([]);
      }
      expect(transport.mock.calls.map((call) => payload(call[1]).events[0].id)).toEqual(
        Array.from({ length: attempts }, () => id),
      );
      expect(create(attempts).getDiagnostics().queuedEvents).toBe(0);
    },
  );

  it.each(
    [59999, 60000, 60001].flatMap((elapsed) =>
      [-3600000, 0, 3600000].map((jump) => ({ elapsed, jump })),
    ),
  )(
    'property: a restored attempt observes its original retry window at $elapsed ms after clock adjustment of $jump ms',
    async ({ elapsed, jump }) => {
      const { create, connection, transport } = network();
      connection.onLine = true;
      transport.mockImplementationOnce(() => new Promise(() => {}));
      const first = create();
      const id = first.track('model_viewed');
      const close = first.close({ timeoutMs: 1 });
      await settle(elapsed);
      await close;
      vi.setSystemTime(Date.now() + jump);
      const result = create().flush();
      await settle(5);
      expect((await result).acknowledgedIds).toEqual(elapsed < 60000 ? [id] : []);
      expect(transport).toHaveBeenCalledTimes(elapsed < 60000 ? 2 : 1);
    },
  );

  it.each([0, 1])(
    'property: a stale peer closing after %i ms cannot undo another tab’s durable retry deadline',
    async (timeoutMs) => {
      const { create, connection, transport, target } = network();
      connection.onLine = true;
      transport.mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'retry-after': '10' } }),
      );
      const first = create(5);
      const id = first.track('model_viewed');
      const stale = create(5);
      const close = first.close({ timeoutMs: 25 });
      await settle(25);
      await close;
      const discard = stale.close({ timeoutMs });
      await settle(1);
      await discard;
      const active = create(5);
      target.dispatchEvent(new Event('pagehide'));
      await settle(9973);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(5);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(payload(transport.mock.calls[1]![1]).events[0].id).toBe(id);
      expect(active.getDiagnostics().queuedEvents).toBe(0);
    },
  );

  it.each(['regular', 'pagehide'])(
    'property: restoring after %s does not forget Retry-After or reset the same event',
    async (mode) => {
      const { create, connection, transport, target } = network();
      connection.onLine = true;
      transport.mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'retry-after': '10' } }),
      );
      const first = create(5);
      const id = first.track('model_viewed');
      if (mode === 'pagehide') target.dispatchEvent(new Event('pagehide'));
      let closing = first.close({ timeoutMs: 25 });
      for (let i = 0; i < 6; i++) {
        if (i) closing = create(5).close({ timeoutMs: 25 });
        await settle(25);
        expect((await closing).acknowledgedIds).toEqual([]);
      }
      const restored = create(5);
      await settle(9849);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(2);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(payload(transport.mock.calls[1]![1]).events[0].id).toBe(id);
      expect(restored.getDiagnostics().queuedEvents).toBe(0);
    },
  );

  it.each([1, 8, 32])(
    'property: an unknown in-flight outcome after %i ms can be retried only with its original ID and payload',
    async (timeoutMs) => {
      const { create, connection, transport } = network();
      connection.onLine = true;
      transport.mockImplementationOnce(() => new Promise(() => {}));
      const client = create();
      client.identify('original');
      const id = client.track('model_viewed');
      const result = client.close({ timeoutMs });
      await settle(timeoutMs);
      expect(await result).toMatchObject({
        pendingIds: [id],
        acknowledgedIds: [],
        droppedCount: 0,
        timedOut: true,
      });
      const next = create();
      next.identify('other');
      const pending = next.flush();
      await settle();
      expect((await pending).acknowledgedIds).toEqual([id]);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(payload(transport.mock.calls[1]![1])).toEqual(payload(transport.mock.calls[0]![1]));
      expect(create().getDiagnostics().queuedEvents).toBe(0);
    },
  );

  it.each(sampleCases(8831, 3, arb.int(1, 15), 0, 20))(
    'property: close timeout keeps %i unconfirmed offline events recoverable without acknowledging them',
    async (count) => {
      const { create, connection } = network();
      const client = create();
      const ids = Array.from({ length: count }, () => client.track('model_viewed'));
      const result = await client.close({ timeoutMs: 0 });
      expect(result.acknowledgedIds).toEqual([]);
      expect(result.pendingIds).toEqual(ids);
      expect(result.droppedCount).toBe(0);
      connection.onLine = true;
      const pending = create().flush();
      await settle(10);
      expect((await pending).acknowledgedIds).toEqual(ids);
      expect(create().getDiagnostics().queuedEvents).toBe(0);
    },
  );
});

describe('framework and browser lifecycle', () => {
  it.each(['pagehide', 'visibilitychange'])(
    'regression: disabling global errors must preserve %s Beacon delivery for manual events',
    async (eventName) => {
      const target = new EventTarget();
      const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
      vi.stubGlobal('window', target);
      vi.stubGlobal('document', document);
      const transport = accept();
      const client = browser({ captureGlobalErrors: false, transport });
      const id = client.track('model_viewed');
      target.dispatchEvent(Object.assign(new Event('error'), { error: new Error('private') }));
      target.dispatchEvent(
        Object.assign(new Event('unhandledrejection'), { reason: new Error('private') }),
      );
      (eventName === 'pagehide' ? target : document).dispatchEvent(new Event(eventName));
      expect(transport).toHaveBeenCalledTimes(1);
      const keepaliveInit = transport.mock.calls[0]![1]!;
      expect(keepaliveInit.keepalive).toBe(true);
      expect(keepaliveInit.credentials).toBe('omit');
      expect(payload(keepaliveInit).events.map((event) => event.id)).toEqual([id]);
      expect(client.getDiagnostics().queuedEvents).toBe(1);
      await client.close({ timeoutMs: 0 });
      target.dispatchEvent(new Event('pagehide'));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(transport).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it('regression: the latest manual-only instance must receive Beacon without disabling an earlier automatic error subscriber', async () => {
    const target = new EventTarget();
    vi.stubGlobal('window', target);
    const firstTransport = accept();
    const secondTransport = accept();
    const first = browser({ captureGlobalErrors: true, transport: firstTransport });
    const second = browser({ captureGlobalErrors: false, transport: secondTransport });
    const secondId = second.track('model_viewed');
    target.dispatchEvent(Object.assign(new Event('error'), { error: new Error('private') }));
    await settle(1);
    expect(payload(firstTransport.mock.calls[0][1]).events[0].error?.mechanism).toBe(
      'window_error',
    );
    expect(secondTransport).not.toHaveBeenCalled();
    target.dispatchEvent(new Event('pagehide'));
    expect(secondTransport).toHaveBeenCalledTimes(1);
    expect(secondTransport.mock.calls[0]![1]!.keepalive).toBe(true);
    expect(secondTransport.mock.calls[0]![1]!.credentials).toBe('omit');
    expect(payload(secondTransport.mock.calls[0]![1]).events.map((event) => event.id)).toEqual([
      secondId,
    ]);
    await second.close({ timeoutMs: 0 });
    const firstId = first.track('model_viewed');
    target.dispatchEvent(new Event('pagehide'));
    expect(firstTransport).toHaveBeenCalledTimes(2);
    expect(firstTransport.mock.calls[1]![1]!.keepalive).toBe(true);
    expect(firstTransport.mock.calls[1]![1]!.credentials).toBe('omit');
    expect(payload(firstTransport.mock.calls[1]![1]).events.map((event) => event.id)).toEqual([
      firstId,
    ]);
    await first.close({ timeoutMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('installs one global listener set across instances and restores the previous scope subscriber on close', async () => {
    const listeners = new Map<string, EventListener>();
    const add = vi.fn((name: string, handler: EventListener) => listeners.set(name, handler));
    const remove = vi.fn((name: string) => listeners.delete(name));
    vi.stubGlobal('window', { addEventListener: add, removeEventListener: remove });
    const firstTransport = accept();
    const secondTransport = accept();
    const first = browser({ captureGlobalErrors: true, transport: firstTransport });
    const second = browser({ captureGlobalErrors: true, transport: secondTransport });
    expect(add).toHaveBeenCalledTimes(3);
    listeners.get('error')?.({ error: new Error('observed') } as unknown as Event);
    await settle();
    expect(firstTransport).not.toHaveBeenCalled();
    expect(secondTransport).toHaveBeenCalledTimes(1);
    await second.close();
    listeners.get('unhandledrejection')?.({ reason: new Error('rejection') } as unknown as Event);
    await settle();
    expect(payload(firstTransport.mock.calls[0][1]).events[0].error).toMatchObject({
      mechanism: 'unhandled_rejection',
      handled: false,
    });
    await first.close();
    expect(remove).toHaveBeenCalledTimes(3);
  });
  it('keeps one global listener set after hot module replacement and captures with the replacement instance', async () => {
    const listeners = new Map<string, EventListener>();
    const add = vi.fn((name: string, handler: EventListener) => listeners.set(name, handler));
    const remove = vi.fn((name: string) => listeners.delete(name));
    vi.stubGlobal('window', { addEventListener: add, removeEventListener: remove });
    const first = browser({ captureGlobalErrors: true, transport: accept() });
    vi.resetModules();
    const replacementModule = await import('../browser.js');
    const transport = accept();
    const replacement = replacementModule.createBrowserClient(
      options({ captureGlobalErrors: true, transport }),
    );
    clients.push(replacement);
    listeners.get('error')?.({ error: new Error('replacement') } as unknown as Event);
    await settle();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(3);
    await replacement.close();
    await first.close();
    expect(remove).toHaveBeenCalledTimes(3);
  });
  it('initializes Next client synchronously and marks handled results while excluding expected control flow', async () => {
    const transport = accept();
    const client = initializeNextClient(options({ transport }));
    clients.push(client);
    expect(
      captureHandledResult(client, Object.assign(new Error(), { name: 'AbortError' })),
    ).toBeNull();
    expect(
      captureHandledResult(client, { digest: 'NEXT_REDIRECT;replace;/login;307;' }),
    ).toBeNull();
    expect(captureHandledResult(client, { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })).toBeNull();
    const id = captureClientHandledResult(client, new Error('business-failure'), {
      operation: 'generate',
    });
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([id]);
    expect(payload(transport.mock.calls[0][1]).events[0].error).toMatchObject({
      mechanism: 'handled_result',
      handled: true,
    });
  });
  it('captures Next request errors using route templates and bounds request-hook waiting', async () => {
    const transport = accept();
    const { projectKey: _key, captureGlobalErrors: _capture, ...base } = options();
    const client = createServerClient({ ...base, writeToken: 'private-token', transport });
    clients.push(client);
    const hook = createOnRequestError(client, { timeoutMs: 20 });
    const result = hook(
      new Error('private-next-hook-message'),
      {
        path: '/users/private-next-hook-user?token=private-next-hook-query',
        method: 'GET',
        headers: { authorization: 'private-next-hook-authorization' },
      },
      {
        routerKind: 'App Router',
        routePath: '/users/[id]',
        routeType: 'render',
        revalidateReason: undefined,
      },
    );
    await settle();
    await result;
    const event = payload(transport.mock.calls[0][1]).events[0];
    expect(event.context).toEqual({ route: '/users/[id]' });
    expect(event.error?.mechanism).toBe('next_request');
    for (const sensitive of [
      'private-next-hook-message',
      'private-next-hook-user',
      'private-next-hook-query',
      'private-next-hook-authorization',
    ])
      expect(wireBody(transport.mock.calls[0][1])).not.toContain(sensitive);
  });
});

describe('sdk production regressions', () => {
  it.each(sampleCases(915, 9, arb.int(3, 20), 3, 4, 8, 16))(
    'property: steady events fill batches of %i immediately and coalesce the remainder by its oldest deadline',
    async (batchSize) => {
      const transport = accept();
      const client = browser({
        transport,
        limits: { batchSize, flushIntervalMs: 1000 },
      });
      const ids: (string | null)[] = [];
      for (let i = 0; i < batchSize; i += 1) {
        ids.push(client.track('model_viewed', { model_id: `m${i}` }));
        await settle(10);
      }
      await settle(10);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(payload(transport.mock.calls[0][1]).events.map((event) => event.id)).toEqual(ids);

      client.track('model_viewed', { model_id: 's1' });
      await settle(200);
      client.track('model_viewed', { model_id: 's2' });
      await settle(790);
      expect(transport).toHaveBeenCalledTimes(1);
      await settle(20);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(payload(transport.mock.calls[1][1]).events).toHaveLength(2);
    },
  );

  it.each(sampleCases(7097, 3, arb.int(2, 15), 1))(
    'regression: cross-origin pagehide uses keepalive fetch with credentials omit and supplements in-flight requests (%i)',
    async (total) => {
      const target = new EventTarget();
      vi.stubGlobal('window', target);
      vi.stubGlobal('location', { origin: 'https://app.example' });
      const beacon = vi.fn(() => true);
      vi.stubGlobal('navigator', { sendBeacon: beacon });
      let resolveInFlight!: (response: Response) => void;
      const transport = vi.fn<typeof fetch>((_url, init) => {
        if (init?.keepalive) return Promise.resolve(new Response(null, { status: 200 }));
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      });
      const client = browser({
        endpoints: ['https://collector.example/v1/ingest/browser'],
        captureGlobalErrors: false,
        transport,
      });
      const ids = Array.from({ length: total }, () =>
        client.captureError(new Error('unload_error')),
      );
      await settle(1);
      expect(transport).toHaveBeenCalledTimes(1);
      target.dispatchEvent(new Event('pagehide'));
      expect(beacon).not.toHaveBeenCalled();
      expect(transport).toHaveBeenCalledTimes(2);
      const keepaliveCall = transport.mock.calls[1]![1]!;
      expect(keepaliveCall.keepalive).toBe(true);
      expect(keepaliveCall.credentials).toBe('omit');
      expect(payload(keepaliveCall).events.map((event) => event.id)).toEqual(ids);
      resolveInFlight(new Response('bad', { status: 503 }));
      await client.close({ timeoutMs: 0 });
    },
  );

  it.each(sampleCases(7098, 3, arb.int(3, 10), 2))(
    'regression: non-collector proxy 401/413/404 responses latch auth, split batch, or drop without blind retries (%i)',
    async (count) => {
      const authTransport = vi.fn<typeof fetch>(
        async () => new Response('<html>401 Unauthorized</html>', { status: 401 }),
      );
      const { projectKey: _k, captureGlobalErrors: _c, ...base } = options();
      const authClient = createServerClient({
        ...base,
        writeToken: 'token-1234',
        transport: authTransport,
        limits: { retryBaseMs: 1, maxAttempts: 5 },
      });
      clients.push(authClient);
      authClient.captureError(new Error('auth'));
      await settle(50);
      expect(authTransport).toHaveBeenCalledTimes(1);
      expect(authClient.getDiagnostics().dropped.authorization).toBe(1);
      expect(authClient.captureError(new Error('after'))).toBeNull();

      for (const threshold of new Set([1, Math.ceil(count / 2)])) {
        const splitTransport = vi.fn<typeof fetch>(async (_url, init) => {
          const body = payload(init);
          if (body.events.length > threshold)
            return new Response('<html>413 Request Entity Too Large</html>', { status: 413 });
          return accept()(_url, init);
        });
        const splitClient = createServerClient({
          ...base,
          writeToken: 'token-1234',
          transport: splitTransport,
          limits: { retryBaseMs: 1, batchSize: Math.max(count, 4) },
        });
        clients.push(splitClient);
        for (let i = 0; i < count; i++)
          splitClient.track('model_viewed', { model_id: String.fromCharCode(97 + i) });
        const flushed = splitClient.flush({ timeoutMs: 500 });
        await settle(100);
        const result = await flushed;
        const delivered = threshold === 1 && count > 2 ? Number(count === 3) : count;
        expect(result.acknowledgedIds).toHaveLength(delivered);
        expect(result.droppedCount).toBe(count - delivered);
        expect(splitTransport).toHaveBeenCalledTimes(3);
      }

      const notFoundTransport = vi.fn<typeof fetch>(
        async () => new Response('<html>404 Not Found</html>', { status: 404 }),
      );
      const notFoundClient = createServerClient({
        ...base,
        writeToken: 'token-1234',
        transport: notFoundTransport,
        limits: { retryBaseMs: 1, maxAttempts: 5 },
      });
      clients.push(notFoundClient);
      notFoundClient.captureError(new Error('nf'));
      await settle(50);
      expect(notFoundTransport).toHaveBeenCalledTimes(1);
    },
  );

  it('regression: server writeToken rejects whitespace and control characters', () => {
    const { projectKey: _k, captureGlobalErrors: _c, ...base } = options();
    for (const badToken of [
      'tok en',
      'tok\x00en',
      'tok\ten',
      'tok\x7fen',
      ...samples(
        916,
        30,
        (rng) => arb.hex(9)(rng) + String.fromCharCode(rng.int(0, 32)) + arb.hex(12)(rng),
      ),
    ]) {
      expect(() =>
        createServerClient({ ...base, writeToken: badToken, transport: accept() }),
      ).toThrow();
    }
  });

  it('compresses large ingest batches with gzip by default and honors compression: none and missing CompressionStream', async () => {
    const gzipTransport = accept();
    const client = browser({ transport: gzipTransport });
    for (let i = 0; i < 6; i += 1) {
      client.track('model_viewed', { model_id: `model-${i}-${'a'.repeat(16)}` });
    }
    const flushed = client.flush();
    await settle();
    expect((await flushed).acknowledgedIds).toHaveLength(6);
    const gzipInit = gzipTransport.mock.calls[0]?.[1];
    expect(new Headers(gzipInit?.headers).get('content-encoding')).toBe('gzip');
    expect(gzipInit?.body).toBeInstanceOf(Uint8Array);
    const decoded = wireBody(gzipInit);
    expect((gzipInit!.body as Uint8Array).byteLength).toBeLessThan(Buffer.byteLength(decoded));
    expect(JSON.parse(decoded).events).toHaveLength(6);

    const plainTransport = accept();
    const plainClient = browser({ transport: plainTransport, compression: 'none' });
    for (let i = 0; i < 6; i += 1) {
      plainClient.track('model_viewed', { model_id: `plain-${i}-${'b'.repeat(16)}` });
    }
    const plainFlushed = plainClient.flush();
    await settle();
    expect((await plainFlushed).acknowledgedIds).toHaveLength(6);
    const plainInit = plainTransport.mock.calls[0]?.[1];
    expect(new Headers(plainInit?.headers).get('content-encoding')).toBeNull();
    expect(typeof plainInit?.body).toBe('string');

    vi.stubGlobal('CompressionStream', undefined);
    try {
      const fallbackTransport = accept();
      const fallbackClient = browser({ transport: fallbackTransport });
      for (let i = 0; i < 6; i += 1) {
        fallbackClient.track('model_viewed', { model_id: `fb-${i}-${'c'.repeat(16)}` });
      }
      const fbFlushed = fallbackClient.flush();
      await settle();
      expect((await fbFlushed).acknowledgedIds).toHaveLength(6);
      const fbInit = fallbackTransport.mock.calls[0]?.[1];
      expect(new Headers(fbInit?.headers).get('content-encoding')).toBeNull();
      expect(typeof fbInit?.body).toBe('string');
    } finally {
      vi.unstubAllGlobals();
    }

    expect(() =>
      browser({ transport: accept(), compression: 'br' as unknown as 'gzip' }),
    ).toThrow();
  });
});
describe('structured logs', () => {
  it('rejects invalid level, rate and log declarations at setup', () => {
    expect(() => browser({ logLevel: 'info' as 'INFO' })).toThrow();
    expect(() => browser({ logSampleRate: Number.NaN })).toThrow();
    expect(() => browser({ logSampleRate: -0.1 })).toThrow();
    expect(() => browser({ logSampleRate: 1.1 })).toThrow();
    expect(() => browser({ logs: { 'Invalid name': {} } })).toThrow();
    expect(() => browser({ logs: { retry: { n: { type: 'string', maxBytes: 257 } } } })).toThrow();
  });

  it('enforces independent strict log names, property rules and default INFO threshold', async () => {
    const transport = accept();
    const client = browser({
      transport,
      logs: { 'upstream.retry': { attempt: { type: 'number', required: true, minimum: 1 } } },
    });
    expect(client.trace('upstream.retry', { attempt: 1 })).toBeNull();
    expect(client.debug('upstream.retry', { attempt: 1 })).toBeNull();
    expect(client.info('model_viewed')).toBeNull();
    expect(client.track('upstream.retry', { attempt: 1 })).toBeNull();
    expect(client.info('upstream.retry')).toBeNull();
    expect(client.warn('upstream.retry', { attempt: 0 })).toBeNull();
    expect(client.error('upstream.retry', { attempt: 1, extra: true })).toBeNull();
    const ids = [
      client.info('upstream.retry', { attempt: 1 }),
      client.warn('upstream.retry', { attempt: 2 }),
      client.error('upstream.retry', { attempt: 3 }),
      client.fatal('upstream.retry', { attempt: 4 }),
    ];
    const result = client.close();
    await settle();
    expect((await result).acknowledgedIds).toEqual(ids);
    expect(transport).toHaveBeenCalledTimes(1);
    const sent = payload(transport.mock.calls[0][1]).events;
    expect(sent.map((event) => event.level)).toEqual(['INFO', 'WARN', 'ERROR', 'FATAL']);
    expect(sent.every((event) => event.kind === 'log' && !event.error)).toBe(true);
    expect(client.info('upstream.retry', { attempt: 1 })).toBeNull();
  });

  it('samples logs independently and applies the filter to the immutable log snapshot', async () => {
    const transport = accept();
    const off = browser({ transport, mode: 'standard', logSampleRate: 0 });
    expect(off.fatal('failed')).toBeNull();
    const eventId = off.track('done');
    const pending = off.flush();
    await settle();
    expect((await pending).acknowledgedIds).toEqual([eventId]);

    vi.spyOn(Math, 'random').mockReturnValue(0.2);
    const client = browser({
      transport,
      mode: 'standard',
      logLevel: 'TRACE',
      sampleRate: { event: 0, error: 0 },
      logSampleRate: 0.5,
      eventFilter(event) {
        return Object.isFrozen(event) && event.level !== 'DEBUG';
      },
    });
    const id = client.trace('request.start');
    expect(client.debug('request.details')).toBeNull();
    const flushed = client.flush();
    await settle();
    expect((await flushed).acknowledgedIds).toEqual([id]);
    expect(payload(transport.mock.calls[1][1]).events).toMatchObject([
      { id, level: 'TRACE', kind: 'log', sample_rate: 0.5 },
    ]);
    expect(client.getDiagnostics().dropped.filtered).toBe(1);
  });

  it('does not count a partial log batch towards the ordinary event threshold', async () => {
    const transport = accept();
    const client = browser({ transport, mode: 'standard', limits: { batchSize: 2 } });
    const first = client.info('call.start');
    const event = client.track('completed');
    await settle(100);
    expect(transport).not.toHaveBeenCalled();
    const second = client.warn('call.retry');
    await settle();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(payload(transport.mock.calls[0][1]).events.map((e) => e.id)).toEqual([first, second]);
    await settle(899);
    expect(payload(transport.mock.calls[1][1]).events.map((e) => e.id)).toEqual([event]);
  });

  it('sheds queued logs before events and never charges logs to the exception reserve', async () => {
    const transport = accept();
    const client = browser({
      transport,
      mode: 'standard',
      limits: { queueCapacity: 4, errorReserve: 1 },
    });
    const event = client.track('paid');
    client.info('upstream.start');
    client.warn('upstream.retry');
    expect(client.fatal('upstream.failed')).toBeNull();
    const next = client.track('settled');
    const a = client.captureError(new Error('failure'));
    const b = client.captureError(new Error('second'));
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([a, b, event, next]);
    expect(client.getDiagnostics().dropped).toEqual({ error_reserve: 1, evicted_log: 2 });
  });

  it('keeps the queued log when evicting it would still leave too little space for a new event', async () => {
    const transport = accept();
    const client = browser({ transport, mode: 'standard', limits: { queueBytes: 600 } });
    const event = client.track('paid');
    const log = client.info('attempt');
    expect(event).toBeTruthy();
    expect(log).toBeTruthy();
    expect(client.track('large', { first: 'a'.repeat(140), second: 'b'.repeat(140) })).toBeNull();
    const result = client.flush();
    await settle();
    expect((await result).acknowledgedIds).toEqual([event, log]);
    expect(client.getDiagnostics().dropped).toEqual({ queue_capacity: 1 });
  });

  it('stops both log and event submissions after a 401 on their shared credential', async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    const client = browser({ transport, mode: 'standard' });
    client.info('attempt');
    client.track('started');
    const pending = client.flush();
    await settle();
    expect(await pending).toMatchObject({ droppedCount: 2, pendingIds: [], acknowledgedIds: [] });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(client.info('retry')).toBeNull();
    expect(client.captureError(new Error('expired'))).toBeNull();
  });

  it.each(['event', 'log'])(
    'isolates a 403 for %s writes from the other signal',
    async (forbidden) => {
      const transport = vi.fn<typeof fetch>(async (_url, init) => {
        const body = payload(init);
        if (body.events.some((e) => e.kind === forbidden)) return failure(403, 'forbidden');
        return acknowledgement(body);
      });
      const client = browser({ transport, mode: 'standard' });
      const log = client.info('upstream.start');
      const event = client.track('paid');
      const flushed = client.flush();
      await settle();
      expect((await flushed).acknowledgedIds).toEqual([forbidden === 'event' ? log : event]);
      expect(client.info('upstream.end') === null).toBe(forbidden === 'log');
      expect(client.track('paid') === null).toBe(forbidden === 'event');
    },
  );

  it('keeps log retries on the original snapshot and applies 429 cooldown to pending events', async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init): Promise<Response> =>
      transport.mock.calls.length === 1
        ? failure(429, 'quota_exceeded', {}, { 'retry-after': '2' })
        : acknowledgement(payload(init)),
    );
    const client = browser({ transport, mode: 'standard', limits: { batchSize: 1 } });
    const id = client.info('first');
    await settle();
    const event = client.track('next');
    const pending = client.flush();
    await settle(1998);
    expect(transport).toHaveBeenCalledTimes(1);
    await settle(10);
    expect(new Set((await pending).acknowledgedIds)).toEqual(new Set([event, id]));
    const logs = transport.mock.calls
      .map((call) => payload(call[1]).events)
      .filter((events) => events[0]?.kind === 'log');
    expect(logs).toHaveLength(2);
    expect(logs[1]).toEqual(logs[0]);
  });
});
