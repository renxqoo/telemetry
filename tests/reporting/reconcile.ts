import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventPage, StoredEvent } from '../../packages/protocol/src/types.js';
import type { Stack } from './runtime.js';

export function range() {
  return {
    from: new Date(Date.now() - 300000).toISOString(),
    to: new Date(Date.now() + 60000).toISOString(),
  };
}

async function reconcileSignal(stack: Stack, kind: 'events' | 'logs', count: number) {
  const { api, cli, directory } = stack;
  const { from, to } = range();
  const params = new URLSearchParams({ environment: 'test', from, to, limit: '43' });
  const events: StoredEvent[] = [];
  const cursors = new Set<string>();
  for (;;) {
    const page = await api<EventPage>('/v1/' + kind + '?' + params);
    expect(page.consistency).toBe('primary_committed');
    events.push(...page.items);
    expect(events.length).toBeLessThanOrEqual(count);
    if (page.next_cursor === null) break;
    expect(page.items.length).toBeGreaterThan(0);
    expect(cursors.has(page.next_cursor)).toBe(false);
    cursors.add(page.next_cursor);
    params.set('cursor', page.next_cursor);
  }
  expect(events).toHaveLength(count);
  const out = join(directory, kind + '.ndjson');
  await cli(
    'export',
    ...(kind === 'logs' ? ['--kind', 'logs'] : []),
    '--from',
    from,
    '--to',
    to,
    '--limit',
    '37',
    '--out',
    out,
  );
  const manifest = JSON.parse(await readFile(out + '.manifest.json', 'utf8'));
  expect(manifest).toMatchObject({ complete: true, count });
  const exported = (await readFile(out, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(exported).toEqual(events);
  console.log(`API and CLI agree for ${kind}. Records ${count}, API pages ${cursors.size + 1}.`);
  return events;
}

export async function reconcile(stack: Stack, eventCount: number, logCount = 0) {
  const { sql, fixture } = stack;
  const events = await reconcileSignal(stack, 'events', eventCount);
  if (logCount > 0) events.push(...(await reconcileSignal(stack, 'logs', logCount)));
  const count = eventCount + logCount;
  const byId = new Map(events.map((event) => [event.id, event]));
  expect(byId.size).toBe(count);
  const result = await sql.query(`SELECT e.*, r.first_received_at, r.retain_until AS receipt_expiry
    FROM telemetry.telemetry_events e FULL JOIN telemetry.ingest_receipts r
    USING(project_id,environment,service,source,event_id,kind)`);
  expect(result.rows).toHaveLength(count);
  for (const row of result.rows) {
    const event = byId.get(row.event_id);
    expect(event).toMatchObject({
      project_id: fixture.projectId,
      environment: 'test',
      service: row.service,
      source: row.source,
      kind: row.kind,
      name: row.name,
      release: row.release,
      build_id: row.build_id,
      policy_version: row.policy_version,
      occurred_at: row.occurred_at.toISOString(),
      received_at: row.received_at.toISOString(),
      retain_until: row.retain_until.toISOString(),
      clock_skew_ms: row.received_at.getTime() - row.occurred_at.getTime(),
    });
    expect([
      event!.level ?? null,
      event!.properties,
      event!.context ?? null,
      event!.error ?? null,
      event!.fingerprint ?? null,
      event!.truncated ?? null,
      event!.sample_rate ?? null,
    ]).toEqual([
      row.level,
      row.properties,
      row.context,
      row.error,
      row.fingerprint,
      row.truncated,
      row.sample_rate,
    ]);
    expect([row.project_id, row.environment, row.first_received_at, row.receipt_expiry]).toEqual([
      fixture.projectId,
      'test',
      row.received_at,
      row.retain_until,
    ]);
    expect(row.retain_until.getTime() - row.received_at.getTime()).toBe(30 * 86400000);
  }
  return byId;
}
