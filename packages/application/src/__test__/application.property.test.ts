import { inject } from './inject.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
import { StoreError } from '../../../storage-contract/src/index.js';
import { createConfigManager } from '../config.js';
import { cursorCodec } from '../cursor.js';
import { createCollector, createQueryApi } from '../index.js';
import { startService } from '../runtime.js';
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
    itemsJson: '[]',
    nextCursor: null,
    queryId: 'q',
    consistency: 'primary_committed',
    range: { from: query.from, to: query.to },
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
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
      })),
      findErrors: vi.fn<TelemetryStore['reader']['findErrors']>(async (query) => ({
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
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
        const before = manager.current();
        for (const field of ['event_days', 'receipt_days', 'audit_days', 'trace_days'] as const) {
          const badRetention = structuredClone(cfg);
          badRetention.revision++;
          badRetention.retention[field] = invalidDays;
          expect(() => createConfigManager(badRetention)).toThrow();
          expect(() => manager.update(badRetention)).toThrow();
          expect(manager.current()).toBe(before);
        }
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
        keyLength: arb.int(1, 128),
      }),
      ({ secret, tid, sid, eventId, binding, flipPos, keyLength }) => {
        let now = Date.UTC(2026, 10, 1, 12, 0, 0);
        const codec = cursorCodec([{ id: 'k'.repeat(keyLength), secret }], () => now);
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

  it('property: signer refuses key IDs that can make a page cursor impossible to decode', () => {
    forAll(
      arb.int(129, 8400),
      (length) => {
        expect(() =>
          cursorCodec([{ id: 'a'.repeat(length), secret: 's'.repeat(32) }], () => 0),
        ).toThrow('Invalid cursor signing keys');
      },
      { seed: 508, runs: 20 },
    );
  });

  it('property: a full bucket cannot issue more tokens than burst plus forward elapsed time', () => {
    forAll(
      arb.record({
        rate: arb.int(10, 500),
        burst: arb.int(20, 200),
        steps: arb.array(
          arb.record({
            seconds: arb.int(0, 2),
            cost: arb.int(1, 50),
          }),
          5,
          20,
        ),
      }),
      ({ rate, burst, steps }) => {
        let now = 0;
        const consume = createTokenBucket(() => BigInt(now) * 1000000n);
        const { configuration } = createTestConfiguration();
        let accepted = 0;
        const history = [{ at: 0, accepted: 0 }];
        for (const { seconds, cost } of steps) {
          now += seconds * 1000;
          try {
            consume(configuration, 'project', cost, rate, burst);
            accepted += cost;
          } catch (error) {
            expect(error).toMatchObject({ code: 'quota_exceeded' });
          }
          for (const previous of history)
            expect(accepted - previous.accepted).toBeLessThanOrEqual(
              burst + ((now - previous.at) / 1000) * rate,
            );
          history.push({ at: now, accepted });
        }
      },
      { seed: 503, runs: 80 },
    );
  });

  it('property: clock rollback and recovery cannot refill a spent bucket twice', () => {
    forAll(
      arb.record({ burst: arb.int(20, 512), elapsed: arb.int(1, 3000) }),
      ({ burst, elapsed }) => {
        let now = elapsed;
        const consume = createTokenBucket(() => BigInt(now) * 1000000n);
        const { configuration } = createTestConfiguration();
        consume(configuration, 'project', burst, 1000, burst);
        now = 0;
        expect(() => consume(configuration, 'project', 1, 1000, burst)).toThrow('quota_exceeded');
        now = elapsed;
        expect(() => consume(configuration, 'project', 1, 1000, burst)).toThrow('quota_exceeded');
        now++;
        consume(configuration, 'project', 1, 1000, burst);
      },
      { seed: 505, runs: 40 },
    );
  });

  it('property: an in-flight older revision cannot refill a depleted newer revision', () => {
    forAll(
      arb.record({ burst: arb.int(20, 512), revision: arb.int(1, 1000) }),
      ({ burst, revision }) => {
        const consume = createTokenBucket(() => 0n);
        const { configuration } = createTestConfiguration();
        const previous = { ...configuration, revision };
        const current = { ...configuration, revision: revision + 1 };
        consume(previous, 'project', 1, 1, burst);
        consume(current, 'project', burst, 1, burst);
        consume(previous, 'project', burst - 1, 1, burst);
        expect(() => consume(current, 'project', 1, 1, burst)).toThrow('quota_exceeded');
        expect(() => consume(previous, 'project', 1, 1, burst)).toThrow('quota_exceeded');
      },
      { seed: 506, runs: 40 },
    );
  });

  it('property: tiny positive quota rates return a finite protocol-safe retry delay', () => {
    forAll(
      arb.int(20, 323),
      (exponent) => {
        const consume = createTokenBucket(() => 0n);
        const { configuration } = createTestConfiguration();
        const rate = 10 ** -exponent;
        consume(configuration, 'project', 20, rate, 20);
        try {
          consume(configuration, 'project', 1, rate, 20);
          expect.unreachable('depleted bucket accepted a token');
        } catch (error) {
          expect(error).toMatchObject({ code: 'quota_exceeded' });
          const delay = (error as { retryAfterMs: number }).retryAfterMs;
          expect(Number.isSafeInteger(delay)).toBe(true);
          expect(delay).toBeGreaterThan(0);
        }
      },
      { seed: 507, runs: 40 },
    );
  });

  it('property: fractional refills cannot round up an unspent token at large burst sizes', () => {
    forAll(
      arb.int(501, 999),
      (micros) => {
        let now = 0n;
        const consume = createTokenBucket(() => now);
        const { configuration } = createTestConfiguration();
        const burst = Number.MAX_SAFE_INTEGER;
        consume(configuration, 'project', 1, 1000, burst);
        now = BigInt(micros) * 1000n;
        expect(() => consume(configuration, 'project', burst, 1000, burst)).toThrow(
          'quota_exceeded',
        );
        now = 1000000n;
        consume(configuration, 'project', burst, 1000, burst);
      },
      { seed: 509, runs: 40 },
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
          const unauthMalformed = await inject(collector, {
            method: 'POST',
            url: '/v1/ingest/server',
            headers: { 'content-type': 'application/json' },
            payload: '{not valid json',
          });
          expect(unauthMalformed.statusCode).toBe(401);
          const queryTracePost = await inject(queryApi, {
            method: 'POST',
            url: '/v1/traces',
            headers: { 'content-type': 'application/x-protobuf' },
            payload: Buffer.from([]),
          });
          expect(queryTracePost.statusCode).toBe(404);
          expect(queryTracePost.headers['content-type']).toContain('application/json');
          expect(queryTracePost.json()).toMatchObject({ error: { code: 'not_found' } });
          const gzipBody = gzipSync(Buffer.from(JSON.stringify({ resourceSpans: [] })));
          const traceOk = await inject(collector, {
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
          const unknownReq = await inject(collector, {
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
          const metrics = (await inject(collector, { url: '/metrics?probe=1' })).body;
          expect(metrics).toContain('telemetry_traces_unknown_total 1');
          expect(metrics).toContain('telemetry_rejections_total{code="confirmation_unknown"} 1');
          const svc = unauthSvc === 'web' ? 'other_svc' : unauthSvc;
          const detail = await inject(queryApi, {
            url: `/v1/events/server/${eventId}?environment=test&service=${svc}`,
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(detail.statusCode).toBe(404);
          expect(getEvent).toHaveBeenCalledTimes(1);
          const from = new Date(now - 3600000).toISOString();
          const to = new Date(now).toISOString();
          findSpans.mockResolvedValueOnce({
            itemsJson: JSON.stringify([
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
            ]),
            nextCursor: {
              received_at: from,
              trace_id: traceIdHex,
              span_id: spanIdHex,
            },
            queryId: 'q1',
            consistency: 'primary_committed',
            range: { from, to },
          });
          const page1 = await inject(queryApi, {
            url: `/v1/traces/${traceIdHex}?environment=test&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(page1.statusCode).toBe(200);
          const nextCursor = page1.json().next_cursor as string;
          const page2 = await inject(queryApi, {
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

  it('property: ha profile forbids plaintext http browser origins, doctor enforces query_quota, and body_timeout===request_timeout responds cleanly', async () => {
    await forAllAsync(
      arb.record({
        host: arb.string('abcdefghijklmnopqrstuvwxyz', 3, 8),
        burst: arb.int(1, 4),
      }),
      async ({ host, burst }) => {
        const haCfg = createTestConfiguration(`https://${host}.example`);
        haCfg.configuration.profile = 'ha';
        haCfg.configuration.endpoints = [`https://${host}.example`];
        haCfg.configuration.projects[0]!.browser_keys[0]!.origins = ['http://127.0.0.1:4317'];
        expect(() => createConfigManager(haCfg.configuration)).toThrow();
        haCfg.configuration.projects[0]!.browser_keys[0]!.origins = [`http://${host}.example`];
        expect(() => createConfigManager(haCfg.configuration)).toThrow();
        haCfg.configuration.projects[0]!.browser_keys[0]!.origins = [`https://${host}.example`];
        expect(() => createConfigManager(haCfg.configuration)).not.toThrow();

        const dev = createTestConfiguration();
        dev.configuration.projects[0]!.query_quota = { requests_per_second: 0.001, burst };
        const { store } = mockStore();
        const config = createConfigManager(dev.configuration);
        const queryApi = createQueryApi({
          store,
          config,
          cursorKeys: [{ id: 'k1', secret: dev.cursorSecret }],
        });
        try {
          for (let i = 0; i < burst; i += 1) {
            const ok = await inject(queryApi, {
              url: '/v1/doctor',
              headers: { authorization: `Bearer ${dev.readToken}` },
            });
            expect(ok.statusCode).toBe(200);
          }
          const limited = await inject(queryApi, {
            url: '/v1/doctor',
            headers: { authorization: `Bearer ${dev.readToken}` },
          });
          expect(limited.statusCode).toBe(429);
        } finally {
          await queryApi.close();
        }
      },
      { seed: 510, runs: 10 },
    );

    const equalTimeout = createTestConfiguration();
    equalTimeout.configuration.limits.body_timeout_ms = 40;
    equalTimeout.configuration.limits.request_timeout_ms = 40;
    const { store } = mockStore();
    store.writer.appendBatch = vi.fn<TelemetryStore['writer']['appendBatch']>(
      () => new Promise(() => undefined),
    );
    const config = createConfigManager(equalTimeout.configuration);
    const collector = createCollector({ store, config });
    try {
      const res = await inject(collector, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: {
          authorization: `Bearer ${equalTimeout.writeToken}`,
          'content-type': 'application/json',
        },
        payload: {
          schema_version: '1',
          environment: 'test',
          service: 'web',
          release: '1',
          build_id: '1',
          events: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              occurred_at: new Date().toISOString(),
              kind: 'event',
              name: 'smoke_event',
              properties: { action: 'ok' },
            },
          ],
        },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('confirmation_unknown');
    } finally {
      await collector.close();
    }
  });

  it('property: runtime rejects instanceId exceeding 16 bytes or invalid chars and hot-reload updates headersTimeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'app-runtime-prop-'));
    try {
      const fixture = createTestConfiguration();
      const cfgPath = join(dir, 'config.json');
      await writeFile(cfgPath, JSON.stringify(fixture.configuration));
      await forAllAsync(
        arb.oneOf(
          arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 17, 36),
          arb.constantFrom('../bad', 'id with space', 'bad:colon', ''),
        ),
        async (badId) => {
          const { store } = mockStore();
          await expect(
            startService('collector', () => store, {
              TELEMETRY_CONFIG: cfgPath,
              DATABASE_URL: 'postgres://localhost/db',
              TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({
                instanceId: 'valid-id',
                nodeId: 'n1',
              }),
              TELEMETRY_INSTANCE_ID: badId,
            }),
          ).rejects.toThrow();
        },
        { seed: 511, runs: 15 },
      );

      const { store } = mockStore();
      const config = createConfigManager(fixture.configuration);
      const collector = createCollector({ store, config });
      const endpoint = await collector.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(endpoint).port);
      const next = structuredClone(fixture.configuration);
      next.revision = 2;
      next.limits.body_timeout_ms = 60;
      next.limits.request_timeout_ms = 1500;
      config.update(next);
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.resume();
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('error', reject);
        });
        const closed = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 450);
          socket.once('close', () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        socket.write(
          `POST /v1/ingest/server HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${fixture.writeToken}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{`,
        );
        expect(await closed).toBe(true);
        const ready = await inject(collector, { url: '/ready' });
        expect(ready.statusCode).toBe(200);
        expect(ready.json().active_revision).toBe(2);
      } finally {
        socket.destroy();
        await collector.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('property: keep-alive concurrency releases slot cleanly at C === max_concurrent without false 503', async () => {
    const fixture = createTestConfiguration();
    fixture.configuration.limits.max_concurrent = 4;
    fixture.configuration.limits.traces.max_concurrent = 4;
    const { store } = mockStore();
    store.writer.appendBatch = vi.fn<TelemetryStore['writer']['appendBatch']>(async (batch) => ({
      acknowledged: batch.events.map((e) => ({
        id: e.payload.id,
        status: 'stored' as const,
        received_at: new Date().toISOString(),
        retain_until: new Date(Date.now() + 86400000).toISOString(),
      })),
    }));
    const config = createConfigManager(fixture.configuration);
    const collector = createCollector({ store, config });
    const url = await collector.listen({ host: '127.0.0.1', port: 0 });
    try {
      const statuses = await Promise.all(
        Array.from({ length: 4 }, async (_, worker) => {
          const codes: number[] = [];
          for (let i = 0; i < 10; i += 1) {
            const res = await fetch(`${url}/v1/ingest/server`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${fixture.writeToken}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                schema_version: '1',
                environment: 'test',
                service: 'web',
                release: '1',
                build_id: '1',
                events: [
                  {
                    id: `0000000${worker}-0000-4000-8000-${String(i).padStart(12, '0')}`,
                    occurred_at: new Date().toISOString(),
                    kind: 'event',
                    name: 'smoke_event',
                    properties: { action: 'ok' },
                  },
                ],
              }),
            });
            codes.push(res.status);
            await res.arrayBuffer();
          }
          return codes;
        }),
      );
      expect(statuses.flat().every((code) => code === 200)).toBe(true);
    } finally {
      await collector.close();
    }
  });

  it('property: omitted query upper bound includes current truncated millisecond for read-your-writes', async () => {
    const fixture = createTestConfiguration();
    fixture.configuration.projects[0]!.service_accounts[1]!.permissions.push('read:traces');
    const baseNow = Date.now();
    let currentNow = baseNow;
    const seenEventTo: string[] = [];
    const seenSpanTo: string[] = [];
    const { store } = mockStore();
    store.reader.findEvents = vi.fn<TelemetryStore['reader']['findEvents']>(async (query) => {
      seenEventTo.push(query.to);
      return {
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'q1',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
      };
    });
    store.traces.findSpans = vi.fn<TelemetryStore['traces']['findSpans']>(async (query) => {
      seenSpanTo.push(query.to);
      return {
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'q2',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
      };
    });
    const config = createConfigManager(fixture.configuration, { now: () => currentNow });
    const api = createQueryApi({
      store,
      config,
      cursorKeys: [{ id: 'k1', secret: fixture.cursorSecret }],
      now: () => currentNow,
    });
    try {
      await forAllAsync(
        arb.int(baseNow, baseNow + 30_000),
        async (nowMs) => {
          currentNow = nowMs;
          const evRes = await inject(api, {
            method: 'GET',
            url: '/v1/events?environment=test',
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          const spRes = await inject(api, {
            method: 'GET',
            url: '/v1/spans?environment=test',
            headers: { authorization: `Bearer ${fixture.readToken}` },
          });
          expect(evRes.statusCode).toBe(200);
          expect(spRes.statusCode).toBe(200);
          const evTo = seenEventTo.pop()!;
          const spTo = seenSpanTo.pop()!;
          const expected = new Date(nowMs + 1).toISOString();
          expect(evTo).toBe(expected);
          expect(spTo).toBe(expected);
          expect(Date.parse(new Date(nowMs).toISOString())).toBeLessThan(Date.parse(evTo));
          expect(Date.parse(new Date(nowMs).toISOString())).toBeLessThan(Date.parse(spTo));
        },
        { seed: 513, runs: 25 },
      );
    } finally {
      await api.close();
    }
  });
});
