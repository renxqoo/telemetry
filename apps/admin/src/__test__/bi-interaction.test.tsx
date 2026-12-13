import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { page } from 'vitest/browser';
import { Inbox, JobReport } from '../report-inbox';
import { QualityReport } from '../quality-report';
import { Context } from '../common';
import { Boards } from '../boards';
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

function reportContext(current: [string, number][], prior: [string, number][]) {
  const group = (rows: [string, number][]) =>
    rows.map(([name, n]) => ({ group: { name }, event_count: n, unique_users: 1 }));
  return {
    can: (p: string) => p === 'read:events',
    go: () => {},
    request: async (
      _path: string,
      _args: unknown,
      _method: string,
      body: Record<string, unknown>,
    ) => {
      if (body.group_by)
        return { range, rows: group(current), previous_period: { range, rows: group(prior) } };
      if (body.granularity) return { range, rows: [], previous_period: { range, rows: [] } };
      return {
        range,
        rows: [{ event_count: 80, unique_users: 6 }],
        previous_period: { range, rows: [{ event_count: 65, unique_users: 4 }] },
      };
    },
  };
}
it('explains a group that disappeared in the current period and opens its original event', async () => {
  let selected = '';
  await withScreen(
    <EventReport home catalog={{ event_labels: { old: '历史订单' } }} />,
    async (root) => {
      await expect
        .element(page.getByRole('button', { name: '展开变化明细' }), { timeout: 2100 })
        .toBeVisible();
      await page.getByRole('button', { name: '展开变化明细' }).click();
      await expect
        .poll(() => page.getByRole('button', { name: '分析 历史订单' }).elements()[0]?.textContent)
        .toMatch(/^历史订单\s*35\s*0\s*−35$/);
      expect(root.querySelector('[aria-label="变化解读"]')?.textContent).toContain('+15');
      await page.getByRole('button', { name: '分析 历史订单' }).click();
      expect(selected).toBe('old');
    },
    {
      ...reportContext(
        [['new', 80]],
        [
          ['new', 30],
          ['old', 35],
        ],
      ),
      go: (_: string, v: { event_name: string }) => (selected = v.event_name),
    },
  );
});
it('does not mistake a group outside the top 200 for zero', async () => {
  const rows: [string, number][] = Array.from({ length: 200 }, (_, i) => ['name' + i, 3]);
  await withScreen(
    <EventReport home catalog={{}} />,
    async (root) => {
      await expect
        .element(page.getByRole('button', { name: '展开变化明细' }), { timeout: 2100 })
        .toBeVisible();
      await page.getByRole('button', { name: '展开变化明细' }).click();
      expect(root.querySelector('[aria-label="变化解读"]')?.textContent).toContain(
        '只比较两期均有数据的分组',
      );
      expect(page.getByRole('button', { name: '分析 omitted' }).elements()).toHaveLength(0);
      await expect
        .poll(() => page.getByRole('button', { name: '分析 name0' }).elements()[0]?.textContent)
        .toMatch(/^name0\s*10\s*3\s*−7$/);
    },
    reportContext(rows, [
      ['omitted', 90],
      ['name0', 10],
    ]),
  );
});
it('renders ready panels while another query is pending, then retries the failed panel independently', async () => {
  let failed = true;
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const panel = (event: string) => ({
    metric: 'formula',
    title: event,
    formula: { terms: [{ events: [event], metric: 'count' }] },
  });
  const board = {
    id: 'daily',
    version: 1,
    definition: {
      name: '日报',
      environment: 'test',
      minutes: 60,
      panels: [panel('slow'), panel('fast')],
    },
  };
  await withScreen(
    <Boards />,
    async (root) => {
      try {
        await expect
          .poll(() => root.querySelector('.formula-result strong')?.textContent, { timeout: 2000 })
          .toContain('123');
        expect(page.getByRole('button', { name: '导出看板' }).elements()).toHaveLength(0);
      } finally {
        release();
      }
      await expect.element(page.getByText('此面板暂时失败'), { timeout: 1800 }).toBeVisible();
      failed = false;
      await page.getByRole('button', { name: '重试' }).click();
      await expect.poll(() => root.querySelectorAll('.formula-result strong').length).toBe(2);
      expect(root.textContent).toContain('456');
    },
    {
      project: { id: 't', services: ['web'], permissions: ['read:events'] },
      filters: { id: 'daily' },
      environment: 'test',
      can: (p: string) => p === 'read:events',
      request: async (
        path: string,
        _args: unknown,
        _method: string,
        body: { terms: { events: string[] }[] },
      ) => {
        if (path === 'boards/daily') return board;
        if (path === 'boards') return { items: [board] };
        if (path !== 'analytics/model') return {};
        if (body.terms[0].events[0] === 'fast') return { terms: [123], value: 123 };
        await slow;
        if (failed) throw new Error('此面板暂时失败');
        return { terms: [456], value: 456 };
      },
    },
  );
});

