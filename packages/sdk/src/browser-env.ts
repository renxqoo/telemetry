import { localePattern, platformPattern, referrerHostPattern } from '../../protocol/src/index.js';
import type { DeviceType, TelemetryEvent } from '../../protocol/src/types.js';
import type { BrowserPersistence, CaptureContext, QueuePersistenceAdapter } from './types.js';

const deviceStorageKey = '__oa_telemetry_device_id';
const sessionStorageKey = '__oa_telemetry_session';
const utmStorageKey = '__oa_telemetry_utm';
const queueStoragePrefix = '__oa_telemetry_q_';
const queueStorageLimit = 100;
const queueStorageCharLimit = 131072;
const defaultSessionTimeoutMs = 30 * 60 * 1000;
const utmKeys = [
  ['utm_source', 'utmSource'],
  ['utm_medium', 'utmMedium'],
  ['utm_campaign', 'utmCampaign'],
  ['utm_term', 'utmTerm'],
  ['utm_content', 'utmContent'],
] as const;

interface NavigatorWithUAData extends Navigator {
  userAgentData?: {
    mobile?: boolean;
    platform?: string;
    brands?: readonly { brand: string; version: string }[];
  };
}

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

function writeStorage(kind: 'local' | 'session', key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    const store = kind === 'local' ? window.localStorage : window.sessionStorage;
    store?.setItem(key, value);
  } catch {
    return;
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
  rotateDevice(): string | undefined;
}

export function createBrowserIdentityManager(options: {
  persistence: BrowserPersistence;
  enableDeviceId: boolean;
  sessionTimeoutMs?: number;
  now?: () => number;
}): BrowserIdentityManager {
  const timeoutMs =
    options.sessionTimeoutMs !== undefined &&
    Number.isFinite(options.sessionTimeoutMs) &&
    options.sessionTimeoutMs > 0
      ? options.sessionTimeoutMs
      : defaultSessionTimeoutMs;
  const now = options.now ?? Date.now;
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

  let session: StoredSession = { id: crypto.randomUUID(), at: now() };
  if (useStorage) {
    const raw = readStorage('session', sessionStorageKey);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<StoredSession>;
        if (
          validId(parsed.id) &&
          typeof parsed.at === 'number' &&
          Number.isFinite(parsed.at) &&
          now() - parsed.at <= timeoutMs
        ) {
          session = { id: parsed.id, at: now() };
        }
      } catch {}
    }
    writeStorage('session', sessionStorageKey, JSON.stringify(session));
  }

  return {
    getDeviceId() {
      return deviceId;
    },
    getSessionId() {
      return session.id;
    },
    touchSession() {
      const current = now();
      if (current - session.at > timeoutMs) {
        session = { id: crypto.randomUUID(), at: current };
      } else {
        session.at = current;
      }
      if (useStorage) writeStorage('session', sessionStorageKey, JSON.stringify(session));
      return session.id;
    },
    rotateSession() {
      session = { id: crypto.randomUUID(), at: now() };
      if (useStorage) writeStorage('session', sessionStorageKey, JSON.stringify(session));
      return session.id;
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
  if (/bot|crawler|spider|headlesschrome|lighthouse/i.test(ua)) return 'bot';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua)) return 'tablet';
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return 'tablet';
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return 'tablet';
  if (uaMobile === true || /Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua))
    return 'mobile';
  if (ua) return 'desktop';
  return 'unknown';
}

export function detectOS(ua: string, maxTouchPoints = 0): string | undefined {
  if (!ua) return undefined;
  const ios = /(?:iPhone|iPad|iPod).*?OS (\d+)[._](\d+)/i.exec(ua);
  if (ios) return `iOS ${ios[1]}`;
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return 'iPadOS';
  const android = /Android (\d+)/i.exec(ua);
  if (android) return `Android ${android[1]}`;
  const mac = /Mac OS X (\d+)[._](\d+)/i.exec(ua);
  if (mac) {
    const major = Number(mac[1]);
    return major >= 11 ? `macOS ${major}` : `macOS ${mac[1]}.${mac[2]}`;
  }
  const win = /Windows NT (\d+\.\d+)/i.exec(ua);
  if (win) {
    const ver = win[1];
    if (ver === '10.0') return 'Windows 10';
    if (ver === '6.3') return 'Windows 8.1';
    if (ver === '6.2') return 'Windows 8';
    if (ver === '6.1') return 'Windows 7';
    return `Windows ${ver}`;
  }
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return undefined;
}

