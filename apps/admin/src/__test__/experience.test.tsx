import { useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, afterEach } from 'vitest';
import { page } from 'vitest/browser';
import { LoginScreen, SignIn } from '../auth';
import { Choice, Filters, DataTable } from '../common';
import type { Row, Session } from '../model';

const host = document.createElement('div');
let unmount: () => void;
function render(view: ReactNode) {
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(view);
  unmount = () => root.unmount();
  return root;
}
afterEach(() => {
  unmount();
  host.remove();
});
const button = (name: string) => page.getByRole('button', { name, exact: true });
function Search() {
  const [value, set] = useState<Row>({});
  return (
    <>
      <Filters
        fields="name release status source"
        choices={{ source: ['server', 'browser'] }}
        value={value}
        apply={set}
      />
      <output>{JSON.stringify(value)}</output>
    </>
  );
}
it('clears typed filters on reset even before the first search', async () => {
  render(<Search />);
  const input = page.getByLabelText('名称', { exact: true });
  await input.fill('checkout');
  await button('重置').click();
  await expect.element(input, { timeout: 600 }).toHaveValue('');
});
it('preserves real service identifiers that look like translated field names', async () => {
  render(<Choice label="服务" options={['event']} value="event" onChange={() => {}} />);
  await expect.element(page.getByRole('option'), { timeout: 600 }).toHaveTextContent('event');
});
it('applies collapsed conditions and removes one without losing the rest', async () => {
  render(<Search />);
  await page.getByLabelText('名称', { exact: true }).fill('checkout');
  await button('更多筛选').click();
  await page.getByLabelText('来源', { exact: true }).selectOptions('server');
  await button('收起筛选').click();
  await button('查询').click();
  await expect
    .element(page.getByRole('status'))
    .toHaveTextContent('{"name":"checkout","source":"server"}');
  await button('移除来源筛选').click();
  await expect.element(page.getByRole('status')).toHaveTextContent('{"name":"checkout"}');
});
it('sorts numbers numerically in both directions and restores the original order', async () => {
  render(
    <DataTable
      rows={[
        { name: 'A', event_count: 10 },
        { name: 'B', event_count: 2 },
        { name: 'C', event_count: 21 },
      ]}
    />,
  );
  const first = page.getByRole('cell').first();
  for (const result of ['B', 'C', 'A']) {
    await button('按普通事件排序').click();
    await expect.element(first).toHaveTextContent(result);
  }
});
it('removes the dependent span when clearing its trace while retaining other filters', async () => {
  let selection: Row = {};
  render(
    <Filters
      fields="name trace_id span_id"
      value={{ name: 'paid', trace_id: 'ab'.repeat(16), span_id: 'cd'.repeat(8) }}
      apply={(v) => (selection = v)}
    />,
  );
  await button('移除Trace ID筛选').click();
  expect(selection).toEqual({ name: 'paid' });
});
it('keeps an orphaned span in the form and prevents an invalid query', async () => {
  let selection: Row | undefined;
  render(<Filters fields="name trace_id span_id" value={{}} apply={(v) => (selection = v)} />);
  await page.getByLabelText('Span ID').fill('cd'.repeat(8));
  await button('查询').click();
  expect(selection).toBeUndefined();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('按 Span ID 查询时请同时填写 Trace ID');
});
it('allows clearing a search that has no matches and then opening the original row', async () => {
  let selected = '';
  render(
    <DataTable
      rows={Array.from({ length: 11 }, (_, index) => ({ name: 'service-' + index }))}
      open={(row) => (selected = row.name)}
    />,
  );
  await page.getByLabelText('在本页查找').fill('absent');
  await button('清空搜索').click();
  await button('service-10').click();
  expect(selected).toBe('service-10');
});

it('登录失败时给出简短提示，不把请求编号和状态码堆在表单中', async () => {
  render(<LoginScreen ready accept={() => {}} />);
  await page.getByLabelText('账号', { exact: true }).fill('unknown-member');
  await page.getByLabelText('密码', { exact: true }).fill('not-a-valid-password');
  await button('登录管理台').click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  expect(page.getByRole('alert').element().textContent?.trim()).toBe('登录失败，请检查登录信息。');
  await expect.element(button('登录管理台')).toBeEnabled();
});

it('首次改密时新密码框不会沿用登录密码或明文显示状态', async () => {
  const session: Session = {
    id: 'new-member',
    login: 'guest',
    display_name: '访客',
    must_change: true,
    csrf: '',
    platform: false,
    can_audit: false,
    projects: [],
    permissions: [],
    config_source: 'database',
    revision: 1,
    expires_at: new Date(Date.now() + 60000).toISOString(),
    report_retention_days: 30,
  };
  const accept = () => {};
  const root = render(<SignIn accept={accept} />);
  await page.getByLabelText('密码', { exact: true }).fill('temporary-password');
  await button('显示密码').click();
  root.render(<SignIn session={session} accept={accept} />);
  const next = page.getByLabelText('新密码', { exact: true });
  await expect.element(next, { timeout: 800 }).toHaveValue('');
  await expect.element(next).toHaveAttribute('type', 'password');
});
