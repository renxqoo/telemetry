import { it, expect, vi } from 'vitest';
import { runCli } from '../index.js';
import { arb, forAllAsync, samples } from '../../../../tests/support/property.js';
const trace = '1'.repeat(32);
const env = {
  TELEMETRY_TOKEN: `reader.${'s'.repeat(32)}`,
  TELEMETRY_ENDPOINTS: 'https://telemetry.example',
};
function page(id: string, time: string, next_cursor: string | null) {
  return {
    items: [
      {
        project_id: 'a0000000-0000-4000-8000-000000000001',
        trace_id: trace,
        span_id: id.repeat(16),
        service: 'web',
        environment: 'test',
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
function detailPage(...args: Parameters<typeof page>) {
  return { ...page(...args), trace_id: trace, completeness: 'unknown' };
}

it.each(['json', 'ndjson'])(
  'property: traces get never prints a %s page that switches trace identity',
  async (format) => {
    await forAllAsync(
      arb.record({ suffix: arb.hex(31), prefix: arb.int(0, 5) }),
      async ({ suffix, prefix }) => {
        const id = 'a' + suffix;
        const other = 'b' + suffix;
        const before = format === 'json' ? 0 : prefix;
        for (const fault of ['none', 'item', 'header', 'completeness']) {
          let calls = 0;
          const output: string[] = [];
          let errors = '';
          const code = await runCli(
            [
              'traces',
              'get',
              '--id',
              id.toUpperCase(),
              '--environment',
              'test',
              '--format',
              format,
            ],
            {
              env,
              fetch: async () => {
                const n = calls++;
                const last = n === before;
                const current = detailPage(
                  String(8 - n),
                  '2026-11-01T00:00:00.001Z',
                  last ? null : 'page-' + n,
                );
                current.trace_id = last && fault === 'header' ? other : id;
                current.items[0]!.trace_id = id;
                if (last) {
                  if (fault === 'completeness') current.completeness = 'complete';
                  current.items.push({
                    ...current.items[0]!,
                    received_at: '2026-11-01T00:00:00.000Z',
                    span_id: '1'.repeat(16),
                    trace_id: fault === 'item' ? other : id,
                  });
                }
                return Response.json(current);
              },
              stdout: (text) => output.push(text),
              stderr: (text) => {
                errors += text;
              },
            },
          );
          const valid = fault === 'none';
          expect(code, fault).toBe(valid ? 0 : format === 'json' ? 1 : 3);
          expect(calls).toBe(before + 1);
          if (format === 'ndjson') {
            const count = before + (valid ? 2 : 0);
            expect(output).toHaveLength(count);
            expect(JSON.parse(errors.trim().split('\n').at(-1)!)).toMatchObject({
              count,
              complete: valid,
            });
          } else expect(output).toHaveLength(valid ? 1 : 0);
          expect(output.join('')).not.toContain(other);
        }
      },
      { seed: 617, runs: 8 },
    );
  },
);

it.each(['trace_id', 'span_id', 'service', 'environment', 'array trace', 'numeric span'] as const)(
  'property: a trace list with mismatched or mistyped %s cannot be reported as complete',
  async (field) => {
    await forAllAsync(
      arb.record({ traceSuffix: arb.hex(31), spanSuffix: arb.hex(15) }),
      async ({ traceSuffix, spanSuffix }) => {
        const traceId = 'a' + traceSuffix;
        const spanId = 'b' + spanSuffix;
        const validPage = page('1', '2026-11-01T00:00:00.000Z', null);
        const item = { ...validPage.items[0]!, trace_id: traceId, span_id: spanId };
        const changed = {
          trace_id: { trace_id: 'c' + traceSuffix },
          span_id: { span_id: 'c' + spanSuffix },
          service: { service: 'other' },
          environment: { environment: 'other' },
          'array trace': { trace_id: [traceId] },
          'numeric span': { span_id: 1111111111111111 },
        };
        const filters =
          field === 'trace_id' || field === 'span_id'
            ? ['--trace_id', traceId.toUpperCase(), '--span_id', spanId.toUpperCase()]
            : [];
        for (const valid of [true, false]) {
          const output: string[] = [];
          const code = await runCli(
            [
              'traces',
              'list',
              '--environment',
              'test',
              '--service',
              'web',
              '--format',
              'ndjson',
              ...filters,
            ],
            {
              env,
              fetch: async () =>
                Response.json({
                  ...validPage,
                  items: [valid ? item : { ...item, ...changed[field] }],
                }),
              stdout: (text) => output.push(text),
              stderr: () => {},
            },
          );
          expect(code).toBe(valid ? 0 : 3);
          expect(output).toHaveLength(valid ? 1 : 0);
        }
      },
      { seed: 618, runs: 5 },
    );
  },
);

it('streams across short trace pages and sends the supplied exact filters without credentials in URLs', async () => {
  let output = '',
    errors = '';
  const transport = vi.fn<typeof fetch>(async (): Promise<Response> =>
    Response.json(
      transport.mock.calls.length === 1
        ? detailPage('2', '2026-11-01T00:00:00.001Z', 'next')
        : detailPage('1', '2026-11-01T00:00:00.000Z', null),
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
it.each(['', ' ', '\t', ...samples(610, 4, arb.string(' \t\n\r', 2, 12))])(
  'property: a blank cursor %j cannot certify a complete trace export',
  async (cursor) => {
    for (const pages of new Set([0, 1, 3, ...samples(609, 5, arb.int(2, 8))])) {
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
      ? Response.json(detailPage('2', '2026-11-01T00:00:00.001Z', 'next'))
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

it.each([
  'range',
  'project',
  'before',
  'end',
  'name',
  'status',
  'min',
  'max',
  'order',
  'valid',
] as const)(
  'property: trace export preserves the requested bounds and the first project across pages (%s)',
  async (fault) => {
    for (const ns of [
      9007199254740993n,
      ...samples(611, 6, arb.bigInt(1n, 18446744073709551614n)),
    ]) {
      for (const fixed of [true, false]) {
        const first = page('3', '2026-11-01T23:59:59.999Z', 'next');
        const final = page('2', '2026-11-01T00:00:00.001Z', null);
        const bad = { ...final.items[0]!, span_id: '1'.repeat(16), received_at: final.range.from };
        final.items.push(bad);
        for (const entry of [...first.items, ...final.items])
          Object.assign(entry, {
            name: 'checkout',
            status: { code: 1 },
            duration_ns: String(ns),
          });
        switch (fault) {
          case 'order':
            Object.assign(bad, final.items[0]);
            break;
          case 'range':
            final.range.to = '2026-11-01T12:00:00.000Z';
            break;
          case 'project':
            bad.project_id = 'a0000000-0000-4000-8000-000000000002';
            break;
          case 'before':
            bad.received_at = '2026-10-31T23:59:59.999Z';
            break;
          case 'end':
            bad.received_at = final.range.to;
            break;
          case 'name':
            Object.assign(bad, { name: 'other' });
            break;
          case 'status':
            Object.assign(bad, { status: { code: 2 } });
            break;
          case 'min':
            bad.duration_ns = String(ns - 1n);
            break;
          case 'max':
            bad.duration_ns = String(ns + 1n);
            break;
        }
        const output: string[] = [];
        const result = await runCli(
          [
            'traces',
            'list',
            '--environment',
            'test',
            '--format',
            'ndjson',
            '--name',
            'checkout',
            '--status_code',
            '1',
            '--min_duration_ns',
            String(ns),
            '--max_duration_ns',
            String(ns),
            ...(fixed ? ['--from', first.range.from, '--to', first.range.to] : []),
          ],
          {
            env,
            fetch: vi
              .fn<typeof fetch>()
              .mockResolvedValueOnce(Response.json(first))
              .mockResolvedValueOnce(Response.json(final)),
            stdout: (line) => output.push(line),
            stderr: () => undefined,
          },
        );
        expect(result).toBe(fault === 'valid' ? 0 : 3);
        expect(output).toHaveLength(fault === 'valid' ? 3 : 1);
      }
    }
  },
);

it.each(['list', 'get'])(
  'traces %s cannot follow a cycle back to the supplied cursor or certify the result',
  async (command) => {
    await forAllAsync(
      arb.record({ length: arb.int(1, 8), prefix: arb.string('ab+/=%xyz', 1, 15) }),
      async ({ length, prefix }) => {
        const cursors = Array.from({ length }, (_, i) => prefix + i);
        for (const next of [null, cursors[0]!, cursors.at(-1)!]) {
          const requested: (string | null)[] = [];
          const output: string[] = [];
          let report = '';
          const code = await runCli(
            [
              'traces',
              command,
              ...(command === 'get' ? ['--id', trace] : []),
              '--environment',
              'test',
              '--format',
              'ndjson',
              '--cursor',
              cursors[0]!,
            ],
            {
              env,
              fetch: async (input) => {
                const i = requested.length;
                requested.push(
                  new URL(input instanceof Request ? input.url : input).searchParams.get('cursor'),
                );
                const make = command === 'get' ? detailPage : page;
                return Response.json(
                  make(
                    (15 - i).toString(16),
                    '2026-11-01T00:00:00.000Z',
                    i >= length ? null : (cursors[i + 1] ?? next),
                  ),
                );
              },
              stdout: (line) => {
                output.push(JSON.parse(line).span_id);
              },
              stderr: (text) => {
                report += text;
              },
            },
          );
          expect(requested).toEqual(cursors);
          expect(code).toBe(next === null ? 0 : 3);
          expect(output).toEqual(cursors.map((_, i) => (15 - i).toString(16).repeat(16)));
          expect(JSON.parse(report.trim().split('\n').at(-1)!)).toMatchObject({
            count: length,
            complete: next === null,
          });
        }
      },
      { runs: 12 },
    );
  },
);
