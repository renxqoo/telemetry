import { createRoot } from 'react-dom/client';
import { it, expect } from 'vitest';
import { QueryClientProvider, QueryClient } from '@tanstack/react-query';
import { Context, type Workspace } from '../common';
import { Connections } from '../connections';

it('does not show a different service’s last upload when filtering a shared credential', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const project = {
    id: 'p',
    services: ['shop', 'gateway'],
    environments: ['dev'],
    browser_keys: [],
    service_accounts: [
      {
        key_id: 'joint',
        environments: ['dev'],
        services: ['shop', 'gateway'],
        permissions: ['write:server'],
      },
    ],
  };
  const scope = {
    session: { id: 's' },
    project,
    filters: { app: 'gateway', kind: 'server' },
    environment: 'dev',
    page: 'credentials',
    request: async (path: string) =>
      path === 'console/connections'
        ? {
            kinds: ['event'],
            receipts: [
              {
                source: 'server',
                credential: 'joint',
                service: 'shop',
                last_at: '2026-12-13T01:05:00Z',
              },
            ],
          }
        : project,
  } as unknown as Workspace;
  try {
    root.render(
      <QueryClientProvider client={client}>
        <Context.Provider value={scope}>
          <Connections />
        </Context.Provider>
      </QueryClientProvider>,
    );
    await expect.poll(() => host.querySelector('tbody')?.textContent).toContain('joint');
    await expect.poll(() => host.querySelector('tbody')?.textContent).toContain('无记录');
  } finally {
    root.unmount();
    host.remove();
    client.clear();
  }
});
