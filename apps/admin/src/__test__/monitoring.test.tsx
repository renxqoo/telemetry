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
}: {
  view?: string;
  service?: string;
  permissions?: string[];
  filters?: Row;
  services?: Row[];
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
      bounds_ms: [5, 25, 50],
      series: [],
    },
    'monitoring/dependencies': {
      items: [
        {
          caller: 'web',
          callee: 'api',
          span_count: 3,
          span_error_count: 1,
          trace_id: 'a'.repeat(32),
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
] as const)(
  'operation drilldown retains status %s, nanosecond bounds and ranking',
  async (status_code, min_duration_ns, max_duration_ns, sort) => {
    const filters = { status_code, min_duration_ns, max_duration_ns, sort };
    const result = show({ filters: { ...filters } });
    await button('GET /items').click();
    expect(result.service).toBe('api');
    expect(result.filters).toEqual({ ...filters, name: 'GET /items' });
    expect(result.requests).not.toContain('monitoring/overview');
  },
);
it('the filtered service dependency opens both authorized sides of the example trace', async () => {
  const result = show({ view: 'dependencies', service: 'web' });
  await page.getByRole('button', { name: /次调用/ }).click();
  expect(result.service).toBe('');
  expect(result.page).toBe('traces');
  expect(result.filters?.trace_id).toBe('a'.repeat(32));
});
it('event-only services lead to permitted records instead of an inaccessible trace view', async () => {
  const result = show({
    view: 'services',
    permissions: ['read:events'],
    services: [{ service: 'web', event_count: 12 }],
  });
  await page.getByRole('button', { name: /web/ }).click();
  expect(result.page).toBe('events');
  expect(result.service).toBe('web');
  expect(host.textContent).not.toContain('Span');
  expect(result.requests).toEqual(['monitoring/overview']);
});
it('compares services without ranking sparse latency as zero and retains the complete table', async () => {
  show({
    view: 'services',
    services: [
      { service: 'unknown', span_count: 1, span_error_count: 1, p95_ms: 700 },
      { service: 'fast', span_count: 10, span_error_count: 3, p95_ms: 4 },
      { service: 'slow', span_count: 5, span_error_count: 0, p95_ms: 28 },
    ],
  });
  const names = () =>
    Array.from(host.querySelectorAll('[aria-label="服务对比"] button')).map(
      (b) => b.textContent?.split('·')[0],
    );
  await expect.poll(() => names().length, { timeout: 1600 }).toBe(3);
  expect(names()[0]).toContain('slow');
  expect(host.querySelector('[aria-label="服务对比"]')?.textContent).not.toContain('700');
  await page.getByLabelText('对比指标').selectOptions('failed_rate');
  expect(names()[0]).toContain('unknown');
  await button('完整表格').click();
  await expect.element(button('按P95 / ms排序').first()).toBeVisible();
  expect(host.querySelector('tbody')?.textContent).toContain('unknown');
  expect(host.querySelector('tbody')?.textContent).not.toContain('700');
});
it('millisecond input preserves nanosecond boundaries and rejects reversed bounds before navigation', async () => {
  const result = show();
  await button('更多筛选').click();
  const lower = page.getByLabelText('最短耗时 / ms', { exact: true });
  const upper = page.getByLabelText('最长耗时 / ms', { exact: true });
  await lower.fill('25.000001');
  await upper.fill('25');
  await button('查询').click();
  await expect.element(page.getByText('最短耗时不能大于最长耗时')).toBeVisible();
  expect(result.page).toBeUndefined();
  await upper.fill('50');
  await button('查询').click();
  expect(result.filters).toEqual({ min_duration_ns: '25000001', max_duration_ns: '50000000' });
});
it('selecting a histogram interval includes the upper edge only and preserves status', async () => {
  const result = show({ filters: { status_code: '2' } });
  await page.getByRole('button', { name: /大于 25 ms，至多 50 ms/ }).click();
  expect(result.filters).toEqual({
    status_code: '2',
    min_duration_ns: '25000001',
    max_duration_ns: '50000000',
  });
});
