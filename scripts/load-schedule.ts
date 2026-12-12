export function createLoadSchedule(durationMs: number, rate: number, batchLimit = 1) {
  const batchSize = Math.min(batchLimit, rate);
  const expected = rate ? Math.ceil((durationMs * rate) / (batchSize * 1000)) * batchSize : 0;
  let scheduled = 0;
  let sent = 0;
  function nextMs() {
    return scheduled < expected ? (scheduled * 1000) / rate : Infinity;
  }
  return {
    expected,
    get scheduled() {
      return scheduled;
    },
    get sent() {
      return sent;
    },
    get unsent() {
      return expected - sent;
    },
    nextMs,
    take(elapsedMs: number, available: boolean) {
      if (elapsedMs < nextMs() || elapsedMs >= durationMs) return 0;
      scheduled += batchSize;
      if (available) sent += batchSize;
      return batchSize;
    },
  };
}
