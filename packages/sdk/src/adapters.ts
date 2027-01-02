import type { CaptureContext, InternalClient, LogMethods, TelemetryClient } from './types.js';
import type { Mechanism } from '../../protocol/src/types.js';

export function forwardLogs(resolve: () => LogMethods | null): LogMethods {
  function method(key: keyof LogMethods): TelemetryClient['track'] {
    return (...args) => resolve()?.[key](...args) ?? null;
  }
  return {
    trace: method('trace'),
    debug: method('debug'),
    info: method('info'),
    warn: method('warn'),
    error: method('error'),
    fatal: method('fatal'),
  };
}

export function permitted(check?: () => boolean) {
  try {
    return check?.() === true;
  } catch {
    return false;
  }
}

export function read(value: unknown, key: PropertyKey): unknown {
  try {
    if ((typeof value === 'object' && value !== null) || typeof value === 'function')
      return Reflect.get(value, key);
  } catch {
    return undefined;
  }
  return undefined;
}

const clientsKey = Symbol.for('oneaster.telemetry.adapters.v1');
const resolversKey = Symbol.for('oneaster.telemetry.adapter-resolvers.v1');
const adapterGlobal = globalThis as typeof globalThis & {
  [clientsKey]?: WeakMap<TelemetryClient, InternalClient>;
  [resolversKey]?: WeakMap<object, () => TelemetryClient | undefined>;
};
const clients = (adapterGlobal[clientsKey] ??= new WeakMap<TelemetryClient, InternalClient>());
const resolvers = (adapterGlobal[resolversKey] ??= new WeakMap<
  object,
  () => TelemetryClient | undefined
>());

export function registerClient(client: TelemetryClient, internal: InternalClient): void {
  clients.set(client, internal);
}

export function registerClientResolver(
  wrapper: object,
  resolve: () => TelemetryClient | undefined,
): void {
  resolvers.set(wrapper, resolve);
}

export type AdaptableTelemetryClient = Pick<TelemetryClient, 'track' | 'captureError'>;

export function resolveInternalClient(
  client: AdaptableTelemetryClient,
): InternalClient | undefined {
  let current: unknown = client;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const internal = clients.get(current as TelemetryClient);
    if (internal) return internal;
    const resolver = resolvers.get(current);
    if (!resolver) return undefined;
    current = resolver();
  }
  return undefined;
}

function expectedControlFlow(error: unknown): boolean {
  if (read(error, 'name') === 'AbortError') return true;
  const digest = read(error, 'digest');
  if (typeof digest !== 'string') return false;
  if (/^NEXT_HTTP_ERROR_FALLBACK;(401|403|404)$/.test(digest)) return true;
  const parts = digest.split(';');
  return (
    parts[0] === 'NEXT_REDIRECT' &&
    ['push', 'replace'].includes(parts[1]) &&
    ['303', '307', '308'].includes(parts.at(-2) ?? '')
  );
}

export function captureAdapted(
  client: AdaptableTelemetryClient,
  error: unknown,
  context: CaptureContext | undefined,
  mechanism: Mechanism,
  handled: boolean,
): string | null {
  if (expectedControlFlow(error)) return null;
  return (
    resolveInternalClient(client)?.captureWithMechanism(error, context, mechanism, handled) ?? null
  );
}
