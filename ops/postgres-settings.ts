export function startupOptions() {
  const value = process.env.TELEMETRY_INITIAL_POOL_WAIT_MS;
  if (value === undefined) return {};
  const initialPoolWaitMs = Number(value);
  if (
    !Number.isSafeInteger(initialPoolWaitMs) ||
    initialPoolWaitMs < 1 ||
    initialPoolWaitMs > 10000
  )
    throw new Error('Invalid TELEMETRY_INITIAL_POOL_WAIT_MS');
  return { initialPoolWaitMs };
}
