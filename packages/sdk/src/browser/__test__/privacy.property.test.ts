import { afterEach, expect, it, vi } from 'vitest';
import { arb, samples } from '../../../../../tests/support/property.js';
import { decodeWireBody } from '../../../../../tests/support/wire.js';
import { createBrowserTelemetry, type BrowserClient, type CaptureEvent } from '../../browser.js';

const clients: BrowserClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.setEnabled(false);
    await client.close();
  }
  vi.unstubAllGlobals();
});

function browser() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  };
  const win = Object.assign(new EventTarget(), {
    localStorage,
    location: new URL('https://app.example/home'),
    innerWidth: 1200,
    innerHeight: 700,
    history: { pushState() {}, replaceState() {} },
  });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('navigator', { userAgent: 'Linux Chrome/140.0.0.1', language: 'en-US' });
  const sent: CaptureEvent[] = [];
  function create(browserDetails?: () => boolean, autoPageView = false) {
    const client = createBrowserTelemetry({
      dsn: 'https://pub_browser@collector.example/test/web',
      autoPageView,
      autoJourney: false,
      browserDetails,
      limits: { retryBaseMs: 1, retryMaxMs: 1, flushIntervalMs: 60000 },
      transport: async (_url, init) => {
        sent.push(...JSON.parse(decodeWireBody(init)).events);
        return new Response(null, { status: 400 });
      },
    });
    clients.push(client);
    return client;
  }
  return { create, sent, win, snapshot: () => [...store.values()].join(' ') };
}

const details = {
  viewport: '1234x678',
  browserInfo: {
    user_agent: 'Browser/13.1',
    browser_fingerprint: 'a'.repeat(64),
    screen: '1920x1080',
    device_memory_gb: 8,
  },
};

it.each([
  undefined,
  () => false,
  () => {
    throw Error('unavailable');
  },
])(
  'property: without detail permission automatic views and explicit contexts omit viewport and fingerprint (%#)',
  async (choice) => {
    const { create, sent } = browser();
    const client = create(choice, true);
    for (const name of ['page_view', 'page_viewed', 'checkout']) client.track(name, {}, details);
    await client.flush();
    expect(sent.map((e) => e.name)).toEqual([
      'page_viewed',
      'page_view',
      'page_viewed',
      'checkout',
    ]);
    for (const item of sent) {
      expect(item.context).toMatchObject({ device_id: client.getIdentity().deviceId });
      for (const key of ['viewport', ...Object.keys(details.browserInfo)])
        expect(item.context).not.toHaveProperty(key);
    }
  },
);

it.each(['flush', 'pagehide', 'restored'])(
  'property: revoking details after queueing keeps the initial view and identity without details on %s',
  async (mode) => {
    const { create, sent, win, snapshot } = browser();
    let permitted = true;
    const client = create(() => permitted);
    const ids = samples(5192, 5, arb.int(1, 900)).map((i) =>
      client.track('page_viewed', { i }, { ...details, deviceType: 'desktop' }),
    );
    expect(snapshot()).toContain('Browser/13.1');
    permitted = false;
    if (mode === 'pagehide') win.dispatchEvent(new Event('pagehide'));
    else await (mode === 'restored' ? create() : client).flush();
    expect(sent.map((e) => e.id)).toEqual(ids);
    for (const event of sent) {
      expect(event.context).toMatchObject({
        device_id: client.getIdentity().deviceId,
        device_type: 'desktop',
      });
      for (const key of ['viewport', ...Object.keys(details.browserInfo)])
        expect(event.context).not.toHaveProperty(key);
    }
    expect(snapshot()).not.toContain('Browser/13.1');
  },
);

it.each(['owner', 'restored', 'peer'])(
  'property: consent withdrawal cannot create two payloads for one attempted id or block unrelated events (%s)',
  async (mode) => {
    const { create, sent, win } = browser();
    let allowed = true;
    const client = create(() => allowed);
    const id = client.track('page_viewed', {}, details);
    const sender = mode === 'peer' ? create(() => allowed) : client;
    win.dispatchEvent(new Event('pagehide'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id,
      context: { user_agent: 'Browser/13.1', viewport: '1234x678' },
    });
    allowed = false;
    const next = mode === 'restored' ? create() : client;
    const click = next.track('checkout');
    await next.flush();
    await sender.flush();
    expect(sent.map((e) => e.id)).toEqual([id, click]);
  },
);

