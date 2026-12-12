import { startLab } from './start.js';
await using cleanup = new AsyncDisposableStack();
let shutdown!: () => void;
const stop = new Promise<void>((resolve) => {
  shutdown = resolve;
});
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
cleanup.defer(() => {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
});
const origin = await startLab(cleanup);
console.log('Telemetry Lab ' + origin + '/studio?window=A');
await stop;
