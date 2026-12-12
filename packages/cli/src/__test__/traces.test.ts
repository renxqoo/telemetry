import { it, expect, vi } from 'vitest';
import { runCli } from '../index.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';
const trace = '1'.repeat(32);
const env = {
  TELEMETRY_TOKEN: `reader.${'s'.repeat(32)}`,
  TELEMETRY_ENDPOINTS: 'https://telemetry.example',
};
function page(id: string, time: string, next_cursor: string | null) {
  return {
    items: [
      {
        trace_id: trace,
        span_id: id.repeat(16),
        service: 'web',
        received_at: time,
        duration_ns: '123456789',
        attributes: [],
        events: [],
        links: [],
      },
    ],
    next_cursor,
    query_id: 'query',
    consistency: 'primary_committed',
    pagination: 'live-pagination',
    scope: 'authorized_services',
    range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
  };
}
it('streams across short trace pages and sends the supplied exact filters without credentials in URLs', async () => {
  let output = '',
    errors = '';
  const transport = vi.fn<typeof fetch>(async (): Promise<Response> =>
    Response.json(
      transport.mock.calls.length === 1
        ? page('2', '2026-11-01T00:00:00.001Z', 'next')
        : page('1', '2026-11-01T00:00:00.000Z', null),
    ),
  );
  const result = await runCli(
    [
      'traces',
      'get',
      '--environment',
      'test',
      '--id',
      trace,
      '--format',
      'ndjson',
      '--limit',
      '100',
    ],
    {
      env,
      fetch: transport,
      stdout: (s) => {
        output += s;
      },
      stderr: (s) => {
        errors += s;
      },
    },
  );
  expect(result).toBe(0);
  expect(output.trim().split('\n')).toHaveLength(2);
  expect(transport).toHaveBeenCalledTimes(2);
  expect((transport.mock.calls[1][0] as URL).href).toContain('cursor=next');
  expect((transport.mock.calls[0][0] as URL).href).toContain(`/v1/traces/${trace}?`);
  expect((transport.mock.calls[0][0] as URL).href).not.toContain(env.TELEMETRY_TOKEN);
  expect(errors).toContain('"complete":true');
});
it.each(['', ' ', '\t'])(
  'property: a blank cursor %j cannot certify a complete trace export',
  async (cursor) => {
    for (const pages of [0, 1, 3]) {
      let calls = 0;
      let errors = '';
      const code = await runCli(['traces', 'list', '--environment', 'test', '--format', 'ndjson'], {
        env,
        fetch: async () => {
          const index = calls++;
          return Response.json(
            page(
              '1',
              `2026-11-01T00:00:0${9 - index}.000Z`,
              index < pages ? `next-${index}` : index === pages ? cursor : null,
            ),
          );
        },
        stdout: () => {},
        stderr: (line) => {
          errors += line;
        },
      });
      expect(code).toBe(3);
      expect(calls).toBe(pages + 1);
      expect(JSON.parse(errors.trim().split('\n').at(-1)!)).toMatchObject({
        count: pages,
        complete: false,
      });
    }
  },
);
it('returns nonzero after a later page failure and never reports a complete partial export', async () => {
  let output = '',
    errors = '';
  const transport = vi.fn<typeof fetch>(async (): Promise<Response> =>
    transport.mock.calls.length === 1
      ? Response.json(page('2', '2026-11-01T00:00:00.001Z', 'next'))
      : Response.json({ code: 14 }, { status: 503 }),
  );
  const result = await runCli(
    ['traces', 'get', '--environment', 'test', '--id', trace, '--format', 'ndjson'],
    {
      env,
      fetch: transport,
      stdout: (s) => {
        output += s;
      },
      stderr: (s) => {
        errors += s;
      },
    },
  );
  expect(result).toBe(3);
  expect(output.trim().split('\n')).toHaveLength(1);
  expect(errors).toContain('"complete":false');
});
it('rejects invalid pages and non-advancing trace traversal', async () => {
  for (const malformed of [null, { items: [] }, page('z', '2026-11-01T00:00:00.000Z', null)]) {
    let output = '';
    expect(
      await runCli(['traces', 'list', '--environment', 'test'], {
        env,
        fetch: async () => Response.json(malformed),
        stdout: (s) => {
          output += s;
        },
        stderr: () => undefined,
      }),
    ).toBe(1);
    expect(output).toBe('');
  }
  const repeated = page('1', '2026-11-01T00:00:00.000Z', 'same');
  expect(
    await runCli(['traces', 'list', '--environment', 'test', '--format', 'ndjson'], {
      env,
      fetch: async () => Response.json(repeated),
      stdout: () => undefined,
      stderr: () => undefined,
    }),
  ).toBe(3);
});

it('waits for asynchronous output backpressure before requesting another trace page', async () => {
  let release: () => void = () => undefined;
  let wrote = false;
  const transport = vi.fn<typeof fetch>(async (): Promise<Response> =>
    Response.json(
      transport.mock.calls.length === 1
        ? page('2', '2026-11-01T00:00:00.001Z', 'next')
        : page('1', '2026-11-01T00:00:00.000Z', null),
    ),
  );
  const running = runCli(['traces', 'list', '--environment', 'test', '--format', 'ndjson'], {
    env,
    fetch: transport,
    stdout: () => {
      if (wrote) return;
      wrote = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    stderr: () => undefined,
  });
  await vi.waitFor(() => expect(wrote).toBe(true));
  expect(transport).toHaveBeenCalledTimes(1);
  release();
  expect(await running).toBe(0);
  expect(transport).toHaveBeenCalledTimes(2);
});

it('property: trace NDJSON preserves the verified ordered prefix across page failures and async sinks', async () => {
  await forAllAsync(
    arb.record({
      pages: arb.int(1, 6),
      mode: arb.constantFrom('complete', 'transport', 'malformed', 'repeated-row'),
    }),
    async ({ pages, mode }) => {
      const ids = Array.from({ length: pages }, (_, index) => (15 - index).toString(16).repeat(16));
      const expectedCursors = [null, ...ids.slice(0, mode === 'complete' ? -1 : undefined)];
      const requested: Array<string | null> = [];
      const emitted: string[] = [];
      let report = '';
      let writing = false;
      const code = await runCli(['traces', 'list', '--environment', 'test', '--format', 'ndjson'], {
        env,
        fetch: async (input) => {
          expect(writing).toBe(false);
          const url = new URL(input instanceof Request ? input.url : input);
          const index = requested.length;
          requested.push(url.searchParams.get('cursor'));
          if (index < pages)
            return Response.json(
              page(
                ids[index]![0]!,
                '2026-11-01T00:00:01.000Z',
                mode === 'complete' && index === pages - 1 ? null : ids[index]!,
              ),
            );
          if (mode === 'transport') return new Response(null, { status: 503 });
          if (mode === 'repeated-row')
            return Response.json(page(ids.at(-1)![0]!, '2026-11-01T00:00:01.000Z', null));
          return Response.json({ items: [] });
        },
        stdout: async (row) => {
          writing = true;
          await new Promise<void>((resolve) => setImmediate(resolve));
          emitted.push((JSON.parse(row) as { span_id: string }).span_id);
          writing = false;
        },
        stderr: (text) => {
          report += text;
        },
      });
      expect(requested).toEqual(expectedCursors);
      expect(emitted).toEqual(ids);
      expect(code).toBe(mode === 'complete' ? 0 : 3);
      expect(JSON.parse(report.trim().split('\n').at(-1)!)).toMatchObject({
        count: ids.length,
        complete: mode === 'complete',
      });
    },
    { seed: 608, runs: 24 },
  );
});
