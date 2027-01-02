import { browserNow } from './event-clock.js';
import type { Configuration } from './config.js';
import { read } from './adapters.js';
import { automatedAgentPattern } from '../../protocol/src/browser-info.js';
import { browserFamily, detectOS } from './browser/versions.js';
import { publicPageUrl } from '../../protocol/src/page.js';
import { localePattern, platformPattern, referrerHostPattern } from '../../protocol/src/index.js';
import type { DeviceType } from '../../protocol/src/types.js';
import type {
  BrowserPersistence,
  CaptureContext,
  QueuePersistenceAdapter,
  StoredEvent,
} from './types.js';

const queueStoragePrefix = '__oa_telemetry_q_';
const queueStorageLimit = 100;
const queueStorageCharLimit = 131072;
const defaultSessionTimeoutMs = 30 * 60 * 1000;

interface StoredSession {
  id: string;
  at: number;
}

interface HistoryRegistry {
  watchers: Set<() => void>;
  restore: () => void;
}

const historyRegistryKey = Symbol.for('oneaster.telemetry.history.v1');

function readStorage(kind: 'local' | 'session', key: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(kind: 'local' | 'session', key: string, value: string) {
  if (typeof window === 'undefined') return false;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function removeStorage(kind: 'local' | 'session', key: string): void {
  if (typeof window === 'undefined') return;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    store?.removeItem(key);
  } catch {
    return;
  }
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0')
  );
}

export interface BrowserIdentityManager {
  getDeviceId(): string | undefined;
  getSessionId(): string;
  touchSession(): string;
  rotateSession(): string;
  observeDevice(change: () => void): () => void;
  rotateDevice(): string | undefined;
}

export function createBrowserIdentityManager(options: {
  scope: string;
  persistence: BrowserPersistence;
  enableDeviceId: boolean;
  sessionTimeoutMs?: number;
}): BrowserIdentityManager {
  const deviceStorageKey = '__oa_telemetry_device_id' + ':' + options.scope;
  const sessionStorageKey = '__oa_telemetry_session' + ':' + options.scope;
  const timeoutMs =
    options.sessionTimeoutMs !== undefined &&
    Number.isFinite(options.sessionTimeoutMs) &&
    options.sessionTimeoutMs > 0
      ? options.sessionTimeoutMs
      : defaultSessionTimeoutMs;
  const useStorage = options.persistence === 'localStorage';

  let deviceId: string | undefined;
  if (options.enableDeviceId) {
    const existing = useStorage ? readStorage('local', deviceStorageKey) : null;
    if (validId(existing)) {
      deviceId = existing;
    } else {
      deviceId = crypto.randomUUID();
      if (useStorage) writeStorage('local', deviceStorageKey, deviceId);
    }
  }

  function storedSession() {
    const raw = useStorage && readStorage('session', sessionStorageKey);
    if (!raw) return;
    try {
      const saved = JSON.parse(raw) as StoredSession;
      if (validId(saved.id) && Number.isFinite(saved.at)) return saved;
    } catch {}
  }
  let restoring: 'cached' | 'restored' | undefined;
  function save(at: number, id: string = crypto.randomUUID()) {
    const current = { id, at };
    if (useStorage) writeStorage('session', sessionStorageKey, JSON.stringify(current));
    return current;
  }
  function touch(previous?: StoredSession): StoredSession {
    const at = browserNow();
    function recent(entry?: StoredSession) {
      if (entry && entry.at <= at && at - entry.at <= timeoutMs) return entry.id;
    }
    const current = recent(previous);
    if (current && !restoring) return save(at, current);
    if (restoring === 'restored') restoring = undefined;
    const saved = storedSession();
    if (previous && saved && previous.id !== saved.id) return save(at);
    return save(at, current ?? recent(saved));
  }
  let session = touch();

  return {
    getDeviceId() {
      return deviceId;
    },
    getSessionId() {
      return session.id;
    },
    touchSession() {
      session = touch(session);
      return session.id;
    },
    rotateSession() {
      session = save(browserNow());
      return session.id;
    },
    observeDevice(change) {
      if (!useStorage || !options.enableDeviceId || typeof window === 'undefined')
        return () => undefined;
      function sync() {
        const value = readStorage('local', deviceStorageKey);
        if (!validId(value) || value === deviceId) return;
        deviceId = value;
        change();
      }
      function storage(event: StorageEvent) {
        if (event.key === deviceStorageKey) sync();
      }
      function navigation(event: PageTransitionEvent) {
        if (event.type === 'pageshow') {
          if (event.persisted) restoring = 'restored';
          sync();
        } else if (event.persisted) restoring = 'cached';
      }
      window.addEventListener('pagehide', navigation);
      window.addEventListener('storage', storage);
      window.addEventListener('pageshow', navigation);
      return () => {
        window.removeEventListener('pagehide', navigation);
        window.removeEventListener('storage', storage);
        window.removeEventListener('pageshow', navigation);
      };
    },
    rotateDevice() {
      if (!options.enableDeviceId) return undefined;
      deviceId = crypto.randomUUID();
      if (useStorage) writeStorage('local', deviceStorageKey, deviceId);
      return deviceId;
    },
  };
}

