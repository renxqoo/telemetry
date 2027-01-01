import '../styles/app.css';
import '../styles/bi.css';
import { createRoot } from 'react-dom/client';
import type { ContextType, ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { it, expect, vi } from 'vitest';
import { page } from 'vitest/browser';
import { arb, samples } from '../../../../tests/support/property.js';
import { Context } from '../common';
import { QualityReport } from '../quality-report';
import { Analytics } from '../analytics';
import type { Row } from '../model';

const range = { from: '2026-12-31T14:00:00.000Z', to: '2026-12-31T16:00:00.000Z' };
async function mount(
  content: ReactNode,
  check: (host: HTMLElement) => Promise<void>,
  options: Row = {},
) {
  const host = document.createElement('div');
  host.style.width = '342px';
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settings = {
    project: { id: 'preview', services: ['web'] },
    session: { id: 'session' },
    scope: { environment: 'test' },
    filters: {},
    environment: 'test',
    range,
    can: () => false,
    ...options,
  };
  try {
    root.render(
      <QueryClientProvider client={client}>
        <Context.Provider value={settings as unknown as ContextType<typeof Context>}>
          {content}
        </Context.Provider>
      </QueryClientProvider>,
    );
    await expect.poll(() => host.childElementCount).toBeGreaterThan(0);
    await check(host);
  } finally {
    root.unmount();
    host.remove();
    client.clear();
  }
}
function report(collection: Row) {
  return (
    <QualityReport
      data={{
        range,
        collection,
        quality: [],
        alerts: [],
        rejection_samples: [],
        metrics: {},
        rules: [],
      }}
    />
  );
}
it.each([1, ...samples(4101, 2, arb.int(2, 20))])(
  '巡检分母为原始事件，身份字段不能展示为人数，切换版本视图保留缺失证据 (%s)',
  async (n) => {
    const row = {
      release: 'web-46',
      service: 'web',
      source: 'browser',
      events: 10 * n,
      automated: 2 * n,
      test: n,
      internal: 3 * n,
      included: 4 * n,
      browser_events: 10 * n,
      device_missing: 3 * n,
      device_unknown: n,
      account: 6 * n,
      device: 2 * n,
      session: n,
      no_identity: n,
      sampled: n,
      truncated: 0,
      time_missing: 0,
      late_60s: 2 * n,
      late_1h: n,
      before_window: n,
      clock_ahead_60s: n,
      lag_samples: 9 * n,
      p50_lag_ms: 1800,
      p95_lag_ms: 172800000,
      max_lag_ms: 172800000,
      views: 4 * n,
      complete: n,
      lower_bound: n,
      interrupted: 0,
      conflict: n,
      missing: n,
      orphan_leaves: n,
    };
    await mount(report({ ...row, releases: [row] }), async (host) => {
      const area = host.querySelector('[aria-label="版本采集完整性"]')!;
      expect(area.textContent).toContain('60.00%');
      expect(area.textContent).toContain('有账号 60.00%');
      expect(area.textContent).not.toMatch(/不能用来推算|无法推断真人数/);
      expect(area.textContent).toContain('采样');
      expect(area.querySelector('td[data-field="included"]')?.textContent).toBe(String(4 * n));
      for (const [label, key, expected] of [
        ['入库时差', 'p95_lag_ms', '2 天'],
        ['身份字段', 'account', String(6 * n)],
        ['时长证据', 'orphan_leaves', String(n)],
      ]) {
        await page.getByRole('button', { name: label, exact: true }).click();
        expect(area.querySelector('td[data-field="' + key + '"]')?.textContent).toBe(expected);
      }
      expect(area.textContent).not.toMatch(/NaN|Infinity/);
      expect(area.scrollWidth).toBeLessThanOrEqual(area.clientWidth);
    });
  },
);
it('空窗口不报告虚构的零延迟或零缺失率', async () => {
  await mount(report({ events: 0, releases: [] }), async (host) => {
    expect(host.textContent).toContain('此窗口没有普通事件');
    expect(host.textContent).not.toMatch(/NaN|Infinity|0\.00%/);
  });
});
it('超限明确拒绝后可以缩短到最后半个时间窗，不能返回截断的巡检结果', async () => {
  const zoom = vi.fn();
  await mount(
    <Analytics />,
    async (host) => {
      await page.getByRole('button', { name: '执行查询' }).click();
      await expect.poll(() => host.textContent).toContain('超限样例');
      const button = page.getByRole('button', { name: '缩短至后半段' });
      expect(button.elements()).toHaveLength(1);
      await button.click();
      expect(zoom).toHaveBeenCalledWith({ from: '2026-12-31T15:00:00.000Z', to: range.to });
      expect(host.textContent).not.toContain('查询结果');
    },
    {
      zoom,
      page: 'inspection',
      request: async (path: string) => {
        if (path === 'analytics/catalog') return { events: {} };
        throw new Error('超限样例', { cause: 'payload_too_large' });
      },
    },
  );
});
it('对比范围不完整时明确说明基线缺口', async () => {
  await mount(
    <QualityReport
      data={{
        range,
        baseline: { partial: true },
        quality: [],
        alerts: [],
        rejection_samples: [],
        metrics: {},
        rules: [],
      }}
    />,
    async (host) => {
      expect(host.textContent).toContain('上期超出数据保留范围');
    },
  );
});
