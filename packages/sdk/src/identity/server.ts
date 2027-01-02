import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Limits } from '../types.js';
import { parseDsn, parseProfileMutation } from '../../../protocol/src/index.js';
import { configuration } from '../config.js';
import { createDeviceQueue } from '../server-client.js';
import { sendProfileMutation } from '../transport.js';

export function serverDsnFor(browserDsn: string | null, serverDsn: string | undefined) {
  if (!browserDsn || !serverDsn) return null;
  try {
    const browser = parseDsn(browserDsn);
    const server = parseDsn(serverDsn);
    if (
      server.endpoint !== browser.endpoint ||
      server.service !== browser.service ||
      server.environment !== browser.environment ||
      !/^[A-Za-z0-9_.~-]+$/.test(server.credential)
    )
      return null;
    const expected = new URL(browser.endpoint);
    expected.username = server.credential;
    expected.pathname = '/' + browser.environment + '/' + browser.service;
    return expected.href === serverDsn ? serverDsn : null;
  } catch {
    return null;
  }
}

type CookieReader = { getAll(name: string): { value: string }[] };

function digest(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

function operationKey(...parts: string[]) {
  return digest(JSON.stringify(parts));
}

export function createDeviceCookies(name: string, maxAge: number) {
  if (!/^__Host-[A-Za-z0-9_-]+$/.test(name) || !Number.isSafeInteger(maxAge) || maxAge <= 0)
    throw new Error('Invalid device cookie configuration');
  const proof = name + '-key';
  function read(jar: CookieReader) {
    const keys = jar.getAll(proof),
      ids = jar.getAll(name);
    const key = keys[0]?.value;
    if (keys.length !== 1 || ids.length !== 1 || !key || !/^[0-9a-f]{64}$/.test(key)) return null;
    const id = digest(key);
    return id === ids[0]?.value ? id : null;
  }
  function pair(key: string, age: number, now: number) {
    const options = {
      secure: true,
      path: '/',
      sameSite: 'lax',
      maxAge: age,
      expires: new Date(now + age * 1000),
    } as const;
    return [
      { name: proof, value: key, options: { ...options, httpOnly: true } },
      { name, value: digest(key), options: { ...options, httpOnly: false } },
    ] as const;
  }
  function issue() {
    return pair(randomBytes(32).toString('hex'), maxAge, Date.now());
  }
  function limit(jar: CookieReader, id: string, now: number, expiresAt: number) {
    const age = Math.max(0, Math.floor((expiresAt - now) / 1000));
    if (age >= maxAge) return [];
    const key = jar.getAll(proof)[0]?.value;
    return key && digest(key) === id ? pair(key, age, now) : [];
  }
  return { read, issue, limit };
}

interface DeviceSync {
  dsn: string;
  userId: string;
  deviceId: string;
  bindingId: string;
  expiresAt?: number;
  clock?: () => number;
  unlink?: boolean;
}

export function createDeviceSync(
  after: (work: () => Promise<void>) => void,
  limits: Partial<Limits> = {},
) {
  const enqueue = createDeviceQueue();
  const pending = new Map<string, { queue: DeviceSync[]; run: () => Promise<void> }>();
  const settled = new Set<string>();
  function remember(id: string) {
    settled.add(id);
    if (settled.size > 8192) settled.delete(settled.values().next().value!);
  }
  async function deliver(input: DeviceSync, receipt: string) {
    const { dsn, userId, deviceId, bindingId, clock = Date.now, unlink } = input;
    const remaining = () => (input.expiresAt ?? Infinity) - clock();
    if (remaining() <= 0) return false;
    const config = configuration({ dsn, limits }, 'server');
    const device = {
      schema_version: '1' as const,
      environment: config.envelope.environment,
      service: config.envelope.service,
      user_id: userId,
      device_id: deviceId,
    };
    const login = parseProfileMutation({ ...device, initial_binding: true });
    const signal = new AbortController().signal;
    if (!unlink) return sendProfileMutation(config, login, signal, bindingId, remaining);
    const removal = parseProfileMutation({ ...device, unlink: true });
    if (!settled.has(receipt)) {
      const closed = await sendProfileMutation(
        config,
        [login, removal],
        signal,
        bindingId,
        remaining,
      );
      if (closed !== 'conflict') return closed;
    }
    return sendProfileMutation(config, removal, signal, 'unlink.' + receipt, remaining);
  }
  return (input: DeviceSync) => {
    const { dsn, deviceId, bindingId, unlink, userId } = input;
    const scope = operationKey(dsn, deviceId);
    const receipt = operationKey(scope, userId, bindingId);
    const key = unlink ? 'unlink.' + receipt : receipt;
    if (settled.has(key) || (!unlink && pending.has('unlink.' + receipt))) return;
    const prior = pending.get(key);
    const queue = prior?.queue ?? [];
    const deadline = input.expiresAt ?? Infinity;
    if (prior && (queue.at(-1)?.expiresAt ?? Infinity) >= deadline) {
      for (const task of queue) task.expiresAt = Math.min(task.expiresAt ?? Infinity, deadline);
      after(prior.run);
      return;
    }
    const item = { ...input };
    const run = enqueue(
      scope,
      async () => {
        try {
          if (settled.has(key)) return;
          if ((await deliver(item, receipt)) === true) {
            remember(receipt);
            if (unlink) remember(key);
          } else console.warn('[telemetry] Device update unavailable');
        } catch {
          console.warn('[telemetry] Device update unavailable');
        } finally {
          queue.shift();
          if (!queue.length) pending.delete(key);
        }
      },
      after,
    );
    queue.push(item);
    pending.set(key, { run, queue });
  };
}

const device = z.string().regex(/^[0-9a-f]{64}$/);
const receiptSchema = z.strictObject({
  deviceId: device,
  expiresAt: z.int().positive(),
  login: z
    .strictObject({
      userId: z.string().min(1),
      sid: z.string().min(1),
      sessionExpiresAt: z.int().positive(),
      recoverUntil: z.int().positive(),
    })
    .optional(),
  removal: z
    .strictObject({
      userId: z.string().min(1),
      deviceId: device,
      expiresAt: z.int().positive(),
    })
    .optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
export function parseDeviceReceipt(value: unknown): Receipt | null {
  return receiptSchema.safeParse(value).data ?? null;
}
type Cookies = ReturnType<typeof createDeviceCookies>;
type Jar = Parameters<Cookies['read']>[0] & {
  set(name: string, value: string, options: ReturnType<Cookies['issue']>[number]['options']): void;
};
type Session = Pick<NonNullable<Receipt['login']>, 'userId' | 'sid' | 'sessionExpiresAt'>;
export type DeviceTransition<T = Session> =
  | { action: 'login'; session: T; previousUserId?: string }
  | { action: 'resume'; session: T | null }
  | { action: 'logout'; session: T | null };
interface Options<T extends Jar> {
  cookies: Cookies;
  clock: () => number;
  recoveryMs: number;
  sync: ReturnType<typeof createDeviceSync>;
  read: (jar: T) => Promise<Receipt | null>;
  write: (jar: T, receipt: Receipt) => Promise<boolean>;
}

function binding(userId: string, deviceId: string) {
  return {
    userId,
    deviceId,
    bindingId: operationKey('device', userId, deviceId),
  };
}

export function createDeviceSession<T extends Jar>(options: Options<T>) {
  const { cookies, clock, sync, read, write, recoveryMs } = options;
  if (!Number.isSafeInteger(recoveryMs) || recoveryMs <= 0)
    throw new Error('Invalid device recovery window');
  function schedule(input: DeviceSync) {
    try {
      sync(input);
    } catch {
      console.warn('[telemetry] Device association could not be scheduled');
    }
  }
  async function persist(jar: T, receipt: Receipt) {
    try {
      if (await write(jar, receipt)) return;
    } catch {}
    console.warn('[telemetry] Device recovery unavailable');
  }
  return async function transition(jar: T, dsn: string | null, change: DeviceTransition) {
    if (!dsn) return;
    const { action, session } = change;
    try {
      let deviceId = cookies.read(jar);
      if (!deviceId) return;
      const stored = await read(jar);
      const receipt = stored?.deviceId === deviceId ? stored : null;
      const now = clock();
      const last = receipt?.login;
      const retire = (removal: NonNullable<Receipt['removal']>) =>
        schedule({
          dsn,
          ...binding(removal.userId, removal.deviceId),
          expiresAt: removal.expiresAt,
          unlink: true,
          clock,
        });
      let removal =
        receipt?.removal && receipt.removal.expiresAt > now ? receipt.removal : undefined;
      if (removal) retire(removal);
      const matches = last && last.userId === session?.userId && last.sid === session.sid;
      if (action === 'resume' || (action === 'login' && matches)) {
        if (matches) {
          const expiresAt = Math.min(last.recoverUntil, session.sessionExpiresAt);
          if (now < expiresAt)
            schedule({ dsn, ...binding(last.userId, deviceId), expiresAt, clock });
        }
        return;
      }
      const previous =
        last?.userId ?? (change.action === 'login' ? change.previousUserId : undefined);
      const close =
        action === 'logout'
          ? (session?.userId ?? (last && last.sessionExpiresAt <= now ? last.userId : undefined))
          : previous !== session?.userId
            ? previous
            : undefined;
      if (close) {
        removal = { userId: close, deviceId, expiresAt: now + recoveryMs };
        retire(removal);
        const issued = cookies.issue();
        for (const { name, value, options: config } of issued) jar.set(name, value, config);
        deviceId = issued[1].value;
      }
      if (action === 'logout') {
        if (close && removal)
          await persist(jar, { deviceId, removal, expiresAt: removal.expiresAt });
        return;
      }
      const recoverUntil = Math.min(session.sessionExpiresAt, now + recoveryMs);
      if (recoverUntil <= now) return;
      const login = {
        userId: session.userId,
        sid: session.sid,
        sessionExpiresAt: session.sessionExpiresAt,
        recoverUntil,
      };
      const expiresAt = session.sessionExpiresAt + recoveryMs;
      schedule({ dsn, ...binding(session.userId, deviceId), expiresAt: recoverUntil, clock });
      await persist(jar, { deviceId, login, removal, expiresAt });
      for (const { name, value, options: config } of cookies.limit(
        jar,
        deviceId,
        clock(),
        expiresAt,
      ))
        jar.set(name, value, config);
    } catch {
      console.warn('[telemetry] Device session update unavailable', action);
    }
  };
}