export function detectDeviceType(ua: string, uaMobile?: boolean, maxTouchPoints = 0): DeviceType {
  if (automatedAgentPattern.test(ua)) return 'bot';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) return 'tablet';
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return 'tablet';
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return 'tablet';
  if (uaMobile === true || /Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua))
    return 'mobile';
  if (ua) return 'desktop';
  return 'unknown';
}

export function readStaticBrowserContext(
  explicitPlatform?: string,
  coarse = false,
): Partial<CaptureContext> {
  if (typeof navigator === 'undefined') return {};
  const raw = read(navigator, 'userAgent');
  const ua = typeof raw === 'string' ? raw.slice(0, 2048) : '';
  const touch = read(navigator, 'maxTouchPoints');
  const touchPoints = typeof touch === 'number' ? touch : 0;
  const hints = read(navigator, 'userAgentData');
  const brands = read(hints, 'brands');
  const deviceType =
    read(navigator, 'webdriver') === true ||
    (Array.isArray(brands) &&
      brands.some((item) => {
        const brand = read(item, 'brand');
        return typeof brand === 'string' && automatedAgentPattern.test(brand);
      }))
      ? 'bot'
      : detectDeviceType(ua, read(hints, 'mobile') === true, touchPoints);
  const versioned = detectOS(ua, touchPoints);
  const os = coarse
    ? /iPad/i.test(ua)
      ? 'iPadOS'
      : (versioned?.split(' ')[0] ?? 'Other')
    : versioned;
  const family = browserFamily(ua);
  const browser = family?.browser ?? (deviceType === 'bot' ? 'Bot' : coarse ? 'Other' : undefined);
  const normalizedPlatform =
    explicitPlatform && platformPattern.test(explicitPlatform.toLowerCase())
      ? explicitPlatform.toLowerCase()
      : (family?.platform ??
        (deviceType === 'mobile' || deviceType === 'tablet' ? 'mobile_web' : 'web'));
  const language = !coarse && read(navigator, 'language');
  const rawLocale = typeof language === 'string' ? language.trim() : '';
  const locale = rawLocale && localePattern.test(rawLocale) ? rawLocale : undefined;
  return {
    platform: normalizedPlatform,
    deviceType,
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
    ...(locale ? { locale } : {}),
  };
}

export function currentBrowserRoute(): string | undefined {
  if (typeof window === 'undefined' || !window.location) return undefined;
  const path = window.location.pathname;
  if (typeof path !== 'string' || !path || path.includes('\0')) return undefined;
  return path.split(/[?#]/, 1)[0];
}

export function browserScope(config: Pick<Configuration, 'endpoints' | 'envelope'>) {
  return JSON.stringify([
    config.endpoints,
    config.envelope.project_key,
    config.envelope.environment,
  ]);
}
function queueKey(config: Configuration) {
  const { service, release, build_id } = config.envelope;
  return (
    queueStoragePrefix +
    JSON.stringify([browserScope(config), service, release, build_id, config.mode])
  );
}

export function clearLocalQueue(config: Configuration) {
  removeStorage('local', queueKey(config));
}

export function createLocalQueueStorage(config: Configuration): QueuePersistenceAdapter {
  const storageKey = queueKey(config);
  const serialized = new WeakMap<StoredEvent, string>();
  let previous = new Set<string>();
  const displaced = new Set<string>();
  let lastRaw: string | null = null;
  let saved: StoredEvent[] = [];

  function snapshot(): StoredEvent[] {
    const raw = readStorage('local', storageKey);
    if (raw === lastRaw) return saved;
    lastRaw = raw;
    saved = [];
    if (raw && raw.length <= queueStorageCharLimit) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed))
          saved = parsed.slice(0, queueStorageLimit).filter((item) => typeof item?.id === 'string');
      } catch {}
    }
    return saved;
  }

  function save(pending: readonly StoredEvent[]) {
    const local = new Map(pending.map((event) => [event.id, event]));
    const merged = new Map<string, StoredEvent>();
    for (const id of displaced) {
      const event = local.get(id);
      if (event) merged.set(id, event);
    }
    for (const event of snapshot()) {
      if (!previous.has(event.id)) merged.set(event.id, event);
      else {
        const next = local.get(event.id);
        if (!next) continue;
        const value = next.pendingDetails && !event.pendingDetails ? event : next;
        const a = event.retry;
        const b = next.retry;
        const retry =
          a && b
            ? {
                attempts: Math.max(a.attempts, b.attempts),
                expiresAt: Math.min(a.expiresAt, b.expiresAt),
                readyAt: Math.max(a.readyAt, b.readyAt),
              }
            : (a ?? b);
        merged.set(event.id, retry ? { ...value, retry } : value);
      }
    }
    for (const event of pending) {
      if (!previous.has(event.id)) merged.set(event.id, event);
    }
    previous = new Set(local.keys());
    const events = [...merged.values()];
    saved = [];
    const parts: string[] = [];
    let length = 2;
    for (const logs of [false, true]) {
      const group: StoredEvent[] = [];
      for (let i = events.length - 1; i >= 0; i--) {
        if (parts.length + group.length >= queueStorageLimit) break;
        const event = events[i]!;
        if ((event.kind === 'log') !== logs) continue;
        let item = serialized.get(event);
        if (item === undefined) {
          item = JSON.stringify(event);
          serialized.set(event, item);
        }
        const next = length + item.length + (parts.length || group.length ? 1 : 0);
        if (next > queueStorageCharLimit) break;
        length = next;
        group.push(event);
      }
      saved.push(...group.reverse());
      for (const event of group) parts.push(serialized.get(event)!);
    }
    displaced.clear();
    for (const id of merged.keys()) if (local.has(id)) displaced.add(id);
    lastRaw = parts.length ? `[${parts.join(',')}]` : null;
    if (!lastRaw) removeStorage('local', storageKey);
    else if (!writeStorage('local', storageKey, lastRaw)) {
      const pendingDetails = new Set<string>();
      for (const event of snapshot()) {
        displaced.delete(event.id);
        if (event.pendingDetails) pendingDetails.add(event.id);
      }
      return pendingDetails;
    }
    for (const event of saved) displaced.delete(event.id);
  }
  return {
    snapshot,
    load() {
      const events = snapshot();
      previous = new Set(events.map((event) => event.id));
      return events;
    },
    get: (id) =>
      snapshot().find((event) => event.id === id) ?? (displaced.has(id) ? undefined : 'removed'),
    save,
    clear: () => save([]),
  };
}

