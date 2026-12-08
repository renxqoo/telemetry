import { emitLog, startService } from '../../../packages/application/src/runtime.js';
import { createPostgresStore } from '../../../packages/storage-postgres/src/index.js';
let service: Awaited<ReturnType<typeof startService>> | undefined;
function failFatal(kind: string) {
  emitLog('error', 'fatal_error', { service: 'collector', kind });
  process.exitCode = 1;
  const timer = setTimeout(() => process.exit(1), 5000);
  timer.unref();
  void Promise.resolve(service?.close())
    .catch(() => undefined)
    .finally(() => process.exit(1));
}
process.once('unhandledRejection', () => failFatal('unhandled_rejection'));
process.once('uncaughtException', () => failFatal('uncaught_exception'));
try {
  service = await startService('collector', createPostgresStore);
} catch (error) {
  emitLog('error', 'service_startup_failed', {
    service: 'collector',
    reason: error instanceof Error ? error.name : 'unknown',
  });
  process.exitCode = 1;
}
