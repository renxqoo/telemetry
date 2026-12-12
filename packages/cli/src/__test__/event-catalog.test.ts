import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { runCli } from '../index.js';

it.each(['create', 'update'])(
  'projects %s sends catalog and audiences from JSON or files in one request',
  async (command) => {
    const dir = await mkdtemp(join(tmpdir(), 'catalog-'));
    try {
      const path = join(dir, 'data.json');
      const project = command === 'create' ? ['--name', '测试'] : ['--id', randomUUID()];
      const bodies: unknown[] = [];
      const run = (args: string[]) =>
        runCli(['projects', command, ...project, ...args], {
          env: {
            TELEMETRY_TOKEN: 'operator.0123456789abcdef0123456789abcdef',
            TELEMETRY_ENDPOINTS: 'http://127.0.0.1:4321',
          },
          stdout() {},
          stderr() {},
          async fetch(_input, init) {
            if (typeof init?.body !== 'string') throw new Error('Missing JSON body');
            bodies.push(JSON.parse(init.body));
            return Response.json({ ok: true });
          },
        });
      const mappings = [{ source: 'browser', from: 'element_click', to: 'pay' }];
      await writeFile(path, JSON.stringify(mappings));
      expect(
        await run([
          '--events',
          '{"pay":{}}',
          '--event_metadata',
          '{"pay":{"display_name":"支付"}}',
          '--event_mappings_file',
          path,
          '--audiences',
          '{}',
        ]),
      ).toBe(0);
      expect(bodies[0]).toMatchObject({
        events: { pay: {} },
        event_metadata: { pay: { display_name: '支付' } },
        event_mappings: mappings,
        audiences: {},
      });
      await writeFile(path, '{}');
      expect(
        await run([
          '--event_metadata_file',
          path,
          '--event_mappings',
          '[]',
          '--audiences_file',
          path,
        ]),
      ).toBe(0);
      expect(bodies[1]).toMatchObject({ event_metadata: {}, event_mappings: [], audiences: {} });
      for (const field of ['events', 'event_metadata', 'event_mappings', 'audiences']) {
        expect(await run(['--' + field, '{}', '--' + field + '_file', path])).toBe(2);
        expect(await run(['--' + field, '{'])).toBe(2);
      }
      expect(bodies).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
