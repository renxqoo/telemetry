import { afterEach, expect, it, vi } from 'vitest';
import { arb, forAll, forAllAsync } from '../../../../../tests/support/property.js';
import { createBrowserClient } from '../../browser.js';
import { createBrowserErrorMonitor, type BrowserDiagnostic } from '../errors.js';
import { createRequestErrorObserver } from '../../requests.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('property: manual clients must not keep global error listeners alive after automatic capture stops', async () => {
  await forAllAsync(
    arb.array(arb.boolean(), 1, 5),
    async (flags, random) => {
      const target = new EventTarget();
      const add = vi.spyOn(target, 'addEventListener');
      const remove = vi.spyOn(target, 'removeEventListener');
      vi.stubGlobal('window', target);
      const active = [false, ...flags];
      const clients = active.map((captureGlobalErrors) =>
        createBrowserClient({
          dsn: 'https://pub_errors@collector.example/test/web',
          captureGlobalErrors,
        }),
      );
      function checkListeners() {
        for (const name of ['error', 'unhandledrejection']) {
          const attached = add.mock.calls.filter(([type]) => type === name).length;
          const detached = remove.mock.calls.filter(([type]) => type === name).length;
          expect(attached - detached).toBe(active.some(Boolean) ? 1 : 0);
        }
      }
      try {
        checkListeners();
        for (const index of random.shuffle(flags.map((_, i) => i + 1))) {
          await clients[index].close();
          active[index] = false;
          checkListeners();
        }
      } finally {
        await Promise.all(clients.map((client) => client.close()));
      }
    },
    { seed: 9746, runs: 25 },
  );
});

function diagnostic(code: string): BrowserDiagnostic {
  return { code, operation: code, message: 'Rejected', name: 'Error', stack: '', handled: true };
}

it('property: duplicate windows and rolling limits count accepted reports only across page transitions', () => {
  vi.stubGlobal('window', new EventTarget());
  const time = vi.spyOn(performance, 'now');
  forAll(
    arb.record({
      duplicateWindowMs: arb.int(1, 5000),
      windowMs: arb.int(5001, 60000),
      maxErrors: arb.int(2, 10),
    }),
    (limits) => {
      const seen: string[] = [];
      const monitor = createBrowserErrorMonitor({ limits, deliver: ({ code }) => seen.push(code) });
      function report(now: number, code: string) {
        time.mockReturnValue(now);
        monitor.report(() => diagnostic(code));
      }
      const { duplicateWindowMs, windowMs, maxErrors } = limits;
      monitor.start();
      try {
        report(0, 'first');
        monitor.suspend();
        monitor.start();
        report(duplicateWindowMs - 1, 'first');
        expect(seen).toEqual(['first']);
        report(duplicateWindowMs, 'first');
        const extra = Array.from({ length: maxErrors - 2 }, (_, i) => String(i));
        for (const code of extra) report(duplicateWindowMs, code);
        report(windowMs - 1, 'tooSoon');
        report(windowMs, 'accepted');
        report(windowMs, 'overflow');
        expect(seen).toEqual(['first', 'first', ...extra, 'accepted']);
        monitor.clear();
        monitor.start();
        report(windowMs, 'accepted');
        expect(seen).toHaveLength(maxErrors + 2);
      } finally {
        monitor.clear();
      }
    },
    { seed: 535, runs: 32 },
  );
});

it('property: raw exception text, unknown stack frames and aborts stay private for all browser error sources', () => {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  const received: BrowserDiagnostic[] = [];
  const monitor = createBrowserErrorMonitor({
    deliver: (error) => received.push(error),
    limits: { duplicateWindowMs: 5000, windowMs: 60000, maxErrors: 10 },
  });
  forAll(
    arb.string('abcdef12345', 1, 30),
    (value) => {
      received.length = 0;
      monitor.start();
      monitor.start();
      try {
        const exception = new TypeError('Failed to fetch private-' + value);
        exception.stack = 'at private-' + value;
        const emit = (error: Error) => {
          target.dispatchEvent(Object.assign(new Event('error'), { error }));
          target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: error }));
          monitor.renderError(error);
        };
        target.dispatchEvent(new Event('pagehide'));
        emit(exception);
        target.dispatchEvent(new Event('pageshow'));
        emit(new DOMException('private-' + value, 'AbortError'));
        expect(received).toHaveLength(0);
        emit(exception);
        expect(received).toMatchObject([
          {
            code: 'window_error',
            handled: false,
            message: 'Uncaught browser exception. TypeError. Network request failed',
          },
          { code: 'unhandled_rejection', handled: false },
          { code: 'render_error', handled: true },
        ]);
        expect(JSON.stringify(received)).not.toContain('private-');
        monitor.suspend();
        emit(new RangeError('private-' + value));
        expect(received).toHaveLength(3);
      } finally {
        monitor.clear();
      }
    },
    { seed: 127, runs: 15 },
  );
});

