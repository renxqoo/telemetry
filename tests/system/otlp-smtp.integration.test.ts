import net from 'node:net';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  createAlertWorker,
  createCollector,
  createConfigManager,
  createQueryApi,
} from '../../packages/application/src/index.js';
import { mapOtlpSeverity } from '../../packages/protocol/src/otlp.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { verifyDatabaseTruth } from '../../scripts/verify-truth.js';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { startPostgres } from '../support/postgres.js';

function createDeterministicSmtpServer(outcomes: ('ok' | 'tempfail_then_ok' | 'permfail')[]) {
  let connIndex = 0;
  let attemptsForCurrent = 0;
  const receivedBodies: string[] = [];

  const server = net.createServer((socket) => {
    const mode = outcomes[Math.min(connIndex, outcomes.length - 1)] ?? 'ok';
    attemptsForCurrent += 1;
    let inData = false;
    let dataBuf = '';
    let lineBuf = '';
    socket.setEncoding('utf8');
    socket.write('220 deterministic.smtp.local ESMTP\r\n');

    socket.on('data', (chunk: string) => {
      if (inData) {
        dataBuf += chunk;
        if (dataBuf.includes('\r\n.\r\n')) {
          inData = false;
          receivedBodies.push(dataBuf.split('\r\n.\r\n')[0]!);
          if (mode === 'tempfail_then_ok' && attemptsForCurrent === 1) {
            socket.write('421 4.7.0 temporary busy\r\n');
          } else if (mode === 'permfail') {
            socket.write('550 5.1.1 mailbox unavailable\r\n');
            connIndex += 1;
            attemptsForCurrent = 0;
          } else {
            socket.write('250 2.0.0 queued\r\n');
            connIndex += 1;
            attemptsForCurrent = 0;
          }
        }
        return;
      }
      lineBuf += chunk;
      while (lineBuf.includes('\r\n')) {
        const idx = lineBuf.indexOf('\r\n');
        const cmd = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 2);
        const upper = cmd.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-deterministic.smtp.local\r\n250 AUTH PLAIN\r\n');
        } else if (upper.startsWith('AUTH')) {
          socket.write('235 2.7.0 auth ok\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          socket.write('250 2.1.0 ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          dataBuf = '';
          socket.write('354 end with CRLF.CRLF\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });

  return {
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no smtp port');
      return addr.port;
    },
    receivedBodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Phase 2 OTLP Logs/Metrics and SMTP alert delivery deterministic invariants', () => {
  it('enforces 24-level OTLP severity bijection, metric idempotency, and SMTP 250/421/550 delivery states', async () => {
    await using cleanup = new AsyncDisposableStack();
    const db = await startPostgres();
    cleanup.defer(db.stop);
    await migrate(db.url);
    const sql = new Client({ connectionString: db.url });
    await sql.connect();
    cleanup.defer(() => sql.end());

    const fixture = createCheckoutFixture('http://127.0.0.1:4317');
    const project = fixture.configuration.projects[0]!;
    project.policy_mode = 'standard';
    for (const acc of project.service_accounts) {
      if (acc.permissions.includes('read:events') && !acc.permissions.includes('manage:alerts'))
        acc.permissions.push('manage:alerts');
    }
    const config = createConfigManager(fixture.configuration);

    const writer = createPostgresStore({
      connectionString: db.url,
      role: 'collector',
      profile: 'development',
      instanceId: 'otlp-writer',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      writer.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const reader = createPostgresStore({
      connectionString: db.url,
      role: 'query',
      profile: 'development',
      instanceId: 'otlp-reader',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      reader.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );
    const workerStore = createPostgresStore({
      connectionString: db.url,
      role: 'worker',
      profile: 'development',
      instanceId: 'otlp-worker',
      nodeId: 'local',
    });
    cleanup.defer(() =>
      workerStore.close({ deadlineAtMs: Date.now() + 5000, signal: new AbortController().signal }),
    );

    const collector = createCollector({ store: writer, config });
    cleanup.defer(() => collector.close());
    const collectorUrl = await collector.listen({ host: '127.0.0.1', port: 0 });

    const queryApi = createQueryApi({
      store: reader,
      config,
      cursorKeys: [{ id: 'k1', secret: 's'.repeat(32) }],
      allowPrivateWebhooks: true,
    });
    cleanup.defer(() => queryApi.close());
    const queryUrl = await queryApi.listen({ host: '127.0.0.1', port: 0 });

    const nowNs = (BigInt(Date.now()) * 1_000_000n).toString();
    const logRecords = Array.from({ length: 24 }, (_, i) => ({
      timeUnixNano: nowNs,
      severityNumber: i + 1,
      body: { stringValue: `severity-check-${i + 1}` },
      attributes: [
        { key: 'log.name', value: { stringValue: 'otlp.severity.test' } },
        { key: 'sev_num', value: { intValue: String(i + 1) } },
      ],
    }));
    logRecords.push({
      timeUnixNano: nowNs,
      severityNumber: 25,
      body: { stringValue: 'invalid-severity' },
      attributes: [{ key: 'log.name', value: { stringValue: 'otlp.severity.test' } }],
    });

    const logsRes = await fetch(collectorUrl + '/v1/logs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.writeToken,
        'x-oneaster-environment': 'test',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'api' } },
                { key: 'deployment.environment.name', value: { stringValue: 'test' } },
              ],
            },
            scopeLogs: [{ logRecords }],
          },
        ],
      }),
    });
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as {
      acceptedLogRecords: string;
      partialSuccess?: { rejectedLogRecords: string };
    };
    expect(Number(logsJson.acceptedLogRecords)).toBe(24);
    expect(Number(logsJson.partialSuccess?.rejectedLogRecords)).toBe(1);

    const dbLogs = (
      await sql.query(
        `SELECT level, (properties->>'sev_num')::int AS sev_num FROM telemetry.telemetry_events WHERE project_id=$1 AND kind='log'`,
        [project.id],
      )
    ).rows as { level: string; sev_num: number }[];
    expect(dbLogs).toHaveLength(24);
    for (const row of dbLogs) {
      expect(row.level).toBe(mapOtlpSeverity(row.sev_num));
    }

    const metricsPayload = JSON.stringify({
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'api' } },
              { key: 'deployment.environment.name', value: { stringValue: 'test' } },
            ],
          },
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'llm.requests.total',
                  unit: '1',
                  sum: {
                    dataPoints: [
                      {
                        timeUnixNano: nowNs,
                        asInt: '10',
                        attributes: [{ key: 'model', value: { stringValue: 'gpt-4.1' } }],
                      },
                    ],
                  },
                },
                {
                  name: 'llm.requests.total',
                  unit: '1',
                  gauge: {
                    dataPoints: [
                      {
                        timeUnixNano: nowNs,
                        asDouble: 25.5,
                        attributes: [{ key: 'model', value: { stringValue: 'claude' } }],
                      },
                    ],
                  },
                },
                {
                  name: 'llm.requests.total',
                  unit: 'ms',
                  histogram: {
                    dataPoints: [
                      {
                        timeUnixNano: nowNs,
                        count: 4,
                        sum: 100,
                        bucketCounts: [1, 2, 1],
                        explicitBounds: [10, 50],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const mRes = await fetch(collectorUrl + '/v1/metrics', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + fixture.writeToken,
          'x-oneaster-environment': 'test',
          'content-type': 'application/json',
        },
        body: metricsPayload,
      });
      expect(mRes.status).toBe(200);
      const mJson = (await mRes.json()) as {
        storedDataPoints: string;
        duplicateDataPoints: string;
      };
      expect(Number(mJson.storedDataPoints)).toBe(attempt === 1 ? 3 : 0);
      expect(Number(mJson.duplicateDataPoints)).toBe(attempt === 1 ? 0 : 3);
    }

    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 3600_000).toISOString();
    const qRes = await fetch(
      `${queryUrl}/v1/metrics?environment=test&metric_name=llm.requests.total&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      { headers: { authorization: 'Bearer ' + fixture.readToken } },
    );
    expect(qRes.status).toBe(200);
    const qJson = (await qRes.json()) as {
      totals: { point_count: number; sample_count: number; sum: number | null };
    };
    expect(qJson.totals.point_count).toBe(3);
    expect(qJson.totals.sample_count).toBe(6);
    const histogram = await fetch(qRes.url + '&metric_kind=histogram', {
      headers: { authorization: 'Bearer ' + fixture.readToken },
    });
    expect(await histogram.json()).toMatchObject({
      totals: { avg: 25, min: null, max: null, sum: 100 },
    });
    expect(qJson.totals).toMatchObject({ mixed: true, sum: null, min: null, max: null, avg: null });

    const smtp = createDeterministicSmtpServer(['ok', 'tempfail_then_ok', 'permfail']);
    const smtpPort = await smtp.listen();
    cleanup.defer(() => smtp.close());

    const emailUrl = `smtp://127.0.0.1:${smtpPort}?from=alerts@oneaster.ai&to=oncall@oneaster.ai`;
    const ruleRes = await fetch(queryUrl + '/v1/alerts/rules', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + fixture.readToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        environment: 'test',
        name: 'SMTP Deterministic Rule',
        kind: 'new_issue',
        source: 'server',
        window_seconds: 300,
        cooldown_seconds: 0,
        channels: [{ type: 'email', url: emailUrl, secret: 'user:pass' }],
      }),
    });
    expect(ruleRes.status).toBe(201);
    const rule = (await ruleRes.json()) as { id: string };

    const worker = createAlertWorker({
      store: workerStore,
      config,
      allowPrivateWebhooks: true,
    });

    for (let i = 0; i < 3; i += 1) {
      const testRes = await fetch(`${queryUrl}/v1/alerts/rules/${rule.id}/test?environment=test`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + fixture.readToken },
      });
      expect(testRes.status).toBe(200);
      await worker.runOnce();
    }

    const deliveries = (
      await sql.query(
        `SELECT status, attempts, last_http_status, channel_type
         FROM telemetry.alert_deliveries
         WHERE rule_id = $1
         ORDER BY created_at ASC`,
        [rule.id],
      )
    ).rows as {
      status: string;
      attempts: number;
      last_http_status: number;
      channel_type: string;
    }[];

    expect(deliveries).toEqual([
      { status: 'sent', attempts: 1, last_http_status: 250, channel_type: 'email' },
      { status: 'sent', attempts: 2, last_http_status: 250, channel_type: 'email' },
      { status: 'failed', attempts: 1, last_http_status: 550, channel_type: 'email' },
    ]);

    const truth = await verifyDatabaseTruth(db.url, { projectId: project.id });
    expect(truth.consistent).toBe(true);
    expect(truth.total_mismatches).toBe(0);
  });
});
