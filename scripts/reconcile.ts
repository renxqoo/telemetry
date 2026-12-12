import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { projectIdSchema, uuidSchema } from '../packages/protocol/src/schema.js';
import { replayLimits } from '../packages/protocol/src/replay.js';

const limits = {
  files: 256,
  bytes: 1024 ** 3,
  line: 1024 ** 2,
  manifest: 65536,
  entries: 500000,
  scopes: 4096,
};
const streams = ['expected', 'ack', 'actual'] as const;
type Stream = (typeof streams)[number];
type Row = Record<string, unknown>;
const columns = {
  expected: { flag: 1, count: 'expected', duplicates: 'duplicate_expected' },
  ack: { flag: 2, count: 'acknowledged', duplicates: 'duplicate_ack' },
  actual: { flag: 4, count: 'stored', duplicates: 'duplicate_stored' },
} as const;
function counters() {
  return {
    expected: 0,
    acknowledged: 0,
    stored: 0,
    duplicate_expected: 0,
    duplicate_ack: 0,
    duplicate_stored: 0,
    missing: 0,
    unconfirmed: 0,
    unexpected: 0,
    unexpected_ack: 0,
    ack_without_storage: 0,
    stored_without_ack: 0,
  };
}
type Counts = ReturnType<typeof counters>;
interface Group {
  project_digest: string;
  scope_digest: string;
  source: string;
  kind: string;
  seen: Map<string, number>;
  counts: Counts;
}
const location: { stream?: Stream; file?: number; line?: number } = {};
class InputError extends Error {}
function requireInput(check: unknown, code: string): asserts check {
  if (!check) throw new InputError(code);
}
function object(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function terminal(row: Row) {
  return (
    (row.complete === undefined || row.complete === true) &&
    (row.has_more === undefined || row.has_more === false) &&
    (row.pagination === undefined || row.pagination === 'live-pagination') &&
    row.next_cursor == null &&
    row.next_after == null &&
    row.next_after_seq == null &&
    row.partial === undefined &&
    row.partialSuccess === undefined &&
    row.failure === undefined
  );
}
function parse(bytes: Uint8Array): Row {
  const value: unknown = JSON.parse(decoder.decode(bytes));
  requireInput(object(value), 'invalid_record');
  requireInput(terminal(value), 'partial_input');
  return value;
}
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
function label(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('\0') &&
    Buffer.byteLength(value) <= max
  );
}
function identify(row: Row, stream: Stream) {
  const { project_id, environment, service } = row;
  requireInput(
    typeof project_id === 'string' &&
      projectIdSchema.safeParse(project_id).success &&
      label(environment, 32) &&
      label(service, 64),
    'invalid_scope',
  );
  const storedSpan =
    stream === 'actual' &&
    typeof row.kind === 'number' &&
    Number.isInteger(row.kind) &&
    row.kind >= 0 &&
    row.kind <= 5;
  const kind = storedSpan ? 'span' : row.kind;
  const source = storedSpan && row.source === undefined ? 'server' : row.source;
  requireInput(source === 'browser' || source === 'server', 'invalid_source');
  let key: string;
  if (kind === 'span') {
    const { trace_id, span_id } = row;
    requireInput(
      source === 'server' &&
        typeof trace_id === 'string' &&
        /^[0-9a-f]{32}$/.test(trace_id) &&
        !/^[0]+$/.test(trace_id) &&
        typeof span_id === 'string' &&
        /^[0-9a-f]{16}$/.test(span_id) &&
        !/^[0]+$/.test(span_id),
      'invalid_span',
    );
    key = trace_id + span_id;
  } else if (kind === 'replay') {
    const { replay_id, seq } = row;
    requireInput(
      source === 'browser' &&
        typeof replay_id === 'string' &&
        projectIdSchema.safeParse(replay_id).success &&
        typeof seq === 'number' &&
        Number.isInteger(seq) &&
        seq >= 0 &&
        seq < replayLimits.chunks,
      'invalid_replay',
    );
    key = replay_id.toLowerCase() + '-' + seq;
  } else {
    requireInput(kind === 'event' || kind === 'error' || kind === 'log', 'invalid_signal');
    requireInput(
      typeof row.id === 'string' && uuidSchema.safeParse(row.id).success,
      'invalid_event',
    );
    key = row.id;
  }
  if (stream === 'ack')
    requireInput(
      kind === 'span'
        ? row.status === 'accepted'
        : row.status === 'stored' || row.status === 'already_present',
      'invalid_ack',
    );
  return { project: project_id, environment, service, source, kind, key };
}
const decoder = new TextDecoder('utf-8', { fatal: true });
const scopes = new Map<string, Group>();
let unique = 0;
function addRecord(row: Row, stream: Stream, fileKind: unknown) {
  const { project, environment, service, source, kind, key } = identify(row, stream);
  if (fileKind !== undefined && fileKind !== 'mixed')
    requireInput(
      fileKind === kind + 's' || (kind === 'error' && fileKind === 'events'),
      'wrong_manifest_kind',
    );
  const scope = JSON.stringify([project, environment, service, source, kind]);
  let group = scopes.get(scope);
  if (!group) {
    requireInput(scopes.size < limits.scopes, 'scope_limit');
    group = {
      project_digest: digest(project),
      scope_digest: digest(scope),
      source,
      kind,
      seen: new Map(),
      counts: counters(),
    };
    scopes.set(scope, group);
  }
  const { flag, count, duplicates } = columns[stream];
  const bits = group.seen.get(key) ?? 0;
  if (!bits) requireInput(++unique <= limits.entries, 'record_limit');
  group.counts[count]++;
  if (bits & flag) group.counts[duplicates]++;
  group.seen.set(key, bits | flag);
}
const paths = new Set<string>();
let totalBytes = 0;
const line = Buffer.allocUnsafe(limits.line);
const block = Buffer.allocUnsafe(65536);
async function readInput(path: string, stream: Stream) {
  const meta = await open(path + '.manifest.json', 'r');
  let manifest: Row;
  try {
    const stat = await meta.stat();
    requireInput(
      stat.isFile() && stat.size > 0 && stat.size <= limits.manifest,
      'invalid_manifest',
    );
    const { bytesRead } = await meta.read(block, 0, stat.size, 0);
    requireInput(bytesRead === stat.size, 'invalid_manifest');
    manifest = parse(block.subarray(0, bytesRead));
    requireInput(
      manifest.schema_version === '1' &&
        manifest.format === 'ndjson' &&
        (manifest.kind === undefined ||
          (typeof manifest.kind === 'string' &&
            ['events', 'errors', 'logs', 'spans', 'replays', 'mixed'].includes(manifest.kind))) &&
        manifest.complete === true &&
        typeof manifest.count === 'number' &&
        Number.isSafeInteger(manifest.count) &&
        manifest.count >= 0,
      'incomplete_manifest',
    );
  } finally {
    await meta.close();
  }
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const inode = stat.dev + ':' + stat.ino;
    requireInput(stat.isFile() && !paths.has(inode), 'invalid_input_file');
    paths.add(inode);
    totalBytes += stat.size;
    requireInput(totalBytes <= limits.bytes, 'input_limit');
    let length = 0;
    let count = 0;
    function accept(bytes: Uint8Array) {
      location.line = ++count;
      requireInput(bytes.byteLength <= limits.line, 'line_limit');
      addRecord(parse(bytes), stream, manifest.kind);
    }
    let position = 0;
    while (position < stat.size) {
      const { bytesRead } = await file.read(
        block,
        0,
        Math.min(block.length, stat.size - position),
        position,
      );
      requireInput(bytesRead > 0, 'input_changed');
      position += bytesRead;
      const part = block.subarray(0, bytesRead);
      let start = 0;
      while (start < bytesRead) {
        const lf = part.indexOf(10, start);
        const next = part.subarray(start, lf < 0 ? bytesRead : lf);
        location.line = count + 1;
        if (length || lf < 0) {
          requireInput(length + next.length <= limits.line, 'line_limit');
          line.set(next, length);
          length += next.length;
          if (lf < 0) break;
          accept(line.subarray(0, length));
          length = 0;
        } else accept(next);
        start = lf + 1;
      }
    }
    if (length) accept(line.subarray(0, length));
    const end = await file.stat();
    requireInput(stat.size === end.size && stat.mtimeMs === end.mtimeMs, 'input_changed');
    requireInput(count === manifest.count, 'count_mismatch');
  } finally {
    await file.close();
  }
}
function summarize() {
  const totals = counters();
  const projects = new Set<string>();
  const groups = [];
  for (const { seen, counts, ...scope } of scopes.values()) {
    projects.add(scope.project_digest);
    for (const bits of seen.values()) {
      const expected = bits & columns.expected.flag;
      const ack = bits & columns.ack.flag;
      const stored = bits & columns.actual.flag;
      if (expected && !stored) counts.missing++;
      if (expected && !ack) counts.unconfirmed++;
      if (!expected && stored) counts.unexpected++;
      if (!expected && ack) counts.unexpected_ack++;
      if (ack && !stored) counts.ack_without_storage++;
      if (stored && !ack) counts.stored_without_ack++;
    }
    for (const key of Object.keys(counts) as (keyof Counts)[]) totals[key] += counts[key];
    groups.push({ ...scope, ...counts });
  }
  requireInput(totals.expected > 0, 'empty_expected');
  const consistent =
    !totals.duplicate_expected &&
    !totals.duplicate_ack &&
    !totals.duplicate_stored &&
    !totals.missing &&
    !totals.unconfirmed &&
    !totals.unexpected &&
    !totals.unexpected_ack;
  return { consistent, project_count: projects.size, totals, scopes: groups };
}
async function main() {
  const args = process.argv.slice(2);
  requireInput(args.length % 2 === 0 && args.length <= limits.files * 2, 'invalid_arguments');
  const inputs: Record<Stream, string[]> = { expected: [], ack: [], actual: [] };
  for (let i = 0; i < args.length; i += 2) {
    const stream = streams.find((s) => args[i] === '--' + s);
    const path = args[i + 1];
    requireInput(stream && path && !path.startsWith('--'), 'invalid_arguments');
    inputs[stream].push(path);
  }
  for (const stream of streams) {
    requireInput(inputs[stream].length, 'invalid_arguments');
    location.stream = stream;
    for (const [index, path] of inputs[stream].entries()) {
      location.file = index + 1;
      delete location.line;
      await readInput(path, stream);
    }
  }
  const report = summarize();
  console.log(JSON.stringify(report));
  if (!report.consistent) process.exitCode = 1;
}
try {
  await main();
} catch (error) {
  console.error(
    JSON.stringify({
      consistent: false,
      error: error instanceof InputError ? error.message : 'invalid_input',
      ...location,
    }),
  );
  process.exitCode = 2;
}
