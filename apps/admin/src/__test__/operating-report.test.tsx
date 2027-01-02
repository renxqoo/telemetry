import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { Context, type Workspace } from '../common';
import { GoalRows, PageNumbers, PageRows, rate } from '../operating-report';
import { arb, samples } from '../../../../tests/support/property.js';

it('distinguishes unavailable and measured-zero growth, requests lacking evidence and session-only visitors', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const count of samples(407, 4, arb.int(1, 99))) {
      const data = {
        totals: {
          values: { views: count + 5, visitors: count + 3, accounts: 1, anonymous: 2 },
          quality: { unidentified: 2 },
        },
        rows: [],
        growth: {
          active_accounts: count,
          registered_accounts: null,
          activated_accounts: 0,
          unidentified_activations: count,
          periods: {},
          activation: [
            {
              label: '成交',
              mature: 3,
              unmatched_results: 1,
              unmatched_requests: 2,
              success_rate: null,
              arrival_rate: null,
            },
          ],
        },
      };
      root.render(
        <Context.Provider value={{ can: () => false } as unknown as Workspace}>
          <PageNumbers data={data} />
          <GoalRows data={data} />
        </Context.Provider>,
      );
      await expect.poll(() => host.textContent).toContain('仅会话 ' + count);
      expect(host.textContent).toContain('缺少身份 2');
      expect(host.textContent).toContain('服务端注册未配置');
      expect(host.textContent).toContain('服务端激活0');
      expect(host.textContent).toContain('排除缺账号的激活记录 ' + count + ' 条');
      expect(
        Array.from(host.querySelectorAll('td')).filter((cell) => cell.textContent === '待补齐'),
      ).toHaveLength(2);
    }
  } finally {
    root.unmount();
    host.remove();
  }
});

it('keeps nonzero coverage visible when only one duration is complete', () => {
  for (const total of samples(943, 20, arb.int(20001, 900000))) {
    const shown = parseFloat(rate(1 / total));
    expect(shown).toBeGreaterThan(0);
    expect(shown * total).toBeCloseTo(100, 0);
  }
  expect(rate(0)).toBe('0%');
  expect(rate(null)).toBe('—');
});

it('keeps reported visitors separate from fingerprint estimates and uses each page’s anonymous views for coverage', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    for (const n of samples(277, 4, arb.int(5, 90))) {
      const values = { views: n + 10, visitors: n, accounts: 2, anonymous: n - 2 };
      const page = { label: '首页', successors: [], values, quality: { complete: 0 } };
      const data = {
        totals: {
          values: { ...values, views: n + 18, visitors: n + 1, anonymous_visitor_estimate: 3 },
          quality: { anonymous_views: n + 7, fingerprinted_views: n + 2 },
        },
        rows: [
          {
            ...page,
            values: { ...values, anonymous_visitor_estimate: 2 },
            quality: { ...page.quality, anonymous_views: n, fingerprinted_views: n - 1 },
          },
          {
            ...page,
            label: '详情',
            values: {
              views: 4,
              visitors: 1,
              accounts: 0,
              anonymous: 1,
              anonymous_visitor_estimate: null,
            },
            quality: { ...page.quality, anonymous_views: 4, fingerprinted_views: 0 },
          },
          {
            ...page,
            label: '账号访问',
            values: { ...values, accounts: n, anonymous: 0, anonymous_visitor_estimate: null },
            quality: { ...page.quality, anonymous_views: 0, fingerprinted_views: 0 },
          },
        ],
      };
      root.render(
        <>
          <PageNumbers data={data} />
          <PageRows data={data} />
        </>,
      );
      await expect.poll(() => host.textContent).toContain('指纹覆盖 ' + (n + 2) + ' / ' + (n + 7));
      const stat = (label: string) =>
        Array.from(host.querySelectorAll('small'))
          .find((node) => node.textContent === label)
          ?.parentElement?.querySelector('strong')?.textContent;
      expect(stat('访客数')).toBe(String(n + 1));
      expect(stat('匿名访客估算')).toBe('3');
      expect(host.querySelector('td[data-label="访客数"]')?.textContent).toBe(String(n));
      const estimates = host.querySelectorAll('td[data-label="匿名访客估算"]');
      expect(estimates[0]?.textContent).toBe('2指纹覆盖 ' + (n - 1) + ' / ' + n + ' 次浏览');
      expect(estimates[1]?.textContent).toBe('—指纹覆盖 0 / 4 次浏览');
      expect(estimates[2]?.textContent).toBe('—');
      root.render(
        <>
          <PageNumbers data={{ totals: page }} />
          <PageRows data={{ rows: [page] }} />
        </>,
      );
      await expect.poll(() => stat('匿名访客估算')).toBe('—');
      expect(host.querySelector('td[data-label="匿名访客估算"]')?.textContent).toBe('—');
      expect(host.textContent).not.toContain('指纹覆盖');
    }
  } finally {
    root.unmount();
    host.remove();
  }
});
