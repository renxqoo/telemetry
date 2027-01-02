import { afterEach, expect, it, vi } from 'vitest';
import { createDeviceSync } from '../identity/server.js';
import { createServerClient } from '../server.js';
import { decodeWireBody } from '../../../../tests/support/wire.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const dsn = 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/web';
const limits = { maxAttempts: 4, requestTimeoutMs: 200, retryBaseMs: 100, retryMaxMs: 300 };

it.each(['bindDevice', 'unlinkDevice'] as const)(
  'property: %s survives a lost response or transient rejection without applying an identity transition twice',
  async (method) => {
    vi.useFakeTimers();
    for (const fault of ['timeout', 'disconnect', 503, 429] as const) {
      for (const failures of [1, 2, 3]) {
        const attempts: { key: string | null; body: string }[] = [];
        const applied = new Set<string | null>();
        const client = createServerClient({
          dsn,
          limits,
          transport: async (_url, init) => {
            const key = new Headers(init?.headers).get('idempotency-key');
            attempts.push({ key, body: decodeWireBody(init!) });
            if (attempts.length <= failures) {
              if (typeof fault === 'number') return new Response(null, { status: fault });
              applied.add(key);
              if (fault === 'disconnect') throw new TypeError('lost acknowledgement');
              await new Promise<void>((_, reject) =>
                init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))),
              );
            }
            applied.add(key);
            return new Response(null);
          },
        });
        try {
          const done = client[method]('account-1', 'device-1');
          await vi.runAllTimersAsync();
          expect(await done).toBe(true);
          expect(attempts).toHaveLength(failures + 1);
          expect(attempts[0]!.key).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/);
          expect(applied.size).toBe(1);
          expect(
            attempts.every((a) => a.body === attempts[0]!.body && a.key === attempts[0]!.key),
          ).toBe(true);
        } finally {
          await client.close();
        }
      }
    }
  },
);

it.each([400, 401, 403, 409, 413, 415, 429, 503])(
  'property: status %i cannot exceed the device retry budget',
  async (status) => {
    vi.useFakeTimers();
    let attempts = 0;
    const client = createServerClient({
      dsn,
      limits: { ...limits, retryBudgetMs: 500 },
      transport: async () => {
        attempts++;
        return new Response(null, {
          status,
          headers: { 'retry-after': status === 429 ? '30' : '0' },
        });
      },
    });
    try {
      const result = client.bindDevice('account-1', 'device-1');
      await vi.runAllTimersAsync();
      expect(await result).toBe(false);
      expect(attempts).toBe(status === 503 ? 3 : 1);
    } finally {
      await client.close();
    }
  },
);

it.each(['bindDevice', 'unlinkDevice'] as const)(
  'property: a slow %s cannot overtake the next device action, but unrelated devices remain independent',
  async (firstMethod) => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const client = createServerClient({
      dsn,
      limits,
      transport: async (_url, init) => {
        const event = JSON.parse(decodeWireBody(init!));
        if (event.device_id === 'phone' && !writes.includes('retry')) {
          writes.push('retry');
          return new Response(null, { status: 503 });
        }
        writes.push(event.device_id + ':' + (event.unlink ? 'unlinkDevice' : 'bindDevice'));
        return new Response(null);
      },
    });
    try {
      const lastMethod = firstMethod === 'bindDevice' ? 'unlinkDevice' : 'bindDevice';
      const sent = [
        client[firstMethod]('p', 'phone'),
        client[lastMethod]('p', 'phone'),
        client.bindDevice('p', 'tablet'),
      ];
      await vi.runAllTimersAsync();
      expect(await Promise.all(sent)).toEqual([true, true, true]);
      expect(writes.filter((v) => v.startsWith('phone'))).toEqual([
        'phone:' + firstMethod,
        'phone:' + lastMethod,
      ]);
      expect(writes.indexOf('tablet:bindDevice')).toBeLessThan(
        writes.indexOf('phone:' + firstMethod),
      );
    } finally {
      await client.close();
    }
  },
);

it.each(['close', 'disable'] as const)(
  'property: %s during backoff cancels both a pending device retry and the queued operation',
  async (action) => {
    vi.useFakeTimers();
    let attempts = 0;
    const client = createServerClient({
      dsn,
      limits,
      transport: async () => {
        attempts++;
        return new Response(null, { status: 503 });
      },
    });
    try {
      const first = client.bindDevice('p', 'phone');
      const last = client.unlinkDevice('p', 'phone');
      await vi.advanceTimersByTimeAsync(10);
      if (action === 'disable') client.setEnabled(false);
      else await client.close();
      await vi.runAllTimersAsync();
      expect(await Promise.all([first, last])).toEqual([false, false]);
      expect(attempts).toBe(1);
    } finally {
      await client.close();
    }
  },
);

it.each([2, 4, 16])(
  'property: %i concurrent restorations share one retry budget and a new request can recover after exhaustion',
  async (count) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const requests = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', requests);
    const tasks: (() => Promise<void>)[] = [];
    const send = createDeviceSync((work) => tasks.push(work), limits);
    const login = { dsn, userId: 'u', deviceId: 'd', bindingId: crypto.randomUUID() };
    for (let i = 0; i < count; i++) send(login);
    const initial = Promise.all(
      tasks
        .splice(0)
        .reverse()
        .map((run) => run()),
    );
    await vi.runAllTimersAsync();
    await initial;
    expect(requests).toHaveBeenCalledTimes(limits.maxAttempts);
    requests.mockImplementation(async () => new Response(null));
    send(login);
    await Promise.all(tasks.splice(0).map((run) => run()));
    send(login);
    await Promise.all(tasks.map((run) => run()));
    expect(requests).toHaveBeenCalledTimes(limits.maxAttempts + 1);
  },
);

it.each([false, true])(
  'property: a delayed login cannot reactivate a retired device after an unavailable writer, previously applied %s',
  async (applied) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const login = { dsn, userId: 'u', deviceId: 'd', bindingId: crypto.randomUUID() };
    let active = false;
    const receipts = new Map<string, string>();
    let online = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const raw = decodeWireBody(init);
      const body = JSON.parse(raw);
      const key = new Headers(init.headers).get('idempotency-key')!;
      if (!online && !Array.isArray(body) && !body.unlink)
        return new Response(null, { status: 503 });
      if (receipts.has(key))
        return new Response(null, { status: receipts.get(key) === raw ? 200 : 409 });
      receipts.set(key, raw);
      if (Array.isArray(body)) expect(url).toMatch(/\/v1\/profiles\/batch$/);
      for (const mutation of [body].flat()) active = !mutation.unlink;
      return new Response(null);
    });
    async function deliver(unlink: boolean) {
      const tasks: (() => Promise<void>)[] = [];
      createDeviceSync((work) => tasks.push(work), limits)({ ...login, unlink });
      const result = Promise.all(tasks.map((run) => run()));
      await vi.runAllTimersAsync();
      await result;
    }
    if (applied) await deliver(false);
    online = false;
    await deliver(true);
    expect(active).toBe(false);
    online = true;
    await deliver(false);
    expect(active).toBe(false);
  },
);
