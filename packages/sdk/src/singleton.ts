import { registerClientResolver } from './adapters.js';
import type { Controls } from './browser/controls.js';
import type { BrowserClient, DefaultTelemetry } from './types.js';

interface DefaultSlot {
  client?: BrowserClient;
  pendingUserId?: string;
  pendingControls?: Controls;
  facades?: WeakSet<object>;
}

const defaultSlotKey = Symbol.for('oneaster.telemetry.default.browser.v1');

function slot(): DefaultSlot {
  const target = globalThis as typeof globalThis & { [defaultSlotKey]?: DefaultSlot };
  return (target[defaultSlotKey] ??= {});
}

export function registerDefaultBrowserFacade(client: DefaultTelemetry) {
  const state = slot();
  (state.facades ??= new WeakSet()).add(client);
  registerClientResolver(client, () => getDefaultBrowserClient() ?? undefined);
}

export function pendingDefaultControls(client?: object | null) {
  const state = slot();
  if (client && !state.facades?.has(client)) return;
  return (state.pendingControls ??= { exposures: 0 });
}

export function getDefaultBrowserClient(): BrowserClient | null {
  const client = slot().client;
  if (!client || client.getDiagnostics().state === 'closed') return null;
  return client;
}

export function setDefaultBrowserClient(client: BrowserClient | undefined): void {
  const state = slot();
  state.client = client;
  if (client) state.pendingControls = undefined;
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