it.each([false, true])(
  'property: withdrawal during compression prevents stale serialized details even with concurrent pagehide (%s)',
  async (pagehide) => {
    const { create, sent, win } = browser();
    let allowed = true;
    const client = create(() => allowed);
    vi.stubGlobal(
      'CompressionStream',
      class {
        readable = new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
        writable = new WritableStream({
          write() {
            allowed = false;
            if (pagehide) win.dispatchEvent(new Event('pagehide'));
          },
        });
      },
    );
    const id = client.track('page_viewed', { title: 'x'.repeat(230) }, details);
    await client.flush();
    expect(sent.length).toBeGreaterThan(0);
    for (const item of sent) {
      expect(item.id).toBe(id);
      expect(item.context).not.toHaveProperty('user_agent');
      expect(item.context).not.toHaveProperty('viewport');
      expect(item).toEqual(sent[0]);
    }
  },
);

it.each([false, true])(
  'property: restoring offline with details disabled cannot revive past details on regrant (attempted %s)',
  async (attempted) => {
    const { create, sent, win, snapshot } = browser();
    let permitted = true;
    const original = create(() => permitted);
    const id = original.track('page_viewed', {}, details);
    if (attempted) win.dispatchEvent(new Event('pagehide'));
    permitted = false;
    const restored = create(() => permitted);
    expect(snapshot()).not.toContain('Browser/13.1');
    permitted = true;
    await restored.flush();
    await original.flush();
    expect(sent.map((event) => event.id)).toEqual([id]);
    expect(sent[0]!.context?.user_agent).toBe(attempted ? 'Browser/13.1' : undefined);
  },
);

it('a permission callback disabling capture on pagehide suppresses the entire batch', async () => {
  const { create, sent, win } = browser();
  let disable = false;
  const client = create(() => {
    if (disable) client.setEnabled(false);
    return true;
  });
  client.track('page_viewed', {}, details);
  client.track('checkout');
  disable = true;
  win.dispatchEvent(new Event('pagehide'));
  expect(sent).toEqual([]);
  expect(client.getDiagnostics()).toMatchObject({ queuedEvents: 0, queuedBytes: 0 });
});

it.each([true, false])(
  'property: read-only storage cannot leave a previously persisted view eligible for a conflicting retry (persisted %s)',
  async (persisted) => {
    const { create, sent, win } = browser();
    let allowed = true;
    const client = create(() => allowed);
    const block = () =>
      vi.spyOn(win.localStorage, 'setItem').mockImplementation(() => {
        throw Error('read-only');
      });
    const early = !persisted && block();
    const id = client.track('page_viewed', {}, details);
    const denied = early || block();
    const click = client.track('checkout');
    win.dispatchEvent(new Event('pagehide'));
    denied.mockRestore();
    expect(sent.filter((item) => item.id === click)).toHaveLength(1);
    expect(sent.filter((item) => item.id === id)).toHaveLength(persisted ? 0 : 1);
    allowed = false;
    const restored = create(() => allowed);
    await restored.flush();
    await client.flush();
    const views = sent.filter((item) => item.id === id);
    expect(new Set(views.map((item) => JSON.stringify(item))).size).toBe(1);
    expect(views[0]?.context?.user_agent).toBe(persisted ? undefined : 'Browser/13.1');
  },
);

it('a transient failure to seal a private view defers only that view until the queue can persist it', async () => {
  const { create, sent, win } = browser();
  const client = create(() => true);
  const view = client.track('page_viewed', {}, details);
  const checkout = client.track('checkout');
  vi.spyOn(win.localStorage, 'setItem').mockImplementationOnce(() => {
    throw Error('temporarily read-only');
  });
  const result = await client.flush();
  expect(sent.map((event) => event.id)).toEqual([checkout, view]);
  expect(sent[1]!.context?.user_agent).toBe('Browser/13.1');
  expect(result.pendingIds).toEqual([]);
  expect(result.timedOut).toBe(false);
});

it.each([false, true])(
  'property: closing while offline after detail revocation prevents restoring withdrawn details (sent %s)',
  async (sent) => {
    const { create, win, snapshot } = browser();
    let allowed = true;
    const client = create(() => allowed);
    const id = client.track('page_viewed', {}, details);
    expect(snapshot()).toContain('Browser/13.1');
    if (sent) win.dispatchEvent(new Event('pagehide'));
    vi.stubGlobal('navigator', { onLine: false });
    allowed = false;
    await client.close({ timeoutMs: 0 });
    expect(snapshot()).not.toContain('Browser/13.1');
    if (sent) expect(snapshot()).not.toContain(id!);
    else expect(snapshot()).toContain(id!);
  },
);

it('property: automatic navigation uses one view name and only that event accepts browser details', async () => {
  const { create, sent } = browser();
  const client = create(() => true, true);
  for (const name of ['page_view', 'page_viewed', 'purchase']) client.track(name, {}, details);
  await client.flush();
  expect(sent.map((e) => e.name)).toEqual(['page_viewed', 'page_view', 'page_viewed', 'purchase']);
  expect(sent.slice(1).map((e) => e.context?.user_agent)).toEqual([
    undefined,
    'Browser/13.1',
    undefined,
  ]);
});
