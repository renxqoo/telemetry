import type { SpanHandle } from './types.js';

type EndReason = 'completed' | 'cancelled' | 'error' | 'unavailable';

export async function traceResponse(
  span: SpanHandle,
  callback: (span: SpanHandle) => Response | Promise<Response>,
  run: <T>(action: () => T) => T,
  enabled: () => boolean,
): Promise<Response> {
  const start = process.hrtime.bigint();
  let ended = false;
  function finish(reason: EndReason) {
    if (ended) return;
    ended = true;
    if (reason === 'error') span.setStatus(2);
    span.setAttribute('stream.end_reason', { type: 'string', value: reason });
    span.end();
  }

  let response: Response;
  try {
    response = await run(() => callback(span));
  } catch (error) {
    finish('error');
    throw error;
  }
  if (!enabled() || !response.body) {
    finish('completed');
    return response;
  }
  if (response.bodyUsed || response.body.locked) {
    finish('unavailable');
    return response;
  }

  const reader = response.body.getReader();
  let first = true;
  let reading = false;
  let terminal: 'completed' | 'error' | undefined;
  let failure: unknown;
  function settle(controller: ReadableStreamDefaultController<Uint8Array>) {
    if (!terminal || ended || reading) return;
    finish(terminal);
    reader.releaseLock();
    if (terminal === 'error') controller.error(failure);
    else controller.close();
  }

  try {
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          void reader.closed.then(
            () => {
              terminal = 'completed';
              settle(controller);
            },
            (error: unknown) => {
              terminal = 'error';
              failure = error;
              settle(controller);
            },
          );
        },
        async pull(controller) {
          reading = true;
          try {
            const result = await run(() => reader.read());
            if (ended) return;
            if (result.done) terminal = 'completed';
            else {
              if (first && result.value.byteLength > 0) {
                first = false;
                span.setAttribute('stream.first_chunk_ms', {
                  type: 'double',
                  value: Number(process.hrtime.bigint() - start) / 1e6,
                });
              }
              controller.enqueue(result.value);
            }
          } catch (error) {
            terminal = 'error';
            failure = error;
          } finally {
            reading = false;
            settle(controller);
          }
        },
        cancel(reason) {
          finish('cancelled');
          try {
            return run(() => reader.cancel(reason));
          } finally {
            reader.releaseLock();
          }
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, response);
  } catch {
    finish('unavailable');
    reader.releaseLock();
    return response;
  }
}
