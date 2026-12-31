import { expect, test as base } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { createCheckoutFixture } from '../support/go-checkout.js';
import { freePort, startPostgres } from '../support/postgres.js';

const run = promisify(execFile);
const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test' };
const host = '127.0.0.1';
const bunFlags = ['--no-env-file', '--no-install'];

export function serverSdk(): Promise<typeof import('../../packages/sdk/src/server.js')> {
  return import(pathToFileURL(resolve('dist/telemetry-sdk/server.js')).href);
}

async function launch(
  cleanup: AsyncDisposableStack,
  limitedBrowser: boolean,
  replayEnabled: boolean,
) {
  const postgres = await startPostgres();
  cleanup.defer(postgres.stop);
  const directory = postgres.directory;
  const sdk = await readFile('dist/telemetry-sdk/browser.js');
  const replay = await readFile('dist/telemetry-sdk/browser/replay.js');
  const hooks: unknown[] = [];
  const site = createServer((request, response) => {
    if (request.url === '/browser.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(sdk);
    } else if (request.url === '/replay.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(replay);
    } else if (request.url === '/') {
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end('<!doctype html><title>Checkout</title>');
    } else if (request.url === '/hook' && request.method === 'POST') {
      let text = '';
      request.setEncoding('utf8').on('data', (data: string) => {
        text += data;
      });
      request.on('end', () => {
        try {
          hooks.push(JSON.parse(text));
          response.writeHead(204).end();
        } catch {
          response.writeHead(400).end();
        }
      });
    } else response.writeHead(404).end();
  });
  site.listen(0, host);
  await once(site, 'listening');
  cleanup.defer(async () => {
    const closed = once(site, 'close');
    site.close();
    site.closeAllConnections();
    await closed;
  });
  const address = site.address();
  if (!address || typeof address === 'string') throw new Error('Missing checkout site');
  const origin = 'http://' + host + ':' + address.port;
  const fixture = createCheckoutFixture(origin);
  const project = fixture.configuration.projects[0]!;
  project.service_accounts[1]!.permissions.push('manage:issues', 'manage:alerts');
  if (replayEnabled) {
    project.browser_keys[0]!.allow_replay = true;
    project.browser_keys[0]!.allow_visual_replay = true;
    project.service_accounts[1]!.permissions.push('read:replays', 'delete:replays');
  }
  if (limitedBrowser) project.browser_ip_quota = { events_per_second: 1, burst: 1 };
  project.trace_policy.span['order.tag'] = { type: 'string', max_bytes: 32 };
  project.events.cart_added = {};
  project.events.order_paid = {
    cents: { type: 'number', nullable: false, required: true, min: 0 },
    returning: { type: 'boolean', nullable: false },
    label: { type: 'string', nullable: true },
  };
  const config = join(directory, 'project.json');
  await writeFile(config, JSON.stringify(fixture.configuration), { mode: 0o600 });
  await run('bun', [...bunFlags, 'dist/scripts/migrate.js'], {
    env: { ...environment, TELEMETRY_MIGRATION_DATABASE_URL: postgres.url },
    timeout: 20000,
  });
  async function reader() {
    const client = new Client({ connectionString: postgres.url, statement_timeout: 5000 });
    await client.connect();
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      await client.end();
    }
    cleanup.defer(close);
    await client.query('SET default_transaction_read_only = on');
    return { client, close };
  }
  let connection = await reader();
  async function start(
    name: 'collector' | 'query-api' | 'worker',
    instanceId = 'report-' + name,
    reusePort?: number,
  ) {
    const port = reusePort ?? (await freePort());
    const url = 'http://' + host + ':' + port;
    const child = spawn('bun', [...bunFlags, 'dist/apps/' + name + '/src/main.js'], {
      stdio: 'inherit',
      env: {
        ...environment,
        HOST: host,
        PORT: String(port),
        DATABASE_URL: postgres.url,
        TELEMETRY_CONFIG: config,
        TELEMETRY_STORE_OPTIONS_JSON: JSON.stringify({
          instanceId,
          nodeId: 'local',
        }),
        TELEMETRY_CURSOR_KEYS_JSON: JSON.stringify([{ id: 'test', secret: fixture.cursorSecret }]),
        TELEMETRY_ALLOW_PRIVATE_WEBHOOKS: 'true',
      },
    });
    const exit = once(child, 'exit');
    async function shutdown() {
      const stopped = child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 18000);
      try {
        const [status] = await exit;
        expect(stopped && status === 0, name + ' must shut down cleanly').toBe(true);
      } finally {
        clearTimeout(timer);
      }
    }
    let stopping: Promise<void> | undefined;
    function stop() {
      return (stopping ??= shutdown());
    }
    cleanup.defer(stop);
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null || child.signalCode)
            throw new Error(name + ' stopped before readiness');
          try {
            const response = await fetch(url + '/ready', { signal: AbortSignal.timeout(1000) });
            const status = (await response.json()) as { ready: boolean };
            return response.ok && status.ready;
          } catch {
            return false;
          }
        },
        { message: name + ' readiness', timeout: 10000 },
      )
      .toBe(true);
    return { url, stop, port };
  }
  let receiver = await start('collector');
  const collector = receiver.url;
  const { url: query } = await start('query-api');
  await start('worker');
  async function duringOutage(
    target: 'collector' | 'postgres' | 'receipt lock',
    task: () => Promise<void>,
  ) {
    if (target === 'collector') {
      await receiver.stop();
      await task();
      receiver = await start('collector', 'report-collector', receiver.port);
    } else if (target === 'receipt lock') {
      const blocker = new Client({ connectionString: postgres.url, statement_timeout: 5000 });
      await blocker.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'LOCK TABLE telemetry.ingest_receipts, telemetry.span_receipts IN SHARE MODE',
        );
        await task();
      } finally {
        try {
          await blocker.query('ROLLBACK');
        } finally {
          await blocker.end();
        }
      }
    } else {
      await connection.close();
      await postgres.whileStopped(task);
      connection = await reader();
    }
  }

  async function api<T>(
    path: string,
    options: { write?: boolean; body?: unknown; method?: string; status?: number } = {},
  ): Promise<T> {
    const { write, body, method, status = 200 } = options;
    const endpoint = write ? collector : query;
    const token = write ? fixture.writeToken : fixture.readToken;
    const response = await fetch(endpoint + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: {
        authorization: 'Bearer ' + token,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    expect(response.status, path + ' ' + (response.ok ? '' : text)).toBe(status);
    return JSON.parse(text) as T;
  }
  function cliFor(ingest: string) {
    return async (...args: string[]) => {
      const write = args[0] === 'import';
      return run(
        'bun',
        [...bunFlags, 'dist/packages/cli/src/main.js', ...args, '--environment', 'test'],
        {
          env: {
            ...environment,
            TELEMETRY_TOKEN: write ? fixture.writeToken : fixture.readToken,
            TELEMETRY_ENDPOINTS: write ? ingest : query,
          },
          timeout: 20000,
        },
      );
    };
  }
  async function secondWriter() {
    return cliFor((await start('collector', 'report-second')).url);
  }
  return {
    origin,
    fixture,
    collector,
    query,
    duringOutage,
    get sql() {
      return connection.client;
    },
    api,
    cli: cliFor(collector),
    secondWriter,
    hooks,
    directory,
  };
}

export type Stack = Awaited<ReturnType<typeof launch>>;
export const test = base.extend<{ stack: Stack; limitedBrowser: boolean; replayEnabled: boolean }>({
  limitedBrowser: [false, { option: true }],
  replayEnabled: [false, { option: true }],
  stack: async ({ limitedBrowser, replayEnabled }, use) => {
    await using cleanup = new AsyncDisposableStack();
    await use(await launch(cleanup, limitedBrowser, replayEnabled));
  },
});
