import { expect, test, type APIRequestContext } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventPage, Source } from '../packages/protocol/src/types.js';

async function queryEvents(request: APIRequestContext, mode: string, source?: Source) {
  const directory = process.env.TELEMETRY_E2E_STATE_DIR;
  if (!directory) throw new Error('Smoke fixture directory is unavailable');
  const { queryUrl, readToken } = JSON.parse(
    await readFile(join(directory, `${mode}.json`), 'utf8'),
  ) as { queryUrl: string; readToken: string };
  const response = await request.get(new URL('/v1/events', queryUrl).href, {
    headers: { authorization: `Bearer ${readToken}` },
    params: { environment: 'test', limit: 500, ...(source ? { source } : {}) },
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as EventPage;
}

test('Smoke does not expose a telemetry query endpoint', async ({ request }) => {
  expect((await request.get('/api/query')).status()).toBe(404);
});

test('browser SDK persists errors and immutable identities, then closes all collection', async ({
  page,
  request,
}, info) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Track identities' }).click();
  await expect(page.getByTestId('result')).toContainText('acknowledgedIds');
  await page.getByRole('button', { name: 'Capture error', exact: true }).click();
  await page.getByRole('button', { name: 'Window error', exact: true }).click();
  await page.getByRole('button', { name: 'Reject promise' }).click();
  await page.getByRole('button', { name: 'Render error' }).click();
  await expect(page.getByText('Rendering failure captured')).toBeVisible();
  await page.getByRole('button', { name: 'Flush', exact: true }).click();
  await expect
    .poll(async () => {
      const result = await queryEvents(request, info.project.name);
      return result.items.filter((item) => item.source === 'browser').length;
    })
    .toBeGreaterThanOrEqual(6);
  const result = await queryEvents(request, info.project.name);
  const before = result.items.find((item) => item.properties.action === 'before-reset');
  const after = result.items.find((item) => item.properties.action === 'after-reset');
  expect(before?.context?.user_id).toBe('user-a');
  expect(after?.context?.user_id).toBeUndefined();
  expect(before?.context?.session_id).not.toBe(after?.context?.session_id);
  const mechanisms = result.items
    .filter((item) => item.kind === 'error')
    .map((item) => item.error?.mechanism);
  expect(mechanisms).toEqual(
    expect.arrayContaining(['manual', 'window_error', 'unhandled_rejection', 'react_boundary']),
  );
  expect(JSON.stringify(result)).not.toContain('Private');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByTestId('result')).toContainText('"state":"closed"');
  await expect(page.getByTestId('result')).toContainText('"after":null');
});
test('Next request error hook persists a sanitized server error', async ({ request }, info) => {
  const failure = await request.get('/api/failure');
  expect(failure.status()).toBe(500);
  await expect
    .poll(async () => {
      const result = await queryEvents(request, info.project.name, 'server');
      return result.items.some(
        (item) =>
          item.error?.mechanism === 'next_request' && item.context?.route === '/api/failure',
      );
    })
    .toBe(true);
});
