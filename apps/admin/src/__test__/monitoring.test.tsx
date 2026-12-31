import { arb, samples } from '../../../../tests/support/property.js';
import { afterEach, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import type { ContextType } from 'react';
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import { page } from 'vitest/browser';
import { Context } from '../common';
import { Dependencies } from '../dashboard';
import { Traces } from '../explore';
import type { Row } from '../model';

const host = document.createElement('div');
let cleanup: () => void;
afterEach(() => cleanup());
function show({
  view = 'traces',
  service = '',
  permissions = ['read:traces'],
  filters = {},
  services = [],
  traceId = 'a'.repeat(32),
  bounds = [5, 25, 50],
}: {
  view?: string;
  service?: string;
  permissions?: string[];
  filters?: Row;
  services?: Row[];
  traceId?: string;
  bounds?: number[];
} = {}) {
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  document.body.appendChild(host);
  cleanup = () => {
    root.unmount();
    client.clear();
    host.remove();
  };
  const result: { page?: string; filters?: Row; service: string; requests: string[] } = {
    service,
    requests: [],
  };
  const operation = {
    name: 'GET /items',
    service: 'api',
    span_count: 3,
    span_error_count: 1,
    p50_ms: 20,
    p95_ms: 45,
    p99_ms: 49,
  };
  const data = {
    'monitoring/overview': { totals: services[0] ?? operation, services, series: [] },
    'monitoring/operations': {
      items: [operation],
      totals: { ...operation, buckets: [0, 1, 2, 0] },
      bounds_ms: bounds,
      series: [],
    },
    'monitoring/dependencies': {
      items: [
        {
          caller: 'web',
          callee: 'api',
          span_count: 3,
          span_error_count: 1,
          trace_id: traceId,
        },
      ],
      missing_parents: 1,
    },
    spans: { items: [] },
  };
  const workspace = {
    project: { id: 'p', services: services.map((s) => s.service), permissions },
    session: { id: 's' },
    scope: { environment: 'test', service },
    range: { from: '2026-01-01T00:00:00Z', to: '2026-01-01T01:00:00Z' },
    environment: 'test',
    page: view,
    can: (p: string) => permissions.includes(p),
    service,
    filters,
    select: (s: string) => {
      result.service = s;
    },
    go: (p: string, f: Row) => {
      result.page = p;
      result.filters = f;
    },
    request: async (path: keyof typeof data) => {
      result.requests.push(path);
      return data[path];
    },
  };
  root.render(
    <QueryClientProvider client={client}>
      <Context.Provider value={workspace as unknown as ContextType<typeof Context>}>
        {view === 'dependencies' ? <Dependencies /> : <Traces />}
      </Context.Provider>
    </QueryClientProvider>,
  );
  return result;
}
const button = (name: string) => page.getByRole('button', { name, exact: true });
it.each([
  ['2', '25000001', '50000000', 'p95_ms'],
  ['0', '1', '1000000', 'error_count'],
  ['1', '999999', '999999', 'count'],
  ...samples(6231, 9, (rng) => {
    const lo = arb.bigInt(0n, 18446744073709551615n)(rng);
    const hi = arb.bigInt(lo, 18446744073709551615n)(rng);
    return [
      String(rng.int(0, 2)),
      String(lo),
      String(hi),
      rng.pick(['count', 'p95_ms', 'error_count']),
    ] as const;
  }),
] as const)(
  'operation drilldown retains status %s, nanosecond bounds %s–%s and ranking %s',
  async (status_code, min_duration_ns, max_duration_ns, sort) => {
    const filters = { status_code, min_duration_ns, max_duration_ns, sort };
    const result = show({ filters: { ...filters } });
    await button('GET /items').click();
    expect(result.service).toBe('api');
    expect(result.filters).toEqual({ ...filters, name: 'GET /items' });
    expect(result.requests).not.toContain('monitoring/overview');
  },
);
it.each(['a'.repeat(32), ...samples(6241, 3, arb.hex(32, true, false))])(
  'the filtered service dependency opens both authorized sides of trace %s',
  async (traceId) => {
    const result = show({ view: 'dependencies', service: 'web', traceId });
    await page.getByRole('button', { name: /次调用/ }).click();
    expect(result.service).toBe('');
    expect(result.page).toBe('traces');
    expect(result.filters?.trace_id).toBe(traceId);
  },
);
it.each([
  { service: 'web', count: 12 },
  ...samples(6232, 4, (rng) => ({ service: 'web-' + arb.hex(8)(rng), count: rng.int(1, 500) })),
])(
  'event-only service $service leads to permitted records instead of an inaccessible trace view',
  async ({ service, count }) => {
    const result = show({
      view: 'services',
      permissions: ['read:events'],
      services: [{ service, event_count: count }],
    });
    await page.getByRole('button', { name: new RegExp(service) }).click();
    expect(result.page).toBe('events');
    expect(result.service).toBe(service);
    expect(host.textContent).not.toContain('Span');
    expect(result.requests).toEqual(['monitoring/overview']);
  },
);
it.each([
  { fast: 4, slow: 28, sparse: 700 },
  ...samples(
    6233,
    4,
    arb.record({ fast: arb.int(1, 15), slow: arb.int(16, 90), sparse: arb.int(500, 990) }),
  ),
])(
  'compares services without ranking sparse latency $sparse as zero and retains the complete table',
  async ({ fast, slow, sparse }) => {
    show({
      view: 'services',
      services: [
        { service: 'unknown', span_count: 1, span_error_count: 1, p95_ms: sparse },
        { service: 'fast', span_count: 10, span_error_count: 3, p95_ms: fast },
        { service: 'slow', span_count: 5, span_error_count: 0, p95_ms: slow },
      ],
    });
    const names = () =>
      Array.from(host.querySelectorAll('[aria-label="服务对比"] button')).map(
        (b) => b.textContent?.split('·')[0],
      );
    await expect.poll(() => names().length, { timeout: 1600 }).toBe(3);
    expect(names()[0]).toContain('slow');
    expect(host.querySelector('[aria-label="服务对比"]')?.textContent).not.toContain(
      String(sparse),
    );
    await page.getByLabelText('对比指标').selectOptions('failed_rate');
    expect(names()[0]).toContain('unknown');
    await button('完整表格').click();
    await expect.element(button('按P95 / ms排序').first()).toBeVisible();
    expect(host.querySelector('tbody')?.textContent).toContain('unknown');
    expect(host.querySelector('tbody')?.textContent).not.toContain(String(sparse));
  },
);
it.each([
  { ms: 25, ns: 1, end: 50 },
  ...samples(6234, 6, (rng) => {
    const ms = rng.int(0, 1000000);
    return { ms, ns: rng.int(1, 999999), end: ms + rng.int(1, 100) };
  }),
])(
  'millisecond input $ms preserves nanosecond boundaries and rejects reversed bounds before navigation',
  async ({ ms, ns, end }) => {
    const result = show();
    await button('更多筛选').click();
    const lower = page.getByLabelText('最短耗时 / ms', { exact: true });
    const upper = page.getByLabelText('最长耗时 / ms', { exact: true });
    await lower.fill(ms + '.' + String(ns).padStart(6, '0'));
    await upper.fill(String(ms));
    await button('查询').click();
    await expect.element(page.getByText('最短耗时不能大于最长耗时')).toBeVisible();
    expect(result.page).toBeUndefined();
    await upper.fill(String(end));
    await button('查询').click();
    expect(result.filters).toEqual({
      min_duration_ns: String(ms * 1000000 + ns),
      max_duration_ns: String(end * 1000000),
    });
  },
);
it.each([
  { lo: 25, hi: 50, status: '2' },
  ...samples(6242, 5, (rng) => {
    const lo = rng.int(6, 49);
    return { lo, hi: lo + rng.int(1, 100), status: String(rng.int(0, 2)) };
  }),
])('histogram ($lo, $hi] preserves status $status', async ({ lo, hi, status }) => {
  const result = show({ filters: { status_code: status }, bounds: [5, lo, hi] });
  await page
    .getByRole('button', { name: new RegExp('大于 ' + lo + ' ms，至多 ' + hi + ' ms') })
    .click();
  expect(result.filters).toEqual({
    status_code: status,
    min_duration_ns: String(BigInt(lo) * 1000000n + 1n),
    max_duration_ns: String(BigInt(hi) * 1000000n),
  });
});
