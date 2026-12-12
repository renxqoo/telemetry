import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserTelemetry, type BrowserClient } from '../../browser.js';
import { installClickHeatmap, installVisualRules } from '../visual.js';

const clients: BrowserClient[] = [];
const options = {
  endpoint: 'https://example.org/prefix/v1/ingest/browser',
  projectKey: 'pub_demo',
  environment: 'test',
  service: 'web',
  persistence: 'memory',
  autoContext: false,
} as const;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      documentElement: {},
      querySelector: () => null,
      visibilityState: 'visible',
    }),
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function browser(send: (url: string, init: RequestInit) => Promise<Response>) {
  const client = createBrowserTelemetry({ ...options, transport: send as typeof fetch });
  clients.push(client);
  return client;
}
describe('browser interaction lifecycle', () => {
  it('does not retain a stale release on an invalid download, repeats a full pull and releases pending work', async () => {
    const replies = [
      { version: 2, changed: true, rules: [{ id: 'buy', kind: 'click', selector: '#buy' }] },
      { version: 2, changed: false },
      {
        version: 3,
        changed: true,
        rules: [{ id: 'buy', kind: 'click', selector: 'input[value]' }],
      },
      { version: 1, changed: true, rules: [] },
    ];
    const sent: RequestInit[] = [];
    const client = browser(async (url, init) => {
      expect(url).toBe('https://example.org/prefix/v1/browser/rules');
      sent.push(init);
      return Response.json(replies.shift());
    });
    const rule = installVisualRules(client, { refreshIntervalMs: 1000, missingAfterMs: 5000 });
    expect(await rule.ready).toMatchObject({ state: 'active', version: 2, ruleCount: 1 });
    expect(await rule.refresh()).toMatchObject({ state: 'active', version: 2 });
    expect(await rule.refresh()).toMatchObject({ state: 'failed', ruleCount: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(rule.getDiagnostics()).toMatchObject({ state: 'inactive', version: 1 });
    const { deviceId } = client.getIdentity();
    expect(sent[0]).toMatchObject({
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    const bodies = sent.map((init) => JSON.parse(init.body as string));
    expect(bodies[0]).toEqual({ project_key: 'pub_demo', device_id: deviceId });
    expect(bodies[1]).toMatchObject({ version: 2 });
    expect(bodies[3]).not.toHaveProperty('version');
    rule.stop();
    await vi.advanceTimersByTimeAsync(10000);
    expect(sent).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('coalesces manual polls and aborts ignored requests on disable, reset and close', async () => {
    for (const action of ['disable', 'reset', 'close']) {
      let count = 0;
      let signal: AbortSignal | undefined;
      const client = browser((_url, init) => {
        count++;
        signal = init.signal!;
        return new Promise(() => {});
      });
      const rule = installVisualRules(client);
      const pending = rule.refresh();
      await Promise.resolve();
      if (action === 'disable') client.setEnabled(false);
      if (action === 'reset') client.reset();
      if (action === 'close') await client.close();
      expect((await pending).state).toBe('stopped');
      expect(signal?.aborted).toBe(true);
      expect(count).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
  it('times out a transport that never settles without duplicating refresh listeners', async () => {
    const client = browser(() => new Promise(() => {}));
    const rules = installVisualRules(client);
    expect(() => installVisualRules(client)).toThrow();
    await vi.advanceTimersByTimeAsync(10001);
    expect((await rules.ready).state).toBe('failed');
    rules.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('rejects raw page URLs and invalid collection intervals before registering', () => {
    const client = browser(() => new Promise(() => {}));
    for (const pageId of ['', '/billing?secret=1', 'user@site.org', 'a'.repeat(65)])
      expect(() => installClickHeatmap(client, { pageId })).toThrow();
    expect(() => installVisualRules(client, { refreshIntervalMs: 0 })).toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});