it('keeps whole-window changes when group-level user counts stay equal', async () => {
  const ctx = reportContext([['order', 80]], [['order', 65]]);
  await withScreen(
    <EventReport home catalog={{}} />,
    async (root) => {
      await expect.poll(() => root.querySelectorAll('.bi-kpi').length, { timeout: 1500 }).toBe(4);
      await page.getByText('触发人数', { exact: true }).first().click();
      await expect
        .poll(() => root.querySelector('[aria-label="变化解读"]')?.textContent, { timeout: 1500 })
        .toContain('+2');
    },
    ctx,
  );
});
it('keeps the property aggregation when drilling into an event by name', async () => {
  const ctx = reportContext([['order', 80]], [['order', 65]]);
  await withScreen(
    <EventReport catalog={{ events: { order: { amount: { type: 'number' } } } }} />,
    async () => {
      await page.getByRole('button', { name: 'order', exact: true }).click();
      await expect
        .element(page.getByLabelText('事件名', { exact: true }), { timeout: 1200 })
        .toHaveValue('order');
      await expect.element(page.getByLabelText('分析指标'), { timeout: 1000 }).toHaveValue('sum');
      await expect.element(page.getByLabelText('指标属性')).toHaveValue('amount');
    },
    {
      ...ctx,
      filters: {
        report: { kind: 'event', metric: 'sum', metric_property: 'amount', group_by: ['name'] },
      },
    },
  );
});
it('does not claim a rise from zero for expired comparison periods', async () => {
  const ctx = reportContext([['order', 80]], []);
  await withScreen(
    <EventReport home catalog={{}} />,
    async (root) => {
      await expect
        .element(page.getByRole('button', { name: 'order', exact: true }), { timeout: 1500 })
        .toBeVisible();
      expect(root.textContent).toContain('对比期超出数据保留范围');
      expect(root.querySelector('[aria-label="变化解读"]')).toBeNull();
    },
    {
      ...ctx,
      request: async (a: string, b: unknown, c: string, d: Record<string, unknown>) => {
        const result = await ctx.request(a, b, c, d);
        return { ...result, previous_period: { ...result.previous_period, partial: true } };
      },
    },
  );
});
it('does not let a short trace retention period block export of an event-only monitor', async () => {
  await withScreen(
    <Boards />,
    async () => {
      await expect
        .element(page.getByRole('button', { name: '导出看板' }), { timeout: 1500 })
        .toBeEnabled();
    },
    {
      project: {
        id: 't',
        services: ['web'],
        permissions: ['read:events', 'read:traces', 'export:csv'],
      },
      environment: 'test',
      filters: { id: 'daily' },
      can: () => true,
      request: async (path: string, args: { signals: string }) => {
        if (path === 'boards/daily')
          return {
            id: 'daily',
            version: 1,
            definition: {
              name: '事件量',
              minutes: 60,
              panels: [{ metric: 'event_count', width: 2, style: 'line' }],
            },
          };
        return { partial: args.signals?.includes('span'), totals: { event_count: 3 }, series: [] };
      },
    },
  );
});

it('shares whole-window totals across different breakdowns and blocks an incomplete snapshot', async () => {
  const panels = ['service', 'source'].map((field) => ({
    metric: 'analysis',
    title: field,
    query: { metric: 'count', kind: 'event', group_by: [field], compare: 'previous_period' },
  }));
  let totals = 0;
  await withScreen(
    <Boards />,
    async (root) => {
      await expect
        .poll(
          () => Array.from(root.querySelectorAll('.board-total strong'), (el) => el.textContent),
          { timeout: 1600 },
        )
        .toEqual(['20', '20']);
      await expect.element(page.getByRole('button', { name: '导出看板' })).toBeDisabled();
      expect(totals).toBe(1);
      expect(root.textContent).toContain('范围超出保留期');
    },
    {
      project: { id: 't', services: ['web'], permissions: ['read:events', 'export:csv'] },
      environment: 'test',
      filters: { id: 'daily' },
      can: () => true,
      request: async (
        path: string,
        _args: unknown,
        _method: string,
        body: { group_by?: string[]; granularity?: string },
      ) => {
        if (path === 'boards/daily')
          return { id: 'daily', version: 1, definition: { name: '事件量', minutes: 60, panels } };
        if (path !== 'analytics/query') return {};
        if (!body.group_by && !body.granularity) totals++;
        const rows = body.granularity
          ? []
          : [
              {
                event_count: 20,
                unique_users: 5,
                group: body.group_by ? { [body.group_by[0]]: 'web' } : {},
              },
            ];
        return { range, rows, previous_period: { partial: true, range, rows: [] } };
      },
    },
  );
});

it('does not overlay an expired comparison on a delivered report', async () => {
  await withScreen(
    <JobReport
      job={{
        kind: 'query',
        result: { ...result, previous_period: { range, rows: [], partial: true } },
      }}
    />,
    async (root) => {
      expect(root.textContent).toContain('超出数据保留范围');
      expect(root.textContent).not.toContain('对比期明细');
      expect(page.getByRole('button', { name: '对比期', exact: true }).elements()).toHaveLength(0);
    },
  );
});
it('keeps expired minutes blank on the main trend and group trend', async () => {
  const rows = [
    { bucket: '2026-12-11T10:02:00Z', group: { name: 'payment' }, event_count: 3, unique_users: 2 },
    { bucket: '2026-12-11T10:02:00Z', group: { name: 'visit' }, event_count: 4, unique_users: 2 },
  ];
  await withScreen(
    <EventReport catalog={{}} />,
    async (root) => {
      await page.getByRole('button', { name: '分组对比' }).click();
      await expect.poll(() => root.querySelectorAll('.trend').length).toBe(2);
      const toggle = page.getByRole('button', { name: '表格', exact: true });
      await toggle.first().click();
      await toggle.first().click();
      await expect.poll(() => root.querySelectorAll('.trend tbody tr:first-child').length).toBe(2);
      expect(
        [...root.querySelectorAll('.trend tbody tr:first-child')].map(
          (r) => r.lastElementChild?.textContent,
        ),
      ).toEqual(['—', '—']);
    },
    {
      can: () => true,
      range,
      request: async (_: string, _a: unknown, _b: string, body: Record<string, unknown>) => ({
        range,
        partial: true,
        rows: body.group_by ? rows : [rows[0]],
      }),
    },
  );
});
