import type { BrowserClient, TrackProperties } from './types.js';

interface DefaultSlot {
  client?: BrowserClient;
  pendingUserId?: string;
  pendingTraits?: TrackProperties;
}

const defaultSlotKey = Symbol.for('oneaster.telemetry.default.browser.v1');

function slot(): DefaultSlot {
  const target = globalThis as typeof globalThis & { [defaultSlotKey]?: DefaultSlot };
  return (target[defaultSlotKey] ??= {});
}

export function getDefaultBrowserClient(): BrowserClient | null {
  const client = slot().client;
  if (!client || client.getDiagnostics().state === 'closed') return null;
  return client;
}

export function setDefaultBrowserClient(client: BrowserClient | undefined): void {
  const state = slot();
  state.client = client;
  if (client && state.pendingUserId !== undefined) {
    const pending = state.pendingUserId;
    const pendingTraits = state.pendingTraits;
    state.pendingUserId = undefined;
    state.pendingTraits = undefined;
    client.identify(pending, pendingTraits);
  }
}

export function setPendingDefaultUser(id: string | null, traits?: TrackProperties): void {
  const state = slot();
  state.pendingUserId = id ?? undefined;
  state.pendingTraits = id !== null && traits ? { ...traits } : undefined;
}
