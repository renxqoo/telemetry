import { observeBrowserErrors } from './error-listeners.js';

const sources = {
  window_error: 'Uncaught browser exception',
  unhandled_rejection: 'Unhandled promise rejection',
  render_error: 'Page rendering failed',
} as const;

export const browserErrorCodes = [...Object.keys(sources), 'script_load', 'stylesheet_load'];

export interface BrowserDiagnostic {
  code: string;
  message: string;
  name: string;
  stack: string;
  operation: string;
  handled: boolean;
}

type Report = (error: BrowserDiagnostic) => void;
interface MonitorOptions {
  deliver: Report;
  limits: { duplicateWindowMs: number; windowMs: number; maxErrors: number };
  next?: { stackOrigin: string };
  sources?: readonly ((report: Report) => () => void)[];
}

const names = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'DOMException',
  'TimeoutError',
  'ChunkLoadError',
]);
function runtimeReason(message: string) {
  if (/Cannot read propert(?:y|ies) of undefined|undefined is not an object/i.test(message))
    return 'Cannot read a property of undefined';
  if (/Cannot read propert(?:y|ies) of null|null is not an object/i.test(message))
    return 'Cannot read a property of null';
  if (/is not a function/i.test(message)) return 'Value is not a function';
  if (/is not defined/i.test(message)) return 'Reference is not defined';
  if (
    /Loading chunk .* failed|dynamically imported module|Importing a module script failed/i.test(
      message,
    )
  )
    return 'JavaScript module failed to load';
  if (/Failed to fetch|NetworkError when attempting to fetch/i.test(message))
    return 'Network request failed';
  if (/JSON\.parse|not valid JSON|unexpected end of JSON/i.test(message))
    return 'JSON parsing failed';
  if (/Maximum call stack size exceeded|too much recursion/i.test(message))
    return 'Call stack limit exceeded';
  if (/hydration failed/i.test(message)) return 'Hydration failed';
  const react = /^Minified React error #(\d{1,3})\b/.exec(message);
  return react ? `React error #${react[1]}` : '';
}

