import { useSyncExternalStore } from 'react';
import { catalogs, type Locale, type MessageKey } from './messages';

const storageKey = 'telemetry_admin_locale';
const listeners = new Set<() => void>();

function readInitialLocale(): Locale {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null;
    if (saved === 'en-US' || saved === 'zh-CN') return saved;
  } catch {}
  return 'zh-CN';
}

let currentLocale: Locale = readInitialLocale();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale): void {
  if (next === currentLocale) return;
  currentLocale = next;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, next);
  } catch {}
  for (const listener of listeners) listener();
}

export function toggleLocale(): Locale {
  const next: Locale = currentLocale === 'zh-CN' ? 'en-US' : 'zh-CN';
  setLocale(next);
  return next;
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getLocale,
    () => 'zh-CN' as Locale,
  );
}

export function t(
  key: MessageKey,
  vars?: Record<string, string | number>,
  locale: Locale = currentLocale,
): string {
  let template = catalogs[locale][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}
