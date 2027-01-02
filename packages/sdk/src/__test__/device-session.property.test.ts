import { afterEach, expect, it, vi } from 'vitest';
import { decodeWireBody } from '../../../../tests/support/wire.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';
import {
  createDeviceCookies,
  createDeviceSession,
  parseDeviceReceipt,
  createDeviceSync,
} from '../identity/server.js';

const cookies = createDeviceCookies('__Host-test-device', 3600);
const dsn = 'https://writer@collector.example/test/web';
const now = 1700000000000;
const day = 24 * 60 * 60 * 1000;
const session = { userId: '7', sid: 'first', sessionExpiresAt: now + 4 * day };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function browser() {
  const entries = new Map<string, string>();
  const jar = {
    getAll: (name: string) => (entries.has(name) ? [{ value: entries.get(name)! }] : []),
    set: (name: string, value: string, _options?: { maxAge: number; httpOnly: boolean }) =>
      entries.set(name, value),
  };
  for (const { name, value } of cookies.issue()) jar.set(name, value);
  return jar;
}
function fixture(recoveryMs: number, writeMs = 0) {
  let clock = now;
  let sealed: string | null = null;
  const actions: Parameters<ReturnType<typeof createDeviceSync>>[0][] = [];
  const jar = browser();
  const transition = createDeviceSession({
    cookies,
    recoveryMs,
    clock: () => clock,
    sync: (input) => actions.push(input),
    read: async () => (sealed ? parseDeviceReceipt(JSON.parse(sealed)) : null),
    write: async (_, value) => {
      clock += writeMs;
      sealed = JSON.stringify(value);
      return true;
    },
  });
  const take = () => actions.splice(0);
  const at = (ms: number) => {
    clock = now + ms;
  };
  return { jar, transition, take, at };
}

it('property: mismatched, absent or duplicate cookie proofs cannot authorize a binding', async () => {
  const pairs = Array.from({ length: 4 }, () => cookies.issue());
  for (const [secret, id] of pairs) {
    expect(secret.options.httpOnly).toBe(true);
    expect(id.options.httpOnly).toBe(false);
    expect(secret.value).not.toEqual(id.value);
    for (const [other] of pairs) {
      for (const entries of [[id, other], [id, id, other], [other, other, id], [id], [other], []]) {
        const jar = {
          getAll: (name: string) => entries.filter((entry) => entry.name === name),
          set: vi.fn(),
        };
        const { transition, take } = fixture(500);
        await transition(jar, dsn, {
          action: 'login',
          session: { userId: 'account', sid: 'session', sessionExpiresAt: now + 900 },
        });
        const expected = entries.length === 2 && other === secret;
        expect(cookies.read(jar)).toBe(expected ? id.value : null);
        if (!expected) expect(jar.set).not.toHaveBeenCalled();
        const writes = take();
        expect(writes).toHaveLength(expected ? 1 : 0);
        expect(JSON.stringify(writes)).not.toContain(secret.value);
      }
    }
  }
});

it('property: recovery requires the original device, session and account and ends at the earlier deadline', async () => {
  await forAllAsync(arb.int(2, 300000), async (window, random) => {
    const lifetime = random.int(1, window * 2);
    const { jar, transition, take, at } = fixture(window);
    const session = { userId: 'alice', sid: 'session-a', sessionExpiresAt: now + lifetime };
    await transition(jar, dsn, { action: 'login', session });
    const [first] = take();
    expect(first.bindingId).toBeTruthy();
    const cutoff = Math.min(lifetime, window);
    at(cutoff - 1);
    await transition(browser(), dsn, { action: 'resume', session });
    await transition(jar, dsn, { action: 'resume', session: { ...session, sid: 'other' } });
    await transition(jar, dsn, { action: 'resume', session: { ...session, userId: 'bob' } });
    await transition(jar, dsn, { action: 'resume', session: null });
    expect(take()).toEqual([]);
    await transition(jar, dsn, { action: 'resume', session });
    expect(take()).toEqual([first]);
    at(cutoff);
    await transition(jar, dsn, { action: 'resume', session });
    expect(take()).toEqual([]);
    at(lifetime);
    await transition(jar, dsn, { action: 'logout', session: null });
    expect(cookies.read(jar)).not.toBe(first.deviceId);
    expect(take()).toMatchObject([
      { userId: 'alice', deviceId: first.deviceId, unlink: true, bindingId: first.bindingId },
    ]);
  });
});

