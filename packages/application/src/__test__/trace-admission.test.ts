import { inject } from './inject.js';
import { it, expect, vi } from 'vitest';
import { createCollector, createConfigManager } from '../index.js';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
const gate = vi.hoisted(() => ({ finish: [] as Array<() => void>, calls: 0 }));
vi.mock('node:zlib', async (importActual) => ({
  ...(await importActual<typeof import('node:zlib')>()),
  gunzip: (
    _body: unknown,
    _options: unknown,
    callback: (error: Error | null, body: Buffer) => void,
  ) => {
    gate.calls++;
    gate.finish.push(() => callback(null, Buffer.from('{}')));
  },
}));
it.each([1, 2, 4])(
  'property: timed-out decompression holds all %i trace slots until the underlying tasks exit',
  async (capacity) => {
    gate.calls = 0;
    gate.finish.length = 0;
    const fixture = createTestConfiguration();
    fixture.configuration.limits.request_timeout_ms = 25;
    fixture.configuration.limits.body_timeout_ms = 10;
    fixture.configuration.limits.traces.max_concurrent = capacity;
    fixture.configuration.projects[0].service_accounts[0].permissions.push('write:traces');
    const unexpected = async () => {
      throw new Error('Unexpected storage operation');
    };
    const store: TelemetryStore = {
      capabilities: {
        driver: 'test',
        contractVersion: 2,
        durability: 'single_node',
        idempotency: 'strict_receipt',
        readConsistency: 'primary_committed',
        auditedReadBarrier: true,
      },
      writer: { appendBatch: unexpected },
      reader: { findEvents: unexpected, findErrors: unexpected, getEvent: unexpected },
      traces: { appendSpans: unexpected, findSpans: unexpected },
      readiness: async () => ({ ready: true }),
      close: async () => undefined,
    };
    const app = createCollector({ store, config: createConfigManager(fixture.configuration) });
    const input = {
      method: 'POST' as const,
      url: '/v1/traces',
      headers: {
        authorization: `Bearer ${fixture.writeToken}`,
        'x-oneaster-environment': 'test',
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: Buffer.from('compressed'),
    };
    try {
      const first = await Promise.all(Array.from({ length: capacity }, () => inject(app, input)));
      expect(first.map((response) => response.statusCode)).toEqual(Array(capacity).fill(503));
      expect(gate.calls).toBe(capacity);
      const second = await inject(app, input);
      expect(second.statusCode).toBe(503);
      expect(gate.calls).toBe(capacity);
      const metrics = () => inject(app, { method: 'GET', url: '/metrics' });
      const full = (await metrics()).body;
      expect(full).toContain(
        `telemetry_rejections_total{code="storage_unavailable"} ${capacity}\n`,
      );
      expect(full).toContain('telemetry_rejections_total{code="overloaded"} 1\n');
      gate.finish.pop()!();
      await vi.waitFor(async () => {
        expect((await metrics()).body).toContain(`telemetry_active_requests ${capacity - 1}\n`);
      });
      const empty = await inject(app, {
        ...input,
        headers: { ...input.headers, 'content-encoding': 'identity' },
        payload: Buffer.from('{}'),
      });
      expect(empty.statusCode).toBe(200);
      for (const finish of gate.finish.splice(0).reverse()) finish();
      await vi.waitFor(async () => {
        expect((await metrics()).body).toContain('telemetry_active_requests 0\n');
      });
    } finally {
      for (const finish of gate.finish.splice(0)) finish();
      await app.close();
    }
  },
);

it('timed-out gzip decompression on /v1/ingest/server holds its concurrency slot until gunzip exits', async () => {
  gate.calls = 0;
  gate.finish.length = 0;
  const fixture = createTestConfiguration();
  fixture.configuration.limits.request_timeout_ms = 25;
  fixture.configuration.limits.body_timeout_ms = 10;
  fixture.configuration.limits.max_concurrent = 1;
  const unexpected = async () => {
    throw new Error('Unexpected storage operation');
  };
  const store: TelemetryStore = {
    capabilities: {
      driver: 'test',
      contractVersion: 2,
      durability: 'single_node',
      idempotency: 'strict_receipt',
      readConsistency: 'primary_committed',
      auditedReadBarrier: true,
    },
    writer: { appendBatch: unexpected },
    reader: { findEvents: unexpected, findErrors: unexpected, getEvent: unexpected },
    traces: { appendSpans: unexpected, findSpans: unexpected },
    readiness: async () => ({ ready: true }),
    close: async () => undefined,
  };
  const app = createCollector({ store, config: createConfigManager(fixture.configuration) });
  try {
    const first = await inject(app, {
      method: 'POST',
      url: '/v1/ingest/server',
      headers: {
        authorization: `Bearer ${fixture.writeToken}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: Buffer.from('compressed'),
    });
    expect(first.statusCode).toBe(503);
    expect(gate.calls).toBe(1);
    const blocked = await inject(app, { method: 'GET', url: '/ready' });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.code).toBe('overloaded');
    gate.finish.pop()!();
    await vi.waitFor(async () => {
      const m = await inject(app, { method: 'GET', url: '/metrics' });
      expect(m.body).toContain('telemetry_active_requests 0\n');
    });
    expect((await inject(app, { method: 'GET', url: '/ready' })).statusCode).toBe(200);
  } finally {
    for (const finish of gate.finish.splice(0)) finish();
    await app.close();
  }
});
