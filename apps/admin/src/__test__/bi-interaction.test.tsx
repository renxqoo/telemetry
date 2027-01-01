import { PivotTable, UserDirectory } from '../pivot';
import { CollectionAlert, UrlGaps } from '../collection-quality';
import { arb, samples } from '../../../../tests/support/property.js';
import Operating from '../operating';
import { Replays } from '../replay';
import { JourneyRows, GoalRows } from '../operating-report';
import { Geography } from '../geography';
import { People } from '../operations';
import { BoardTemplates } from '../board-templates';
import { Overview } from '../dashboard';
import { LlmObservability } from '../llm';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { page } from 'vitest/browser';
import { FormulaFields } from '../report-formula';
import { Inbox, JobReport } from '../report-inbox';
import { QualityReport } from '../quality-report';
import { Context } from '../common';
import { Boards } from '../boards';
import { Spark, Trend } from '../charts';
import { Analytics, Visual } from '../analytics';
import { EventDetail } from '../explore';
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

it.each([1, ...samples(630, 3, arb.int(2, 20))])(
  'shows whole delivery counts on the axis even when only one message was sent (%s)',
  async (width) => {
    await withScreen(
      <Trend
        keys="sent failed pending suppressed"
        style="bar"
        rows={Array.from({ length: width }, (_, i) => ({
          from: String(i),
          sent: Number(i === width - 1),
          failed: 0,
          pending: 0,
          suppressed: 0,
        }))}
      />,
      async (root) => {
        const ticks = () =>
          Array.from(root.querySelectorAll('svg text'), (t) => t.textContent ?? '').filter((v) =>
            /^\d/.test(v),
          );
        await expect.poll(ticks).toContain('1');
        expect(ticks()).toContain('0');
        expect(ticks().every((v) => Number.isInteger(Number(v)))).toBe(true);
      },
    );
  },
);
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
it.each([{}, { 'page_url:https://example.org/blog/news': '技术文章 · 新闻' }])(
  'defaults page events to concrete URL grouping even without a directory and keeps route totals selectable %j',
  async (page_labels) => {
    await withScreen(
      <EventReport
        catalog={{
          page_events: { view: ['read_article'], leave: [] },
          page_labels,
        }}
      />,
      async () => {
        const group = page.getByLabelText('分组', { exact: true });
        await expect.element(group).toHaveValue('page_url');
        await group.selectOptions('ctx.route');
        await expect.element(group).toHaveValue('ctx.route');
      },
      { filters: { event_name: 'read_article' }, can: () => true },
    );
  },
);
it('does not offer a forbidden background job to an error-only reader', async () => {
  await withScreen(<EventReport catalog={{}} />, async (root) => {
    expect(root.querySelector('button[aria-label="订阅报告"]')).toBeNull();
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
    expect(root.textContent).not.toContain('保存到看板');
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
it.each([2, ...samples(645, 3, arb.int(4, 99))])(
  'shows idle minutes as zero between per-user peaks in the overview and comparison (%s)',
  async (first) => {
    const prior = { from: '2026-12-11T09:57:00Z', to: range.from };
    const context = reportContext([['order', 10]], [['order', 4]]);
    await withScreen(
      <EventReport home catalog={{}} />,
      async (root) => {
        await expect.element(page.getByText('人均次数趋势')).toBeVisible();
        const line = root.querySelector<SVGPathElement>(
          '.bi-kpi[aria-pressed="true"] path[stroke]',
        )!;
        expect(line.getTotalLength()).toBeGreaterThan(line.getBBox().width);
        await page.getByRole('button', { name: '表格', exact: true }).click();
        await expect
          .poll(() =>
            Array.from(root.querySelectorAll('.trend tbody tr'), (row) =>
              Array.from(row.querySelectorAll('td'), (cell) => cell.textContent).slice(-2),
            ),
          )
          .toEqual([
            [String(first), '0'],
            ['0', '4'],
            ['3', '0'],
          ]);
      },
      {
        ...context,
        range,
        filters: { metric: 'avg_per_user' },
        request: async (
          path: string,
          args: unknown,
          method: string,
          body: Record<string, unknown>,
        ) =>
          body.granularity
            ? {
                range,
                rows: [
                  { bucket: range.from, event_count: first * 2, unique_users: 2 },
                  { bucket: '2026-12-11T10:02:00Z', event_count: 6, unique_users: 2 },
                ],
                previous_period: {
                  range: prior,
                  rows: [{ bucket: '2026-12-11T09:58:00Z', event_count: 4, unique_users: 1 }],
                },
              }
            : context.request(path, args, method, body),
      },
    );
  },
);
it.each([
  { time_field: 'occurred_at', expected: 1 },
  { time_field: 'received_at', expected: 2 },
])(
  'counts a late arrival in the home breakdown only when $time_field is inside the window',
  async ({ time_field, expected }) => {
    const context = reportContext([['order', expected]], [], expected);
    const events = [
      { occurred_at: '2026-12-11T09:59:00Z', received_at: range.from },
      { occurred_at: range.from, received_at: range.from },
    ];
    await withScreen(
      <EventReport home catalog={{}} />,
      async (root) => {
        await expect
          .poll(() => root.querySelector('.bi-ring b')?.textContent)
          .toBe(String(expected));
      },
      {
        ...context,
        range,
        filters: { report: { time_field } },
        request: async (
          path: string,
          args: unknown,
          method: string,
          body: Record<string, unknown>,
        ) =>
          Array.isArray(body.group_by) && body.group_by.includes('service')
            ? {
                range,
                rows: [
                  {
                    group: { service: 'api' },
                    event_count: events.filter(
                      (event) =>
                        event[body.time_field === 'occurred_at' ? 'occurred_at' : 'received_at'] >=
                        range.from,
                    ).length,
                  },
                ],
              }
            : context.request(path, args, method, body),
      },
    );
  },
);

it.each(
  (['line', 'area'] as const).flatMap((style) =>
    [6, ...samples(631, 3, arb.int(7, 360))].map((peak) => [style, peak] as const),
  ),
)(
  'keeps isolated %s samples at %i visible without connecting missing current or previous values to zero',
  async (style, peak) => {
    await withScreen(
      <Trend
        style={style}
        keys="p95_ms"
        comparisonLabel="上一时段"
        rows={[null, peak, null].map((p95_ms, from) => ({ from, p95_ms }))}
        previous={[0, null, null].map((p95_ms, from) => ({ from, p95_ms }))}
      />,
      async (root) => {
        const dots = () =>
          Array.from(root.querySelectorAll<SVGCircleElement>('.recharts-surface circle[cy]'));
        await expect.poll(() => dots().length).toBe(2);
        const [baseline, peakPoint] = dots().sort(
          (a, b) => a.cx.baseVal.value - b.cx.baseVal.value,
        );
        expect(peakPoint.cx.baseVal.value).toBeGreaterThan(baseline.cx.baseVal.value);
        expect(peakPoint.cy.baseVal.value).toBeLessThan(baseline.cy.baseVal.value);
        for (const path of root.querySelectorAll<SVGPathElement>(
          '.recharts-line-curve, .recharts-area-curve',
        ))
          expect(path.getTotalLength()).toBe(0);
        await page.getByRole('application').hover();
        await expect.element(page.getByText('—', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: '表格' }).click();
        await expect
          .poll(() =>
            Array.from(root.querySelectorAll('tbody tr'), (row) =>
              Array.from(row.querySelectorAll('td'), (cell) => cell.textContent).slice(-2),
            ),
          )
          .toEqual([
            ['—', '0'],
            [String(peak), '—'],
            ['—', '—'],
          ]);
      },
    );
  },
);
it.each([8, ...samples(632, 3, arb.int(9, 300))])(
  'leaves the missing bucket between latency peaks open without extending a shorter comparison (%s)',
  async (peak) => {
    await withScreen(
      <Trend
        style="line"
        keys="p50_ms p95_ms"
        comparisonLabel="上一时段"
        rows={[peak, null, peak].map((p50_ms, from) => ({ from, p50_ms, p95_ms: null }))}
        previous={[0, 0].map((p50_ms, from) => ({ from, p50_ms, p95_ms: null }))}
      />,
      async (root) => {
        const curves = () =>
          Array.from(root.querySelectorAll<SVGPathElement>('.recharts-line-curve')).filter(
            (line) => line.getTotalLength() > 0,
          );

        await expect.poll(() => curves().length).toBe(1);
        const [previous] = curves();
        const dots = root.querySelectorAll<SVGCircleElement>('.recharts-surface circle[cy]');
        expect(dots.length).toBe(2);
        expect(dots[1].cx.baseVal.value - dots[0].cx.baseVal.value).toBeCloseTo(
          2 * previous.getBBox().width,
        );
        expect(dots[1].cy.baseVal.value).toBeCloseTo(dots[0].cy.baseVal.value);
        expect(dots[1].cy.baseVal.value).toBeLessThan(previous.getBBox().y);
      },
    );
  },
);
it.each([
  { previous: [2, 4] },
  ...samples(633, 3, arb.record({ previous: arb.array(arb.int(2, 50), 3, 14) })),
])(
  'keeps a single zero visible in charts without extending it into comparison-only buckets (%s)',
  async ({ previous }) => {
    const rows = [{ from: 'a', count: 0 }];
    await withScreen(
      <>
        <Trend
          rows={rows}
          keys="count"
          comparisonLabel="上一时段"
          previous={previous.map((count, from) => ({ from, count }))}
        />
        <Spark rows={rows} metric="count" />
      </>,
      async (root) => {
        await expect
          .poll(() => root.querySelectorAll('.recharts-surface circle[cy]').length)
          .toBe(1);
        expect(root.querySelector(':scope > svg circle[cy]')).not.toBeNull();
        expect(
          root.querySelector<SVGPathElement>('.recharts-area-curve')?.getTotalLength() ?? 0,
        ).toBe(0);
      },
    );
  },
);
it.each([1, ...samples(646, 3, arb.int(2, 9))])(
  'shows an empty message for unavailable samples and keeps the trend table accessible (%s)',
  async (width) => {
    await withScreen(
      <Trend
        rows={Array.from({ length: width }, (_, i) => ({ from: String(i), p95_ms: null }))}
        keys="p95_ms"
      />,
      async () => {
        await expect.element(page.getByText('当前范围暂无数据'), { timeout: 1200 }).toBeVisible();
        await page.getByRole('button', { name: '表格' }).click();
        await expect.element(page.getByRole('cell', { name: '—' }).first()).toBeVisible();
      },
    );
  },
);
it.each([8, ...samples(634, 3, arb.int(10, 60))])(
  'breaks a sparkline at missing values while keeping negative and isolated zero values in view (%s)',
  async (magnitude) => {
    await withScreen(
      <Spark metric="sum" rows={[-magnitude, 4, null, 0].map((sum) => ({ sum }))} />,
      async (root) => {
        const plot = root.querySelector('svg')!;
        const line = plot.querySelector<SVGPathElement>('path[stroke]')!;
        const bounds = line.getBBox();
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(plot.viewBox.baseVal.height);

        const zero = plot.querySelector<SVGCircleElement>('circle[cy]')!;
        expect(zero.cy.baseVal.value).toBeGreaterThan(bounds.y);
        expect(zero.cy.baseVal.value).toBeLessThan(bounds.y + bounds.height);
        expect(zero.cx.baseVal.value - bounds.x).toBeCloseTo(bounds.width * 3);
        expect(plot.querySelector<SVGPathElement>('path[fill]')!.getBBox().width).toBeCloseTo(
          bounds.width,
        );
      },
    );
  },
);
it.each([1, ...samples(647, 3, arb.int(2, 99))])(
  'shows a single active UTC hour in context instead of omitting the trend in more analysis (%s)',
  async (count) => {
    const data = {
      range: { from: '2026-12-11T09:35:00Z', to: '2026-12-11T11:12:00Z' },
      granularity: 'hour',
      points: [
        { bucket: range.from, event_count: 0, error_count: count, error_rate: 1, unique_users: 0 },
      ],
    };
    await withScreen(
      <Visual tab="timeseries" data={data} labels={{}} config={{}} drill={() => {}} />,
      async (root) => {
        await expect
          .element(page.getByRole('button', { name: '表格' }), { timeout: 1200 })
          .toBeVisible();
        await page.getByRole('button', { name: '表格' }).click();
        await expect
          .poll(() =>
            Array.from(
              root.querySelectorAll('.trend tbody tr'),
              (row) => row.querySelector('td:last-child')?.textContent,
            ),
          )
          .toEqual(['0', String(count), '0']);
        expect(root.querySelector('.trend')?.textContent).not.toContain('普通事件');
        expect(root.querySelector('.trend')?.textContent).not.toContain('错误记录占比');
      },
    );
  },
);
it.each([0, ...samples(648, 3, arb.int(1, 14))])(
  'keeps a zero error rate visible without showing percentages above 100% (%s)',
  async (width) => {
    await withScreen(
      <Trend
        rows={[
          { from: 'a', error_rate: 0 },
          { from: 'b', error_rate: 0 },
          ...Array.from({ length: width }, (_, i) => ({ from: String(i), error_rate: 0 })),
        ]}
        keys="error_rate"
      />,
      async (root) => {
        const ticks = () =>
          Array.from(root.querySelectorAll('.trend svg text'))
            .map((tick) => tick.textContent)
            .filter((label) => label.endsWith('%'))
            .map(parseFloat);
        await expect.poll(() => ticks().length).toBeGreaterThan(1);
        expect(ticks()).toContain(0);
        expect(Math.max(...ticks())).toBeLessThanOrEqual(100);
      },
    );
  },
);
it.each([100, ...samples(649, 3, arb.int(25, 99))])(
  'plots error ratios on a percentage scale instead of compressing them against large counts (%s)',
  async (scale) => {
    const data = {
      range: { from: '2026-12-10T23:30:00Z', to: '2026-12-13T00:00:00Z' },
      granularity: 'day',
      points: [
        {
          bucket: '2026-12-11T00:00:00Z',
          event_count: scale * 7,
          error_count: scale,
          error_rate: 0.125,
          unique_users: 30,
        },
        {
          bucket: '2026-12-12T00:00:00Z',
          event_count: 400,
          error_count: 400,
          error_rate: 0.5,
          unique_users: 10,
        },
      ],
    };
    await withScreen(
      <Visual tab="timeseries" data={data} labels={{}} config={{}} drill={() => {}} />,
      async (root) => {
        await expect
          .poll(() => root.querySelector('.trend svg.recharts-surface')?.textContent, {
            timeout: 1200,
          })
          .toContain('%');
        await page.getByRole('button', { name: '表格' }).click();
        await expect
          .poll(() =>
            Array.from(root.querySelectorAll('.trend tbody tr'), (row) =>
              Array.from(row.querySelectorAll('td'), (cell) => cell.textContent).slice(1),
            ),
          )
          .toEqual([
            ['0', '0', '0', '—'],
            [String(scale * 7), '30', String(scale), '12.50%'],
            ['400', '10', '400', '50.00%'],
          ]);
        expect(root.querySelectorAll(':scope > .gridscroll tbody tr')).toHaveLength(2);
      },
      { can: () => true },
    );
  },
);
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
it.each([0, 1, 2])(
  'quality reports explain the default 5% coverage thresholds with %i incidents',
  async (count) => {
    const alerts = ['country_missing_rate', 'page_url_missing_rate']
      .slice(0, count)
      .map((metric) => ({ metric, value: 0.05, threshold: 0.05 }));
    await withScreen(<QualityReport data={{ ...archived, alerts }} />, async (root) => {
      expect(root.textContent).toMatch(/国家或地区.*页面 URL.*默认.*5%/);
      expect(root.textContent).not.toContain('未配置的阈值不触发提醒');
      if (count) expect(root.querySelector('.warn')?.textContent).toContain('达到');
    });
  },
);
it('restores the quality report service and time for event drilldown', async () => {
  const state: Record<string, unknown> = {};
  await withScreen(
    <QualityReport data={archived} />,
    async () => {
      await page.getByRole('button', { name: '查看业务趋势' }).click();
      expect(state).toEqual({
        service: 'web',
        range,
        page: 'analytics',
        filters: { event_name: 'order', report: { time_field: 'received_at' } },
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

function reportContext(current: [string, number][], prior: [string, number][], total = 80) {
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
        rows: [{ event_count: total, unique_users: 6 }],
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
      await page.getByText('访客数', { exact: true }).first().click();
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

it('regression: blocks invalid or missing heatmap page_id and grid bounds before requesting /v1/analytics/heatmap', async () => {
  const calls: Array<{ path: string; query: unknown }> = [];
  await withScreen(
    <Analytics />,
    async () => {
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      const pageId = page.getByLabelText('页面标识', { exact: true });
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByText('请输入页面标识，以字母开头，仅含字母、数字、下划线、点或短横线'))
        .toBeVisible();
      expect(page.getByRole('alert').elements()).toHaveLength(0);
      expect(calls).toEqual([]);
      await pageId.fill('/home');
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent(
          '页面标识须以字母开头，长度 1 至 64，仅含字母、数字、下划线、点或短横线',
        );
      await pageId.fill('checkout_page');
      await expect.element(execute).toBeEnabled();
      const columns = page.getByLabelText('列数', { exact: true });
      await columns.fill('0');
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByRole('alert'))
        .toHaveTextContent('列数与行数需为 1 至 100 之间的整数');
      await columns.fill('12');
      await expect.element(execute).toBeEnabled();
      await execute.click();
      await expect.element(page.getByText('查询结果', { exact: true })).toBeVisible();
      expect(calls).toEqual([
        {
          path: 'analytics/heatmap',
          query: expect.objectContaining({ page_id: 'checkout_page', columns: 12, rows: 8 }),
        },
      ]);
    },
    {
      page: 'models',
      filters: { tab: 'heatmap' },
      environment: 'production',
      scope: { environment: 'production', service: 'web' },
      can: () => true,
      go: () => {},
      request: async (path: string, query: unknown) => {
        if (path === 'analytics/catalog') return { events: { page_viewed: {} } };
        calls.push({ path, query });
        return { columns: 12, rows: 8, cells: [{ x: 0, y: 0, clicks: 3 }] };
      },
    },
  );
});

it('regression: blocks empty or whitespace SQL queries on execute and CSV export while hinting available tables', async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  await withScreen(
    <Analytics />,
    async () => {
      const input = page.getByLabelText('只读 SQL', { exact: true });
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      const exportCsv = page.getByRole('button', { name: '导出 CSV', exact: true });
      await expect.element(input).toBeVisible();
      expect(input.element().getAttribute('placeholder')).toContain('telemetry_events');
      await expect.element(page.getByText(/telemetry_events.*trace_spans/)).toBeVisible();
      await expect.element(execute).toBeDisabled();
      await expect.element(exportCsv).toBeDisabled();
      expect(page.getByRole('alert').elements()).toHaveLength(0);
      await input.fill('   \n  ');
      await expect.element(execute).toBeDisabled();
      await expect.element(exportCsv).toBeDisabled();
      expect(page.getByRole('alert').elements()).toHaveLength(0);
      expect(calls).toEqual([]);
      await input.fill('SELECT count(*) AS total FROM telemetry_events');
      await expect.element(execute).toBeEnabled();
      await expect.element(exportCsv).toBeEnabled();
      await execute.click();
      await expect.element(page.getByText('查询结果', { exact: true })).toBeVisible();
      expect(calls).toEqual([
        {
          path: 'analytics/sql',
          body: expect.objectContaining({
            sql: 'SELECT count(*) AS total FROM telemetry_events',
            environment: 'production',
          }),
        },
      ]);
    },
    {
      page: 'sql',
      filters: {},
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async (path: string, _query: unknown, _method: string, body: unknown) => {
        if (path === 'analytics/catalog') return { events: {} };
        calls.push({ path, body });
        return { columns: ['total'], rows: [{ total: 42 }], truncated: false };
      },
    },
  );
});

it('regression: shows an explicit empty-stack note instead of a misleading no-data table when an error has no stack frames', async () => {
  await withScreen(
    <div>
      <EventDetail
        row={{
          id: 'err-no-frames',
          kind: 'error',
          source: 'browser',
          service: 'web',
          name: 'runtime.error',
          received_at: '2026-12-21T14:46:24.082Z',
        }}
        close={() => {}}
      />
    </div>,
    async () => {
      await expect
        .element(page.getByText('ResourceError · script_load'), { timeout: 2000 })
        .toBeVisible();
      await expect
        .element(page.getByText('Script failed to load').first(), { timeout: 2000 })
        .toBeVisible();
      await expect.element(page.getByText('该错误未附带堆栈帧'), { timeout: 1000 }).toBeVisible();
      await expect
        .element(page.getByText('当前范围暂无数据'), { timeout: 1000 })
        .not.toBeInTheDocument();
    },
    {
      environment: 'production',
      can: () => true,
      go: () => {},
      select: () => {},
      request: async () => ({
        id: 'err-no-frames',
        kind: 'error',
        source: 'browser',
        service: 'web',
        context: { route: '/' },
        error: {
          type: 'ResourceError',
          code: 'script_load',
          safe_message: 'Script failed to load',
          frames: [],
        },
      }),
    },
  );
  await withScreen(
    <div>
      <EventDetail
        row={{
          id: 'err-with-frames',
          kind: 'error',
          source: 'browser',
          service: 'web',
          name: 'runtime.error',
          received_at: '2026-12-21T14:46:24.082Z',
        }}
        close={() => {}}
      />
    </div>,
    async () => {
      await expect
        .element(page.getByRole('cell', { name: '/_next/static/chunks/app.js' }), { timeout: 2000 })
        .toBeVisible();
      await expect
        .element(page.getByText('该错误未附带堆栈帧'), { timeout: 1000 })
        .not.toBeInTheDocument();
    },
    {
      environment: 'production',
      can: () => true,
      go: () => {},
      select: () => {},
      request: async () => ({
        id: 'err-with-frames',
        kind: 'error',
        source: 'browser',
        service: 'web',
        context: { route: '/' },
        error: {
          type: 'TypeError',
          code: 'window_error',
          safe_message: 'Uncaught browser exception',
          frames: [{ file: '/_next/static/chunks/app.js', line: 42 }],
        },
      }),
    },
  );
});

it('regression: distribution constrains mode to dropdown values and blocks empty event_name or property mode without property', async () => {
  const calls: Array<{ path: string; body: unknown }> = [];
  await withScreen(
    <Analytics />,
    async () => {
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      const eventInput = page.getByLabelText('事件名', { exact: true });
      const modeSelect = page.getByLabelText('模式', { exact: true });
      const propertyInput = page.getByLabelText('属性', { exact: true });
      await expect.element(modeSelect).toBeVisible();
      expect(modeSelect.element().tagName).toBe('SELECT');
      await expect
        .poll(() =>
          Array.from((eventInput.element() as HTMLInputElement).list?.options ?? [], (o) => [
            o.value,
            o.label,
          ]),
        )
        .toContainEqual(['signup_completed', '已收到 · 未登记']);
      await eventInput.fill('');
      await expect.element(execute).toBeDisabled();
      await expect.element(page.getByText('请选择事件名', { exact: true })).toBeVisible();
      await eventInput.fill('page_viewed');
      await modeSelect.selectOptions('property');
      await expect.element(execute).toBeDisabled();
      await expect.element(page.getByRole('alert')).toHaveTextContent('按属性分布时请填写属性名');
      expect(calls).toEqual([]);
      await propertyInput.fill('prop.duration_ms');
      await expect.element(execute).toBeEnabled();
      await execute.click();
      await expect.element(page.getByText('查询结果', { exact: true })).toBeVisible();
      expect(calls).toEqual([
        {
          path: 'analytics/distribution',
          body: expect.objectContaining({
            event_name: 'page_viewed',
            mode: 'property',
            property: 'prop.duration_ms',
          }),
        },
      ]);
    },
    {
      page: 'models',
      filters: { tab: 'distribution' },
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async (path: string, _query: unknown, _method: string, body: unknown) => {
        if (path === 'analytics/catalog') return { events: { page_viewed: {} } };
        if (path === 'monitoring/facets')
          return { items: [{ value: 'signup_completed', count: 3 }] };
        calls.push({ path, body });
        return { buckets: [{ label: '0-10', count: 5 }] };
      },
    },
  );
});

it('regression: sessions constrains group_by and source to backend-accepted dropdown options', async () => {
  const calls: Array<{ path: string; query: unknown }> = [];
  await withScreen(
    <Analytics />,
    async () => {
      const groupBy = page.getByLabelText('分组字段', { exact: true });
      const source = page.getByLabelText('来源', { exact: true });
      await expect.element(groupBy).toBeVisible();
      expect(groupBy.element().tagName).toBe('SELECT');
      expect(source.element().tagName).toBe('SELECT');
      await groupBy.selectOptions('utm_source');
      await source.selectOptions('browser');
      await page.getByRole('button', { name: '执行查询', exact: true }).click();
      await expect.element(page.getByText('查询结果', { exact: true })).toBeVisible();
      expect(calls).toEqual([
        {
          path: 'analytics/sessions',
          query: expect.objectContaining({ group_by: 'utm_source', source: 'browser' }),
        },
      ]);
    },
    {
      page: 'models',
      filters: { tab: 'sessions' },
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async (path: string, query: unknown) => {
        if (path === 'analytics/catalog') return { events: { page_viewed: {} } };
        calls.push({ path, query });
        return { groups: [{ key: 'google', sessions: 12 }] };
      },
    },
  );
});

it('regression: interval, sequence, and attribution block incomplete event inputs and offer dropdown or event suggestions', async () => {
  await withScreen(
    <Analytics />,
    async () => {
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByText('请选择开始事件和结束事件', { exact: true }))
        .toBeVisible();
      await page.getByLabelText('结束事件', { exact: true }).fill('checkout_started');
      await expect.element(execute).toBeEnabled();
    },
    {
      page: 'models',
      filters: { tab: 'interval' },
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async () => ({ events: { page_viewed: {} } }),
    },
  );
  await withScreen(
    <Analytics />,
    async () => {
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      const modeSelect = page.getByLabelText('模式', { exact: true });
      await expect.element(modeSelect).toBeVisible();
      expect(modeSelect.element().tagName).toBe('SELECT');
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByText('请填写 2 至 8 个非空步骤事件', { exact: true }))
        .toBeVisible();
      const next = page.getByLabelText('步骤 2', { exact: true });
      expect(
        Array.from((next.element() as HTMLInputElement).list?.options ?? [], (o) => o.value),
      ).toContain('page_viewed');
      await next.fill('checkout_started');
      await modeSelect.selectOptions('strict');
      await expect.element(execute).toBeEnabled();
    },
    {
      page: 'models',
      filters: { tab: 'sequence' },
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async () => ({ events: { page_viewed: {} } }),
    },
  );
  await withScreen(
    <Analytics />,
    async () => {
      const execute = page.getByRole('button', { name: '执行查询', exact: true });
      const touch = page.getByLabelText('触达事件', { exact: true });
      const conversion = page.getByLabelText('转化事件', { exact: true });
      await expect.element(touch).toBeVisible();
      expect(touch.element().getAttribute('list')).toBeTruthy();
      expect(conversion.element().getAttribute('list')).toBeTruthy();
      await expect.element(execute).toBeDisabled();
      await expect
        .element(page.getByText('请选择触达事件和转化事件', { exact: true }))
        .toBeVisible();
      await conversion.fill('checkout_started');
      await expect.element(execute).toBeEnabled();
    },
    {
      page: 'models',
      filters: { tab: 'attribution' },
      environment: 'production',
      scope: { environment: 'production' },
      can: () => true,
      go: () => {},
      request: async () => ({ events: { page_viewed: {} } }),
    },
  );
});

it.each(samples(9251, 3, arb.hex(8)))(
  'regression: the identified average template stays executable for %s and numeric metrics require a property',
  async (name) => {
    await withScreen(
      <Analytics />,
      async () => {
        const execute = page.getByRole('button', { name: '执行查询', exact: true });
        const save = page.getByRole('button', { name: '保存到看板', exact: true });
        await expect.element(execute).toBeEnabled();
        await expect.element(save).toBeEnabled();
        await page.getByRole('button', { name: '人均次数模板' }).click();
        await expect.element(execute).toBeEnabled();
        await expect.element(save).toBeEnabled();
        await page.getByLabelText('第 1 项 指标', { exact: true }).selectOptions('sum');
        await expect.element(execute).toBeDisabled();
        await expect.element(save).toBeDisabled();
        await expect
          .element(page.getByRole('alert'))
          .toHaveTextContent('汇总与分位指标须填写属性名');
        await page.getByLabelText('第 1 项 属性', { exact: true }).fill('prop.amount');
        await expect.element(execute).toBeEnabled();
        await expect.element(save).toBeEnabled();
      },
      {
        page: 'metric',
        filters: {},
        environment: 'production',
        scope: { environment: 'production' },
        can: () => true,
        go: () => {},
        request: async () => ({ events: { [name]: {} } }),
      },
    );
  },
);

it.each([
  { currency: 'CNY', other: 'USD', count: 2, amount: 88 },
  { currency: 'USD', other: 'CNY', count: 2, amount: 88 },
  ...samples(9962, 5, (rng) => {
    const suffix = arb.string('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 2, 2)(rng);
    return {
      currency: 'A' + suffix,
      other: 'B' + suffix,
      count: rng.int(1, 60),
      amount: rng.int(1, 999),
    };
  }),
])(
  '交易模板不能把浏览时长当金额或混合币种生成 $currency 看板',
  async ({ currency, other, count, amount }) => {
    let draft: Record<string, any> = {};
    await withScreen(
      <BoardTemplates
        create={(v) => {
          draft = v;
        }}
      />,
      async () => {
        await page.getByRole('button', { name: '使用模板', exact: true }).click();
        await page.getByRole('button', { name: /交易分析/ }).click();
        const choice = page.getByLabelText('模板事件');
        await expect.poll(() => choice.element().textContent).toContain('订单完成');
        expect(choice.element().textContent).not.toContain('page_leave');
        await choice.selectOptions('paid');
        const apply = page.getByRole('button', { name: '使用模板并调整' });
        await expect.element(apply).toBeDisabled();
        await page.getByLabelText('交易币种').selectOptions(currency);
        await expect.element(apply).toBeDisabled();
        await expect
          .element(page.getByText(new RegExp('预览.*' + count + ' 笔.*' + amount + ' ' + currency)))
          .toBeVisible();
        await page.getByRole('checkbox', { name: /每笔成功交易/ }).click();
        await page.getByLabelText('交易币种').selectOptions(other);
        await expect.element(apply).toBeDisabled();
        await page.getByLabelText('交易币种').selectOptions(currency);
        await page.getByRole('checkbox', { name: /每笔成功交易/ }).click();
        await apply.click();
        expect(draft.panels).toHaveLength(4);
        expect(draft.panels[0].query.metric_property).toBe('prop.amount');
        for (const panel of draft.panels) {
          expect(panel.query.filters).toContainEqual({
            field: 'prop.currency',
            op: 'eq',
            value: currency,
          });
          expect(panel.title).toContain(currency);
          expect(panel.query.filters).toContainEqual({ field: 'prop.amount', op: 'gte', value: 0 });
        }
      },
      {
        can: () => true,
        request: async (path: string, _q: unknown, method: string, body: Record<string, any>) => {
          if (path === 'analytics/query') {
            expect(method).toBe('POST');
            expect(body).toMatchObject({
              environment: 'test',
              event_name: 'paid',
              metric: 'sum',
              metric_property: 'prop.amount',
            });
            expect(body.filters).toContainEqual({
              field: 'prop.currency',
              op: 'eq',
              value: expect.stringMatching(new RegExp('^(' + currency + '|' + other + ')$')),
            });
            return { rows: [{ event_count: count, value: amount }] };
          }
          return {
            events: {
              page_leave: { duration_ms: { type: 'number' } },
              paid: {
                duration_ms: { type: 'number' },
                amount: { type: 'number' },
                currency: { type: 'string', values: [other, currency] },
              },
            },
            event_labels: { paid: '订单完成' },
          };
        },
      },
    );
  },
);

it.each(['signup_completed', ...samples(635, 3, (rng) => 'done_' + arb.hex(8)(rng))])(
  '漏斗不应按目录顺序预填步骤，未登记的实收事件也能入选 (%s)',
  async (done) => {
    await withScreen(
      <Analytics />,
      async () => {
        const first = page.getByLabelText('步骤 1 事件', { exact: true });
        await expect.element(first).toHaveValue('');
        await first.selectOptions('signup');
        const second = page.getByLabelText('步骤 2 事件', { exact: true });
        await expect.poll(() => second.element().textContent).toContain(done);
        await second.selectOptions(done);
        await page.getByRole('button', { name: '执行查询' }).click();
        await expect.element(page.getByText(/观察时间不足/)).toBeVisible();
        await page.getByRole('button', { name: '暂未转化 4 人' }).click();
        await expect
          .element(page.getByText(/第 1 步暂未转化 4 人，名单可查看 2 个账号/))
          .toBeVisible();
      },
      {
        page: 'funnel',
        can: () => true,
        request: async (path: string, _q: unknown, _m: string, body: Record<string, any>) => {
          if (path === 'analytics/catalog') return { events: { signup: {}, unrelated: {} } };
          if (path === 'monitoring/facets') return { items: [{ value: done, count: 5 }] };
          expect(body.steps.map((s: { name: string }) => s.name)).toEqual(['signup', done]);
          return {
            range,
            window_seconds: 86400,
            steps: [
              { name: 'signup', step: 1, users: 5, conversion_from_start: 1 },
              {
                name: done,
                step: 2,
                users: 1,
                conversion_from_start: 0.2,
                conversion_from_previous: 0.2,
              },
            ],
            members: body.drilldown
              ? { total: 2, items: [{ user_id: 'a' }, { user_id: 'b' }] }
              : undefined,
          };
        },
      },
    );
  },
);

it.each([
  { done: 'done', before: 1, failures: 1 },
  ...samples(9963, 4, (rng) => ({
    done: 'done_' + arb.hex(6)(rng),
    before: rng.int(1, 3),
    failures: rng.int(1, 3),
  })),
])(
  '漏斗 $done 重新查询失败后切页返回不能把上次的成功结果标成已应用',
  async ({ done, before, failures }) => {
    let attempts = 0;
    const workspace = {
      page: 'funnel',
      drafts: new Map(),
      can: () => true,
      request: async (path: string) => {
        if (path === 'analytics/catalog') return { events: { start: {}, [done]: {} } };
        if (path === 'monitoring/facets') return { items: [] };
        if (++attempts > before) throw new Error('读取失败');
        return {
          range,
          window_seconds: 3600,
          steps: [
            { step: 1, name: 'start', users: 7, conversion_from_start: 1 },
            {
              step: 2,
              name: done,
              users: 5,
              conversion_from_start: 5 / 7,
              conversion_from_previous: 5 / 7,
            },
          ],
        };
      },
    };
    await withScreen(
      <Analytics />,
      async () => {
        await page.getByLabelText('步骤 1 事件', { exact: true }).selectOptions('start');
        await page.getByLabelText('步骤 2 事件', { exact: true }).selectOptions(done);
        const run = page.getByRole('button', { name: '执行查询' });
        for (let i = 0; i < before; i++) {
          await run.click();
          await expect.element(page.getByText(/整体转化率/)).toBeVisible();
        }
        for (let i = 0; i < failures; i++) {
          await run.click();
          await expect.element(page.getByText('读取失败', { exact: true })).toBeVisible();
        }
      },
      workspace,
    );
    await withScreen(
      <Analytics />,
      async (root) => {
        await expect.element(page.getByRole('button', { name: '执行查询' })).toBeVisible();
        expect(root.textContent).not.toContain('整体转化率');
        expect(root.textContent).not.toMatch(/已应用当前条件|条件已更改/);
        await expect.element(page.getByLabelText('步骤 2 事件', { exact: true })).toHaveValue(done);
      },
      workspace,
    );
  },
);
it.each([3, ...samples(636, 3, arb.int(4, 99))])(
  '总览不应将仅有的探针样本展示为业务延迟，匿名错误不应被零受影响人数掩盖 (%s)',
  async (errors) => {
    await withScreen(
      <Overview />,
      async (root) => {
        await expect.poll(() => root.textContent).toContain('样本不足');
        expect(root.textContent).toContain('匿名错误 ' + errors + ' 条');
        expect(root.textContent).toContain('cms_timeout');
        expect(root.textContent).toContain('TimeoutError');
        expect(root.textContent).toContain('回归 2 次');
        expect(root.textContent).toContain('首次出现');
        expect(
          page.getByTitle('查看P95 / ms明细').element().querySelector('strong')?.textContent,
        ).toBe('—');
      },
      {
        project: { id: 't', services: ['api'], permissions: ['read:traces', 'read:errors'] },
        request: async (path: string) => {
          if (path === 'monitoring/overview')
            return {
              totals: {
                affected_users: 0,
                error_count: errors,
                anonymous_errors: errors,
                span_count: 1,
                p95_ms: 0.001,
              },
              series: [],
              services: [],
            };
          if (path === 'monitoring/issues')
            return {
              items: [
                {
                  name: 'runtime.error',
                  code: 'cms_timeout',
                  error_type: 'TimeoutError',
                  first_seen_at: '2026-12-11T10:06:00Z',
                  last_seen_at: '2026-12-11T10:09:00Z',
                  regression_count: 2,
                  service: 'api',
                  error_count: errors,
                  anonymous_errors: errors,
                  affected_users: 0,
                },
              ],
            };
          return { items: [] };
        },
      },
    );
  },
);
it.each([0, ...samples(637, 3, arb.int(1, 9))])(
  '没有 AI 调用样本时不能将零费用展示为已确认的业务费用 (%s)',
  async (buckets) => {
    await withScreen(
      <LlmObservability />,
      async (root) => {
        await expect.poll(() => root.textContent).toContain('未收到 AI 调用记录');
        expect(root.textContent).not.toContain('$0.000000');
        await expect.element(page.getByRole('button', { name: '查看近 7 天' })).toBeVisible();
      },
      {
        request: async () => ({
          totals: { request_count: 0, cost_micro_usd: 0 },
          items: [],
          series: Array.from({ length: buckets }, (_, i) => ({
            at: new Date(Date.UTC(2026, 11, 11, 10, i)).toISOString(),
            request_count: 0,
            cost_micro_usd: 0,
          })),
        }),
      },
    );
  },
);

it.each([20, ...samples(638, 3, arb.int(1, 55))])(
  '概览区分已登记和未登记事件，不能把截断排行当作完整覆盖率 (%s)',
  async (unknown) => {
    await withScreen(
      <EventReport home catalog={{ events: { visit: {} } }} />,
      async (root) => {
        await expect.poll(() => root.textContent).toContain('未登记 ' + unknown + ' 次');
        expect(root.textContent).toContain('已登记 75.0%');
      },
      reportContext(
        [
          ['visit', unknown * 3],
          ['api_request', unknown],
        ],
        [],
        unknown * 4,
      ),
    );
    await withScreen(
      <EventReport home catalog={{ events: {} }} />,
      async (root) => {
        await expect.poll(() => root.textContent).toContain('登记占比未知');
      },
      reportContext(
        Array.from({ length: 200 }, (_, i) => ['evt' + i, 1]),
        [],
      ),
    );
  },
);

it.each([80, ...samples(639, 3, arb.int(81, 350))])(
  '排行和变化解读对完整对比期中新出现的事件应采用同一基线 (%s)',
  async (count) => {
    await withScreen(
      <EventReport home catalog={{ events: {} }} />,
      async (root) => {
        await expect
          .poll(() => root.querySelector('.bi-ranking tbody tr')?.textContent)
          .toContain('new_event');
        const cells = root.querySelectorAll('.bi-ranking tbody tr:first-child td');
        expect(cells[2].textContent).toBe('0');
        expect(cells[3].textContent).toBe('新增');
      },
      reportContext([['new_event', count]], [['previous_event', 65]]),
    );
    await withScreen(
      <EventReport home catalog={{ events: {} }} />,
      async (root) => {
        await expect
          .poll(() => root.querySelector('.bi-ranking tbody tr')?.textContent)
          .toContain('new_event');
        const cells = root.querySelectorAll('.bi-ranking tbody tr:first-child td');
        expect(cells[2].textContent).toBe('—');
        expect(cells[3].textContent).toBe('—');
      },
      reportContext(
        [['new_event', count]],
        Array.from({ length: 200 }, (_, i) => ['previous' + i, 1]),
      ),
    );
  },
);

it.each(['order', ...samples(640, 3, (rng) => 'order_' + arb.hex(6)(rng))])(
  '只有数据库配置的管理人员可以从巡检带入未登记的事件标识 (%s)',
  async (event) => {
    const data = {
      ...archived,
      quality: [
        { ...archived.quality[0], name: event, registered: false },
        { ...archived.quality[0], name: 'known', registered: true },
      ],
    };
    for (const [source, admin] of [
      ['file', true],
      ['database', false],
      ['database', true],
    ] as const) {
      const actions: unknown[] = [];
      await withScreen(
        <QualityReport data={data} />,
        async () => {
          const register = page.getByRole('button', { name: '登记事件', exact: true });
          if (source === 'database' && admin) {
            await register.click();
            expect(actions).toEqual([['governance', { register: event }]]);
          } else {
            expect(register.elements()).toHaveLength(0);
          }
        },
        {
          session: { config_source: source },
          can: (p: string) => admin && p === 'admin:control',
          go: (...params: unknown[]) => actions.push(params),
        },
      );
    }
  },
);

it.each([4, ...samples(641, 3, arb.int(5, 99))])(
  '仅一名用户的漏斗应提示样本量且不能把步骤事件量当作到达人数 (%s)',
  async (count) => {
    await withScreen(
      <Visual
        tab="funnel"
        labels={{}}
        config={{}}
        drill={() => {}}
        data={{
          range,
          window_seconds: 86400,
          steps: [
            {
              name: 'signup',
              step: 1,
              users: 1,
              event_count: 2,
              identifiable_users: 1,
              conversion_from_start: 1,
            },
            {
              name: 'done',
              step: 2,
              users: 1,
              event_count: count,
              identifiable_users: 3,
              conversion_from_start: 1,
              conversion_from_previous: 1,
            },
          ],
        }}
      />,
      async (root) => {
        expect(root.textContent).toContain('样本仅 1 人');
        expect(root.textContent).toContain(count + ' 次 · 可关联 3 人');
        expect(root.textContent).toContain('1 / 1 人');
      },
    );
  },
);
it.each([7, ...samples(642, 4, arb.int(1, 30))])(
  '按日留存应显示实际建组日期和回访观察期，结束时刻恰好是午夜时不多算一天 (%s)',
  async (periods) => {
    await withScreen(
      <Visual
        tab="retention"
        labels={{}}
        config={{
          from: '2026-12-10T15:45:00Z',
          to: '2026-12-10T16:00:00Z',
          periods,
          time_zone: 'Asia/Singapore',
        }}
        drill={() => {}}
        data={{ cohorts: [] }}
      />,
      async (root) => {
        expect(root.textContent).toContain('建组日期 2026-12-10');
        expect(root.textContent).toContain(
          '观察至 ' + new Date(Date.UTC(2026, 11, 10 + periods)).toISOString().slice(0, 10),
        );
      },
    );
  },
);
it.each([1, ...samples(643, 3, arb.int(2, 30))])(
  '质量巡检不能把未登记和已登记事件字段不合规混成一个分数 (%s)',
  async (factor) => {
    await withScreen(
      <QualityReport
        data={{
          ...archived,
          compliance: { inspected: 10 * factor, conforming: 3 * factor, score: 30 },
          quality: [
            {
              name: 'order',
              count: 4 * factor,
              registered: true,
              conforming: 3 * factor,
              fields: [],
            },
            { name: 'other', count: 6 * factor, registered: false, conforming: 0, fields: [] },
          ],
        }}
      />,
      async (root) => {
        expect(root.textContent).toContain('登记记录占比 40.00%');
        expect(root.textContent).toContain('已登记记录合规率 75.00%');
        await page.getByRole('button', { name: '只看未登记' }).click();
        expect(root.querySelector('tbody')?.textContent).toContain('other');
        expect(root.querySelector('tbody')?.textContent).not.toContain('order');
      },
    );
  },
);

it.each(['received_at', 'occurred_at'])(
  'ranks browser identifiers and drills into the selected city without losing parent dimensions or %s',
  async (time_field) => {
    const original = reportContext([['visit', 80]], []);
    let selected: unknown, query: unknown;
    await withScreen(
      <EventReport home catalog={{ events: {} }} />,
      async (root) => {
        await expect.element(page.getByRole('button', { name: '分析地域 中国' })).toBeVisible();
        expect(root.querySelector('.geo-rank')?.textContent).toContain('7 位访客');
        expect(root.textContent).toContain('缺少国家或地区的事件 3 条');
        await page.getByRole('button', { name: '城市' }).click();
        await page.getByRole('button', { name: '分析地域 中国 / GD / Shenzhen' }).click();
        const browser = { field: 'source', op: 'eq', value: 'browser' };
        expect(query).toMatchObject({
          time_field,
          environment: 'test',
          service: 'web',
          kind: 'event',
          metric: 'unique_users',
          filters: [browser],
          group_by: ['ctx.country', 'ctx.region', 'ctx.city'],
        });
        expect(selected).toMatchObject({
          report: { time_field },
          metric: 'unique_users',
          conditions: [
            browser,
            { field: 'ctx.country', op: 'eq', value: 'CN' },
            { field: 'ctx.region', op: 'eq', value: 'GD' },
            { field: 'ctx.city', op: 'eq', value: 'Shenzhen' },
          ],
        });
      },
      {
        ...original,
        filters: { report: { time_field } },
        scope: { environment: 'test', service: 'web' },
        go: (_: string, value: unknown) => {
          selected = value;
        },
        request: async (...args: Parameters<typeof original.request>) => {
          const body = args[3];
          if (Array.isArray(body.group_by) && body.group_by[0] === 'ctx.country') {
            query = body;
            return {
              range,
              rows: [
                {
                  group: { 'ctx.country': 'CN', 'ctx.region': 'GD', 'ctx.city': 'Shenzhen' },
                  unique_users: 7,
                  event_count: 30,
                },
                { group: { 'ctx.country': 'unknown' }, unique_users: 2, event_count: 3 },
              ],
            };
          }
          return original.request(...args);
        },
      },
    );
  },
);
it('explains failed automatic lookups separately from reported and historical countries', async () => {
  const geography = {
    browser_events: 10,
    country: 6,
    region: 2,
    city: 1,
    resolved: 3,
    attempted: 7,
    success_rate: 3 / 7,
    sources: {
      proxy: 1,
      mmdb: 2,
      reported: 2,
      unmarked: 1,
      missing_ip: 3,
      not_configured: 1,
      no_match: 0,
      resolver_error: 0,
    },
  };
  await withScreen(<QualityReport data={{ ...archived, geography }} />, async (root) => {
    expect(root.textContent).toContain('42.86%');
    expect(root.textContent).toContain('缺少客户端地址 3 条');
    expect(root.textContent).toContain('业务自报 2 条');
    expect(root.textContent).toContain('未配置解析库 1 条');
  });
});
it('shows first and latest visits even when the user profile is missing', async () => {
  await withScreen(
    <People />,
    async (root) => {
      await expect.poll(() => root.textContent).toContain('中国 / GD / Shenzhen');
      expect(root.textContent).toContain('首次访问');
      expect(root.textContent).toContain('最近访问');
      expect(root.textContent).toContain('地域未知');
      expect(root.textContent).toContain('该用户尚无画像');
    },
    {
      page: 'people',
      environment: 'test',
      filters: { user_id: 'u1' },
      can: (permission: string) => permission === 'read:events',
      request: async (path: string) => {
        if (path.endsWith('/profile')) throw new Error('no profile', { cause: 'not_found' });
        if (path.endsWith('/timeline'))
          return {
            items: [],
            geography: {
              first: { occurred_at: range.from, country: 'CN', region: 'GD', city: 'Shenzhen' },
              latest: { occurred_at: range.to },
            },
          };
        return {};
      },
    },
  );
});

it('实收事件排行榜截断后能按标识前缀找到低频到账记录，保留服务', async () => {
  let params: Record<string, unknown> = {};
  await withScreen(
    <Analytics />,
    async () => {
      await page.getByLabelText('步骤 2 服务', { exact: true }).selectOptions('api');
      await page.getByRole('button', { name: '查找步骤 2 事件' }).click();
      await page.getByPlaceholder('输入名称或标识').fill('recharge');
      const hit = page.getByRole('button', { name: /recharge_credited.*1 次/ });
      await expect.element(hit, { timeout: 1800 }).toBeVisible();
      await hit.click();
      await expect
        .element(page.getByLabelText('步骤 2 事件', { exact: true }))
        .toHaveValue('recharge_credited');
      expect(params).toMatchObject({
        environment: 'test',
        service: 'api',
        field: 'event_name',
        prefix: 'recharge',
      });
    },
    {
      page: 'funnel',
      project: { id: 'p', services: ['web', 'api'] },
      can: () => true,
      request: async (path: string, q: Record<string, unknown>) => {
        if (path === 'analytics/catalog') return { events: {} };
        if (q.prefix) {
          params = q;
          return { items: [{ value: 'recharge_credited', count: 1 }] };
        }
        return { truncated: true, items: [{ value: 'landing', count: 999 }] };
      },
    },
  );
});

it('运营模板按已登记和实收标识建立充值漏斗，未收到的步骤仍需选择', async () => {
  await withScreen(
    <Analytics />,
    async () => {
      const button = page.getByRole('button', { name: '充值到账', exact: true });
      await expect
        .poll(() => page.getByLabelText('步骤 1 事件', { exact: true }).element().textContent)
        .toContain('recharge_credited');
      await expect.element(button, { timeout: 800 }).toBeVisible();
      await button.click();
      for (const [index, name] of [
        'recharge_entry_clicked',
        '',
        'payment_method_selected',
        'checkout_started',
        'recharge_credited',
      ].entries()) {
        await expect
          .element(page.getByLabelText('步骤 ' + (index + 1) + ' 事件', { exact: true }))
          .toHaveValue(name);
      }
      await expect.element(page.getByRole('button', { name: '执行查询' })).toBeDisabled();
      await expect.element(button).toBeDisabled();
    },
    {
      page: 'funnel',
      can: () => true,
      request: async (path: string) =>
        path === 'analytics/catalog'
          ? {
              events: {
                checkout_started: {},
                recharge_entry_clicked: {},
                payment_method_selected: {},
                unrelated: {},
              },
            }
          : { items: [{ value: 'recharge_credited', count: 1 }] },
    },
  );
});

it('漏斗诊断区分无交集与有交集未到达，不能把零转化直接归为流失', async () => {
  for (const overlap of [0, 2]) {
    await withScreen(
      <Visual
        tab="funnel"
        labels={{}}
        config={{}}
        drill={() => {}}
        data={{
          range,
          window_seconds: 60,
          steps: [
            {
              step: 1,
              name: 'signup',
              event_count: 7,
              identifiable_users: 7,
              users: 7,
              conversion_from_start: 1,
            },
            {
              step: 2,
              name: 'request',
              event_count: 10,
              identifiable_users: 5,
              users: 0,
              previous_step_overlap: overlap,
              missing_identity_events: 2,
              missing_join_events: 1,
              conversion_from_start: 0,
              conversion_from_previous: 0,
            },
          ],
        }}
      />,
      async (root) => {
        expect(root.textContent).toContain('缺少身份 2 条');
        expect(root.textContent).toContain('缺少关联值 1 条');
        expect(root.textContent).toContain(overlap ? '2 人也到达了上一步' : '与上一步没有共同身份');
        expect(root.textContent).toContain(overlap ? '发生顺序' : '账号标识');
      },
    );
  }
});

it('激活看板分别统计注册后收到请求和经创建密钥后收到请求，生成私有草稿', async () => {
  let draft: Record<string, any> = {};
  await withScreen(
    <BoardTemplates
      create={(v) => {
        draft = v;
      }}
    />,
    async () => {
      await page.getByRole('button', { name: '使用模板', exact: true }).click();
      const choice = page.getByRole('button', { name: /API 激活/ });
      await expect.element(choice, { timeout: 800 }).toBeVisible();
      await choice.click();
      const apply = page.getByRole('button', { name: '使用模板并调整' });
      await expect.element(apply).toBeDisabled();
      await page.getByLabelText('收到 API 请求事件', { exact: true }).selectOptions('received');
      await apply.click();
      expect(draft).toMatchObject({ visibility: 'private', environment: 'test' });
      const funnels = draft.panels.filter((r: Record<string, any>) => r.metric === 'funnel');
      expect(
        funnels.map((r: Record<string, any>) =>
          r.analysis.steps.map((s: Record<string, any>) => s.name),
        ),
      ).toEqual([
        ['user_registered', 'received'],
        ['user_registered', 'api_key_created', 'received'],
      ]);
      expect(funnels[0].analysis.window_seconds).toBe(86400);
    },
    {
      environment: 'test',
      can: () => true,
      request: async (path: string) =>
        path === 'analytics/catalog'
          ? { events: { user_registered: {}, received: {} } }
          : { items: [{ value: 'api_key_created', count: 1 }] },
    },
  );
});

it.each(['received_at', 'occurred_at'])(
  '地域来源按浏览器事件的 %s 统计，旧记录不能被当成解析失败',
  async (time_field) => {
    let body: Record<string, unknown> = {};
    await withScreen(
      <Geography refreshKey={0} timeField={time_field} />,
      async (root) => {
        const toggle = page.getByRole('button', { name: '查看解析来源' });
        await expect.element(toggle, { timeout: 900 }).toBeVisible();
        await toggle.click();
        await expect.poll(() => root.textContent).toContain('未标记 7 条');
        expect(root.textContent).toContain('未配置解析库 1 条');
        expect(root.textContent).toContain('本地解析 2 条');
        expect(root.textContent).toContain('66.67%');
        expect(root.textContent).toContain('20.00%');
        expect(body).toMatchObject({
          time_field,
          kind: 'event',
          metric: 'count',
          service: 'web',
          filters: [{ field: 'source', op: 'eq', value: 'browser' }],
          group_by: ['ctx.geo_resolution'],
        });
      },
      {
        scope: { environment: 'test', service: 'web' },
        request: async (_p: string, _q: unknown, _m: string, v: Record<string, any>) => {
          if (v.group_by[0] === 'ctx.geo_resolution') {
            body = v;
            return {
              rows: [
                { group: { 'ctx.geo_resolution': 'unknown' }, event_count: 7 },
                { group: { 'ctx.geo_resolution': 'mmdb' }, event_count: 2 },
                { group: { 'ctx.geo_resolution': 'not_configured' }, event_count: 1 },
              ],
            };
          }
          return {
            rows: [
              { group: { 'ctx.country': 'unknown' }, event_count: 8, unique_users: 7 },
              { group: { 'ctx.country': 'US' }, event_count: 2, unique_users: 1 },
            ],
          };
        },
      },
    );
  },
);

it('keeps registration LTV and confirmation-day losses separate in authorised CSV and hides the action for readers', async () => {
  const report = (
    <GoalRows
      data={{
        range: { from: '2026-02-01', to: '2026-02-02' },
        definition_version: 5,
        rows: [],
        growth: {
          activation: [],
          periods: {},
          revenue: [
            {
              key: 'sale',
              label: '销售',
              by_currency: [{ currency: 'CNY', orders: 0, net_minor: '-300' }],
            },
          ],
          lifetime: [
            {
              key: 'sale',
              label: '销售',
              days: 7,
              cohort: 3,
              status: 'observed',
              by_currency: [
                { currency: 'CNY', ltv_minor: '333.67' },
                { currency: 'USD', ltv_minor: '20.00' },
              ],
            },
          ],
        },
      }}
    />
  );
  const action = '导出期间收支与生命周期价值';
  await withScreen(report, async (root) => {
    expect(root.textContent).toContain('333.67');
    expect(root.textContent).toContain('20.00');
    expect(root.textContent).not.toContain(action);
  });
  await withScreen(
    report,
    async () => {
      let file: Promise<string> | undefined;
      const anchor = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        file = fetch(this.href).then((r) => r.text());
      });
      try {
        await page.getByRole('button', { name: action }).click();
        const text = await file;
        expect(text).toBeDefined();
        const rows = text!.trim().split('\r\n');
        expect(rows).toHaveLength(4);
        expect(rows[1]).toContain('"period"');
        expect(rows[1]).toContain('-300');
        expect(rows[2]).toContain('"registration","7","3"');
        expect(rows[2]).toContain('"333.67"');
        expect(rows[3]).toContain('"USD"');
        expect(rows[3]).toContain('"20.00"');
      } finally {
        anchor.mockRestore();
      }
    },
    { can: (permission: string) => permission === 'export:csv' },
  );
});

const article = {
  label: '课程详情',
  page_key: 'course',
  content_id: 'math',
  mapping: 'resolved',
  page_url: 'https://school.example/course/%6Dath',
  values: { views: 1 },
  quality: { complete: 1 },
  successors: [],
  predecessors: [],
  vitals: [],
};
const articleReport = {
  definition_version: 8,
  rows: [article],
  total: 1,
  totals: article,
  orphan_leaves: { count: 0 },
  rules: { view: ['page_view'], leave: ['page_leave'] },
};

it.each(
  ['访问用户', '查看转化', '完整 · 1'].flatMap((name) => [
    { name, channel: 'newsletter', item: article, version: 8 },
    ...samples(774, 3, (rng) => {
      const slug = arb.string('abcdefghijk', 2, 10)(rng);
      return {
        name,
        channel: arb.string('abcde.-_', 2, 18)(rng),
        item: { ...article, content_id: slug, page_url: 'https://school.example/course/' + slug },
        version: rng.int(1, 128),
      };
    }),
  ]),
)(
  '按渠道筛选后从具体地址下钻到$name 不能扩大 $channel 范围',
  async ({ name, channel, item, version }) => {
    const go = vi.fn();
    await withScreen(
      <Operating />,
      async () => {
        await page.getByText(/课程详情/).click();
        await page.getByRole('button', { name, exact: true }).click();
        expect(go).toHaveBeenCalledWith(
          name === '查看转化' ? 'indicators' : 'visitors',
          expect.objectContaining({
            channel,
            page_key: 'course',
            content_id: item.content_id,
            page_url: item.page_url,
            mapping: 'resolved',
            definition_version: version,
          }),
        );
      },
      {
        page: 'pages',
        go,
        can: () => true,
        filters: { channel },
        request: async () => ({ ...articleReport, definition_version: version, rows: [item] }),
      },
    );
  },
);

it.each([
  { key: 'course', drafts: 0 },
  ...samples(775, 4, (rng) => ({ key: 'course_' + arb.hex(7)(rng), drafts: rng.int(1, 15) })),
])(
  '其他环境的版本占满第一页后，新建草稿仍应沿用当前环境的最新发布版本 $key',
  async ({ key, drafts }) => {
    const version = {
      version: 8,
      environment: 'test',
      published_at: '2026-01-01T00:00:00Z',
      pages: [{ key, label: '课程详情', route: '/courses' }],
      goals: [],
      actions: {},
    };
    await withScreen(
      <Operating />,
      async () => {
        await page.getByRole('button', { name: '口径管理' }).click();
        await page.getByRole('button', { name: '新建草稿' }).click();
        await expect.element(page.getByLabelText('页面标识', { exact: true })).toHaveValue(key);
      },
      {
        page: 'pages',
        can: () => true,
        environment: 'test',
        request: async (path: string, q: Record<string, unknown>) => {
          if (path === 'analytics/pages') return articleReport;
          return q.cursor
            ? {
                items: [
                  ...Array.from({ length: drafts }, (_, i) => ({
                    ...version,
                    version: 9 + drafts - i,
                    pages: [],
                    published_at: undefined,
                  })),
                  version,
                  { ...version, version: 5, pages: [] },
                ],
                revision: 114 + drafts,
              }
            : {
                items: Array.from({ length: Number(q.limit) }, (_, i) => ({
                  ...version,
                  version: 110 + drafts - i,
                  environment: 'preview',
                })),
                revision: 114 + drafts,
                next_cursor: 'next',
              };
        },
      },
    );
  },
);

it.each([true, false])(
  'removing another visitor filter cannot invert or drop has_error=%s',
  async (has_error) => {
    for (const release of samples(730, 4, arb.string('abc123.-', 1, 16))) {
      const go = vi.fn();
      await withScreen(
        <Operating />,
        async () => {
          await page.getByRole('button', { name: '移除版本筛选' }).click();
          expect(go).toHaveBeenCalledWith('visitors', {
            has_error,
            action: 'submit',
            definition_version: 8,
          });
          await page.getByRole('button', { name: '移除关联错误筛选' }).click();
          expect(go).toHaveBeenLastCalledWith('visitors', {
            release,
            action: 'submit',
            definition_version: 8,
            has_error: undefined,
          });
        },
        {
          page: 'visitors',
          filters: { has_error, release, action: 'submit', definition_version: 8 },
          go,
          request: async () => ({ ...articleReport, rows: [], total: 0 }),
        },
      );
    }
  },
);

it('shows the entrance, expands the clicked control, and scopes replay to this visit', async () => {
  const go = vi.fn(),
    select = vi.fn();
  const transition = {
    status: 'confirmed',
    source: '首页',
    target: '课程详情',
    label: '推荐卡片',
    type: 'click',
    duration_ms: 230,
  };
  const entered_at = '2026-12-11T10:10:00Z';
  await withScreen(
    <JourneyRows
      data={{
        summary: { values: { views: 1 }, quality: { coverage: 0 } },
        overview: {
          first_page: '首页',
          recent_page: '课程详情',
          clicks: 1,
          arrived: 1,
          exposures: 2,
          inferred: 0,
        },
        rows: [
          {
            service: 'web',
            label: '课程详情',
            entered_at,
            replay_session_id: 'selected-session',
            arrival: transition,
            actions: [
              {
                at: entered_at,
                name: 'element_click',
                label: '开始学习',
                properties: { position: 5, element_id: 'study_button' },
              },
            ],
            outcomes: [],
          },
        ],
      }}
    />,
    async (host) => {
      expect(host.textContent).toContain('首页 → 推荐卡片 → 课程详情');
      expect(host.textContent).toContain('确认到达 · 230 ms');
      await page.getByText('点击 开始学习').click();
      await expect.poll(() => host.textContent).toContain('study_button');
      await page.getByRole('button', { name: '本次会话回放' }).click();
      expect(select).toHaveBeenCalledWith('web');
      expect(go).toHaveBeenCalledWith('replays', { session_id: 'selected-session' });
    },
    { can: () => true, go, select },
  );
});

it('isolates tab details, explains linked origins and jumps to the matched operation in a recording', async () => {
  const at = '2026-12-11T10:10:00Z',
    go = vi.fn();
  const base = { entered_at: at, service: 'web', outcomes: [], actions: [] };
  await withScreen(
    <JourneyRows
      data={{
        summary: { values: { views: 2 }, quality: {} },
        overview: {
          first_at: at,
          recent_at: at,
          tabs: 2,
          session_count: 2,
          linked_views: 1,
          repeated_submissions: 1,
        },
        rows: [
          { ...base, step: 1, tab_number: 1, label: '书城', identity: 'linked', route: '/shelf' },
          {
            ...base,
            step: 2,
            tab_number: 2,
            parent_tab: 1,
            parent_step: 1,
            label: '书目',
            navigation_type: 'new_tab',
            identity: 'account',
            actions: [
              {
                at,
                service: 'web',
                source: 'browser',
                name: 'request_started',
                label: 'request_started',
                trigger_label: '预订',
                request_ref: 'abc',
                replay_event_id: 'action',
              },
              {
                at,
                service: 'api',
                source: 'server',
                name: 'paid',
                label: '付款成功',
                request_ref: 'abc',
              },
            ],
          },
        ],
      }}
    />,
    async (host) => {
      expect(host.textContent).toContain('匿名访问 · 已关联');
      expect(host.textContent).toContain('同业务键重复提交 1 次');
      expect(host.textContent).toContain('点击「预订」 → 发起请求 → api · 付款成功');
      await page.getByRole('button', { name: '标签 2', exact: true }).click();
      await expect.poll(() => host.textContent).not.toContain('/shelf');
      expect(host.textContent).toContain('承接步骤 #1 · 来自标签 1');
      await page.getByRole('button', { name: '回放此刻' }).click();
      await expect.poll(() => go.mock.calls).toEqual([['replays', { id: 'clip', offset: 320 }]]);
    },
    {
      can: () => true,
      go,
      select: vi.fn(),
      request: async (path: string, q: Record<string, string>) =>
        path === 'replays/locate' && q.event_id === 'action' && q.service === 'web'
          ? { status: 'matched', replay_id: 'clip', offset_ms: 320 }
          : {},
    },
  );
});

it('renders a recorded interface behind the click and explains older outline-only frames without blanking on a page switch', async () => {
  const layout = { type: 'layout', width: 240, height: 160, scroll_x: 0, scroll_y: 0, boxes: [] };
  const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
  const frames = [
    { ...layout, t: 0 },
    { ...layout, webp, t: 500 },
    { type: 'click', t: 520, x: 23, y: 70 },
    { type: 'navigate', t: 550 },
    { ...layout, width: 320, webp, t: 660 },
    { type: 'end', t: 680 },
  ];
  await withScreen(
    <Replays />,
    async (host) => {
      await expect.poll(() => host.textContent).toContain('脱敏界面回放');
      expect(host.querySelector('image')?.getAttribute('href')).toBe(
        'data:image/webp;base64,' + webp,
      );
      expect(host.querySelector('circle')?.getAttribute('cx')).toBe('23');
      await page.getByRole('button', { name: '后退 5 秒' }).click();
      await expect.poll(() => host.textContent).toContain('仅保存了布局轮廓');
      expect(host.querySelector('image')).toBeNull();
      await page.getByText('点击与切页', { exact: true }).click();
      await page.getByRole('button', { name: /· 切页/ }).click();
      await expect
        .poll(() => host.querySelector('.replay')?.getAttribute('viewBox'))
        .toBe('0 0 320 160');
    },
    {
      service: 'web',
      filters: { id: 'example', offset: 520 },
      request: async () => ({ chunks: [{ seq: 0, frames }] }),
    },
  );
});

it('shows current coverage incidents with the exact inspection window and separates historical gaps', async () => {
  const focus = vi.fn(),
    go = vi.fn();
  await withScreen(
    <>
      <CollectionAlert />
      <UrlGaps
        data={{
          rows: [{ page_url_gaps: { insufficient_evidence: 3, restricted: 2, missing: 1 } }],
        }}
      />
      <QualityReport
        data={{
          ...archived,
          pages: {
            views: 10,
            reported: 6,
            backfilled: 3,
            restricted: 1,
            insufficient_evidence: 0,
            missing: 0,
          },
        }}
      />
    </>,
    async (root) => {
      await expect.poll(() => root.textContent).toContain('近 15 分钟采集告警');
      expect(root.textContent).toContain('历史证据不足 3 条');
      expect(root.textContent).toContain('页面 URL 覆盖率　90.00%');
      expect(root.textContent).toContain('历史还原 3 条');
      expect(root.textContent).toContain('国家或地区缺失率 25.00%');
      await page.getByRole('button', { name: '查看质量巡检' }).click();
      expect(go).toHaveBeenCalledWith('inspection');
      expect(focus).toHaveBeenCalledWith({ from: range.from, to: range.to });
    },
    {
      focus,
      go,
      request: async () => ({
        range,
        alerts: [{ metric: 'country_missing_rate', value: 0.25, threshold: 0.05 }],
      }),
    },
  );
});

it('流量排除规则不重复展示，也不会混入可编辑筛选', async () => {
  await withScreen(
    <EventReport catalog={{}} />,
    async () => {
      await page.getByRole('button', { name: '筛选 · 1', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: '筛选与分组' });
      expect(drawer.element().textContent).not.toMatch(/统计前已排除|当前项目与权限范围内的记录/);
      expect(drawer.element().hasAttribute('aria-describedby')).toBe(false);
      await page.getByRole('button', { name: '添加条件' }).click();
      const description = drawer.element().getAttribute('aria-describedby');
      expect(description && document.getElementById(description)?.textContent).toBe(
        '同时满足所有条件',
      );
      await page.getByRole('button', { name: '删除条件 2' }).click();
      await page.getByRole('button', { name: '高级模式' }).click();
      expect(
        JSON.parse((page.getByRole('textbox').element() as HTMLTextAreaElement).value).filters,
      ).toEqual([{ field: 'service', op: 'eq', value: 'web' }]);
    },
    { filters: { conditions: [{ field: 'service', op: 'eq', value: 'web' }] } },
  );
});

it.each(samples(923, 3, arb.int(1, 20)))(
  '不同设备数下指标卡只显示访客和人均结果，缺少身份的事件不稀释均值（%i）',
  async (devices) => {
    const calls: Record<string, unknown>[] = [];
    await withScreen(
      <EventReport catalog={{}} />,
      async (root) => {
        await expect.poll(() => root.querySelectorAll('.bi-kpi').length).toBe(3);
        expect(root.textContent).not.toMatch(
          /去重标识|每标识|整个时段内去重|无法推断真人数|已排除标记|排除已标记/,
        );
        expect(page.getByTitle('查看触发次数趋势').element().textContent).toBe(
          '触发次数' + (devices + 6),
        );
        expect(page.getByTitle('查看访客数趋势').element().textContent).toBe(
          '访客数' + (devices + 3),
        );
        expect(page.getByTitle('查看人均次数趋势').element().textContent).toBe('人均次数1');
        expect(calls.length).toBeGreaterThan(0);
        expect(
          calls.every((b) => b.time_field === 'occurred_at' && b.include_identities === true),
        ).toBe(true);
      },
      {
        filters: { compare: '' },
        can: () => true,
        request: async (
          _path: string,
          _params: unknown,
          _method: string,
          body: Record<string, unknown>,
        ) => {
          if (_path !== 'analytics/query') return { items: [] };
          calls.push(body);
          return {
            range: { from: '2026-12-11T10:05:00Z', to: '2026-12-11T10:15:00Z' },
            rows:
              body.granularity || body.group_by
                ? []
                : [
                    {
                      group: {},
                      event_count: devices + 6,
                      unique_users: devices + 3,
                      identities: {
                        accounts: 2,
                        anonymous_devices: devices,
                        sessions: 1,
                        unidentified_events: 3,
                      },
                    },
                  ],
          };
        },
      },
    );
  },
);

it.each(['unknown', ...samples(940, 2, arb.hex(12))])(
  'groups aliases by resolved account and opens even a literal account id %s',
  async (account_id) => {
    const go = vi.fn();
    await withScreen(
      <EventReport catalog={{}} />,
      async (root) => {
        await page.getByRole('button', { name: '常用模板' }).click();
        await page.getByRole('button', { name: /用户行为/ }).click();
        await expect
          .element(page.getByLabelText('分组', { exact: true }), { timeout: 600 })
          .toHaveValue('account_id');
        await expect.poll(() => root.querySelector('.bi-groupname')?.textContent).toBe(account_id);
        await page.getByRole('button', { name: '行为轨迹' }).click();
        expect(go).toHaveBeenCalledWith('people', { user_id: account_id });
        await page.getByText(account_id, { exact: true }).click();
        await expect
          .poll(() => root.querySelector('.conditions')?.textContent)
          .toContain(account_id);
      },
      {
        go,
        can: () => true,
        request: async (_p: string, _q: unknown, _m: string, body: Record<string, any>) => ({
          range,
          rows: body.group_by?.includes('account_id')
            ? [{ group: { account_id }, event_count: 2, unique_users: 1 }]
            : [],
        }),
      },
    );
  },
);

it.each([1, 199, 200])('活跃用户仅在达到上限时提示列表可能不完整（%i）', async (count) => {
  await withScreen(
    <UserDirectory />,
    async (root) => {
      await expect.poll(() => root.textContent).toContain('visitor-0');
      expect(root.textContent?.includes('结果可能不完整')).toBe(count === 200);
    },
    {
      request: async () => ({
        rows: Array.from({ length: count }, (_, i) => ({
          group: { account_id: 'visitor-' + i },
          event_count: count - i,
        })),
      }),
    },
  );
});

it.each(samples(941, 3, arb.hex(8)))(
  'keeps unidentified events out of the average formula for %s',
  async (name) => {
    const set = vi.fn();
    await withScreen(
      <FormulaFields
        catalog={{ events: { [name]: {} } }}
        value={{ operation: 'add', terms: [], time_field: 'occurred_at' }}
        set={set}
      />,
      async () => {
        await page.getByRole('button', { name: '人均次数模板' }).click();
        expect(set).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: 'divide',
            terms: [
              { events: [name], metric: 'identified_count' },
              { events: [name], metric: 'unique_users' },
            ],
          }),
        );
      },
    );
  },
);

it.each(samples(942, 3, arb.int(1, 500)))(
  'preserves delivered averages in tables and trends when %i unidentified events have no breakdown',
  async (missing) => {
    const rows = [
      { group: {}, bucket: range.from, value: 7, event_count: 14 + missing, unique_users: 2 },
    ];
    await withScreen(
      <JobReport job={{ kind: 'query', result: { ...result, rows } }} />,
      async (root) => {
        expect(root.querySelector('tbody tr td:nth-child(3)')?.textContent).toBe('7');
        await page.getByRole('button', { name: '表格' }).click();
        await expect
          .poll(() => root.querySelector('.trend tbody tr td:last-child')?.textContent)
          .toBe('7');
      },
    );
  },
);

it.each(['received_at', 'occurred_at'])(
  'preserves inventory %s and selected service in business trend drilldown',
  async (time_field) => {
    const go = vi.fn();
    await withScreen(
      <Operating />,
      async () => {
        await page.getByText('订单创建').click();
        await page.getByRole('button', { name: /业务趋势/ }).click();
        expect(go).toHaveBeenCalledWith(
          'analytics',
          expect.objectContaining({
            event_name: 'order',
            report: expect.objectContaining({ time_field }),
            conditions: expect.arrayContaining([{ field: 'service', op: 'eq', value: 'web' }]),
          }),
        );
      },
      {
        go,
        page: 'inventory',
        can: () => true,
        request: async () => ({
          range,
          time_field,
          services: ['web'],
          signals: ['event'],
          sheet: 'events',
          rows: [
            {
              name: 'order',
              kind: 'event',
              service: 'web',
              source: 'server',
              release: 'stable',
              label: '订单创建',
              fields: [],
            },
          ],
        }),
      },
    );
  },
);
it.each([
  ['account_id', 'service'],
  ['service', 'account_id'],
  ['service', 'ctx.user_id'],
])('distinguishes literal unknown and missing ids when drilling from %s × %s', async (a, b) => {
  const drill = vi.fn();
  await withScreen(
    <PivotTable
      data={{
        rows: [
          {
            group: { service: 'web', account_id: 'unknown', 'ctx.user_id': 'unknown' },
            event_count: 17,
          },
        ],
      }}
      definition={{ group_by: [a, b], metric: 'count' }}
      label={(_field, v) => v}
      drill={drill}
    />,
    async (root) => {
      const cell = root.querySelector('td button') as HTMLButtonElement;
      expect(cell.disabled).toBe(b === 'ctx.user_id');
      cell.click();
      if (b === 'ctx.user_id') expect(drill).not.toHaveBeenCalled();
      else
        expect(drill).toHaveBeenCalledWith(
          expect.arrayContaining([{ field: 'account_id', op: 'eq', value: 'unknown' }]),
        );
    },
  );
});

it.each(samples(944, 3, arb.int(10000, 90000)))(
  'shows a single registered event out of %i in overview coverage',
  async (total) => {
    await withScreen(
      <EventReport home catalog={{ events: { order: {} } }} />,
      async (root) => {
        await expect.poll(() => root.textContent).toContain('未登记');
        const value = Number(root.textContent?.match(/已登记 ([0-9.]+)%/)?.[1]);
        expect(value).toBeGreaterThan(0);
        expect(value * total).toBeCloseTo(100, 0);
      },
      reportContext(
        [
          ['other', total - 1],
          ['order', 1],
        ],
        [],
        total,
      ),
    );
  },
);
