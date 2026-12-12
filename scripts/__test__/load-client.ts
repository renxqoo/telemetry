const send = globalThis.fetch;
const pause = process.env.LOAD_TEST_FAULT === 'lag';
let paused = false;
const truncated = new Set<string>();
const corruptSummary = [
  { service: 'other' },
  { environment: 'other' },
  { duration_ms: 201 },
  { chunk_count: 3 },
  { frame_count: 4 },
];
globalThis.fetch = async (input, options) => {
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  if (pause && !paused) {
    paused = true;
    queueMicrotask(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150));
  }
  const response = await send(input, options);
  if (pause || !response.ok) return response;
  if (process.env.LOAD_TEST_FAULT === 'invalid_page') {
    if (path === '/v1/events' || path === '/v1/spans') {
      const page = await response.json();
      if (truncated.has(path)) {
        return Response.json({ ...page, items: [{ ...page.items[0], service: 'other' }] });
      }
      truncated.add(path);
      return Response.json({ consistency: page.consistency });
    }
    if (path.startsWith('/v1/replays/')) {
      const page = await response.json();
      return Response.json({ ...page, summary: { ...page.summary, ...corruptSummary.shift() } });
    }
    return response;
  }
  if (path === '/v1/ingest/server') {
    const receipt = await response.json();
    return Response.json({ ...receipt, service: 'wrong-service' });
  }
  if (path === '/v1/traces') {
    await response.arrayBuffer();
    return Response.json({ error: 'invalid receipt' });
  }
  return response;
};
export {};