it('property: delayed HTTP errors belong only to uninterrupted observers and contain only the route template', () => {
  vi.stubGlobal('window', { location: new URL('https://site.example/') });
  const observer = createRequestErrorObserver({
    prefix: '/orders/',
    codePrefix: 'order',
    routes: ['[id]'],
  });
  forAll(
    arb.record({
      status: arb.int(500, 599),
      id: arb.string('0123456789', 1, 12),
      changes: arb.int(1, 5),
    }),
    ({ status, id, changes }) => {
      const received = vi.fn();
      let stop = observer.subscribe(received);
      const previous = [];
      try {
        for (let i = 0; i < changes; i++) {
          previous.push(observer.begin('/orders/' + id + '?private=true'));
          stop();
          stop = observer.subscribe(received);
        }
        for (const report of previous) report?.('response', status);
        observer.begin('https://unrelated.example/orders/' + id)?.('response', status);
        observer.begin('/private/' + id)?.('response', status);
        const current = observer.begin('/orders/' + id + '?private=true', 'post');
        current?.('response', status);
        expect(received).toHaveBeenCalledExactlyOnceWith({
          code: 'order_server.item',
          name: 'RequestError',
          message: `POST /orders/[id] failed. HTTP ${status}.`,
          operation: `order.${status}`,
          stack: '',
          handled: true,
        });
      } finally {
        stop();
      }
    },
    { seed: 4832, runs: 25 },
  );
});

it('property: Next.js frames keep only the exact configured HTTPS origin and public chunk coordinates', () => {
  vi.stubGlobal('window', new EventTarget());
  const received: BrowserDiagnostic[] = [];
  const monitor = createBrowserErrorMonitor({
    limits: { duplicateWindowMs: 5000, windowMs: 60000, maxErrors: 10 },
    next: { stackOrigin: 'https://app.example' },
    deliver: (error) => received.push(error),
  });
  forAll(
    arb.record({
      chunk: arb.constantFrom('turbopack-0adsds2zghnei', '0123456789abcdef', '4adsds2zghnei'),
      secret: arb.string('abcdefgh0123456', 1, 24),
      line: arb.int(1, 99999999),
    }),
    ({ chunk, secret, line }) => {
      received.length = 0;
      monitor.start();
      try {
        const path = '/_next/static/chunks/' + chunk + '.js';
        const error = new Error('private-' + secret);
        error.stack = [
          'Error: private-' + secret,
          ...[
            'https://app.example.invalid',
            'https://appXexample',
            'http://app.example',
            'https://app.example:443',
            'https://u@app.example',
          ].map((origin) => ' at private (' + origin + path + ':2:3)'),
          ' at private (https://app.example/_next/static/chunks/private-' + secret + '.js:6:7)',
          ' at private (https://app.example' + path + '?private=' + secret + ':' + line + ':4)',
          'private@https://app.example' + path + '#private-' + secret + ':4:3',
        ].join('\n');
        monitor.renderError(error);
        expect(received).toHaveLength(1);
        expect(received[0]?.stack).toBe(
          '    at ' + path + ':' + line + ':4\n    at ' + path + ':4:3',
        );
        expect(JSON.stringify(received)).not.toMatch(/private|https?:|app\.example/);
      } finally {
        monitor.clear();
      }
    },
    { seed: 6304, runs: 24 },
  );
});

it.each([
  ['invalid-response', 502, 'HTTP 502 (invalid response)', 'api.502'],
  ['business', 503, 'HTTP 503 (business rejection)', 'api.503'],
  ['configuration', 500, 'HTTP 500 (configuration unavailable)', 'api.500'],
  ['timeout', 504, 'HTTP 504 (upstream timeout)', 'api.504'],
  ['private', 599, 'HTTP 599', 'api.599'],
  ['timeout', undefined, 'Request timed out', 'api_timeout.item'],
  ['network', undefined, 'Network request failed', 'api_network.item'],
] as const)(
  'request diagnostics retain a safe cause for %s with status %s',
  (kind, status, cause, operation) => {
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), { location: new URL('https://app.example/') }),
    );
    const observer = createRequestErrorObserver({
      prefix: '/orders/',
      codePrefix: 'api',
      routes: ['[id]'],
    });
    const received: BrowserDiagnostic[] = [];
    const monitor = createBrowserErrorMonitor({
      deliver: (error) => received.push(error),
      limits: { duplicateWindowMs: 5000, windowMs: 60000, maxErrors: 10 },
      sources: [observer.subscribe],
    });
    monitor.start();
    try {
      observer.begin('/orders/private?token=private', 'post')?.(kind, status);
      expect(received).toMatchObject([
        {
          operation,
          handled: true,
          name: 'RequestError',
          message: 'POST /orders/[id] failed. ' + cause + '.',
        },
      ]);
      expect(JSON.stringify(received)).not.toContain('private');
    } finally {
      monitor.clear();
    }
  },
);