function nextStack(stack: string, origin: string) {
  const frames: string[] = [];
  for (const raw of stack.slice(0, 16384).split('\n').slice(0, 32)) {
    const match =
      /(?:^|[(@ ])(https:\/\/[^/\s]+)(\/_next\/static\/chunks\/(?:(?:turbopack-)?[0-4][a-z0-9_~-]{12}|[a-f0-9]{16})\.js)(?:[?#][^\s)]*)?:(\d{1,8}):(\d{1,8})\)?$/.exec(
        raw.trim(),
      );
    if (match?.[1] === origin) frames.push(`    at ${match[2]}:${match[3]}:${match[4]}`);
    if (frames.length === 12) break;
  }
  return frames.join('\n');
}

const staticScriptPath = /^\/_next\/static\/[a-zA-Z0-9_./~-]{1,200}\.m?js$/;
const staticStylesheetPath = /^\/_next\/static\/[a-zA-Z0-9_./~-]{1,200}\.css$/;

function nextResourceMessage(kind: 'script' | 'stylesheet', path: string) {
  if (kind === 'stylesheet')
    return staticStylesheetPath.test(path) ? 'Next.js stylesheet failed to load' : null;
  if (!staticScriptPath.test(path)) return null;
  return path.endsWith('.mjs')
    ? 'Next.js module script failed to load'
    : 'Next.js JavaScript bundle failed to load';
}

function exception(
  code: keyof typeof sources,
  value: unknown,
  next: MonitorOptions['next'],
): BrowserDiagnostic | null {
  let name = 'Error';
  let stack = '';
  let reason = '';
  try {
    if (value instanceof Error || value instanceof DOMException) {
      const { name: type, stack: frames } = value;
      if (type === 'AbortError') return null;
      if (names.has(type)) name = type;
      const { message } = value;
      if (typeof message === 'string') reason = runtimeReason(message.slice(0, 1024));
      if (next && typeof frames === 'string') stack = nextStack(frames, next.stackOrigin);
    }
  } catch {
    return null;
  }
  const location = stack.split('\n', 1)[0].trim();
  const message = [sources[code], name, reason, location].filter(Boolean).join('. ');
  return { code, name, message, stack, operation: code, handled: code === 'render_error' };
}

function resourceFailure(target: EventTarget | null) {
  let raw: string | null;
  let kind: 'script' | 'stylesheet';
  if (target instanceof HTMLScriptElement) {
    raw = target.getAttribute('src');
    kind = 'script';
  } else if (target instanceof HTMLLinkElement && target.relList.contains('stylesheet')) {
    raw = target.getAttribute('href');
    kind = 'stylesheet';
  } else return null;
  if (!raw?.trim()) return null;
  const url = new URL(raw, window.location.href);
  if (url.username || url.password || url.origin !== window.location.origin) return null;
  const message = nextResourceMessage(kind, url.pathname);
  if (!message) return null;
  const code = `${kind}_load`;
  return { code, operation: code, message, name: 'ResourceError', handled: false, stack: '' };
}

function safely(run: () => void) {
  try {
    run();
  } catch {
    return;
  }
}

function createDiagnosticHistory({
  duplicateWindowMs,
  windowMs,
  maxErrors,
}: MonitorOptions['limits']) {
  if (
    ![duplicateWindowMs, windowMs, maxErrors].every((n) => Number.isSafeInteger(n) && n > 0) ||
    duplicateWindowMs > windowMs
  )
    throw new Error('Invalid browser error limits');
  let recent: { time: number; key: string }[] = [];
  return (error: BrowserDiagnostic) => {
    const time = performance.now();
    const key = JSON.stringify([
      error.code,
      error.operation,
      error.message,
      error.name,
      error.stack.split('\n', 1)[0],
    ]);
    recent = recent.filter((entry) => time - entry.time < windowMs);
    if (
      recent.length >= maxErrors ||
      recent.some((entry) => entry.key === key && time - entry.time < duplicateWindowMs)
    )
      return false;
    recent.push({ time, key });
    return true;
  };
}

export function createBrowserErrorMonitor(options: MonitorOptions) {
  const teardown: (() => void)[] = [];
  let accept = createDiagnosticHistory(options.limits);
  let current: Report | undefined;
  let hidden = false;

  function suspend() {
    current = undefined;
    for (const stop of teardown.splice(0)) safely(stop);
  }
  function start() {
    if (current || typeof window === 'undefined') return;
    hidden = false;
    const deliver: Report = (error) => {
      if (current === deliver && !hidden)
        safely(() => {
          if (accept(error)) options.deliver(error);
        });
    };
    current = deliver;
    const target = window;
    function hide() {
      hidden = true;
    }
    function show() {
      hidden = false;
    }
    try {
      teardown.push(
        observeBrowserErrors(Symbol(), {
          exception(error, mechanism) {
            const diagnostic = exception(mechanism, error, options.next);
            if (diagnostic) deliver(diagnostic);
          },
          resource(element) {
            if (!options.next) return;
            const diagnostic = resourceFailure(element);
            if (diagnostic) deliver(diagnostic);
          },
        }),
      );
      target.addEventListener('pagehide', hide, true);
      teardown.push(() => target.removeEventListener('pagehide', hide, true));
      target.addEventListener('pageshow', show);
      teardown.push(() => target.removeEventListener('pageshow', show));
      for (const subscribe of options.sources ?? []) teardown.push(subscribe(deliver));
    } catch {
      suspend();
    }
  }
  function report(read: () => BrowserDiagnostic | null | Promise<BrowserDiagnostic | null>) {
    const deliver = current;
    if (!deliver || hidden) return;
    safely(() => {
      const result = read();
      if (result instanceof Promise) {
        void result
          .then((diagnostic) => {
            if (diagnostic) deliver(diagnostic);
          })
          .catch(() => {});
      } else if (result) deliver(result);
    });
  }
  return {
    start,
    suspend,
    clear() {
      suspend();
      accept = createDiagnosticHistory(options.limits);
    },
    report,
    renderError: (error: unknown) => report(() => exception('render_error', error, options.next)),
  };
}
