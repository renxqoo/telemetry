import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TelemetryErrorBoundary } from '../react.js';
import { createServerClient } from '../server.js';
import type { Envelope } from '../../../protocol/src/types.js';
import { decodeWireBody } from '../../../../tests/support/wire.js';

describe('TelemetryErrorBoundary', () => {
  it('captures render errors with react_boundary mechanism and resets cleanly when resetKey changes', async () => {
    const sent: Envelope[] = [];
    const client = createServerClient({
      endpoints: ['https://collector.example/v1/ingest/server'],
      writeToken: `writer.${'s'.repeat(32)}`,
      environment: 'production',
      service: 'web',
      release: '1.0.0',
      buildId: 'b1',
      events: {},
      limits: { flushIntervalMs: 60000 },
      transport: async (_url, init) => {
        const body = JSON.parse(decodeWireBody(init)) as Envelope;
        sent.push(body);
        return Response.json({
          request_id: '00000000-0000-4000-8000-000000000001',
          project_id: '11111111-1111-4111-8111-111111111111',
          environment: body.environment,
          source: 'server',
          service: body.service,
          acknowledged: body.events.map((event) => ({
            id: event.id,
            status: 'stored',
            received_at: '2026-11-01T00:00:00.000Z',
            retain_until: '2026-12-01T00:00:00.000Z',
          })),
        });
      },
    });
    try {
      const child = createElement('div', null, 'ok');
      const fallback = createElement('div', null, 'fallback');
      const boundary = new TelemetryErrorBoundary({
        client,
        children: child,
        fallback,
        context: { route: '/checkout' },
        resetKey: 'k1',
      });
      expect(boundary.render()).toBe(child);
      expect(TelemetryErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true });
      boundary.state = { failed: true };
      expect(boundary.render()).toBe(fallback);
      boundary.componentDidCatch(new Error('render boom'), { componentStack: '' });
      const setState = vi.fn((next: { failed: boolean }) => {
        boundary.state = next;
      });
      boundary.setState = setState as unknown as typeof boundary.setState;
      boundary.componentDidUpdate({
        client,
        children: child,
        fallback,
        resetKey: 'k1',
      });
      expect(setState).not.toHaveBeenCalled();
      Object.assign(boundary, { props: { ...boundary.props, resetKey: 'k2' } });
      boundary.componentDidUpdate({
        client,
        children: child,
        fallback,
        resetKey: 'k1',
      });
      expect(setState).toHaveBeenCalledWith({ failed: false });
      expect(boundary.render()).toBe(child);
      const result = await client.flush({ timeoutMs: 1000 });
      expect(result.acknowledgedIds).toHaveLength(1);
      expect(sent[0]!.events[0]!.error?.mechanism).toBe('react_boundary');
      expect(sent[0]!.events[0]!.error?.handled).toBe(false);
      expect(sent[0]!.events[0]!.context?.route).toBe('/checkout');
    } finally {
      await client.close({ timeoutMs: 100 });
    }
  });
});
