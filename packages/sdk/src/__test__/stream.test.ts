import { afterEach, expect, it, vi } from 'vitest';
import { createTelemetry, type UnifiedTelemetryOptions, type UnifiedTelemetry } from '../server.js';

const clients: UnifiedTelemetry[] = [];

function setup(options: Partial<UnifiedTelemetryOptions> = {}) {
  const transport = vi.fn<typeof fetch>(async () => Response.json({}));
  const telemetry = createTelemetry({
    dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
    transport,
    ...options,
  });
  clients.push(telemetry);
  async function exported() {
    await telemetry.flush();
    return transport.mock.calls.flatMap(
      ([, init]) => JSON.parse(init!.body as string).resourceSpans[0].scopeSpans[0].spans,
    );
  }
  return { telemetry, exported };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

it('keeps a streamed response span active past headers without prefetching or recording content', async () => {
  vi.useFakeTimers();
  const { telemetry, exported } = setup();
  let pulls = 0;
  const contexts: string[] = [];
  const source = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await Promise.resolve();
        contexts.push(telemetry.currentContext()?.spanId ?? '');
        pulls++;
        if (pulls === 1) controller.enqueue(new Uint8Array());
        else if (pulls === 2) controller.enqueue(new TextEncoder().encode('private-body'));
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  let spanId = '';
  const response = await telemetry.withStreamSpan({ name: 'gateway' }, async (span) => {
    spanId = span.context.spanId;
    await vi.advanceTimersByTimeAsync(10);
    expect(telemetry.currentContext()).toEqual(span.context);
    return new Response(source, {
      status: 206,
      statusText: 'Partial',
      headers: [
        ['set-cookie', 'a=private-cookie'],
        ['set-cookie', 'b=2'],
        ['content-type', 'text/event-stream'],
      ],
    });
  });
  expect(telemetry.currentContext()).toBeUndefined();
  expect(telemetry.getDiagnostics().traces).toMatchObject({ activeSpans: 1, queuedSpans: 0 });
  expect(pulls).toBe(0);
  expect(response.status).toBe(206);
  expect(response.statusText).toBe('Partial');
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(response.headers.getSetCookie()).toEqual(['a=private-cookie', 'b=2']);
  const reader = response.body!.getReader();
  expect((await reader.read()).value?.length).toBe(0);
  expect(pulls).toBe(1);
  await vi.advanceTimersByTimeAsync(25);
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('private-body');
  expect(pulls).toBe(2);
  await vi.advanceTimersByTimeAsync(30);
  expect((await reader.read()).done).toBe(true);
  expect(contexts).toEqual([spanId, spanId, spanId]);
  expect(source.locked).toBe(false);
  expect(telemetry.getDiagnostics().traces).toMatchObject({ activeSpans: 0, recordingBytes: 0 });
  const pending = exported();
  await vi.advanceTimersByTimeAsync(1);
  const spans = await pending;
  expect(spans).toHaveLength(1);
  expect(JSON.stringify(spans)).not.toContain('private-');
  expect(BigInt(spans[0].endTimeUnixNano) - BigInt(spans[0].startTimeUnixNano)).toBe(65000000n);
  expect(spans[0].attributes).toEqual(
    expect.arrayContaining([
      { key: 'stream.first_chunk_ms', value: { doubleValue: 35 } },
      { key: 'stream.end_reason', value: { stringValue: 'completed' } },
    ]),
  );
});

it('returns the original error when setup fails or a downstream read fails without exporting secrets', async () => {
  const { telemetry, exported } = setup();
  const failure = new Error('private upstream failure');
  await expect(
    telemetry.withStreamSpan({ name: 'setup' }, () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  await expect(
    telemetry.withStreamSpan({ name: 'async' }, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.error(failure);
      },
    },
    { highWaterMark: 0 },
  );
  const response = await telemetry.withStreamSpan({ name: 'read' }, () => new Response(source));
  await expect(response.body!.getReader().read()).rejects.toBe(failure);
  expect(source.locked).toBe(false);
  expect(telemetry.getDiagnostics().traces).toMatchObject({ activeSpans: 0, recordingBytes: 0 });
  const spans = await exported();
  expect(spans).toHaveLength(3);
  expect(JSON.stringify(spans)).not.toContain('private');
  for (const span of spans) {
    expect(span.status.code).toBe(2);
    expect(span.attributes).toEqual([
      { key: 'stream.end_reason', value: { stringValue: 'error' } },
    ]);
  }
});

it('forwards cancellation during a pending read and releases span resources before upstream cleanup finishes', async () => {
  const { telemetry, exported } = setup();
  const reason = new Error('private disconnect');
  let cancelError!: (reason: unknown) => void;
  const cleanup = new Promise<void>((_, reject) => {
    cancelError = reject;
  });
  const cancel = vi.fn((_reason: unknown) => cleanup);
  const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
  const response = await telemetry.withStreamSpan({ name: 'pending' }, () => new Response(source));
  const reader = response.body!.getReader();
  const pending = reader.read();
  await Promise.resolve();
  const cancelled = reader.cancel(reason);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
  expect(telemetry.getDiagnostics().traces).toMatchObject({ activeSpans: 0, recordingBytes: 0 });
  expect(source.locked).toBe(false);
  cancelError(reason);
  await expect(cancelled).rejects.toBe(reason);
  expect((await pending).done).toBe(true);
  const spans = await exported();
  expect(spans).toHaveLength(1);
  expect(spans[0].attributes).toEqual([
    { key: 'stream.end_reason', value: { stringValue: 'cancelled' } },
  ]);
  expect(JSON.stringify(spans)).not.toContain('private');
});

it('finishes empty responses and already closed sources without waiting for another read', async () => {
  const { telemetry, exported } = setup();
  const empty = new Response(null, { status: 204 });
  expect(await telemetry.withStreamSpan({ name: 'no.body' }, () => empty)).toBe(empty);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
  const result = await telemetry.withStreamSpan({ name: 'empty' }, () => new Response(stream));
  expect(telemetry.getDiagnostics().traces?.activeSpans).toBe(0);
  expect(stream.locked).toBe(false);
  expect(await result.text()).toBe('');
  const spans = await exported();
  expect(spans).toHaveLength(2);
  for (const span of spans)
    expect(span.attributes).toEqual([
      { key: 'stream.end_reason', value: { stringValue: 'completed' } },
    ]);
});

it('does not take over an existing reader or leak a span on an unavailable body', async () => {
  const { telemetry, exported } = setup();
  const response = new Response('existing');
  const reader = response.body!.getReader();
  try {
    expect(await telemetry.withStreamSpan({ name: 'locked' }, () => response)).toBe(response);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('existing');
  } finally {
    reader.releaseLock();
  }
  expect(telemetry.getDiagnostics().traces?.activeSpans).toBe(0);
  expect((await exported())[0].attributes).toEqual([
    { key: 'stream.end_reason', value: { stringValue: 'unavailable' } },
  ]);
});

it('forwards the final chunk on close and preserves the parent across overlapping response consumption', async () => {
  const { telemetry, exported } = setup();
  const responses = await Promise.all(
    ['one', 'two'].map((name) =>
      telemetry.withSpan({ name }, async (parent) => {
        const response = await telemetry.withStreamSpan({ name: name + '.stream' }, (span) => {
          expect(span.context.traceId).toBe(parent.context.traceId);
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                async pull(controller) {
                  await Promise.resolve();
                  telemetry.withSpan({ name: name + '.read' }, () => {});
                  controller.enqueue(new TextEncoder().encode(name));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          );
        });
        expect(telemetry.currentContext()).toEqual(parent.context);
        return response;
      }),
    ),
  );
  expect(telemetry.currentContext()).toBeUndefined();
  expect(await Promise.all(responses.reverse().map((r) => r.text()))).toEqual(['two', 'one']);
  const spans = await exported();
  expect(spans).toHaveLength(6);
  for (const name of ['one', 'two']) {
    const parent = spans.find((s) => s.name === name);
    const stream = spans.find((s) => s.name === name + '.stream');
    const read = spans.find((s) => s.name === name + '.read');
    expect(stream.parentSpanId).toBe(parent.spanId);
    expect(read.parentSpanId).toBe(stream.spanId);
    expect(stream.attributes).toEqual(
      expect.arrayContaining([
        { key: 'stream.first_chunk_ms', value: { doubleValue: expect.any(Number) } },
        { key: 'stream.end_reason', value: { stringValue: 'completed' } },
      ]),
    );
  }
});

it.each(['disabled', 'dry_run', 'closed', 'sampled_out', 'revoked'] as const)(
  'keeps the response consumable without exporting on %s',
  async (mode) => {
    const { telemetry, exported } = setup({
      enableTracing: mode !== 'disabled',
      debug: mode === 'dry_run' ? 'dry_run' : false,
      traceSampleRate: mode === 'sampled_out' ? 0 : 1,
    });
    const response = await telemetry.withStreamSpan({ name: 'forward' }, (span) => {
      if (mode === 'sampled_out') {
        expect(telemetry.currentContext()).toEqual(span.context);
        expect(span.context.traceFlags & 1).toBe(0);
      }
      return new Response('business response');
    });
    if (mode === 'closed') await telemetry.close();
    if (mode === 'revoked') {
      telemetry.setEnabled(false);
      telemetry.setEnabled(true);
    }
    expect(await response.text()).toBe('business response');
    expect(telemetry.getDiagnostics().traces?.activeSpans ?? 0).toBe(0);
    expect(await exported()).toEqual([]);
  },
);
