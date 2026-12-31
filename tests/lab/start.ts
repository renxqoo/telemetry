import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { startService } from '../../packages/application/src/runtime.js';
import { createPostgresStore, migrate } from '../../packages/storage-postgres/src/index.js';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { startPostgres, freePort } from '../support/postgres.js';
import { serveSite } from './site.js';

function labFixture(origin: string) {
  const fixture = createCheckoutFixture(origin);
  const { configuration } = fixture;
  const project = configuration.projects[0];
  project.name = 'Ego Lab';
  project.policy_mode = 'standard';
  project.browser_keys[0].allow_replay = true;
  project.browser_keys[0].allow_visual_replay = true;
  project.browser_keys[0].key = 'pub_ego_lab';
  project.service_accounts[1].permissions.push('read:replays');
  const text = { type: 'string', nullable: false } as const,
    number = { type: 'number', nullable: false } as const;
  const fields = { rule_id: text, rule_version: number };
  project.events = {
    element_click: fields,
    element_expose: { ...fields, duration_ms: number, visible_ratio: number },
  };
  project.visual_rules = {
    active_version: 1,
    versions: [
      {
        version: 1,
        rules: [
          { kind: 'click', id: 'generate', selector: '#generate', to: 'element_click' },
          { kind: 'click', id: 'fault', selector: '#fault', to: 'element_click' },
          { kind: 'click', id: 'preset', selector: '.preset', to: 'element_click' },
          {
            kind: 'exposure',
            id: 'artwork',
            selector: '#art',
            to: 'element_expose',
            threshold: 0.5,
            min_duration_ms: 300,
          },
        ],
      },
    ],
  };
  project.trace_policy.span_names = ['lab.gateway.render', 'lab.artwork.draw'];
  project.error_policy = { properties: { operation: text }, codes: [], safe_messages: [] };
  configuration.limits.ingest_queue = { capacity: 16, wait_ms: 650 };
  configuration.limits.traces.max_concurrent = 6;

  return fixture;
}

export async function startLab(cleanup: AsyncDisposableStack) {
  const postgres = await startPostgres({ passwordAuthentication: true });
  cleanup.defer(postgres.stop);
  await migrate(postgres.url);
  const host = '127.0.0.1';
  const sitePort = await freePort();
  const origin = 'http://' + host + ':' + sitePort;
  const fixture = labFixture(origin);
  const config = join(postgres.directory, 'project.json');
  await writeFile(config, JSON.stringify(fixture.configuration), { mode: 0o600, flag: 'wx' });
  async function launch(role: 'collector' | 'query' | 'worker') {
    const port = await freePort();
    const service = await startService(role, createPostgresStore, {
      HOST: host,
      PORT: String(port),
      TELEMETRY_CONFIG: config,
      DATABASE_URL: postgres.url,
      TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({ instanceId: 'lab-' + role, nodeId: 'local' }),
      TELEMETRY_CURSOR_KEYS_JSON: JSON.stringify([{ id: 'lab', secret: fixture.cursorSecret }]),
    });
    cleanup.defer(service.close);
    return 'http://' + host + ':' + port;
  }
  const collector = await launch('collector');
  const query = await launch('query');
  const worker = await launch('worker');
  await serveSite(cleanup, { origin, collector, query, worker, fixture });
  return origin;
}
