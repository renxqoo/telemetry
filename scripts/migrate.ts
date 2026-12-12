import { migrate } from '../packages/storage-postgres/src/index.js';
import { startupOptions } from '../ops/postgres-settings.js';
const connectionString = process.env.TELEMETRY_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('TELEMETRY_MIGRATION_DATABASE_URL is required');
if (process.argv.length > 2) throw new Error('Usage: bun run db:migrate');
const requireTls =
  process.env.TELEMETRY_REQUIRE_TLS === 'true' || process.env.TELEMETRY_PROFILE === 'ha';
await migrate(connectionString, { requireTls, ...startupOptions() });
process.stdout.write('Migration completed\n');
