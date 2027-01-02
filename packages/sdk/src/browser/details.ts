import type { BrowserInfo } from '../../../protocol/src/types.js';
import { setBrowserField } from '../../../protocol/src/browser-info.js';
import { permitted, read } from '../adapters.js';
import { browserViewport, readStaticBrowserContext } from '../browser-env.js';
import { browserFamily, detectOSVersion, readVersionHints } from './versions.js';
import type { CaptureContext } from '../types.js';

function snapshot(ua: string) {
  const info: BrowserInfo = {};
  const connection = read(navigator, 'connection');
  const screen = read(window, 'screen');
  const width = read(screen, 'width'),
    height = read(screen, 'height');
  if (typeof width === 'number' && typeof height === 'number')
    setBrowserField(info, 'screen', width + 'x' + height);
  setBrowserField(info, 'pixel_ratio', read(window, 'devicePixelRatio'));
  setBrowserField(info, 'browser_language', read(navigator, 'language'));
  setBrowserField(info, 'cpu_cores', read(navigator, 'hardwareConcurrency'));
  setBrowserField(info, 'device_memory_gb', read(navigator, 'deviceMemory'));
  setBrowserField(info, 'network_type', read(connection, 'type'));
  setBrowserField(info, 'effective_connection', read(connection, 'effectiveType'));
  setBrowserField(info, 'user_agent', ua);
  setBrowserField(info, 'browser_version', browserFamily(ua)?.version);
  const touch = read(navigator, 'maxTouchPoints');
  setBrowserField(info, 'os_version', detectOSVersion(ua, typeof touch === 'number' ? touch : 0));
  try {
    setBrowserField(info, 'time_zone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {}
  return info;
}

type Scope = { endpoint: string; credential?: string; environment: string };

async function fingerprint(scope: Scope, context: CaptureContext, info: BrowserInfo) {
  const { browser, os, deviceType } = context;
  const { screen, browser_language, time_zone } = info;
  if (
    !screen ||
    !browser_language ||
    !time_zone ||
    !browser ||
    browser === 'Other' ||
    !os ||
    os === 'Other' ||
    deviceType === 'unknown' ||
    deviceType === 'bot'
  )
    return;
  const { origin } = window.location;
  if (!origin || origin === 'null') return;
  const { endpoint, credential, environment } = scope;
  if (!credential) return;
  const components = [
    origin,
    endpoint,
    credential,
    environment,
    browser,
    os,
    deviceType,
    browser_language,
    time_zone,
    screen.split('x').sort(),
    info.cpu_cores,
    info.device_memory_gb,
  ];
  const buffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(components)),
  );
  return Array.from(new Uint8Array(buffer), (v) => v.toString(16).padStart(2, '0')).join('');
}

function pageDetails(scope: Scope, anonymous: boolean) {
  const raw = read(navigator, 'userAgent');
  const info = snapshot(typeof raw === 'string' && raw.length <= 2048 ? raw : '');
  const context = readStaticBrowserContext(undefined, true);
  const viewport = browserViewport();
  const versions = readVersionHints(navigator, context.browser, context.os).then((hints) => {
    if (hints.browserVersion) info.browser_version = hints.browserVersion;
    if (hints.osVersion) info.os_version = hints.osVersion;
  });
  const digest = anonymous
    ? fingerprint(scope, context, info).then((hash) => {
        if (hash) info.browser_fingerprint = hash;
      })
    : undefined;
  return {
    prepared: Promise.allSettled([versions, digest]),
    context: { viewport, browserInfo: info },
  };
}

export function createPageDeliveries(scope: () => Scope, allowed?: () => boolean) {
  const queue: Array<() => void> = [];
  let waiting: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = 0;
  function drain() {
    waiting?.abort();
    waiting = undefined;
    pending = 0;
    clearTimeout(timer);
    for (const deliver of queue.splice(0)) deliver();
  }
  function wait(prepared: Promise<unknown>) {
    if (!waiting) {
      waiting = new AbortController();
      const options = { capture: true, signal: waiting.signal };
      timer = setTimeout(drain, 100);
      window.addEventListener('pagehide', drain, options);
      document.addEventListener('freeze', drain, options);
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'hidden') drain();
        },
        options,
      );
    }
    pending++;
    const current = waiting;
    const finish = () => {
      if (current === waiting && --pending === 0) drain();
    };
    void prepared.then(finish, finish);
  }
  function submit(deliver: () => void) {
    if (waiting) queue.push(deliver);
    else deliver();
  }
  function prepare(anonymous: boolean) {
    if (!permitted(allowed)) return;
    try {
      const details = pageDetails(scope(), anonymous);
      wait(details.prepared);
      return () => (permitted(allowed) ? details.context : undefined);
    } catch {
      drain();
      return;
    }
  }
  return { submit, prepare, drain };
}