export function browserViewport() {
  const width = Math.round(window.innerWidth);
  const height = Math.round(window.innerHeight);
  if (width >= 1 && width <= 99999 && height >= 1 && height <= 99999) return width + 'x' + height;
}

export function readDynamicBrowserContext(
  staticContext: Partial<CaptureContext>,
): Partial<CaptureContext> {
  if (typeof window === 'undefined') return staticContext;
  const result: Partial<CaptureContext> = { ...staticContext };
  const route = currentBrowserRoute();
  if (route && (!window.location.origin || publicPageUrl(window.location.origin + route)))
    result.route = route;
  if (
    typeof document !== 'undefined' &&
    typeof document.referrer === 'string' &&
    document.referrer
  ) {
    try {
      const parsed = new URL(document.referrer);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname &&
        referrerHostPattern.test(parsed.hostname)
      ) {
        result.referrerHost = parsed.hostname.toLowerCase();
      }
    } catch {}
  }
  return result;
}

export function watchBrowserNavigation(listener: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.history?.pushState !== 'function' ||
    typeof window.history?.replaceState !== 'function'
  ) {
    return () => undefined;
  }
  const target = globalThis as typeof globalThis & { [historyRegistryKey]?: HistoryRegistry };
  let registry = target[historyRegistryKey];
  if (!registry) {
    const watchers = new Set<() => void>();
    const notify = () => {
      for (const watcher of watchers) {
        try {
          watcher();
        } catch {}
      }
    };
    const originalPushState = Reflect.get(window.history, 'pushState') as History['pushState'];
    const originalReplaceState = Reflect.get(
      window.history,
      'replaceState',
    ) as History['replaceState'];
    const wrappedPushState: History['pushState'] = function pushState(data, unused, url) {
      Reflect.apply(originalPushState, window.history, [data, unused, url]);
      notify();
    };
    const wrappedReplaceState: History['replaceState'] = function replaceState(data, unused, url) {
      Reflect.apply(originalReplaceState, window.history, [data, unused, url]);
      notify();
    };
    registry = {
      watchers,
      restore() {
        for (const [key, wrapped, original] of [
          ['pushState', wrappedPushState, originalPushState],
          ['replaceState', wrappedReplaceState, originalReplaceState],
        ] as const) {
          try {
            if (window.history[key] === wrapped) Reflect.set(window.history, key, original);
          } catch {}
        }
        window.removeEventListener('popstate', notify);
        delete target[historyRegistryKey];
      },
    };
    try {
      window.history.pushState = wrappedPushState;
      window.history.replaceState = wrappedReplaceState;
      window.addEventListener('popstate', notify);
      target[historyRegistryKey] = registry;
    } catch (error) {
      registry.restore();
      throw error;
    }
  }
  registry.watchers.add(listener);
  return () => {
    registry?.watchers.delete(listener);
    if (registry && registry.watchers.size === 0) registry.restore();
  };
}
