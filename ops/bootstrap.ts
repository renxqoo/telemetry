import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSeed, seedSchema } from './credentials.js';
import { validateConfiguration } from '../packages/application/src/config.js';
import { createPostgresStore, migrate } from '../packages/storage-postgres/src/index.js';
import { emptyTracePolicy } from '../packages/protocol/src/traces/types.js';
import { startupOptions } from './postgres-settings.js';

const connectionString = process.env.TELEMETRY_MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('TELEMETRY_MIGRATION_DATABASE_URL or DATABASE_URL is required');

const requireTls =
  process.env.TELEMETRY_REQUIRE_TLS === 'true' || process.env.TELEMETRY_PROFILE === 'ha';
const profile = process.env.TELEMETRY_PROFILE === 'ha' ? 'ha' : 'development';
const publicEndpoint = process.env.TELEMETRY_PUBLIC_ENDPOINT ?? 'http://127.0.0.1:4320';
const queryEndpoint = process.env.TELEMETRY_QUERY_ENDPOINT ?? 'http://127.0.0.1:4321';
const projectName = process.env.TELEMETRY_DEFAULT_PROJECT ?? 'default';
const environment = process.env.TELEMETRY_DEFAULT_ENV ?? 'production';
const browserOrigin = process.env.TELEMETRY_BROWSER_ORIGIN ?? 'http://127.0.0.1:3000';
const policyMode = process.env.TELEMETRY_POLICY_MODE === 'strict' ? 'strict' : 'standard';

await migrate(connectionString, { requireTls, ...startupOptions() });

const store = createPostgresStore({
  connectionString,
  profile: 'development',
  role: 'query',
  instanceId: 'bootstrap',
  ...startupOptions(),
  nodeId: 'bootstrap',
  requireTls,
});

const op = () => ({
  signal: new AbortController().signal,
  deadlineAtMs: Date.now() + 10000,
});

try {
  const existing = await store.control!.loadSnapshot(op());
  if (existing) {
    process.stdout.write(
      `${JSON.stringify({ status: 'already_initialized', revision: existing.revision }, null, 2)}\n`,
    );
  } else {
    const { projectId, browserKey, writeSecret, operatorSecret, adminSecret } =
      process.argv[2] === '--seed-stdin'
        ? seedSchema.parse(JSON.parse(readFileSync(0, 'utf8')))
        : createSeed();
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const now = new Date().toISOString();
    const config = {
      schema_version: '2',
      revision: 1,
      created_at: now,
      not_before: now,
      profile,
      endpoints: [publicEndpoint],
      trusted_proxies: ['loopback'],
      limits: {
        max_concurrent: 64,
        ingest_queue: { capacity: 64, wait_ms: 750 },
        request_timeout_ms: 5000,
        body_timeout_ms: 2000,
        shutdown_timeout_ms: 15000,
        latency_buckets_ms: [10, 50, 100, 250, 500, 1000, 2000, 5000],
        traces: {
          body_bytes: 2097152,
          max_spans: 256,
          max_safe_span_bytes: 262144,
          max_concurrent: 32,
        },
        trace_queries: { page_bytes: 4194304 },
      },
      retention: {
        event_days: 30,
        log_days: 7,
        receipt_days: 7,
        audit_days: 90,
        trace_days: 30,
      },
      projects: [
        {
          id: projectId,
          name: projectName,
          policy_mode: policyMode,
          redact_keys: [],
          environments: [environment, 'staging'],
          services: ['web', 'api'],
          events: {},
          error_policy: { properties: {}, codes: [], safe_messages: [] },
          browser_keys: [
            {
              key: browserKey,
              environment,
              service: 'web',
              origins: [browserOrigin],
              allow_logs: true,
            },
          ],
          service_accounts: [
            {
              key_id: 'writer',
              secret_sha256: sha(writeSecret),
              environments: [environment, 'staging'],
              services: ['web', 'api'],
              permissions: ['write:server', 'write:traces', 'write:logs'],
            },
            {
              key_id: 'operator',
              secret_sha256: sha(operatorSecret),
              environments: [environment, 'staging'],
              services: ['web', 'api'],
              permissions: [
                'read:events',
                'read:logs',
                'read:errors',
                'read:traces',
                'manage:issues',
                'manage:alerts',
                'manage:sourcemaps',
                'admin:control',
              ],
            },
          ],
          trace_policy: emptyTracePolicy,
          quota: { events_per_second: 1000, burst: 2000 },
          browser_ip_quota: { events_per_second: 60, burst: 120 },
          trace_quota: { spans_per_second: 2000, burst: 4000 },
          query_quota: { requests_per_second: 200, burst: 400 },
        },
      ],
    };
    validateConfiguration(config);
    await store.control!.seedIfEmpty(config, 'bootstrap', op());
    const ep = new URL(publicEndpoint);
    const writeToken = `writer.${writeSecret}`;
    const operatorToken = `operator.${operatorSecret}`;
    process.stdout.write(
      `${JSON.stringify(
        {
          status: 'initialized',
          project_id: projectId,
          policy_mode: policyMode,
          browser_dsn: `${ep.protocol}//${encodeURIComponent(browserKey)}@${ep.host}/${encodeURIComponent(environment)}/web`,
          server_dsn: `${ep.protocol}//${encodeURIComponent(writeToken)}@${ep.host}/${encodeURIComponent(environment)}/api`,
          browser_key: browserKey,
          write_token: writeToken,
          operator_token: operatorToken,
          admin_token: adminSecret,
          admin_token_sha256: sha(adminSecret),
          collector_endpoint: publicEndpoint,
          query_endpoint: queryEndpoint,
        },
        null,
        2,
      )}\n`,
    );
  }
} finally {
  await store.close(op());
}