it('property: across repeated logins, switches and logouts no issued device or binding operation can belong to two accounts', async () => {
  await forAllAsync(
    arb.array(arb.constantFrom('alice', 'bob', 'logout'), 2, 16),
    async (steps) => {
      const { jar, transition, take } = fixture(60000);
      const owners = new Map<string, string>();
      const retired = new Set<string>();
      let session: { userId: string; sid: string; sessionExpiresAt: number } | null = null;
      for (const step of steps) {
        const before = cookies.read(jar)!;
        const last = session;
        session =
          step === 'logout'
            ? null
            : { userId: step, sid: crypto.randomUUID(), sessionExpiresAt: now + 120000 };
        if (session) await transition(jar, dsn, { action: 'login', session });
        else await transition(jar, dsn, { action: 'logout', session: last });
        const after = cookies.read(jar);
        expect(after).toBeTruthy();
        const switched = !!last && last.userId !== session?.userId;
        expect(before !== after).toBe(switched);
        const writes = take();
        if (switched) {
          expect(writes).toContainEqual(
            expect.objectContaining({ unlink: true, deviceId: before, userId: last!.userId }),
          );
          retired.add(before);
        }
        expect(writes.filter((w) => !w.unlink)).toHaveLength(session ? 1 : 0);
        for (const operation of writes) {
          if (operation.unlink) continue;
          expect(operation.bindingId).toBeTruthy();
          expect(operation.deviceId).toBe(after);
          expect(operation.userId).toBe(step);
          expect(retired.has(operation.deviceId)).toBe(false);
          for (const key of [operation.deviceId, operation.bindingId!]) {
            if (owners.has(key)) expect(owners.get(key)).toBe(step);
            owners.set(key, step);
          }
        }
      }
    },
    { seed: 5127, runs: 50 },
  );
});

it('property: a fresh login for the same account gets its own window while replay cannot extend it', async () => {
  await forAllAsync(arb.int(10, day - 1), async (window, random) => {
    const { jar, transition, take, at } = fixture(window);
    await transition(jar, dsn, { action: 'login', session });
    const [first] = take();
    const offset = random.int(2, window - 1);
    at(offset);
    const next = { ...session, sid: 'second' };
    await transition(jar, dsn, { action: 'login', session: next });
    expect(take()).toMatchObject([{ deviceId: first.deviceId, userId: session.userId }]);
    at(window + 1);
    await transition(jar, dsn, { action: 'resume', session });
    expect(take()).toEqual([]);
    await transition(jar, dsn, { action: 'resume', session: next });
    const [retry] = take();
    expect(retry).toMatchObject({ deviceId: first.deviceId, userId: session.userId });
    await transition(jar, dsn, { action: 'login', session: next });
    expect(take()).toEqual([retry]);
    at(offset + window);
    await transition(jar, dsn, { action: 'resume', session: next });
    await transition(jar, dsn, { action: 'login', session: next });
    expect(take()).toEqual([]);
  });
});

function collector() {
  let bound = false;
  const receipts = new Map<string, string>();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const raw = decodeWireBody(init);
    const key = new Headers(init.headers).get('idempotency-key')!;
    if (receipts.has(key))
      return new Response(null, { status: receipts.get(key) === raw ? 200 : 409 });
    receipts.set(key, raw);
    for (const change of [JSON.parse(raw)].flat()) bound = !change.unlink;
    return new Response(null);
  });
  function schedule(input: Parameters<ReturnType<typeof createDeviceSync>>[0]) {
    const tasks: (() => Promise<void>)[] = [];
    createDeviceSync((work) => tasks.push(work))(input);
    return tasks[0];
  }
  return { schedule, receipts, bound: () => bound };
}

it.each([-1, 0, 1])(
  'a late retry cannot undo logout %i ms from the recovery deadline, even across dispatchers',
  async (delta) => {
    const window = day / 2;
    const { jar, transition, take, at } = fixture(window);
    const { schedule, bound, receipts } = collector();
    await transition(jar, dsn, { action: 'login', session });
    take();
    at(window - 500);
    await transition(jar, dsn, { action: 'resume', session });
    const [delayed] = take();
    const deliver = schedule(delayed);
    at(window + delta);
    await transition(jar, dsn, { action: 'logout', session });
    const [close] = take();
    await schedule(close)();
    await deliver();
    expect(bound()).toBe(false);
    expect(receipts.size).toBe(1);
    at(window + 1000);
    await transition(jar, dsn, { action: 'resume', session: null });
    expect(take()).toEqual([close]);
  },
);

