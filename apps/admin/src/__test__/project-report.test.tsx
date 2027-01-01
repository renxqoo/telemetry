import { page } from 'vitest/browser';
import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { arb, sampleCases, samples } from '../../../../tests/support/property.js';
import { Context, type Workspace } from '../common';
import ProjectReport from '../project-report';

const range = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-01T01:00:00.000Z' };

async function withReport(
  rows: (string | number | null)[][],
  check: (host: HTMLElement, calls: unknown[]) => Promise<void>,
) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: unknown[] = [];
  const scope = {
    project: { id: 'test' },
    session: { id: 'staff' },
    environment: 'qa',
    range,
    request: (path: string, params: unknown) => {
      calls.push([path, params]);
      return Promise.resolve({
        as_of: '2026-11-01T00:59:44.000Z',
        report: {
          title: '门店报表',
          summary: [['订单数', 0]],
          notices: ['来源待确认'],
          sections: [
            {
              title: '分店明细',
              note: '按分店统计',
              columns: ['名称', '比率'],
              rows,
            },
          ],
        },
      });
    },
  } as unknown as Workspace;
  try {
    root.render(
      <QueryClientProvider client={client}>
        <Context.Provider value={scope}>
          <ProjectReport />
        </Context.Provider>
      </QueryClientProvider>,
    );
    await check(host, calls);
  } finally {
    root.unmount();
    client.clear();
    host.remove();
  }
}

it('renders project metrics as text under the selected scope and preserves zero and unknown values', async () => {
  const rows = [
    ['<img src=x>', null],
    ['直销', 0],
    ...[0.0041, 0.1234, -0.000001, 0.9999, 3.14159265, 0.1, 10.01].map((value) => [
      range.from,
      value,
    ]),
  ];
  await withReport(rows, async (host, calls) => {
    await expect.poll(() => host.querySelectorAll('tbody tr').length).toBe(9);
    expect(calls).toEqual([['analytics/project-report', { environment: 'qa', ...range }]]);
    expect(host.textContent).toContain('来源待确认');
    expect(host.textContent).toContain('统计期已截至入库截止时间');
    expect(host.textContent).toContain('<img src=x>');
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('strong')?.textContent).toBe('0');
    expect(host.querySelector('tbody')?.textContent).toContain('—');
    expect(
      Array.from(host.querySelectorAll('tbody tr'))
        .slice(2)
        .map((row) => Array.from(row.querySelectorAll('td'), (td) => td.textContent)),
    ).toEqual(
      [0.0041, 0.1234, -0.000001, 0.9999, 3.14159265, 0.1, 10.01].map((n) => [
        range.from,
        String(n),
      ]),
    );
    await page.getByLabelText('在本页查找').fill('0.0041');
    await expect.poll(() => host.querySelectorAll('tbody tr').length).toBe(1);
    expect(host.querySelector('tbody')?.textContent).toContain('0.0041');
    await page.getByLabelText('包含统计期结束后补到的事件').click();
    await expect
      .poll(() => calls.at(-1))
      .toEqual(['analytics/project-report', { environment: 'qa', ...range, as_of: range.to }]);
  });
});

it('property: project report search finds the exact decimals and original timestamps without rounding or localizing them', async () => {
  const values = sampleCases(
    2731129,
    10,
    arb.finiteDouble(),
    Number.MIN_VALUE,
    Number.MAX_VALUE,
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    0.0041,
    0.004100000000000001,
    -0.0000001,
  );
  const labels = samples(
    2731130,
    values.length,
    arb.oneOf(
      arb.instant(),
      arb.map(arb.utf8String(3, 12), (text) => '门店 <' + text + '>'),
    ),
  );
  const rows = values.map((value, index) => [labels[index], value]);
  const expected = values.map((value, index) => [labels[index], JSON.stringify(value)]);
  await withReport(rows, async (host) => {
    function visibleRows() {
      return Array.from(host.querySelectorAll('tbody tr'), (row) =>
        Array.from(row.querySelectorAll('td'), (cell) => cell.textContent),
      );
    }
    await expect.poll(() => host.querySelectorAll('tbody tr').length).toBe(rows.length);
    expect(visibleRows()).toEqual(expected);
    for (const term of expected.flat()) {
      await page.getByLabelText('在本页查找').fill(term);
      const matches = expected.filter((row) => row.some((cell) => cell.includes(term)));
      await expect.poll(visibleRows).toEqual(matches);
    }
  });
});
