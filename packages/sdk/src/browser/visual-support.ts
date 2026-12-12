import { resolveInternalClient } from '../adapters.js';
import type { BrowserClient } from '../types.js';

const privateArea =
  '[data-telemetry-ignore],[data-telemetry-mask],[data-telemetry-sensitive],[contenteditable],[autocomplete],[hidden],[inert],[role="textbox"],[role="combobox"],[role="searchbox"],input,textarea,select,option,fieldset,output,datalist,label,iframe,object,embed,script,style,noscript,template,head';
export const selectorPattern = /^[.#]?[A-Za-z][A-Za-z0-9_-]*$/;

export function eligible(target: EventTarget | null, allowForm = false): target is Element {
  return (
    target instanceof Element &&
    target.isConnected &&
    target.ownerDocument === document &&
    !target.shadowRoot &&
    !target.tagName.includes('-') &&
    !target.closest(privateArea) &&
    ((allowForm && target.tagName === 'FORM') || !target.closest('form,[role="form"]'))
  );
}

export function limit(value: number, min: number, max: number) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('Invalid interaction threshold');
  return value;
}

export function pluginSession(client: BrowserClient, key: string) {
  const session = resolveInternalClient(client)?.browserSession;
  if (
    typeof document === 'undefined' ||
    typeof window === 'undefined' ||
    !session?.plugins ||
    !client.isEnabled()
  )
    throw new Error('An active browser client is required');
  if (session.plugins.has(key)) throw new Error('Interaction plugin already running');
  const plugins = session.plugins;
  const controller = new AbortController();
  function stop() {
    if (controller.signal.aborted) return;
    plugins.delete(key);
    controller.abort();
  }
  session.plugins.set(key, stop);
  return { session, signal: controller.signal, stop };
}
