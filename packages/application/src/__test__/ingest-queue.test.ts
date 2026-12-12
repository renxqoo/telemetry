import { createAdmission } from '../admission.js';
import { expect, it, vi } from 'vitest';
import { type ApplicationMetricsSink, createCollector, createConfigManager } from '../index.js';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
import { createTestConfiguration } from '../../../../tests/support/config.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function heldCollector(waitMs = 1000, httpCapacity = 1) {
  const fixture = createTestConfiguration();
  const config = fixture.configuration;
  config.projects[0].service_accounts[0].permissions.push('write:traces');
  config.limits.max_concurrent = httpCapacity;
  config.limits.ingest_queue = { capacity: 1, wait_ms: waitMs };
  const release = gate();
  const entered = gate();
  const unexpected = async () => {
    throw new Error('unexpected write');
  };
  const store: TelemetryStore = {
    writeConcurrency: 1,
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
    async readiness() {
      entered.resolve();
      await release.promise;
      return { ready: true };
    },
    close: async () => undefined,
  };
  const manager = createConfigManager(config);
  let sink!: ApplicationMetricsSink;
  const app = createCollector({
    store,
    config: manager,
    onMetricsSink(value) {
      sink = value;
    },
  });
  const busy = app.request('/ready');
  const metrics = async () => (await app.request('/metrics')).text();
  const trace = (signal?: AbortSignal) =>
    app.request('/v1/traces', {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${fixture.writeToken}`,
        'x-oneaster-environment': 'test',
        'content-type': 'application/json',
      },
      body: '{}',
    });
  return {
    entered: entered.promise,
    busy,
    sink,
    release: release.resolve,
    metrics,
    trace,
    config,
    manager,
    app,
  };
}

it('exhausts four arrivals under every small HTTP, ingest and trace budget without leaking a reservation', async () => {
  const { limits } = createTestConfiguration().configuration;
  limits.ingest_queue = { capacity: 1, wait_ms: 1000 };
  const kinds = ['read', 'event', 'trace'] as const;
  for (const http of [1, 2, 3]) {
    for (let writes = 1; writes <= http; writes++) {
      for (let traces = 1; traces <= http; traces++) {
        limits.max_concurrent = http;
        limits.traces.max_concurrent = traces;
        for (let path = 0; path < kinds.length ** 4; path++) {
          const admission = createAdmission(writes);
          const live: string[] = [];
          for (let i = 0; i < 4; i++) {
            const kind = kinds[Math.floor(path / kinds.length ** i) % kinds.length]!;
            const candidate = [...live, kind];
            const fits =
              candidate.length <= http &&
              candidate.filter((k) => k !== 'read').length <= writes &&
              candidate.filter((k) => k === 'trace').length <= traces;
            const cancel = new AbortController();
            const ticket = admission.enter(
              limits,
              kind === 'trace',
              cancel.signal,
              kind !== 'read',
            );
            if (fits) {
              expect(ticket).toBe(true);
              live.push(kind);
            } else if (kind === 'read') expect(ticket).toBe(false);
            else {
              expect(admission.metrics()).toContain('telemetry_ingest_waiting 1');
              cancel.abort();
              expect(await ticket).toBe(false);
            }
          }
          for (const kind of live) admission.release(kind === 'trace', kind !== 'read');
          expect(admission.metrics()).toEqual(
            expect.arrayContaining([
              'telemetry_active_trace_requests 0',
              'telemetry_ingest_waiting 0',
            ]),
          );
          const signal = new AbortController().signal;
          for (let i = 0; i < http; i++)
            expect(admission.enter(limits, i === 0, signal, i < writes)).toBe(true);
          expect(admission.enter(limits, false, signal, false)).toBe(false);
          for (let i = 0; i < http; i++) admission.release(i === 0, i < writes);
          admission.close();
        }
      }
    }
  }
});

it('a non-ingest request cannot take the only write slot when HTTP has spare capacity', async () => {
  const service = heldCollector(100, 3);
  try {
    await service.entered;
    expect((await service.trace()).status).toBe(200);
    expect((await service.trace()).status).toBe(200);
    expect(await service.metrics()).not.toContain('outcome="expired"');
  } finally {
    service.release();
    await service.busy;
    await service.app.close();
  }
});

it('collector emits a single active request gauge while a request is running', async () => {
  const service = heldCollector();
  try {
    await service.entered;
    expect((await service.metrics()).match(/^telemetry_active_requests .*$/gm)).toEqual([
      'telemetry_active_requests 1',
    ]);
  } finally {
    service.release();
    await service.busy;
    await service.app.close();
  }
});

it('a transiently busy collector admits one waiting batch without exceeding either concurrency budget', async () => {
  const service = heldCollector();
  try {
    await service.entered;
    const waiting = service.trace();
    await vi.waitFor(async () =>
      expect(await service.metrics()).toContain('telemetry_ingest_waiting 1\n'),
    );
    expect((await service.trace()).status).toBe(503);
    expect((await service.app.request('/ready')).status).toBe(503);
    expect(await service.metrics()).toContain('telemetry_active_trace_requests 0\n');
    service.release();
    expect((await service.busy).status).toBe(200);
    expect((await waiting).status).toBe(200);
    const stats = await service.metrics();
    expect(stats).toContain('telemetry_ingest_waiting 0\n');
    expect(stats).toContain('telemetry_ingest_queue_total{outcome="admitted"} 1\n');
    expect(stats).toContain('telemetry_active_requests 0\n');
  } finally {
    service.release();
    await service.app.close();
  }
});

it('cancellation frees the waiting slot and a replaced policy cannot admit a stale request', async () => {
  const service = heldCollector();
  try {
    await service.entered;
    const abort = new AbortController();
    const waiting = service.trace(abort.signal);
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 1\n');
    abort.abort();
    expect((await waiting).status).toBe(503);
    const next = service.trace();
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 1\n');
    service.manager.update({ ...service.config, revision: 2 });
    service.release();
    expect((await next).status).toBe(503);
    const stats = await service.metrics();
    expect(stats).toContain('telemetry_ingest_queue_total{outcome="stale"} 1\n');
    expect(stats).toContain('telemetry_ingest_queue_total{outcome="cancelled"} 1\n');
    expect(stats).not.toContain('outcome="admitted"');
    expect((await service.trace()).status).toBe(200);
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 0\n');
  } finally {
    service.release();
    await service.app.close();
  }
});

it('draining cancels queued requests and rejects new batches even when a slot is free', async () => {
  const service = heldCollector();
  try {
    await service.entered;
    const pending = service.trace();
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 1\n');
    service.sink.startDraining();
    service.release();
    await service.busy;
    expect((await pending).status).toBe(503);
    expect((await service.trace()).status).toBe(503);
    expect(await service.metrics()).toContain('telemetry_ingest_queue_total{outcome="closed"} 1\n');
  } finally {
    service.release();
    await service.app.close();
  }
});

it('a failed policy recheck cannot strand a reserved concurrency slot', async () => {
  const service = heldCollector(500);
  try {
    await service.entered;
    const pending = service.trace();
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 1\n');
    const status = vi.spyOn(service.manager, 'status').mockImplementation(() => {
      throw new Error('policy unavailable');
    });
    service.release();
    await service.busy;
    const response = await pending;
    status.mockRestore();
    expect((await service.trace()).status).toBe(200);
    expect(response.status).toBe(503);
  } finally {
    vi.restoreAllMocks();
    service.release();
    await service.app.close();
  }
});

it('queue timeout and forced shutdown settle waiting requests and never start them later', async () => {
  const service = heldCollector(40);
  try {
    await service.entered;
    expect((await service.trace()).status).toBe(503);
    expect(await service.metrics()).toContain(
      'telemetry_ingest_queue_total{outcome="expired"} 1\n',
    );
    const waiting = service.trace();
    service.app.forceClose();
    expect((await waiting).status).toBe(503);
    service.release();
    expect((await service.busy).status).toBe(503);
    expect(await service.metrics()).toContain('telemetry_ingest_waiting 0\n');
  } finally {
    service.release();
    await service.app.close();
  }
});
