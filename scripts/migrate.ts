import { migrate } from '../packages/storage-postgres/src/index.js';
const connectionString = process.env.TELEMETRY_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('TELEMETRY_MIGRATION_DATABASE_URL is required');
if (process.argv.length > 2) throw new Error('Usage: bun run db:migrate');
await migrate(connectionString);
process.stdout.write('Migration completed\n');
