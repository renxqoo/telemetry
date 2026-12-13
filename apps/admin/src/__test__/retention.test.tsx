import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Context, type Workspace } from '../common';
import { Analytics, BehaviorReport } from '../analytics';
import { retentionCells } from '../retention';

it('marks a Singapore month in progress at local midnight and treats a cutoff exactly on the boundary as complete', () => {
  const data = {
    observed_at: '2026-02-28T16:00:00Z',
    available_from: '2026-01-31T16:00:00Z',
    cohorts: [
      { cohort_day: '2026-02-01', cohort_size: 10, retained: [2, 0, 0], rates: [0.2, 0, 0] },
    ],
  };
  const config = { granularity: 'month', time_zone: 'Asia/Singapore' };
  expect(retentionCells(data, config)[0].cells.map((c) => c.state)).toEqual(['', '观察中', '—']);
  expect(
    retentionCells({ ...data, available_from: '2026-01-31T16:00:00.001Z' }, config)[0].cells[0]
      .state,
  ).toBe('不完整');
});
it('does not report incomplete or future retention as zero or allow those cells to drill into a member list', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host),
    client = new QueryClient();
  const scope = {
    session: { id: 'm' },
    project: { id: 'p', services: ['web'] },
    environment: 'test',
    scope: { environment: 'test' },
    range: { from: '2026-12-08T00:00:00Z', to: '2026-12-13T08:00:00Z' },
    can: () => true,
    page: 'retention',
    filters: { tab: 'retention', analysis: { cohort_event: 'visit', periods: 3 } },
    request: async (path: string, q: { time_zone?: string }) =>
      path === 'analytics/catalog'
        ? { events: { visit: {}, buy: {} } }
        : {
            observed_at: '2026-12-13T12:00:00Z',
            available_from: '2026-12-08T12:00:00Z',
            time_zone: q.time_zone,
            cohorts: [
              {
                cohort_day: '2026-12-08',
                cohort_size: 6,
                retained: [1, 0, 0, 0],
                rates: [0.1667, 0, 0, 0],
              },
              {
                cohort_day: '2026-12-11',
                cohort_size: 4,
                retained: [2, 0, 0, 0],
                rates: [0.5, 0, 0, 0],
              },
            ],
          },
  } as unknown as Workspace;
  try {
    root.render(
      <QueryClientProvider client={client}>
        <Context.Provider value={scope}>
          <Analytics />
        </Context.Provider>
      </QueryClientProvider>,
    );
    await expect.poll(() => host.textContent).toContain('执行查询');
    expect(host.querySelector<HTMLSelectElement>('[aria-label="回访事件"]')?.value).toBe('visit');
    expect(host.querySelector<HTMLSelectElement>('[aria-label="建组方式"]')?.value).toBe('every');
    expect(host.querySelector<HTMLInputElement>('input[list="zone-list"]')?.value).toBe('UTC');
    Array.from(host.querySelectorAll('button'))
      .find((b) => b.textContent === '执行查询')!
      .click();
    await expect.poll(() => host.querySelectorAll('tbody tr').length).toBe(2);
    const rows = host.querySelectorAll('tbody tr');
    expect(rows[0].textContent).toContain('不完整');
    expect(rows[1].textContent).toContain('50.00%');
    expect(rows[1].textContent).toContain('0.00%');
    expect(rows[1].textContent).toContain('观察中');
    expect(rows[1].lastElementChild?.textContent).toBe('—');
    expect(rows[1].querySelectorAll('td button:not(:disabled)')).toHaveLength(2);
  } finally {
    root.unmount();
    host.remove();
    client.clear();
  }
});

it('does not invite readers to open live members from a historical retention report', async () => {
  const rootNode = document.createElement('div');
  const root = createRoot(rootNode);
  try {
    root.render(
      <BehaviorReport
        job={{
          kind: 'retention',
          result: {
            observed_at: '2026-12-13T03:45:00Z',
            available_from: '2026-11-13T03:45:00Z',
            cohorts: [
              { cohort_day: '2026-12-10', cohort_size: 8, retained: [8, 3], rates: [1, 0.375] },
            ],
          },
        }}
      />,
    );
    await expect.poll(() => rootNode.textContent).toContain('37.50%');
    expect(rootNode.textContent).not.toContain('点击比率查看名单');
    expect(rootNode.querySelector('tbody button')).toBeNull();
    expect(rootNode.textContent).toContain('只读');
  } finally {
    root.unmount();
  }
});