it('a late first login cannot reactivate the device after the same account logs in and out again', async () => {
  const { jar, transition, take, at } = fixture(day / 2);
  const { schedule, bound } = collector();
  await transition(jar, dsn, { action: 'login', session });
  const [first] = take();
  const late = schedule(first);
  at(day / 2 + 1);
  const next = { ...session, sid: 'second' };
  await transition(jar, dsn, { action: 'login', session: next });
  await schedule(take()[0])();
  expect(bound()).toBe(true);
  await transition(jar, dsn, { action: 'logout', session: next });
  for (const close of take()) await schedule(close)();
  await late();
  expect(bound()).toBe(false);
});

it('a delayed login cannot run once the collector may have discarded its logout receipt', async () => {
  const { jar, transition, take, at } = fixture(day / 2);
  const { schedule, receipts, bound } = collector();
  await transition(jar, dsn, { action: 'login', session });
  const late = schedule(take()[0]);
  await transition(jar, dsn, { action: 'logout', session });
  await schedule(take()[0])();
  expect(receipts.size).toBe(1);
  at(day);
  receipts.clear();
  await late();
  expect(bound()).toBe(false);
});

it('a new session survives receipt expiry using the same device key while expired work cannot resume', async () => {
  const { jar, transition, take, at } = fixture(day / 2);
  const { schedule, receipts, bound } = collector();
  await transition(jar, dsn, { action: 'login', session });
  let [prior] = take();
  for (const boundary of [day, 2 * day]) {
    at(boundary - 1000);
    const next = { ...session, sid: String(boundary) };
    await transition(jar, dsn, { action: 'login', session: next });
    const [login] = take();
    const late = schedule(prior);
    expect(login.bindingId).toBe(prior.bindingId);
    at(boundary);
    receipts.clear();
    await late();
    expect(receipts.size).toBe(0);
    await transition(jar, dsn, { action: 'resume', session: next });
    const [current] = take();
    expect(current.bindingId).toBe(login.bindingId);
    await schedule(current)();
    expect(bound()).toBe(true);
    expect(receipts.has(current.bindingId!)).toBe(true);
    prior = current;
  }
  await transition(jar, dsn, { action: 'logout', session: { ...session, sid: String(2 * day) } });
  await schedule(take()[0])();
  expect(bound()).toBe(false);
});

it('a retry that would outlive the binding recovery deadline is not sent', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const transport = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', transport);
  const { jar, transition, take, at } = fixture(day / 2);
  await transition(jar, dsn, { action: 'login', session });
  const tasks: (() => Promise<void>)[] = [];
  createDeviceSync((work) => tasks.push(work))(take()[0]);
  at(day / 2 - 1);
  const result = tasks[0]();
  await vi.runAllTimersAsync();
  await result;
  expect(transport).toHaveBeenCalledOnce();
});

it.each(['missing', 'write-failed', 'parallel'])(
  'property: logout permanently closes every prior operation despite %s receipts',
  async (mode) => {
    const jar = browser();
    let saved: ReturnType<typeof parseDeviceReceipt> = null;
    const { schedule, bound } = collector();
    const tasks: (() => Promise<void>)[] = [];
    const worker = () =>
      createDeviceSession({
        cookies,
        clock: () => now,
        recoveryMs: 60000,
        sync: (input) => tasks.push(schedule(input)),
        read: async () => saved,
        write: async (_, value) => {
          if (mode !== 'parallel') return mode !== 'write-failed';
          saved = value;
          return true;
        },
      });
    await Promise.all(
      Array.from({ length: mode === 'parallel' ? 4 : 1 }, () =>
        worker()(jar, dsn, { action: 'login', session }),
      ),
    );
    expect(tasks).toHaveLength(mode === 'parallel' ? 4 : 1);
    await worker()(jar, dsn, { action: 'logout', session });
    await tasks.pop()!();
    for (const run of tasks.reverse()) {
      await run();
      expect(bound()).toBe(false);
    }
  },
);

it.each([3000, 120000])(
  'property: scheduled recovery stops at the earlier of recovery or session expiry (%i ms)',
  async (lifetime) => {
    const { jar, transition, take, at } = fixture(10000);
    const { schedule, receipts } = collector();
    const active = { ...session, sessionExpiresAt: now + lifetime };
    await transition(jar, dsn, { action: 'login', session: active });
    take();
    const cutoff = Math.min(lifetime, 10000);
    at(cutoff - 1);
    await transition(jar, dsn, { action: 'resume', session: active });
    const delayed = schedule(take()[0]);
    at(cutoff);
    await delayed();
    expect(receipts.size).toBe(0);
  },
);

