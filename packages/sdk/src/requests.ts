import type { BrowserDiagnostic } from './browser/errors.js';

const failures = ['server', 'timeout', 'network'] as const;
type Failure = (typeof failures)[number];
type Subscriber = (failure: BrowserDiagnostic) => void;
interface RequestPolicy {
  prefix: string;
  codePrefix: string;
  routes: readonly string[];
}

function validSegment(part: string) {
  return /^[\w.-]+$/.test(part) && part !== '.' && part !== '..';
}

function compileRoutes({ prefix, codePrefix, routes }: RequestPolicy) {
  if (
    !prefix.startsWith('/') ||
    !prefix.endsWith('/') ||
    (prefix !== '/' && !prefix.slice(1, -1).split('/').every(validSegment)) ||
    !/^[\w-]+$/.test(codePrefix)
  )
    throw new Error('Invalid request route prefix');
  type Route = { path: string; suffix: string };
  const exact = new Map<string, Route>();
  const dynamic: { route: Route; parts: (string | null)[] }[] = [];
  const unknown = { path: prefix + '[unknown]', suffix: '' };
  const entries = routes.map((path) => {
    const parts = path.split('/').map((part) => {
      if (/^\[\w+\]$/.test(part)) return null;
      if (!validSegment(part)) throw new Error('Invalid request route template');
      return part;
    });
    const suffix = '.' + parts.map((part) => part ?? 'item').join('.');
    const route = { path: prefix + path, suffix };
    if (parts.includes(null)) dynamic.push({ route, parts });
    else exact.set(route.path, route);
    return suffix;
  });
  function code(failure: Failure, suffix: string) {
    return codePrefix + '_' + failure + suffix;
  }
  const errorCodes = [
    ...new Set(
      failures.flatMap((failure) => ['', ...entries].map((suffix) => code(failure, suffix))),
    ),
  ];
  function resolve(pathname: string) {
    if (!pathname.startsWith(prefix)) return null;
    const route = exact.get(pathname);
    if (route) return route;
    const segments = pathname.slice(prefix.length).split('/');
    const match = dynamic.find(
      ({ parts }) =>
        parts.length === segments.length &&
        parts.every((part, i) => (part === null ? !!segments[i] : part === segments[i])),
    );
    return match?.route ?? unknown;
  }
  return { resolve, code, errorCodes };
}

const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function rejectionKind(error: unknown, signal: AbortSignal | null) {
  try {
    const name = error instanceof Error || error instanceof DOMException ? error.name : '';
    if (
      name === 'TimeoutError' ||
      signal?.reason?.name === 'TimeoutError' ||
      signal?.reason?.kind === 'timeout'
    )
      return 'timeout';
    return signal?.aborted || name === 'AbortError' ? 'aborted' : 'network';
  } catch {
    return 'network';
  }
}

function failureType(kind: string, status?: number): Failure | null {
  if (kind === 'aborted') return null;
  if (status !== undefined && Number.isInteger(status) && status >= 500 && status <= 599)
    return 'server';
  if (kind === 'timeout') return 'timeout';
  return kind === 'network' && status === undefined ? 'network' : null;
}

export function createRequestErrorObserver(policy: RequestPolicy) {
  const { resolve, code, errorCodes } = compileRoutes(policy);
  const { codePrefix } = policy;
  const subscribers = new Map<symbol, Subscriber>();
  function subscribe(subscriber: Subscriber) {
    const key = Symbol();
    subscribers.set(key, subscriber);
    return () => subscribers.delete(key);
  }
  function label(input: RequestInfo | URL, method?: string) {
    if (!subscribers.size || typeof window === 'undefined') return null;
    try {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.origin !== window.location.origin) return null;
      const route = resolve(url.pathname);
      if (!route) return null;
      const verb = (method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      return {
        request: `${methods.has(verb) ? verb : 'OTHER'} ${route.path}`,
        suffix: route.suffix,
      };
    } catch {
      return null;
    }
  }
  function begin(input: RequestInfo | URL, method?: string) {
    const target = label(input, method);
    if (!target) return null;
    const current = [...subscribers.keys()];
    return (kind: string, status?: number) => {
      const failure = failureType(kind, status);
      if (!failure) return;
      const errorCode = code(failure, target.suffix);
      const reason =
        failure === 'server'
          ? `HTTP ${status}${queryReason(kind)}`
          : failure === 'timeout'
            ? 'Request timed out'
            : 'Network request failed';
      for (const key of current) {
        try {
          subscribers.get(key)?.({
            code: errorCode,
            name: 'RequestError',
            message: `${target.request} failed. ${reason}.`,
            stack: '',
            handled: true,
            operation: failure === 'server' ? `${codePrefix}.${status}` : errorCode,
          });
        } catch {
          continue;
        }
      }
    };
  }
  function observedFetch(input: RequestInfo | URL, init: RequestInit = {}) {
    const report = begin(input, init.method);
    if (!report) return fetch(input, init);
    const signal = init.signal ?? (input instanceof Request ? input.signal : null);
    return fetch(input, init).then(
      (response) => {
        if (!signal?.aborted) report('response', response.status);
        return response;
      },
      (error: unknown) => {
        report(rejectionKind(error, signal));
        throw error;
      },
    );
  }
  return { errorCodes, subscribe, begin, fetch: observedFetch };
}

function queryReason(kind: string) {
  switch (kind) {
    case 'invalid-response':
      return ' (invalid response)';
    case 'business':
      return ' (business rejection)';
    case 'configuration':
      return ' (configuration unavailable)';
    case 'timeout':
      return ' (upstream timeout)';
    default:
      return '';
  }
}
