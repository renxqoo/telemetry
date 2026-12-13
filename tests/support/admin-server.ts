import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adminFixture, seedTelemetry } from './admin.js';
import { buildAdmin } from '../../apps/admin/build.js';

const [directory, mode, port] = process.argv.slice(2);
if (!directory || !['development', 'production'].includes(mode))
  throw new Error('Expected a test output directory and mode');
await buildAdmin(directory, mode);
const { origin, login, password, projectId, client, close } = await adminFixture(
  join(directory, 'apps/admin/bundle.json'),
  Number(port),
);
async function stop() {
  await close();
  process.exit(0);
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
try {
  await seedTelemetry(client, projectId, 1200);
  await writeFile(join(directory, 'session.json'), JSON.stringify({ origin, login, password }), {
    mode: 0o600,
  });
  process.stdout.write(origin + '/admin/\n');
} catch (err) {
  await close();
  throw err;
}