it('a failed response task registration must not keep the prior device or prevent anonymous logout recovery', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const jar = browser(),
    before = cookies.read(jar);
  let saved: ReturnType<typeof parseDeviceReceipt> = null;
  const actions: Parameters<ReturnType<typeof createDeviceSync>>[0][] = [];
  let scheduling = true;
  const transition = createDeviceSession({
    cookies,
    clock: () => now,
    recoveryMs: 1000,
    sync: (input) => {
      if (!scheduling) throw Error('after is unavailable');
      actions.push(input);
    },
    read: async () => saved,
    write: async (_, value) => {
      saved = value;
      return true;
    },
  });
  await transition(jar, dsn, { action: 'login', session });
  scheduling = false;
  await transition(jar, dsn, { action: 'logout', session });
  expect(cookies.read(jar)).not.toEqual(before);
  scheduling = true;
  await transition(jar, dsn, { action: 'resume', session: null });
  expect(actions).toMatchObject([
    { deviceId: before },
    { unlink: true, deviceId: before, userId: session.userId },
  ]);
});

it.each(['expired', 'failed', 'accepted'] as const)(
  'property: pending %s work cannot suppress a fresh login or duplicate an accepted binding',
  async (result) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await forAllAsync(
      arb.int(10000, day),
      async (window, random) => {
        const { jar, transition, take, at } = fixture(window);
        const tasks: (() => Promise<void>)[] = [];
        const send = createDeviceSync((work) => tasks.push(work), { maxAttempts: 1 });
        const keys: string[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
          keys.push(new Headers(init.headers).get('idempotency-key')!);
          return new Response(null, {
            status: result === 'failed' && keys.length === 1 ? 503 : 200,
          });
        });
        await transition(jar, dsn, { action: 'login', session });
        send(take()[0]);
        const offset = random.int(2000, window - 1);
        at(offset);
        const fresh = { ...session, sid: 'fresh' };
        await transition(jar, dsn, { action: 'login', session: fresh });
        await transition(jar, dsn, { action: 'resume', session: fresh });
        for (const request of take()) send(request);
        at(result === 'expired' ? window : offset);
        await Promise.all(
          tasks
            .splice(0)
            .reverse()
            .map((run) => run()),
        );
        expect(keys).toHaveLength(result === 'failed' ? 2 : 1);
        expect(new Set(keys).size).toBe(1);
        await transition(jar, dsn, { action: 'resume', session: fresh });
        send(take()[0]);
        expect(tasks).toHaveLength(0);
        expect(keys).toHaveLength(result === 'failed' ? 2 : 1);
      },
      { seed: 829, runs: 8 },
    );
  },
);

it('property: the signed device cannot outlive its ownership receipt and be reused by a different account', async () => {
  await forAllAsync(arb.int(2, 3500), async (seconds) => {
    const { jar, transition } = fixture(1000, 1);
    const original = cookies.read(jar);
    const set = vi.spyOn(jar, 'set');
    await transition(jar, dsn, {
      action: 'login',
      session: { ...session, sessionExpiresAt: now + seconds * 1000 },
    });
    expect(cookies.read(jar)).toBe(original);
    const writes = set.mock.calls;
    expect(writes).toHaveLength(2);
    expect(new Set(writes.map(([, , o]) => o?.httpOnly))).toEqual(new Set([false, true]));
    for (const [, , options] of writes) {
      expect(options?.maxAge).toBeGreaterThan(0);
      expect(options?.maxAge).toBeLessThanOrEqual(seconds);
    }
  });
});

it.each(['login', 'logout'] as const)(
  'property: a missed response callback cannot suppress %s recovery in the same process',
  async (action) => {
    await forAllAsync(
      arb.int(2, 9),
      async (count, random) => {
        const { jar, transition, take, at } = fixture(day / 2);
        const tasks: (() => Promise<void>)[] = [];
        const send = createDeviceSync((run) => tasks.push(run));
        const deliveries: string[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
          deliveries.push(new Headers(init.headers).get('idempotency-key')!);
          return new Response(null);
        });
        await transition(jar, dsn, { action: 'login', session });
        if (action === 'logout') {
          take();
          await transition(jar, dsn, { action: 'logout', session });
        }
        const [original] = take();
        send(original);
        const missed = tasks.splice(0);
        at(random.int(1, day / 2 - 1));
        for (let i = 0; i < count; i++) {
          await transition(jar, dsn, {
            action: 'resume',
            session: action === 'login' ? session : null,
          });
          send(take()[0]);
        }
        await Promise.all(tasks.map((run) => run()));
        expect(deliveries).toEqual([original.bindingId]);
        await Promise.all(missed.map((run) => run()));
        expect(deliveries).toEqual([original.bindingId]);
      },
      { seed: 29803, runs: 8 },
    );
  },
);

