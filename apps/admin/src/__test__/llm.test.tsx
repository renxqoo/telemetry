import { arb, samples } from '../../../../tests/support/property.js';
import { page } from 'vitest/browser';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { Context, type Workspace } from '../common';
import { LlmObservability } from '../llm';

describe('LlmObservability admin page', () => {
  it.each([
    { cost: 15850, trace: 'a'.repeat(32) },
    { cost: Number.MAX_SAFE_INTEGER, trace: 'b'.repeat(32) },
    ...samples(
      623177,
      5,
      arb.record({ cost: arb.int(0, Number.MAX_SAFE_INTEGER), trace: arb.hex(32, true, false) }),
    ),
  ])(
    'independently loaded details show exact trend costs, null metrics and the selected fallback trace for $cost',
    async ({ cost, trace }) => {
      const usd = '$' + Math.floor(cost / 1000000) + '.' + String(cost % 1000000).padStart(6, '0');
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const responses: Record<string, unknown> = {
        'llm/overview': {
          totals: {
            request_count: 3,
            error_count: 1,
            fallback_count: 1,
            success_rate: 2 / 3,
            input_tokens: 4000,
            cached_input_tokens: 1400,
            output_tokens: 800,
            reasoning_tokens: 100,
            total_tokens: 4900,
            cost_micro_usd: cost,
            p95_ttft_ms: 200,
            avg_tps: null,
            generation_samples: 0,
            task_count: 2,
            successful_tasks: 1,
            task_attempts: 3,
            priced_count: 2,
          },
          series: [
            {
              at: '2026-12-24T00:00:00.000Z',
              request_count: 3,
              error_count: 1,
              fallback_count: 1,
              cost_micro_usd: cost,
              total_tokens: 4900,
            },
          ],
        },
        'llm/models': {
          items: [
            {
              provider: 'openai',
              model: 'gpt-4.1',
              request_count: 2,
              success_rate: 0.5,
              input_tokens: 2000,
              cached_input_tokens: 400,
              output_tokens: 300,
              reasoning_tokens: 0,
              total_tokens: 2300,
              cost_micro_usd: 5800,
              p50_ttft_ms: 120,
              p95_ttft_ms: 120,
              avg_tps: 300,
            },
          ],
        },
        'llm/keys': {
          items: [
            {
              api_key_id: 'key_alpha',
              request_count: 2,
              success_rate: 1,
              total_tokens: 4100,
              cost_micro_usd: 14250,
              p95_ttft_ms: 200,
            },
          ],
        },
        'llm/fallbacks': {
          items: [
            {
              provider: 'anthropic',
              fallback_from: 'gpt-4.1',
              model: 'claude-sonnet-4',
              fallback_count: 1,
              error_count: 0,
              success_rate: 1,
              cost_micro_usd: 10050,
              sample_trace_id: trace,
            },
          ],
        },
      };
      let opened: unknown;
      const workspace = {
        session: { id: 's1' },
        project: {
          id: '0631d87c-624b-4376-b408-7af601572b85',
          name: 'AI Demo',
          services: ['api'],
          environments: ['production'],
          permissions: ['read:traces'],
        },
        environment: 'production',
        service: '',
        range: { from: '2026-12-24T00:00:00.000Z', to: '2026-12-24T01:00:00.000Z' },
        scope: { environment: 'production' },
        page: 'llm',
        go: (view: string, filters: unknown) => {
          opened = { view, filters };
        },
        select: () => {},
        can: (...perms: string[]) => perms.includes('read:traces'),
        request: async (path: string) => responses[path] ?? { items: [] },
      } as unknown as Workspace;
      try {
        root.render(
          <QueryClientProvider client={qc}>
            <Context.Provider value={workspace}>
              <LlmObservability />
            </Context.Provider>
          </QueryClientProvider>,
        );
        await expect.poll(() => host.textContent).toContain(usd);
        expect(host.textContent).toContain('66.67%');
        await expect.poll(() => host.textContent).toContain('gpt-4.1');
        await expect.poll(() => host.textContent).toContain('key_alpha');
        await expect.poll(() => host.textContent).toContain('claude-sonnet-4');
        expect(host.textContent).toContain('平均 TPS —');
        expect(host.textContent).toContain('任务成功 1/2');
        expect(host.textContent).toContain('样本 0/3');
        expect(host.textContent).toContain('已定价 2/3');
        expect(host.querySelectorAll('[role=alert]')).toHaveLength(0);
        await page.getByRole('button', { name: 'anthropic', exact: true }).click();
        expect(opened).toEqual({ view: 'traces', filters: { trace_id: trace } });
        await page.getByRole('button', { name: '费用', exact: true }).click();
        await page.getByRole('button', { name: '表格', exact: true }).click();
        expect(host.querySelector('.trend table')?.textContent).toContain(usd);
      } finally {
        root.unmount();
        host.remove();
        qc.clear();
      }
    },
  );
});
