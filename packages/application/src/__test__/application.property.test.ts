import { createHash } from 'node:crypto';
import { inject } from './inject.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { AlertRule, Envelope, TelemetryEvent } from '../../../protocol/src/types.js';
import type { TelemetryStore } from '../../../storage-contract/src/index.js';
import { StoreError } from '../../../storage-contract/src/index.js';
import { createConfigManager } from '../config.js';
import { cursorCodec } from '../cursor.js';
import { createMmdbGeoResolver, resolveClientIp } from '../geo.js';
import { createCollector, createQueryApi } from '../index.js';
import { isPrivateOrReservedIp, isPrivateTargetHost, normalizeIp } from '../ip.js';
import { startService } from '../runtime.js';
import { createTokenBucket, fingerprint } from '../security.js';
import { createAlertWorker, validateAlertChannelUrl } from '../worker.js';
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
  const findEvents = vi.fn<TelemetryStore['reader']['findEvents']>(async (query) => ({
    itemsJson: '[]',
    nextCursor: null,
    queryId: 'q',
    consistency: 'primary_committed',
    range: { from: query.from, to: query.to },
  }));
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
      findEvents,
      findErrors: vi.fn<TelemetryStore['reader']['findErrors']>(async (query) => ({
        itemsJson: '[]',
        nextCursor: null,
        queryId: 'q',
        consistency: 'primary_committed',
        range: { from: query.from, to: query.to },
      })),
      getEvent,
    },
    issues: {
      findIssues: vi.fn(async () => ({ items: [], nextCursor: null, queryId: 'q' })),
      getIssue: vi.fn(async () => null),
      updateIssue: vi.fn(async () => null),
    },
    readiness: vi.fn(async () => ({ ready: true })),
    close: vi.fn(async () => undefined),
  };
  return { store, appendSpans, findSpans, findEvents, getEvent };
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

  it('property: runtime rejects invalid instance IDs and applies the reloaded body deadline on TCP', async () => {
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
        const metricsRes = await inject(collector, { url: '/metrics' });
        expect(metricsRes.statusCode).toBe(200);
        expect(metricsRes.body).toMatch(
          /telemetry_requests_total\{[^}]*status="408"[^}]*\}\s+[1-9]/,
        );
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

  it('property: SSRF checks block all IPv4/IPv6 private, mapped-hex, NAT64, 6to4, Teredo, trailing-dot, and DNS-rebound targets', async () => {
    forAll(
      arb.record({
        privateAddr: arb.constantFrom(
          '127.0.0.1',
          '127.255.255.254',
          '10.0.0.1',
          '172.16.0.1',
          '172.31.255.254',
          '192.168.1.1',
          '169.254.169.254',
          '100.64.0.1',
          '100.127.255.254',
          '0.0.0.0',
          '198.18.0.1',
          '224.0.0.1',
          '255.255.255.255',
          '::1',
          '::',
          'fc00::1',
          'fd12:3456::1',
          'fe80::1',
          'ff02::1',
          '::ffff:127.0.0.1',
          '::ffff:7f00:1',
          '::ffff:a9fe:a9fe',
          '::ffff:0a00:0001',
          '::ffff:0:127.0.0.1',
          '64:ff9b::127.0.0.1',
          '64:ff9b::7f00:1',
          '64:ff9b:1::10.0.0.1',
          '2002:7f00:0001::1',
          '2002:0a00:0001::1',
          '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
        ),
        publicAddr: arb.constantFrom('8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'),
        privateHost: arb.constantFrom(
          'localhost',
          'localhost.',
          'LOCALHOST.',
          'metadata.google.internal',
          'metadata.google.internal.',
          'api.internal.',
          'svc.local.',
        ),
      }),
      ({ privateAddr, publicAddr, privateHost }) => {
        expect(isPrivateOrReservedIp(privateAddr)).toBe(true);
        expect(isPrivateOrReservedIp(publicAddr)).toBe(false);
        expect(isPrivateTargetHost(privateHost)).toBe(true);
        const urlHost = privateAddr.includes(':') ? `[${privateAddr}]` : privateAddr;
        const pubHost = publicAddr.includes(':') ? `[${publicAddr}]` : publicAddr;
        expect(() => validateAlertChannelUrl(`https://${urlHost}/hook`)).toThrow();
        expect(() => validateAlertChannelUrl(`https://${privateHost}/hook`)).toThrow();
        expect(validateAlertChannelUrl(`https://${pubHost}/hook`)).toBe(`https://${pubHost}/hook`);
      },
      { seed: 514, runs: 80 },
    );

    const fixture = createTestConfiguration();
    const haCfg = structuredClone(fixture.configuration);
    haCfg.profile = 'ha';
    haCfg.endpoints = ['https://collector.example'];
    const { store } = mockStore();
    expect(() => createAlertWorker({ store, config: createConfigManager(haCfg) })).toThrow();

    await forAllAsync(
      arb.record({
        reboundIp: arb.constantFrom(
          '127.0.0.1',
          '169.254.169.254',
          '::ffff:7f00:1',
          '64:ff9b::a9fe:a9fe',
          'fc00::1',
        ),
        ruleId: arb.uuidV4(false),
        otherProject: arb.uuidV4(false),
      }),
      async ({ reboundIp, ruleId, otherProject }) => {
        const disabledRule: AlertRule = {
          id: ruleId,
          project_id: fixture.projectId,
          environment: 'test',
          name: 'Disabled Rule',
          enabled: false,
          kind: 'new_issue',
          source: 'server',
          window_seconds: 300,
          cooldown_seconds: 600,
          channels: [
            { type: 'webhook', url: 'https://hooks.public.example/alert', secret: 'topsecret' },
          ],
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
        };
        const deliveries: { status: string; error?: string }[] = [];
        let fetchCalls = 0;
        let claimedOnce = false;
        const workerStore: TelemetryStore = {
          ...mockStore().store,
          alerts: {
            listRules: vi.fn(async () => []),
            getRule: vi.fn(async () => null),
            createRule: vi.fn(),
            updateRule: vi.fn(),
            deleteRule: vi.fn(),
            enqueueTest: vi.fn(),
            listDeliveries: vi.fn(async () => []),
            claimOutbox: vi.fn(async () => {
              if (claimedOnce) return [];
              claimedOnce = true;
              return [
                {
                  id: crypto.randomUUID(),
                  project_id: fixture.projectId,
                  environment: 'test',
                  service: 'api',
                  kind: 'test' as const,
                  rule_id: ruleId,
                  payload: {},
                  created_at: '2026-11-01T00:00:00.000Z',
                  claim_token: 'tok-1',
                  claim_until: '2026-11-01T00:05:00.000Z',
                },
                {
                  id: crypto.randomUUID(),
                  project_id: otherProject,
                  environment: 'test',
                  service: 'api',
                  kind: 'test' as const,
                  rule_id: ruleId,
                  payload: {},
                  created_at: '2026-11-01T00:00:00.000Z',
                  claim_token: 'tok-2',
                  claim_until: '2026-11-01T00:05:00.000Z',
                },
              ];
            }),
            renewOutbox: vi.fn(async () => true),
            completeOutbox: vi.fn(async () => true),
            listMatchingRulesForWorker: vi.fn(async () => []),
            getRuleByIdForWorker: vi.fn(async () => disabledRule),
            listEnabledThresholdRules: vi.fn(async () => []),
            evaluateThresholdRule: vi.fn(),
            getDeliveryState: vi.fn(async () => ({ cooling: false, completedChannels: [] })),
            withLeaderLease: vi.fn(async (_lockName, work) => {
              const result = await work(async () => true);
              return { acquired: true, result };
            }),
            recordDelivery: vi.fn(async (input) => {
              deliveries.push({ status: input.status, error: input.last_error });
              return {
                id: crypto.randomUUID(),
                rule_id: input.rule_id,
                project_id: input.project_id,
                environment: input.environment,
                channel_type: input.channel_type,
                status: input.status,
                attempts: input.attempts,
                last_http_status: input.last_http_status,
                last_error: input.last_error,
                payload: input.payload,
                dedupe_key: input.dedupe_key,
                created_at: '2026-11-01T00:00:00.000Z',
                sent_at: '2026-11-01T00:00:00.000Z',
              };
            }),
          },
        };
        const worker = createAlertWorker({
          store: workerStore,
          config: createConfigManager(fixture.configuration),
          allowPrivateWebhooks: false,
          resolveHost: async () => ['93.184.216.34', reboundIp],
          fetch: async () => {
            fetchCalls += 1;
            return new Response('ok', { status: 200 });
          },
        });
        const summary = await worker.runOnce();
        expect(fetchCalls).toBe(0);
        expect(summary.failed).toBe(1);
        expect(deliveries).toHaveLength(1);
        expect(deliveries[0]!.status).toBe('failed');

        claimedOnce = false;
        const send = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }));
        const workerOk = createAlertWorker({
          store: workerStore,
          config: createConfigManager(fixture.configuration),
          allowPrivateWebhooks: false,
          resolveHost: async () => ['93.184.216.34'],
          fetch: send,
        });
        const okSummary = await workerOk.runOnce();
        expect(send).toHaveBeenCalledOnce();
        const [target, options] = send.mock.calls[0]!;
        expect(new URL(target instanceof Request ? target.url : target).hostname).toBe(
          '93.184.216.34',
        );
        expect(options).toMatchObject({
          headers: { host: new URL(disabledRule.channels[0]!.url).host },
          tls: { serverName: new URL(disabledRule.channels[0]!.url).hostname },
          proxy: false,
          redirect: 'error',
        });
        expect(okSummary.sent).toBe(1);
      },
      { seed: 515, runs: 15 },
    );
  });

  it('property: cross-signal permissions, alert secret masking, admin tenant boundaries, and server profile service scoping hold across roles', async () => {
    const fixture = createTestConfiguration();
    const cfg = structuredClone(fixture.configuration);
    const secondProjectId = '22222222-2222-4222-8222-222222222222';
    const makeSecret = (label: string) => {
      const secret = `${label}_${'x'.repeat(32)}`;
      return {
        token: `${label}.${secret}`,
        sha256: createHash('sha256').update(secret).digest('hex'),
      };
    };
    const errOnly = makeSecret('err_only');
    const evOnly = makeSecret('ev_only');
    const traceOnly = makeSecret('trace_only');
    const projAdmin = makeSecret('proj_admin');
    const apiAlerts = makeSecret('api_alerts');
    const srvWriter = makeSecret('srv_api_only');
    const bootstrapSecret = `bootstrap_${'b'.repeat(32)}`;
    const bootstrapHash = createHash('sha256').update(bootstrapSecret).digest('hex');

    cfg.projects[0]!.services = ['api', 'web'];
    cfg.projects[0]!.service_accounts.push(
      {
        key_id: 'err_only',
        secret_sha256: errOnly.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['read:errors'],
      },
      {
        key_id: 'ev_only',
        secret_sha256: evOnly.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['read:events'],
      },
      {
        key_id: 'trace_only',
        secret_sha256: traceOnly.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['read:traces'],
      },
      {
        key_id: 'proj_admin',
        secret_sha256: projAdmin.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['admin:control', 'read:events', 'read:errors', 'read:traces'],
      },
      {
        key_id: 'api_alerts',
        secret_sha256: apiAlerts.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['manage:alerts'],
      },
      {
        key_id: 'srv_api_only',
        secret_sha256: srvWriter.sha256,
        environments: ['test'],
        services: ['api'],
        permissions: ['write:server'],
      },
    );
    cfg.projects.push({
      ...structuredClone(cfg.projects[0]!),
      id: secondProjectId,
      browser_keys: [],
      service_accounts: [],
    });

    const savedRules = new Map<string, AlertRule>();
    const seenAccesses: Array<{ route: string; allowedKinds?: readonly string[] }> = [];
    const recordedRejections: Array<Record<string, unknown>> = [];
    const { store, findEvents } = mockStore();
    store.profiles = {
      mutate: vi.fn(async () => ({
        project_id: fixture.projectId,
        environment: 'test',
        user_id: 'u1',
        properties: {},
        linked_device_ids: [],
        first_seen_at: '2026-11-01T00:00:00.000Z',
        last_seen_at: '2026-11-01T00:00:00.000Z',
        updated_at: '2026-11-01T00:00:00.000Z',
      })),
      get: vi.fn(async () => null),
      timeline: vi.fn(async (q, acc) => {
        seenAccesses.push({ route: 'timeline', allowedKinds: acc.allowedKinds });
        return {
          actor_id: q.actorId,
          linked_device_ids: [],
          profile: null,
          sessions: [],
          events: [],
          range: { from: q.from, to: q.to },
        };
      }),
    };
    store.diagnostics = {
      recordRejection: vi.fn(async (input) => {
        recordedRejections.push(input as unknown as Record<string, unknown>);
      }),
      listRejections: vi.fn(async () => ({ items: [], summary: [] })),
    };
    const emptyRange = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' };
    store.analytics = {
      facts: vi.fn(),
      heatmap: vi.fn(),
      model: vi.fn(),
      audience: vi.fn(),
      timeseries: vi.fn(async (_q, acc) => {
        seenAccesses.push({ route: 'timeseries', allowedKinds: acc.allowedKinds });
        return { granularity: 'hour' as const, range: emptyRange, points: [] };
      }),
      top: vi.fn(async (_q, acc) => {
        seenAccesses.push({ route: 'top', allowedKinds: acc.allowedKinds });
        return [];
      }),
      funnel: vi.fn(async () => ({ range: emptyRange, window_seconds: 3600, steps: [] })),
      retention: vi.fn(async () => ({
        cohort_event: 'a',
        return_event: 'b',
        periods: 7,
        cohorts: [],
      })),
      breakdown: vi.fn(async () => ({
        dimension: 'platform' as const,
        range: emptyRange,
        items: [],
      })),
      query: vi.fn(async () => ({ metric: 'count' as const, range: emptyRange, rows: [] })),
      sql: vi.fn(async () => ({
        columns: [],
        rows: [],
        row_count: 0,
        truncated: false,
        duration_ms: 0,
      })),
      path: vi.fn(async () => ({
        direction: 'forward' as const,
        mode: 'event' as const,
        anchor_event: 'e',
        range: emptyRange,
        total_actors: 0,
        edges: [],
        top_paths: [],
      })),
      sessions: vi.fn(async () => ({
        range: emptyRange,
        summary: {
          total_sessions: 0,
          unique_users: 0,
          sessions_per_user: 0,
          avg_duration_ms: 0,
          p50_duration_ms: 0,
          p95_duration_ms: 0,
          avg_events_per_session: 0,
          avg_page_views_per_session: 0,
          bounce_rate: 0,
          error_session_rate: 0,
        },
      })),
      distribution: vi.fn(async () => ({
        mode: 'frequency' as const,
        event_name: 'e',
        range: emptyRange,
        total_samples: 0,
        min: null,
        max: null,
        avg: null,
        p50: null,
        p95: null,
        p99: null,
        buckets: [],
      })),
      interval: vi.fn(async () => ({
        start_event: 'a',
        end_event: 'b',
        range: emptyRange,
        matched_pairs: 0,
        unique_users: 0,
        min_ms: null,
        avg_ms: null,
        p50_ms: null,
        p75_ms: null,
        p90_ms: null,
        p95_ms: null,
        p99_ms: null,
        max_ms: null,
        histogram: [],
      })),
    };
    store.alerts = {
      listRules: vi.fn(async () => [...savedRules.values()]),
      getRule: vi.fn(async (id) => savedRules.get(id) ?? null),
      createRule: vi.fn(async (input, acc) => {
        const rule: AlertRule = {
          id: crypto.randomUUID(),
          project_id: acc.projectId,
          environment: acc.environment,
          name: input.name,
          enabled: input.enabled,
          kind: input.kind,
          source: input.source ?? 'server',
          service: input.service,
          event_name: input.event_name,
          threshold_value: input.threshold_value,
          window_seconds: input.window_seconds,
          cooldown_seconds: input.cooldown_seconds,
          channels: input.channels,
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
        };
        savedRules.set(rule.id, rule);
        return rule;
      }),
      updateRule: vi.fn(async (id, patch) => {
        const cur = savedRules.get(id);
        if (!cur) return null;
        const next: AlertRule = {
          ...cur,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.service !== undefined ? { service: patch.service } : {}),
          ...(patch.event_name !== undefined ? { event_name: patch.event_name } : {}),
          ...(patch.threshold_value !== undefined
            ? { threshold_value: patch.threshold_value }
            : {}),
          ...(patch.window_seconds !== undefined ? { window_seconds: patch.window_seconds } : {}),
          ...(patch.cooldown_seconds !== undefined
            ? { cooldown_seconds: patch.cooldown_seconds }
            : {}),
          ...(patch.channels !== undefined ? { channels: patch.channels } : {}),
        };
        savedRules.set(id, next);
        return next;
      }),
      deleteRule: vi.fn(async (id) => savedRules.delete(id)),
      enqueueTest: vi.fn(async () => null),
      listDeliveries: vi.fn(async () => []),
      claimOutbox: vi.fn(async () => []),
      renewOutbox: vi.fn(async () => true),
      completeOutbox: vi.fn(async () => true),
      listMatchingRulesForWorker: vi.fn(async () => []),
      getRuleByIdForWorker: vi.fn(async () => null),
      listEnabledThresholdRules: vi.fn(async () => []),
      evaluateThresholdRule: vi.fn(),
      getDeliveryState: vi.fn(async () => ({ cooling: false, completedChannels: [] })),
      withLeaderLease: vi.fn(async () => ({ acquired: true })),
      recordDelivery: vi.fn(),
    };
    store.control = {
      loadSnapshot: vi.fn(async () => ({
        revision: cfg.revision,
        config: cfg as unknown as Record<string, unknown>,
      })),
      seedIfEmpty: vi.fn(),
      saveConfig: vi.fn(async (nextCfg) => ({ revision: cfg.revision + 1, config: nextCfg })),
    };

    const config = createConfigManager(cfg);
    const collector = createCollector({ store, config });
    const api = createQueryApi({
      store,
      config,
      cursorKeys: [{ id: 'k1', secret: fixture.cursorSecret }],
      adminTokenSha256: bootstrapHash,
    });
    try {
      const errEventsRes = await inject(api, {
        method: 'GET',
        url: '/v1/events?environment=test',
        headers: { authorization: `Bearer ${errOnly.token}` },
      });
      expect(errEventsRes.statusCode).toBe(403);

      const evOnlyRes = await inject(api, {
        method: 'GET',
        url: '/v1/events?environment=test',
        headers: { authorization: `Bearer ${evOnly.token}` },
      });
      expect(evOnlyRes.statusCode).toBe(200);
      expect(findEvents.mock.calls.at(-1)![1].allowedKinds).toEqual(['event']);

      const bothEventsRes = await inject(api, {
        method: 'GET',
        url: '/v1/events?environment=test',
        headers: { authorization: `Bearer ${projAdmin.token}` },
      });
      expect(bothEventsRes.statusCode).toBe(200);
      expect([...findEvents.mock.calls.at(-1)![1].allowedKinds].sort()).toEqual(['error', 'event']);

      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/analytics/top?environment=test&kind=events',
            headers: { authorization: `Bearer ${errOnly.token}` },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/analytics/top?environment=test&kind=errors',
            headers: { authorization: `Bearer ${evOnly.token}` },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/analytics/top?environment=test&kind=spans',
            headers: { authorization: `Bearer ${traceOnly.token}` },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/users/u1/timeline?environment=test',
            headers: { authorization: `Bearer ${errOnly.token}` },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/users/u1/timeline?environment=test',
            headers: { authorization: `Bearer ${evOnly.token}` },
          })
        ).statusCode,
      ).toBe(200);
      expect(seenAccesses.find((a) => a.route === 'timeline')?.allowedKinds).toEqual(['event']);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/analytics/timeseries?environment=test',
            headers: { authorization: `Bearer ${errOnly.token}` },
          })
        ).statusCode,
      ).toBe(200);
      expect(seenAccesses.find((a) => a.route === 'timeseries')?.allowedKinds).toEqual(['error']);

      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/admin/settings',
            headers: { authorization: `Bearer ${projAdmin.token}` },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: `/v1/admin/projects/${secondProjectId}`,
            headers: { authorization: `Bearer ${projAdmin.token}` },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: `/v1/admin/projects/${fixture.projectId}`,
            headers: { authorization: `Bearer ${projAdmin.token}` },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await inject(api, {
            method: 'GET',
            url: '/v1/admin/settings',
            headers: { authorization: `Bearer ${bootstrapSecret}` },
          })
        ).statusCode,
      ).toBe(200);

      const badProf = await inject(collector, {
        method: 'POST',
        url: '/v1/profiles/server',
        headers: {
          authorization: `Bearer ${srvWriter.token}`,
          'content-type': 'application/json',
        },
        payload: {
          schema_version: '1',
          environment: 'test',
          service: 'web',
          user_id: 'u1',
          set: { plan: 'pro' },
        },
      });
      expect(badProf.statusCode).toBe(403);

      const secretValue = 'webhook_secret_plaintext_12345';
      const createRuleRes = await inject(api, {
        method: 'POST',
        url: '/v1/alerts/rules',
        headers: {
          authorization: `Bearer ${projAdmin.token}`,
          'content-type': 'application/json',
        },
        payload: {
          environment: 'test',
          name: 'Err Spike',
          enabled: true,
          kind: 'error_threshold',
          service: 'api',
          threshold_value: 5,
          window_seconds: 300,
          cooldown_seconds: 600,
          channels: [
            { type: 'webhook', url: 'https://hooks.public.example/a', secret: secretValue },
          ],
        },
      });
      expect(createRuleRes.statusCode).toBe(201);
      const createdBody = createRuleRes.json() as {
        id: string;
        channels: Array<{ secret?: string; has_secret?: boolean }>;
      };
      expect(createdBody.channels[0]!.secret).toBeUndefined();
      expect(createdBody.channels[0]!.has_secret).toBe(true);
      expect(JSON.stringify(createdBody)).not.toContain(secretValue);
      const readRule = await inject(api, {
        method: 'GET',
        url: `/v1/alerts/rules/${createdBody.id}?environment=test`,
        headers: { authorization: `Bearer ${errOnly.token}` },
      });
      expect(readRule.statusCode).toBe(200);
      expect(readRule.json().channels).toEqual([{ type: 'webhook', has_secret: true }]);

      const patchPreserve = await inject(api, {
        method: 'PATCH',
        url: `/v1/alerts/rules/${createdBody.id}?environment=test`,
        headers: {
          authorization: `Bearer ${projAdmin.token}`,
          'content-type': 'application/json',
        },
        payload: {
          channels: [{ type: 'webhook', url: 'https://hooks.public.example/a' }],
        },
      });
      expect(patchPreserve.statusCode).toBe(200);
      expect(savedRules.get(createdBody.id)!.channels[0]!.secret).toBe(secretValue);

      const patchBadThreshold = await inject(api, {
        method: 'PATCH',
        url: `/v1/alerts/rules/${createdBody.id}?environment=test`,
        headers: {
          authorization: `Bearer ${projAdmin.token}`,
          'content-type': 'application/json',
        },
        payload: { threshold_value: 0 },
      });
      expect(patchBadThreshold.statusCode).toBe(400);

      const patchClear = await inject(api, {
        method: 'PATCH',
        url: `/v1/alerts/rules/${createdBody.id}?environment=test`,
        headers: {
          authorization: `Bearer ${projAdmin.token}`,
          'content-type': 'application/json',
        },
        payload: {
          channels: [{ type: 'webhook', url: 'https://hooks.public.example/a', secret: '' }],
        },
      });
      expect(patchClear.statusCode).toBe(200);
      expect(savedRules.get(createdBody.id)!.channels[0]!.secret).toBeUndefined();

      const wildcardForbidden = await inject(api, {
        method: 'POST',
        url: '/v1/alerts/rules',
        headers: {
          authorization: `Bearer ${apiAlerts.token}`,
          'content-type': 'application/json',
        },
        payload: {
          environment: 'test',
          name: 'Wildcard Rule',
          enabled: true,
          kind: 'new_issue',
          window_seconds: 300,
          cooldown_seconds: 600,
          channels: [{ type: 'webhook', url: 'https://hooks.public.example/w' }],
        },
      });
      expect(wildcardForbidden.statusCode).toBe(403);

      const otherSvcForbidden = await inject(api, {
        method: 'POST',
        url: '/v1/alerts/rules',
        headers: {
          authorization: `Bearer ${apiAlerts.token}`,
          'content-type': 'application/json',
        },
        payload: {
          environment: 'test',
          name: 'Other Svc Rule',
          enabled: true,
          kind: 'new_issue',
          service: 'web',
          window_seconds: 300,
          cooldown_seconds: 600,
          channels: [{ type: 'webhook', url: 'https://hooks.public.example/w' }],
        },
      });
      expect(otherSvcForbidden.statusCode).toBe(403);

      const nulRes = await inject(api, {
        method: 'GET',
        url: '/v1/issues?environment=test&code=bad%00code',
        headers: { authorization: `Bearer ${projAdmin.token}` },
      });
      expect(nulRes.statusCode).toBe(400);

      const secretVal = 'PRIVATE_STRICT_SECRET_VALUE_999';
      const strictRejRes = await inject(collector, {
        method: 'POST',
        url: '/v1/ingest/server',
        headers: {
          authorization: `Bearer ${srvWriter.token}`,
          'content-type': 'application/json',
        },
        payload: {
          schema_version: '1',
          environment: 'test',
          service: 'api',
          release: '1.0.0',
          build_id: 'b1',
          events: [
            {
              id: crypto.randomUUID(),
              occurred_at: '2026-11-01T00:00:00.000Z',
              kind: 'event',
              name: 'unregistered_ev',
              properties: { secret_field: secretVal },
            },
          ],
        },
      });
      expect(strictRejRes.statusCode).toBe(422);
      expect(recordedRejections.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(recordedRejections)).not.toContain(secretVal);
    } finally {
      await collector.close();
      await api.close();
    }
  });

  it('property: geo resolves array X-Forwarded-For and hex IPv4-mapped proxies, and MMDB reader safely rejects malformed/cyclic/proto-polluting buffers', () => {
    const geoFixture = createTestConfiguration();
    const geoConfig = {
      ...geoFixture.configuration,
      trusted_proxies: ['loopback', '10.0.0.0/8'],
    };
    forAll(
      arb.record({
        clientIp: arb.constantFrom('8.8.8.8', '1.1.1.1', '203.0.113.42'),
        hexMappedProxy: arb.constantFrom('::ffff:7f00:1', '::ffff:127.0.0.1', '::ffff:0a00:0001'),
        bytes: arb.array(arb.int(0, 255), 0, 96),
      }),
      ({ clientIp, hexMappedProxy, bytes }) => {
        expect(normalizeIp('::ffff:7f00:1')).toBe('127.0.0.1');
        const resolved = resolveClientIp(
          {
            remoteAddress: hexMappedProxy,
            headers: { 'x-forwarded-for': [clientIp, '10.0.0.2'] },
          },
          geoConfig,
        );
        expect(resolved).toBe(clientIp);
        const marker = Buffer.from([
          0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d,
        ]);
        const malformed = Buffer.concat([
          Buffer.from(bytes),
          marker,
          Buffer.from(bytes.slice(0, 16)),
        ]);
        try {
          const lookup = createMmdbGeoResolver(malformed);
          lookup(clientIp);
        } catch {
          void 0;
        }
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      },
      { seed: 516, runs: 50 },
    );

    forAll(
      arb.record({
        r1: arb.string('0123456789.', 3, 10),
        r2: arb.string('0123456789.', 3, 10),
        errType: arb.constantFrom('TypeError', 'RangeError', 'PaymentError'),
        code: arb.constantFrom('checkout_failed', 'timeout'),
      }),
      ({ r1, r2, errType, code }) => {
        const event: TelemetryEvent = {
          id: '11111111-1111-4111-8111-111111111111',
          occurred_at: '2026-11-01T00:00:00.000Z',
          kind: 'error',
          name: 'runtime.error',
          properties: {},
          error: {
            type: errType,
            code,
            mechanism: 'manual',
            handled: false,
            frames: [{ file: '/app.js', line: 10, column: 2 }],
          },
        };
        const makeEnvelope = (release: string): Envelope => ({
          schema_version: '1',
          environment: 'production',
          service: 'web',
          release,
          build_id: 'b1',
          events: [event],
        });
        const fp1 = fingerprint(
          '11111111-1111-4111-8111-111111111111',
          makeEnvelope(r1),
          'browser',
          event,
        );
        const fp2 = fingerprint(
          '11111111-1111-4111-8111-111111111111',
          makeEnvelope(r2),
          'browser',
          event,
        );
        expect(fp1).toMatch(/^v2:[a-f0-9]{64}$/);
        expect(fp2).toBe(fp1);
      },
      { seed: 517, runs: 50 },
    );
  });
});
