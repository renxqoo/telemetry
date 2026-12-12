const send = globalThis.fetch;
const pause = process.env.LOAD_TEST_FAULT === 'lag';
let paused = false;
globalThis.fetch = async (input, options) => {
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  if (pause && !paused) {
    paused = true;
    queueMicrotask(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150));
  }
  const response = await send(input, options);
  if (pause || !response.ok) return response;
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
