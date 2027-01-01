import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { Context, type Workspace } from '../common';
import { GoalRows, PageNumbers, rate } from '../operating-report';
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
