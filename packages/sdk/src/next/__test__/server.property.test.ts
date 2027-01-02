import { NextRequest, NextResponse } from 'next/server.js';
import { afterEach, expect, it, vi } from 'vitest';
import { arb, forAll, forAllAsync } from '../../../../../tests/support/property.js';
import { decodeWireBody } from '../../../../../tests/support/wire.js';
import { createDeviceCookies } from '../../identity/server.js';
import { captureAfterResponse, ensureDeviceCookies } from '../server.js';

const schedule = vi.hoisted(() => vi.fn<(work: () => Promise<void>) => void>());
vi.mock('next/server.js', async (original) => ({
  ...(await original<typeof import('next/server.js')>()),
  after: schedule,
}));

afterEach(() => {
  schedule.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const devices = createDeviceCookies('__Host-visit', 3600);
const page = 'https://shop.example/products';

it('property: prefetch markers in mixed purpose lists never issue credentials or change caching', () => {
  forAll(arb.constantFrom('purpose', 'sec-purpose'), (name, random) => {
    const marker = 'prefetch'
      .split('')
      .map((char) => (random.bool() ? char.toUpperCase() : char))
      .join('');
    const value = random
      .shuffle(['navigate', marker, 'prerender'])
      .join(random.pick([', ', ';', ' , ']));
    const request = new NextRequest(page, { headers: { [name]: value } });
    const response = NextResponse.next({ headers: { 'cache-control': 'public' } });
    ensureDeviceCookies(request, response, devices);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('public');
    request.headers.set(name, 'navigate');
    ensureDeviceCookies(request, response, devices);
    expect(response.cookies.getAll()).toHaveLength(2);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    for (const cookie of response.cookies.getAll()) request.cookies.set(cookie.name, cookie.value);
    expect(devices.read(request.cookies)).toEqual(response.cookies.get('__Host-visit')?.value);
    const returning = NextResponse.next();
    ensureDeviceCookies(request, returning, devices);
    expect(returning.headers.has('set-cookie')).toBe(false);
  });
});

it('property: redirects, failed responses and non-GET requests never issue devices', () => {
  for (const status of [200, 204, 307, 404, 500]) {
    for (const method of ['GET', 'HEAD', 'POST']) {
      const request = new NextRequest(page, { method });
      const response = new NextResponse(null, { status });
      ensureDeviceCookies(request, response, devices);
      expect(response.cookies.getAll()).toHaveLength(status === 200 && method === 'GET' ? 2 : 0);
    }
  }
});

const options = {
  dsn: 'https://test_write_token@telemetry.example.com/production/web',
  errorCodes: ['unavailable'],
};
const diagnostic = {
  name: 'ReadError',
  message: 'Service unavailable',
  code: 'unavailable',
  operation: 'content.read',
};

it('property: each deferred diagnostic sends its own snapshot without unrelated fields or stack data', async () => {
  const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }));
  vi.stubGlobal('fetch', request);
  await forAllAsync(
    arb.record({
      id: arb.int(1, 50000),
      trafficType: arb.constantFrom('automated' as const, 'test' as const, 'internal' as const),
    }),
    async ({ id, trafficType }) => {
      const issue = {
        ...diagnostic,
        operation: 'content.read.' + id,
        stack: 'Error\n    at private (https://private.test/file.js:1:2)',
        secret: 'private',
      };
      const source = { ...options, trafficType };
      captureAfterResponse(source, issue);
      source.trafficType = trafficType === 'test' ? 'internal' : 'test';
      issue.operation = 'content.private';
      issue.message = 'private';
      expect(request).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledOnce();
      await schedule.mock.calls[0]![0]();
      expect(request).toHaveBeenCalledOnce();
      const body = decodeWireBody(request.mock.calls[0]![1]);
      expect(body).not.toMatch(/private|test_write_token/);
      expect(JSON.parse(body).events).toMatchObject([
        {
          properties: { operation: 'content.read.' + id, traffic_type: trafficType },
          error: {
            type: 'ReadError',
            code: 'unavailable',
            safe_message: 'Service unavailable',
            handled: true,
            frames: [],
          },
        },
      ]);
      schedule.mockClear();
      request.mockClear();
    },
    { runs: 10 },
  );
});

it('scheduling failures are isolated and a blocked transport is cancelled before after completes', async () => {
  schedule.mockImplementationOnce(() => {
    throw new Error('outside request');
  });
  expect(() => captureAfterResponse(options, diagnostic)).not.toThrow();
  schedule.mockClear();
  vi.useFakeTimers();
  let aborted = false;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(
      (_, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    ),
  );
  captureAfterResponse(options, diagnostic);
  const finished = schedule.mock.calls[0]![0]();
  await vi.advanceTimersByTimeAsync(1000);
  await finished;
  expect(aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('property: document timing is fresh for both new and returning devices, without replacing existing metrics', () => {
  vi.useFakeTimers();
  const request = new NextRequest(page, { headers: { 'sec-fetch-dest': 'document' } });
  forAll(arb.int(1, 86400000), (elapsed) => {
    vi.setSystemTime(Date.UTC(2026, 11, 31) + elapsed);
    const response = NextResponse.next({
      headers: { 'server-timing': 'db;dur=5', 'cache-control': 'private, no-cache' },
    });
    const returning = devices.read(request.cookies);
    ensureDeviceCookies(request, response, devices);
    expect(response.headers.get('server-timing')).toBe(
      `db;dur=5, oneaster-clock;desc="${Date.now()}"`,
    );
    expect(response.cookies.getAll()).toHaveLength(returning ? 0 : 2);
    for (const cookie of response.cookies.getAll()) request.cookies.set(cookie.name, cookie.value);
  });
  const other: HeadersInit[] = [
    { 'sec-fetch-dest': 'document', rsc: '1' },
    { 'sec-fetch-dest': 'document', purpose: 'prefetch' },
    { 'sec-fetch-dest': 'image' },
  ];
  for (const headers of other) {
    const response = NextResponse.next({ headers: { 'cache-control': 'private, no-cache' } });
    ensureDeviceCookies(new NextRequest(page, { headers }), response, devices);
    expect(response.headers.has('server-timing')).toBe(false);
  }
});

it.each([undefined, 'private', 'public, max-age=600', 'private, no-cache', 'no-store'])(
  'property: returning devices preserve cache policy %s and only fresh documents get timing',
  (cache) => {
    const request = new NextRequest(page, { headers: { 'sec-fetch-dest': 'document' } });
    for (const cookie of devices.issue()) request.cookies.set(cookie.name, cookie.value);
    const response = NextResponse.next();
    if (cache) response.headers.set('cache-control', cache);
    ensureDeviceCookies(request, response, devices);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.get('cache-control')).toBe(cache ?? null);
    expect(response.headers.has('server-timing')).toBe(
      cache === 'private, no-cache' || cache === 'no-store',
    );
  },
);
