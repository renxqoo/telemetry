import { maintain } from '../packages/storage-postgres/src/index.js';
import { startupOptions } from '../ops/postgres-settings.js';
const connectionString = process.env.TELEMETRY_MAINTENANCE_DATABASE_URL;
if (!connectionString) throw new Error('TELEMETRY_MAINTENANCE_DATABASE_URL is required');
const requireTls =
  process.env.TELEMETRY_REQUIRE_TLS === 'true' || process.env.TELEMETRY_PROFILE === 'ha';
const tiers = process.env.TELEMETRY_PARTITION_TIERS_JSON;
const result = await maintain(connectionString, {
  ...(tiers !== undefined ? { partitionTiers: JSON.parse(tiers) } : {}),
  ...startupOptions(),
  prebuildDays: 7,
  batchSize: 1000,
  deadlineAtMs: Date.now() + 15000,
  lockTimeoutMs: 200,
  requireTls,
});
process.stdout.write(`${JSON.stringify(result)}\n`);
