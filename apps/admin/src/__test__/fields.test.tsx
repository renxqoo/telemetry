import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { it, expect, afterEach } from 'vitest';
import { page } from 'vitest/browser';
import { Fields } from '../fields';
import { credentialPayload } from '../credentials';
import type { Row } from '../model';
let root: Root | undefined;
let host: HTMLElement | undefined;
async function mount(initial: Row, parent = '', choices: Record<string, string[]> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  let result = initial;
  function Harness() {
    const [value, change] = useState(initial);
    return (
      <Fields
        parent={parent}
        choices={choices}
        value={value}
        set={(next) => {
          result = next;
          change(next);
        }}
      />
    );
  }
  root = createRoot(host);
  root.render(<Harness />);
  await expect.poll(() => host!.childElementCount, { timeout: 1500 }).toBeGreaterThan(0);
  return () => result;
}
afterEach(() => {
  root?.unmount();
  host?.remove();
  root = undefined;
  host = undefined;
});
const button = (name: string) => page.getByRole('button', { name, exact: true });
it('keeps numeric values numeric and removes the restriction when the last value is removed', async () => {
  const read = await mount({ type: 'number', nullable: false, values: [5] }, 'propertyRule');
  await button('添加允许值').click();
  expect(typeof read().values[1]).toBe('number');
  await page.getByLabelText('允许值 2').fill('3.5');
  expect(read().values).toEqual([5, 3.5]);
  await button('移除允许值').first().click();
  await button('移除允许值').click();
  expect(read()).not.toHaveProperty('values');
});
it('preserves booleans when adding a permitted value', async () => {
  const read = await mount({ type: 'boolean', nullable: false, values: [true] }, 'propertyRule');
  await button('添加允许值').click();
  expect(read().values).toEqual([true, false]);
});
it('allows event aliases such as event and server without renaming them in dropdowns', async () => {
  await mount({ event_name: 'event', service: 'server' }, 'query', {
    event_name: ['event'],
    service: ['server'],
  });
  expect(host!.querySelector('input')!.value).toBe('event');
  expect(host!.querySelector('select option')!.textContent).toBe('server');
});
it('retains the string step format after removing all sequence steps', async () => {
  const read = await mount({ steps: ['first'] }, 'sequence');
  await button('移除步骤').click();
  await button('添加步骤').click();
  expect(typeof read().steps[0]).toBe('string');
});
it('does not offer to remove saved log retention when the server would preserve it', async () => {
  await mount({ log_days: 5 }, 'retention');
  expect(host!.textContent).not.toContain('移除日志保留天数');
});
it('displays the current structured trace type instead of a string fallback', async () => {
  await mount({ type: 'array', items: { type: 'bool' }, max_items: 3 }, 'traceAttribute');
  expect(host!.querySelector('select')!.value).toBe('array');
});
it('rejects non-local plain HTTP origins before submitting a browser key', () => {
  expect(() => credentialPayload({ origins: ['http://web.example.com'] }, false)).toThrow(/HTTPS/);
  expect(
    credentialPayload({ origins: ['http://localhost:3000/', 'https://app.example.com'] }, false)
      .origins,
  ).toEqual(['http://localhost:3000', 'https://app.example.com']);
});
