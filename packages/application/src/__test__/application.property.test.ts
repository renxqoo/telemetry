import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
import { StoreError } from '../../../storage-contract/src/index.js';
import { createConfigManager } from '../config.js';
import { cursorCodec } from '../cursor.js';
import { createCollector, createQueryApi } from '../index.js';
import { createTokenBucket } from '../security.js';
import { createTestConfiguration } from '../../../../tests/support/config.js';
import { arb, forAll, forAllAsync } from '../../../../tests/support/property.js';

function mockStore() {
  const appendSpans = vi.fn<TelemetryStore['traces']['appendSpans']>(async () => ({
    rejectedSpans: 0,
    duplicateSpans: 0,
    conflictSpans: 0,
    expiredSpans: 0,
  }));
  const findSpans = vi.fn<TelemetryStore['traces']['findSpans']>(async (query) => ({
    items: [],
    next_cursor: null,
    query_id: 'q',
    consistency: 'primary_committed',
    range: { from: query.from, to: query.to },
    pagination: 'live-pagination',
    scope: 'authorized_services',
  }));
  const getEvent = vi.fn<TelemetryStore['reader']['getEvent']>(async () => ({ status: 'absent' }));
  const store: TelemetryStore = {
    capabilities: {
      driver: 'postgresql',
      contractVersion: 2,
      durability: 'single_node',
      idempotency: 'strict_receipt',
      readConsistency: 'primary_committed',
      auditedReadBarrier: true,
    },
    traces: { appendSpans, findSpans },
    writer: {
      appendBatch: vi.fn<TelemetryStore['writer']['appendBatch']>(async (batch) => ({
        acknowledged: batch.events.map((e) => ({
          id: e.payload.id,
          status: 'stored',
          received_at: '2026-11-01T00:00:00.000Z',
          retain_until: '2026-12-01T00:00:00.000Z',
        })),
      })),
    },
    reader: {
      findEvents: vi.fn<TelemetryStore['reader']['findEvents']>(async (query) => ({
        items: [],
        next_cursor: null,
        query_id: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
        pagination: 'live-pagination',
      })),
      findErrors: vi.fn<TelemetryStore['reader']['findErrors']>(async (query) => ({
        items: [],
        next_cursor: null,
        query_id: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
        pagination: 'live-pagination',
      })),
      getEvent,
    },
    readiness: vi.fn(async () => ({ ready: true })),
    close: vi.fn(async () => undefined),
  };
  return { store, appendSpans, findSpans, getEvent };
}