it.each(['receipt', 'expiry'] as const)(
  'property: failed %s persistence cannot suppress initial delivery for an already verified device',
  async (failure) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await forAllAsync(
      arb.int(1000, 60000),
      async (lifetime) => {
        const jar = browser();
        const deviceId = cookies.read(jar);
        const { receipts, bound, schedule } = collector();
        const tasks: (() => Promise<void>)[] = [];
        const saved = vi.spyOn(jar, 'set');
        if (failure === 'expiry')
          saved.mockImplementation(() => {
            throw new Error();
          });
        const transition = createDeviceSession({
          cookies,
          clock: () => now,
          recoveryMs: 60000,
          sync: (input) => tasks.push(schedule(input)),
          read: async () => null,
          write: async () => {
            if (failure === 'receipt') throw new Error();
            return true;
          },
        });
        await transition(jar, dsn, {
          action: 'login',
          session: { ...session, sessionExpiresAt: now + lifetime },
        });
        await Promise.all(tasks.map((run) => run()));
        expect(bound()).toBe(true);
        if (failure === 'receipt') {
          expect(saved.mock.calls).toHaveLength(2);
          for (const [, , options] of saved.mock.calls)
            expect(options?.maxAge).toBeLessThanOrEqual((lifetime + 60000) / 1000);
        }
        expect(JSON.parse([...receipts.values()][0])).toMatchObject({
          device_id: deviceId,
          user_id: session.userId,
        });
      },
      { seed: 5001, runs: 5 },
    );
  },
);

it.each(['before', 'deadline', 'late', 'retry'] as const)(
  'property: a shorter new session can recover a missed callback only inside its own window (%s)',
  async (point) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await forAllAsync(
      arb.int(5000, 30000),
      async (duration, random) => {
        const { jar, transition, take, at } = fixture(120000);
        const tasks: (() => Promise<void>)[] = [];
        const send = createDeviceSync((run) => tasks.push(run), { maxAttempts: 2, retryBaseMs: 1 });
        const keys: string[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
          keys.push(new Headers(init.headers).get('idempotency-key')!);
          if (point === 'retry') {
            at(duration);
            return new Response(null, { status: 503 });
          }
          return new Response(null);
        });
        const steps = random.int(1, 3);
        for (let i = 0; i < steps; i++) {
          at(i);
          await transition(jar, dsn, {
            action: 'login',
            session: { ...session, sid: 'older' + i },
          });
          send(take()[0]);
        }
        const missed = tasks.splice(0);
        const fresh = { ...session, sid: 'fresh', sessionExpiresAt: now + duration };
        await transition(jar, dsn, { action: 'login', session: fresh });
        const [operation] = take();
        send(operation);
        at(duration + (point === 'deadline' ? 0 : point === 'late' ? 1 : -1));
        await Promise.all(tasks.map((run) => run()));
        const expected = point === 'deadline' || point === 'late' ? [] : [operation.bindingId];
        expect(keys).toEqual(expected);
        await Promise.all(missed.reverse().map((run) => run()));
        expect(keys).toEqual(expected);
      },
      { seed: 8839, runs: 8 },
    );
  },
);

it('property: a later long session cannot let an expired short response execute superseded callbacks', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await forAllAsync(
    arb.int(2000, 60000),
    async (duration, random) => {
      const { jar, transition, take, at } = fixture(120000);
      const tasks: (() => Promise<void>)[] = [];
      const send = createDeviceSync((run) => tasks.push(run));
      const request = vi.fn(async () => new Response(null));
      vi.stubGlobal('fetch', request);
      for (const [index, expires] of [80000, 100000, duration, 180000].entries()) {
        at(index);
        await transition(jar, dsn, {
          action: 'login',
          session: { ...session, sid: String(index), sessionExpiresAt: now + expires },
        });
        send(take()[0]);
      }
      at(duration + random.int(0, 500));
      const fresh = tasks.pop()!;
      for (const run of tasks.reverse()) await run();
      expect(request).not.toHaveBeenCalled();
      await fresh();
      expect(request).toHaveBeenCalledOnce();
    },
    { seed: 11132, runs: 6 },
  );
});