export function detectBrowser(ua: string): string | undefined {
  if (!ua) return undefined;
  const rules: readonly [RegExp, string][] = [
    [/EdgA?\/(\d+)/, 'Edge'],
    [/EdgiOS\/(\d+)/, 'Edge'],
    [/OPR\/(\d+)/, 'Opera'],
    [/FxiOS\/(\d+)/, 'Firefox'],
    [/Firefox\/(\d+)/, 'Firefox'],
    [/CriOS\/(\d+)/, 'Chrome'],
    [/Chrome\/(\d+)/, 'Chrome'],
    [/Version\/(\d+)(?:\.\d+)*\s+(?:Mobile\/\S+\s+)?Safari\//, 'Safari'],
  ];
  for (const [pattern, name] of rules) {
    const match = pattern.exec(ua);
    if (match) return `${name} ${match[1]}`;
  }
  return undefined;
}

export function readStaticBrowserContext(explicitPlatform?: string): Partial<CaptureContext> {
  if (typeof navigator === 'undefined') return {};
  const nav = navigator as NavigatorWithUAData;
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  const touchPoints = typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0;
  const deviceType = detectDeviceType(ua, nav.userAgentData?.mobile, touchPoints);
  const os = detectOS(ua, touchPoints);
  const browser = detectBrowser(ua);
  const normalizedPlatform =
    explicitPlatform && platformPattern.test(explicitPlatform.toLowerCase())
      ? explicitPlatform.toLowerCase()
      : deviceType === 'mobile' || deviceType === 'tablet'
        ? 'mobile_web'
        : 'web';
  const rawLocale = typeof nav.language === 'string' ? nav.language.trim() : '';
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

export function extractUtmFromSearch(search: string | undefined): Partial<CaptureContext> {
  if (!search || typeof search !== 'string') return {};
  const result: Partial<CaptureContext> = {};
  try {
    const params = new URLSearchParams(search);
    for (const [paramKey, ctxKey] of utmKeys) {
      const raw = params.get(paramKey);
      if (raw && !raw.includes('\0')) {
        const trimmed = raw.trim().slice(0, 128);
        if (trimmed) result[ctxKey] = trimmed;
      }
    }
  } catch {}
  return result;
}

export interface UtmTracker {
  readCurrent(): Partial<CaptureContext>;
}

export function createUtmTracker(persistence: BrowserPersistence): UtmTracker {
  const useStorage = persistence === 'localStorage';
  let lastTouch: Partial<CaptureContext> = {};

  if (useStorage) {
    const rawUtm = readStorage('local', utmStorageKey);
    if (rawUtm) {
      try {
        const parsed = JSON.parse(rawUtm) as Record<string, unknown>;
        for (const [, ctxKey] of utmKeys) {
          const v = parsed[ctxKey];
          if (typeof v === 'string' && v && !v.includes('\0')) lastTouch[ctxKey] = v.slice(0, 128);
        }
      } catch {}
    }
  }

  function refresh(): Partial<CaptureContext> {
    if (typeof window === 'undefined') return lastTouch;
    const fromUrl = extractUtmFromSearch(window.location?.search);
    if (Object.keys(fromUrl).length > 0) {
      lastTouch = { ...fromUrl };
      if (useStorage) writeStorage('local', utmStorageKey, JSON.stringify(lastTouch));
    }
    return lastTouch;
  }

  refresh();
  return {
    readCurrent: refresh,
  };
}

export function createLocalQueueStorage(scopeKey: string): QueuePersistenceAdapter {
  const storageKey = `${queueStoragePrefix}${scopeKey}`;
  const serialized = new WeakMap<TelemetryEvent, string>();
  let previous = new Set<string>();
  const displaced = new Set<string>();
  let lastRaw: string | null = null;
  let saved: TelemetryEvent[] = [];

  function snapshot(): TelemetryEvent[] {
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

  function save(pending: readonly TelemetryEvent[]): void {
    const local = new Map(pending.map((event) => [event.id, event]));
    const merged = new Map<string, TelemetryEvent>();
    for (const id of displaced) {
      const event = local.get(id);
      if (event) merged.set(id, event);
    }
    for (const event of snapshot()) {
      if (!previous.has(event.id)) merged.set(event.id, event);
      else if (local.has(event.id)) merged.set(event.id, local.get(event.id)!);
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
      const group: TelemetryEvent[] = [];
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
    for (const event of saved) displaced.delete(event.id);
    lastRaw = parts.length ? `[${parts.join(',')}]` : null;
    if (lastRaw) writeStorage('local', storageKey, lastRaw);
    else removeStorage('local', storageKey);
  }
  return {
    load() {
      const events = snapshot();
      previous = new Set(events.map((event) => event.id));
      return events;
    },
    save,
    clear: () => save([]),
  };
}

export function readDynamicBrowserContext(
  staticContext: Partial<CaptureContext>,
  utmTracker?: UtmTracker,
): Partial<CaptureContext> {
  if (typeof window === 'undefined') return staticContext;
  const result: Partial<CaptureContext> = { ...staticContext };
  const route = currentBrowserRoute();
  if (route) result.route = route;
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
  const width = Math.round(window.innerWidth);
  const height = Math.round(window.innerHeight);
  if (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width >= 1 &&
    width <= 99999 &&
    height >= 1 &&
    height <= 99999
  ) {
    result.viewport = `${width}x${height}`;
  }
  if (utmTracker) {
    Object.assign(result, utmTracker.readCurrent());
  }
  return result;
}

export function watchPageLeave(
  onLeave: (route: string, durationMs: number, nextRoute?: string) => void,
) {
  let activeRoute = currentBrowserRoute();
  let accumulatedMs = 0;
  let visibleSince: number | null =
    typeof document === 'undefined' || document.visibilityState !== 'hidden'
      ? performance.now()
      : null;

  function flushDuration(nextRoute?: string): void {
    const now = performance.now();
    if (visibleSince !== null) {
      accumulatedMs += Math.max(0, now - visibleSince);
      visibleSince = null;
    }
    const durationMs = Math.round(accumulatedMs);
    const route = activeRoute;
    accumulatedMs = 0;
    if (route && durationMs > 0) {
      onLeave(route, durationMs, nextRoute);
    }
  }

  const onVisibility = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      if (visibleSince !== null) {
        accumulatedMs += Math.max(0, performance.now() - visibleSince);
        visibleSince = null;
      }
    } else if (visibleSince === null) {
      visibleSince = performance.now();
    }
  };

  const unwatchRoutes = watchBrowserRoutes((toRoute) => {
    flushDuration(toRoute);
    activeRoute = toRoute;
    visibleSince =
      typeof document === 'undefined' || document.visibilityState !== 'hidden'
        ? performance.now()
        : null;
  });

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  return {
    flush: () => flushDuration(),
    stop() {
      unwatchRoutes();
      if (typeof document !== 'undefined')
        document.removeEventListener('visibilitychange', onVisibility);
    },
  };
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
        if (window.history.pushState === wrappedPushState) {
          window.history.pushState = originalPushState;
        }
        if (window.history.replaceState === wrappedReplaceState) {
          window.history.replaceState = originalReplaceState;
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

export function watchBrowserRoutes(
  onChange: (toRoute: string, fromRoute: string | undefined) => void,
): () => void {
  let lastRoute = currentBrowserRoute();
  return watchBrowserNavigation(() => {
    const nextRoute = currentBrowserRoute();
    if (!nextRoute || nextRoute === lastRoute) return;
    const previous = lastRoute;
    lastRoute = nextRoute;
    onChange(nextRoute, previous);
  });
}