describe('application property invariants and bug regressions', () => {
  it('property: config manager validates retention 1..3660, rejects depth>8 or bad burst, and computes key-order-invariant canonical digest', () => {
    forAll(
      arb.record({
        validDays: arb.int(1, 3660),
        invalidDays: arb.oneOf(arb.int(-10, 0), arb.int(3661, 10000)),
        maxSpans: arb.int(1, 512),
        projectUuid: arb.uuidAnyVersion(true),
      }),
      ({ validDays, invalidDays, maxSpans, projectUuid }) => {
        const fixture = createTestConfiguration();
        const cfg = structuredClone(fixture.configuration);
        cfg.projects[0]!.id = projectUuid;
        cfg.retention = {
          event_days: validDays,
          receipt_days: validDays,
          audit_days: validDays,
          trace_days: validDays,
        };
        cfg.limits.traces.max_spans = maxSpans;
        cfg.projects[0]!.trace_quota.burst = maxSpans;
        const manager = createConfigManager(cfg);
        expect(manager.current().value.projects[0]!.id).toBe(projectUuid);
        let validDeepRule: Record<string, unknown> = { type: 'bool' };
        for (let i = 0; i < 8; i++)
          validDeepRule = { type: 'kvlist', children: { c: validDeepRule } };
        const deepValidCfg = structuredClone(cfg);
        Object.assign(deepValidCfg.projects[0]!.trace_policy.span, { deep8: validDeepRule });
        Object.assign(deepValidCfg.projects[0]!.events, {
          opt: { p: { type: 'string', nullable: false, values: undefined } },
        });
        expect(createConfigManager(deepValidCfg).current().digest).toMatch(/^[a-f0-9]{64}$/);
        const reordered = Object.fromEntries(Object.entries(cfg).reverse());
        expect(createConfigManager(reordered).current().digest).toBe(manager.current().digest);
        const badRetention = structuredClone(cfg);
        badRetention.revision++;
        badRetention.retention.event_days = invalidDays;
        expect(() => manager.update(badRetention)).toThrow();
        expect(manager.status().active_revision).toBe(1);
        if (maxSpans > 1) {
          const badBurst = structuredClone(cfg);
          badBurst.revision++;
          badBurst.projects[0]!.trace_quota.burst = maxSpans - 1;
          expect(() => manager.update(badBurst)).toThrow();
        }
        let deepRule: Record<string, unknown> = { type: 'bool' };
        for (let i = 0; i < 9; i++) deepRule = { type: 'array', max_items: 1, items: deepRule };
        const deepCfg = structuredClone(cfg);
        deepCfg.revision++;
        Object.assign(deepCfg.projects[0]!.trace_policy.span, { deep: deepRule });
        expect(() => manager.update(deepCfg)).toThrow();
        expect(manager.status().active_revision).toBe(1);
      },
      { seed: 501, runs: 50 },
    );
  });

  it('property: cursorCodec round-trips valid cursors and rejects tampering, expiry, year 0000, and zero IDs', () => {
    forAll(
      arb.record({
        secret: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 32, 48),
        tid: arb.hex(32, true, false),
        sid: arb.hex(16, true, false),
        eventId: arb.uuidV4(false),
        binding: arb.hex(64, true, false),
        flipPos: arb.int(0, 20),
      }),
      ({ secret, tid, sid, eventId, binding, flipPos }) => {
        let now = Date.UTC(2026, 10, 1, 12, 0, 0);
        const codec = cursorCodec([{ id: 'k1', secret }], () => now);
        const token = codec.encode({
          binding,
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-11-01T12:00:00.000Z',
          after: {
            received_at: '2026-11-01T06:00:00.000Z',
            service: 'web',
            source: 'server',
            id: eventId,
          },
        });
        expect(codec.decode(token).after).toMatchObject({ id: eventId });
        const parts = token.split('.');
        const sig = parts[2]!;
        const idx = flipPos % sig.length;
        const flipped = `${sig.slice(0, idx)}${sig[idx] === 'a' ? 'b' : 'a'}${sig.slice(idx + 1)}`;
        expect(() => codec.decode(`${parts[0]}.${parts[1]}.${flipped}`)).toThrow();
        now += 15 * 60 * 1000 + 1;
        expect(() => codec.decode(token)).toThrow();
        now = Date.UTC(2026, 10, 1, 12, 0, 0);
        const traceCodec = cursorCodec<
          import('../../../storage-contract/src/index.js').SpanPageKey
        >([{ id: 'k1', secret }], () => now);
        const zeroTraceToken = traceCodec.encode({
          binding,
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-11-01T12:00:00.000Z',
          after: {
            received_at: '2026-11-01T06:00:00.000Z',
            trace_id: '0'.repeat(32),
            span_id: sid,
          },
        });
        expect(() => traceCodec.decode(zeroTraceToken)).toThrow();
        const yearZeroToken = traceCodec.encode({
          binding,
          from: '0000-01-01T00:00:00.000Z',
          to: '2026-11-01T12:00:00.000Z',
          after: { received_at: '2026-11-01T06:00:00.000Z', trace_id: tid, span_id: sid },
        });
        expect(() => traceCodec.decode(yearZeroToken)).toThrow();
      },
      { seed: 502, runs: 80 },
    );
  });

  it('property: shared token bucket enforces burst/rate bounds, handles clock rollback, and resets on revision change', () => {
    forAll(
      arb.record({
        rate: arb.int(10, 500),
        burst: arb.int(20, 200),
        steps: arb.array(
          arb.record({
            deltaMs: arb.int(-500, 1500),
            cost: arb.int(1, 50),
          }),
          5,
          20,
        ),
      }),
      ({ rate, burst, steps }) => {
        const bucket = createTokenBucket();
        let now = 100000;
        let modelTokens = burst;
        for (const step of steps) {
          now += step.deltaMs;
          modelTokens = Math.min(burst, modelTokens + (Math.max(0, step.deltaMs) * rate) / 1000);
          if (modelTokens >= step.cost) {
            bucket.consume('p1', 1, now, step.cost, rate, burst);
            modelTokens -= step.cost;
          } else {
            expect(() => bucket.consume('p1', 1, now, step.cost, rate, burst)).toThrow(
              'quota_exceeded',
            );
          }
        }
        bucket.consume('p1', 2, now, Math.min(burst, 10), rate, burst);
        bucket.prune([]);
        bucket.consume('p1', 2, now, burst, rate, burst);
      },
      { seed: 503, runs: 80 },
    );
  });

  it('property: HTTP boundaries enforce pre-parse auth on /v1/ingest/server, audit-before-404 on detail, empty continuation page on traces, and trace metrics', async () => {
    await forAllAsync(
      arb.record({
        eventId: arb.uuidV4(false),
        traceIdHex: arb.hex(32, true, false),
        spanIdHex: arb.hex(16, true, false),
        unauthSvc: arb.string('abcdefghijklmnopqrstuvwxyz', 3, 10),
        gzipHeader: arb.constantFrom('gzip', 'GZIP', 'Gzip'),
      }),
      async ({ eventId, traceIdHex, spanIdHex, unauthSvc, gzipHeader }) => {
        const fixture = createTestConfiguration();
        fixture.configuration.projects[0]!.service_accounts[0]!.permissions.push('write:traces');
        fixture.configuration.projects[0]!.service_accounts[1]!.permissions.push('read:traces');
        const now = Date.now();
        const { store, appendSpans, findSpans, getEvent } = mockStore();
        const config = createConfigManager(fixture.configuration, { now: () => now });
        const collector = createCollector({ store, config, now: () => now });
        const queryApi = createQueryApi({
          store,
          config,
          cursorKeys: [{ id: 'k1', secret: fixture.cursorSecret }],
          now: () => now,
        });
        try {
          const unauthMalformed = await collector.inject({
            method: 'POST',
            url: '/v1/ingest/server',
            headers: { 'content-type': 'application/json' },
            payload: '{not valid json',
          });
          expect(unauthMalformed.statusCode).toBe(401);
          const queryTracePost = await queryApi.inject({
            method: 'POST',
            url: '/v1/traces',
            headers: { 'content-type': 'application/x-protobuf' },
            payload: Buffer.from([]),
          });
          expect(queryTracePost.statusCode).toBe(404);
          expect(queryTracePost.headers['content-type']).toContain('application/json');
          expect(queryTracePost.json()).toMatchObject({ error: { code: 'not_found' } });
          const gzipBody = gzipSync(Buffer.from(JSON.stringify({ resourceSpans: [] })));
          const traceOk = await collector.inject({
            method: 'POST',
            url: '/v1/traces',
            headers: {
              authorization: `Bearer ${fixture.writeToken}`,
              'x-oneaster-environment': 'test',
              'content-type': 'application/json',
              'content-encoding': gzipHeader,
            },
            payload: gzipBody,
          });
          expect(traceOk.statusCode).toBe(200);
          appendSpans.mockRejectedValueOnce(new StoreError('confirmation_unknown', 'unknown'));
          const unknownReq = await collector.inject({
            method: 'POST',
            url: '/v1/traces',
            headers: {
              authorization: `Bearer ${fixture.writeToken}`,
              'x-oneaster-environment': 'test',
              'content-type': 'application/json',
            },
            payload: JSON.stringify({
              resourceSpans: [
                {
                  resource: {
                    attributes: [{ key: 'service.name', value: { stringValue: 'web' } }],
                  },
                  scopeSpans: [
                    {
                      scope: { name: 's' },
                      spans: [
                        {
                          traceId: traceIdHex,
                          spanId: spanIdHex,
                          name: 'op',
                          startTimeUnixNano: '1',
                          endTimeUnixNano: '2',
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          });
          expect(unknownReq.statusCode).toBe(503);
          const metrics = (await collector.inject({ url: '/metrics?probe=1' })).body;
          expect(metrics).toContain('telemetry_traces_unknown_total 1');
          expect(metrics).toContain('telemetry_rejections_total{code="confirmation_unknown"} 1');
          const svc = unauthSvc === 'web' ? 'other_svc' : unauthSvc;
          const detail = await queryApi.inject({
            url: `/v1/events/server/${eventId}?environment=test&service=${svc}`,
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(detail.statusCode).toBe(404);
          expect(getEvent).toHaveBeenCalledTimes(1);
          const from = new Date(now - 3600000).toISOString();
          const to = new Date(now).toISOString();
          findSpans.mockResolvedValueOnce({
            items: [
              {
                trace_id: traceIdHex,
                span_id: spanIdHex,
                parent_span_id: null,
                trace_state: '',
                name: 'span',
                kind: 1,
                flags: 1,
                status: { code: 0, message: '' },
                start_time_unix_nano: '1',
                end_time_unix_nano: '2',
                duration_ns: '1',
                attributes: [],
                events: [],
                links: [],
                dropped_attributes_count: 0,
                dropped_events_count: 0,
                dropped_links_count: 0,
                resource: { attributes: [], dropped_attributes_count: 0, schema_url: '' },
                scope: {
                  name: '',
                  version: '',
                  attributes: [],
                  dropped_attributes_count: 0,
                  schema_url: '',
                },
                collector_dropped: {},
                project_id: fixture.projectId,
                environment: 'test',
                service: 'web',
                received_at: from,
                retain_until: to,
                policy_version: '1',
              },
            ],
            next_cursor: JSON.stringify({
              received_at: from,
              trace_id: traceIdHex,
              span_id: spanIdHex,
            }),
            query_id: 'q1',
            consistency: 'primary_committed',
            range: { from, to },
            pagination: 'live-pagination',
            scope: 'authorized_services',
          });
          const page1 = await queryApi.inject({
            url: `/v1/traces/${traceIdHex}?environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(page1.statusCode).toBe(200);
          const nextCursor = page1.json().next_cursor as string;
          const page2 = await queryApi.inject({
            url: `/v1/traces/${traceIdHex}?environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&cursor=${encodeURIComponent(nextCursor)}`,
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(page2.statusCode).toBe(200);
          expect(page2.json().items).toEqual([]);
        } finally {
          await collector.close();
          await queryApi.close();
        }
      },
      { seed: 504, runs: 10 },
    );
  });
});
