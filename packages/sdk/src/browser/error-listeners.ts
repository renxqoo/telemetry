interface Subscriber {
  exception: (error: unknown, mechanism: 'window_error' | 'unhandled_rejection') => void;
  resource?: (target: EventTarget | null) => void;
}
interface ErrorRegistry {
  groups: Map<string | symbol, Subscriber[]>;
  remove: () => void;
}
const key = Symbol.for('oneaster.telemetry.browser.errors');

function install(target: Window): ErrorRegistry {
  const groups: ErrorRegistry['groups'] = new Map();
  function dispatch(handle: (subscriber: Subscriber) => void) {
    for (const subscribers of groups.values()) {
      try {
        handle(subscribers.at(-1)!);
      } catch {
        continue;
      }
    }
  }
  function error(event: Event) {
    if ('error' in event)
      dispatch((subscriber) => subscriber.exception(event.error, 'window_error'));
    else dispatch((subscriber) => subscriber.resource?.(event.target));
  }
  function rejection(event: PromiseRejectionEvent) {
    dispatch((subscriber) => subscriber.exception(event.reason, 'unhandled_rejection'));
  }
  const capture = { capture: true };
  target.addEventListener('error', error, capture);
  try {
    target.addEventListener('unhandledrejection', rejection);
  } catch (cause) {
    target.removeEventListener('error', error, capture);
    throw cause;
  }
  return {
    groups,
    remove() {
      target.removeEventListener('error', error, capture);
      target.removeEventListener('unhandledrejection', rejection);
    },
  };
}

export function observeBrowserErrors(scope: string | symbol, subscriber: Subscriber) {
  const target = window as Window & { [key]?: ErrorRegistry };
  const registry = (target[key] ??= install(target));
  const group = registry.groups.get(scope) ?? [];
  group.push(subscriber);
  registry.groups.set(scope, group);
  return () => {
    const index = group.indexOf(subscriber);
    if (index < 0) return;
    group.splice(index, 1);
    if (!group.length) registry.groups.delete(scope);
    if (!registry.groups.size) {
      delete target[key];
      registry.remove();
    }
  };
}
