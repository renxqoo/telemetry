import type { BrowserClient } from './types.js';

interface DefaultSlot {
  client?: BrowserClient;
  pendingUserId?: string;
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
    state.pendingUserId = undefined;
    client.identify(pending);
  }
}

export function setPendingDefaultUser(id: string | null): void {
  const state = slot();
  state.pendingUserId = id ?? undefined;
}
