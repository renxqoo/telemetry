import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventPage } from '../../packages/protocol/src/types.js';
import type { SpanPage, StoredSpan } from '../../packages/protocol/src/traces/types.js';
import type { Stack } from './runtime.js';

export function range() {
  return {
    from: new Date(Date.now() - 300000).toISOString(),
    to: new Date(Date.now() + 60000).toISOString(),
  };
}

async function pages<T extends EventPage | SpanPage>(
  stack: Stack,
  kind: 'events' | 'logs' | 'spans',
  count: number,
  period: ReturnType<typeof range>,
  limit: number,
): Promise<T['items'][number][]> {
  const params = new URLSearchParams({ environment: 'test', ...period, limit: String(limit) });
  const rows: T['items'][number][] = [];
  const cursors = new Set<string>();
  for (;;) {
    const page = await stack.api<T>('/v1/' + kind + '?' + params);
    assert.equal(page.consistency, 'primary_committed');
    assert.ok(page.items.length <= limit);
    rows.push(...page.items);
    assert.ok(rows.length <= count);
    if (page.next_cursor === null) break;
    assert.ok(page.items.length && page.next_cursor && !cursors.has(page.next_cursor));
    cursors.add(page.next_cursor);
    params.set('cursor', page.next_cursor);
  }
  assert.equal(rows.length, count);
  console.log(`Read ${count} ${kind} from ${cursors.size + 1} API pages`);
  return rows;
}

function checkRetention(
  row: {
    received_at: Date;
    retain_until: Date;
    first_received_at: Date;
    receipt_expiry: Date;
    tombstone_until: Date;
  },
  days: number,
  receiptDays: number,
) {
  assert.deepEqual(row.first_received_at, row.received_at);
  assert.deepEqual(row.receipt_expiry, row.retain_until);
  assert.equal(row.retain_until.getTime() - row.received_at.getTime(), days * 86400000);
  assert.equal(row.tombstone_until.getTime() - row.retain_until.getTime(), receiptDays * 86400000);
}

async function reconcileSignal(
  stack: Stack,
  kind: 'events' | 'logs',
  count: number,
  period: ReturnType<typeof range>,
) {
  const { cli, directory } = stack;
  const large = count > 1000;
  const events = await pages<EventPage>(stack, kind, count, period, large ? 500 : 43);
  const out = join(directory, kind + '.ndjson');
  await cli(
    'export',
    ...(kind === 'logs' ? ['--kind', 'logs'] : []),
    '--from',
    period.from,
    '--to',
    period.to,
    '--limit',
    large ? '379' : '37',
    '--out',
    out,
  );
  const manifest = JSON.parse(await readFile(out + '.manifest.json', 'utf8'));
  assert.equal(manifest.complete, true);
  assert.equal(manifest.count, count);
  const lines = (await readFile(out, 'utf8')).trim().split('\n');
  assert.equal(lines.length, count);
  for (const [i, event] of events.entries())
    assert.deepEqual(JSON.parse(lines[i]), event, 'export row ' + i);
  return events;
}

export async function reconcile(stack: Stack, eventCount: number, period = range(), logCount = 0) {
  const { sql, fixture } = stack;
  const events = await reconcileSignal(stack, 'events', eventCount, period);
  if (logCount > 0) events.push(...(await reconcileSignal(stack, 'logs', logCount, period)));
  const count = eventCount + logCount;
  const byId = new Map(events.map((event) => [event.id, event]));
  assert.equal(byId.size, count);
  const result =
    await sql.query(`SELECT e.*, r.first_received_at, r.retain_until AS receipt_expiry, r.tombstone_until
    FROM telemetry.telemetry_events e FULL JOIN telemetry.ingest_receipts r
    USING(project_id,environment,service,source,event_id,kind)`);
  assert.equal(result.rows.length, count);
  const unmatched = new Set(byId.keys());
  for (const row of result.rows) {
    const event = byId.get(row.event_id);
    assert.ok(
      event && unmatched.delete(event.id),
      'unexpected or repeated stored event ' + row.event_id,
    );
    assert.equal(event.project_id, fixture.projectId);
    assert.equal(event.environment, 'test');
    for (const field of [
      'project_id',
      'environment',
      'service',
      'source',
      'kind',
      'name',
      'level',
      'properties',
      'context',
      'error',
      'fingerprint',
      'build_id',
      'release',
      'policy_version',
      'sample_rate',
      'truncated',
    ] as const) {
      assert.deepEqual(event[field] ?? null, row[field], event.id + ' ' + field);
    }
    assert.equal(event.occurred_at, row.occurred_at.toISOString());
    assert.equal(event.received_at, row.received_at.toISOString());
    assert.equal(event.retain_until, row.retain_until.toISOString());
    assert.equal(event.clock_skew_ms, row.received_at.getTime() - row.occurred_at.getTime());
    const { event_days, receipt_days } = fixture.configuration.retention;
    checkRetention(row, event_days, receipt_days);
  }
  assert.equal(unmatched.size, 0);
  console.log(`PostgreSQL, receipts, API and CLI agree on ${count} records`);
  return byId;
}

export async function reconcileSpans(stack: Stack, count: number, period = range()) {
  const spans = await pages<SpanPage>(stack, 'spans', count, period, 500);
  const byId = new Map(spans.map((span) => [span.trace_id + ':' + span.span_id, span]));
  assert.equal(byId.size, count);
  const result = await stack.sql
    .query(`SELECT s.*,r.first_received_at,r.retain_until AS receipt_expiry, r.tombstone_until
    FROM telemetry.trace_spans s FULL JOIN telemetry.span_receipts r USING(project_id,environment,service,trace_id,span_id)`);
  assert.equal(result.rows.length, count);
  for (const row of result.rows) {
    const id = row.trace_id + ':' + row.span_id;
    const span = byId.get(id);
    assert.ok(span && byId.delete(id), 'unexpected or repeated stored span ' + id);
    assert.equal(span.project_id, stack.fixture.projectId);
    assert.equal(span.environment, 'test');
    for (const field of [
      'project_id',
      'environment',
      'service',
      'name',
      'parent_span_id',
      'policy_version',
    ] as const)
      assert.equal(span[field], row[field]);
    assert.equal(span.received_at, row.received_at.toISOString());
    assert.equal(span.retain_until, row.retain_until.toISOString());
    const { trace_days, receipt_days } = stack.fixture.configuration.retention;
    checkRetention(row, trace_days, receipt_days);
    assert.equal(span.start_time_unix_nano, row.start_ns);
    assert.equal(span.end_time_unix_nano, row.end_ns);
    assert.equal(span.duration_ns, row.duration_ns);
    assert.equal(span.status.code, row.status_code);
    assert.equal(
      BigInt(span.end_time_unix_nano) - BigInt(span.start_time_unix_nano),
      BigInt(span.duration_ns),
    );
    for (const [field, value] of Object.entries(row.safe_payload))
      assert.deepEqual(span[field as keyof StoredSpan], value, id + ' ' + field);
  }
  assert.equal(byId.size, 0);
  return spans;
}
