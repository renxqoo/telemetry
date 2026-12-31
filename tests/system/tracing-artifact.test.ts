import { arb, samples } from '../support/property.js';
import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
it('the published tracing entry closes all tasks and lets a real Bun process exit naturally', async () => {
  const module = pathToFileURL(resolve('dist/telemetry-sdk/tracing/server.js')).href;
  const source = `import {createTracer,injectTraceContext,extractTraceContext} from ${JSON.stringify(module)};
 const tracer=createTracer({endpoints:['http://127.0.0.1:4320'],environment:'test',service:'web',writeToken:'writer.'+'s'.repeat(32),sampleRate:1,transport:async()=>Response.json({})});
 const span=tracer.startSpan({name:'artifact'});const parent=extractTraceContext(injectTraceContext(span.context));if(parent.traceId!==span.context.traceId)throw new Error('Propagation failed');span.end();const result=await tracer.flush();await tracer.close();console.log(JSON.stringify({confirmed:result.confirmedSpans,...tracer.getDiagnostics()}));`;
  const result = await promisify(execFile)(process.execPath, ['-e', source], { timeout: 3000 });
  expect(JSON.parse(result.stdout)).toMatchObject({
    confirmed: 1,
    closed: true,
    queuedSpans: 0,
    queuedBytes: 0,
    activeSpans: 0,
    recordingBytes: 0,
  });
});
it('property: closed tracers release AsyncLocalStorage after overlapping callbacks settle', async () => {
  const module = pathToFileURL(resolve('dist/telemetry-sdk/tracing/server.js')).href;
  const overlaps = [0, 1, 2, 5, 13, ...samples(101, 7, arb.int(3, 30))];
  const source = `
import { createTracer } from ${JSON.stringify(module)};
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
const seen = new WeakSet();
const refs = [];
const originalRun = AsyncLocalStorage.prototype.run;
AsyncLocalStorage.prototype.run = function (...args) {
  if (!seen.has(this)) {
    seen.add(this);
    refs.push(new WeakRef(this));
  }
  return originalRun.apply(this, args);
};
async function cycle(overlap) {
  const tracer = createTracer({ endpoints: ['http://127.0.0.1:4320'], environment: 'test', service: 'web', writeToken: 'writer.' + 's'.repeat(32), sampleRate: 0, transport: async () => Response.json({}) });
  tracer.withSpan({ name: 'active' }, () => undefined);
  const callbacks = Array.from({ length: overlap }, (_, index) => {
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    const result = tracer.withSpan({ name: 'overlap-' + index }, async (span) => {
      await gate;
      if (tracer.currentContext() !== span.context) throw new Error('In-flight callback lost context');
    });
    return { finish, result };
  });
  await tracer.close();
  await tracer.withSpan({ name: 'after-close' }, async (span) => {
    await Promise.resolve();
    if (tracer.currentContext() !== span.context) throw new Error('Closed callback lost context');
  });
  const failure = new Error('expected failure');
  try {
    tracer.withSpan({ name: 'sync-failure' }, () => { throw failure; });
  } catch (error) {
    if (error !== failure) throw error;
  }
  await tracer.withSpan({ name: 'async-failure' }, async () => {
    await Promise.resolve();
    throw failure;
  }).catch((error) => { if (error !== failure) throw error; });
  for (const entry of callbacks.reverse()) {
    entry.finish();
    await entry.result;
  }
}
for (const overlap of ${JSON.stringify(overlaps)}) {
  for (let index = 0; index < 20; index++) await cycle(overlap);
}
AsyncLocalStorage.prototype.run = originalRun;
await setImmediate();
Bun.gc(true);
await setImmediate();
Bun.gc(true);
console.log(JSON.stringify({ created: refs.length, retained: refs.filter((ref) => ref.deref() !== undefined).length }));
`;
  const result = await promisify(execFile)(process.execPath, ['-e', source], { timeout: 3000 });
  expect(JSON.parse(result.stdout)).toEqual({ created: overlaps.length * 20, retained: 0 });
});
