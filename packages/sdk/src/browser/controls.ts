import { resolveInternalClient } from '../adapters.js';
import type { TelemetryClient, TrackProperties } from '../types.js';
import type { PropertyValue } from '../../../protocol/src/types.js';
import { getDefaultBrowserClient, pendingDefaultControls } from '../singleton.js';
export function controls(client?: Pick<TelemetryClient, 'track'> | null) {
  const target = client ?? getDefaultBrowserClient();
  if (target && 'captureError' in target) {
    const active = resolveInternalClient(target as TelemetryClient)?.browserSession?.controls;
    if (active) return active;
  }
  return pendingDefaultControls(client);
}
export interface Controls {
  vitals?: Set<() => void>;
  clicks?: import('./gestures.js').ClickSource;
  exposures: number;
  refresh?: () => void;
  capture?: (
    event: MouseEvent,
    element: Element,
    name: string,
    properties: TrackProperties,
  ) => void;
}
export function parseDataProps(element: Element): Record<string, PropertyValue> {
  const raw = element.getAttribute('data-telemetry-props');
  if (!raw || raw.length > 2048) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PropertyValue> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (count >= 24) break;
      if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
      if (typeof value === 'string') {
        out[key] = value.slice(0, 128);
        count += 1;
      } else if (
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean' ||
        value === null
      ) {
        out[key] = value;
        count += 1;
      }
    }
    return out;
  } catch {
    return {};
  }
}
