import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { page } from 'vitest/browser';
import { Context } from '../common';
import { Trend } from '../charts';
import { EventReport } from '../bi-workbench';
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import type { ContextType, ReactNode } from 'react';

async function withScreen(node: ReactNode, check: (root: HTMLElement) => Promise<void>) {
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
    await check(host);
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
