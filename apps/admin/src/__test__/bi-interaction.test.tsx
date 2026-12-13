import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { page } from 'vitest/browser';
import { Inbox, JobReport } from '../report-inbox';
import { QualityReport } from '../quality-report';
import { Context } from '../common';
import { Trend } from '../charts';
import { EventReport } from '../bi-workbench';
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import type { ContextType, ReactNode } from 'react';

async function withScreen(
  node: ReactNode,
  check: (root: HTMLElement, client: QueryClient) => Promise<void>,
  overrides: Record<string, unknown> = {},
) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const workspace = {
    project: { id: 't', services: ['web'] },
    session: { id: 's' },
    range: { from: '2026-12-11T10:05:00Z', to: '2026-12-11T10:15:00Z' },
    filters: {},
    scope: { environment: 'test' },
    can: (permission: string) => permission === 'read:errors',
    request: async () => ({
      rows: [],
      range: { from: '2026-12-11T10:05:00Z', to: '2026-12-11T10:15:00Z' },
    }),
    ...overrides,
  };
  try {
    root.render(
      <QueryClientProvider client={client}>
        <Context.Provider value={workspace as unknown as ContextType<typeof Context>}>
          {node}
        </Context.Provider>
      </QueryClientProvider>,
    );
    await expect.poll(() => host.childElementCount, { timeout: 1500 }).toBeGreaterThan(0);
    await check(host, client);
  } finally {
    root.unmount();
    host.remove();
    client.clear();
  }
}

it('keeps the last comparison bucket when only the preceding period crosses an hour', async () => {
  await withScreen(
    <Trend
      keys="次数"
      comparisonLabel="上一时段"
      rows={[{ from: '2026-12-11T10:05:00Z', to: '2026-12-11T10:15:00Z', 次数: 5 }]}
      previous={[
        { from: '2026-12-11T09:55:00Z', 次数: 6 },
        { from: '2026-12-11T10:00:00Z', 次数: 97 },
      ]}
    />,
    async (root) => {
      await page.getByRole('button', { name: '表格' }).click();
      await expect
        .poll(() => root.querySelector('tbody')?.textContent, { timeout: 1400 })
        .toContain('97');
    },
  );
});
it('does not offer a forbidden background job to an error-only reader', async () => {
  await withScreen(<EventReport catalog={{}} />, async (root) => {
    expect(root.querySelector('button[aria-label="后台执行"]')).toBeNull();
  });
});
it('rejects an unsupported advanced field instead of silently broadening the selected population', async () => {
  await withScreen(<EventReport catalog={{}} />, async () => {
    await page.getByRole('button', { name: '筛选', exact: true }).click();
    await page.getByRole('button', { name: '高级模式' }).click();
    await page.getByRole('textbox').fill(
      JSON.stringify({
        filters: [],
        time_field: 'received_at',
        group_by: ['service'],
        snapshot_id: 'segment',
      }),
    );
    await expect
      .element(page.getByText('不支持的条件字段 snapshot_id'), { timeout: 1600 })
      .toBeVisible();
    await page.getByRole('button', { name: '取消' }).click();
  });
});
it('switches the metric and dimension together when applying a template without granting report access to an error reader', async () => {
  await withScreen(<EventReport catalog={{}} />, async (root) => {
    await page.getByRole('button', { name: '常用模板' }).click();
    await page.getByRole('button', { name: /用户覆盖/ }).click();
    await expect.element(page.getByLabelText('分析指标')).toHaveValue('unique_users');
    await expect.element(page.getByLabelText('分组', { exact: true })).toHaveValue('service');
    expect(root.textContent).not.toContain('保存报告');
    expect(root.textContent).not.toContain('订阅报告');
  });
});

it('keeps comparison off when reopening an event report without a comparison', async () => {
  await withScreen(
    <EventReport catalog={{}} />,
    async () => {
      await expect.element(page.getByLabelText('对比时段'), { timeout: 1200 }).toHaveValue('');
    },
    { filters: { report: { kind: 'event', metric: 'count' } }, can: () => true },
  );
});

const range = { from: '2026-12-11T10:00:00Z', to: '2026-12-11T10:03:00Z' };
const result = {
  range,
  granularity: 'minute',
  metric: 'avg_per_user',
  rows: [
    { group: {}, bucket: range.from, value: 0, event_count: 4, unique_users: 0 },
    { group: {}, bucket: '2026-12-11T10:02:00Z', value: 3, event_count: 6, unique_users: 2 },
  ],
};
it('leaves per-user averages blank for anonymous traffic in deliveries', async () => {
  await withScreen(<JobReport job={{ kind: 'query', result }} />, async (root) => {
    expect(root.querySelector('tbody tr')?.textContent).toContain('—');
  });
});
it('retains missing minutes in scheduled trends without changing sparse source records', async () => {
  await withScreen(<JobReport job={{ kind: 'query', result }} />, async (root) => {
    await page.getByRole('button', { name: '表格' }).click();
    await expect
      .poll(() => root.querySelectorAll('.trend tbody tr').length, { timeout: 1000 })
      .toBe(3);
  });
});
it('never joins rows for different groups into a single scheduled trend', async () => {
  await withScreen(
    <JobReport
      job={{
        kind: 'query',
        result: {
          ...result,
          rows: result.rows.map((r, i) => ({ ...r, group: { service: i ? 'a' : 'b' } })),
        },
      }}
    />,
    async (root) => {
      expect(root.querySelector('.trend')).toBeNull();
      expect(root.querySelectorAll('tbody tr')).toHaveLength(2);
    },
  );
});
const archived = {
  range: { ...range, service: 'web' },
  alerts: [],
  rules: [],
  metrics: {},
  rejection_samples: [],
  quality: [{ name: 'order', count: 5, previous_count: 2, fields: [] }],
};
it('does not report NaN for governance results recorded without compliance fields', async () => {
  await withScreen(<QualityReport data={archived} />, async (root) => {
    expect(root.querySelector('tbody')?.textContent).not.toContain('NaN');
  });
});
it('restores the quality report service and time for event drilldown', async () => {
  const state: Record<string, unknown> = {};
  await withScreen(
    <QualityReport data={archived} />,
    async () => {
      await page.getByRole('button', { name: '查看趋势' }).click();
      expect(state).toEqual({
        service: 'web',
        range,
        page: 'analytics',
        filters: { event_name: 'order' },
      });
    },
    {
      select: (service: string) => (state.service = service),
      focus: (v: unknown) => (state.range = v),
      go: (page: string, filters: unknown) => Object.assign(state, { page, filters }),
    },
  );
});

it('shows new deliveries in an open empty inbox when the unread check completes', async () => {
  let delivered = false;
  await withScreen(
    <Inbox />,
    async (_, client) => {
      await page.getByRole('button', { name: '报告收件箱' }).click();
      await expect.element(page.getByText('尚未收到报告，可从事件分析订阅')).toBeVisible();
      delivered = true;
      await client.refetchQueries({ queryKey: ['s', 't', 'analytics/jobs', { inbox: 'unread' }] });
      await expect.element(page.getByText(/hourly · 第 1 期/), { timeout: 1500 }).toBeVisible();
    },
    {
      notify: () => {},
      request: async () => ({
        items: delivered
          ? [
              {
                id: 'q',
                name: 'hourly',
                version: 1,
                unread: true,
                delivered_at: range.to,
                state: 'scheduled',
              },
            ]
          : [],
      }),
    },
  );
});
