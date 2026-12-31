import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import {
  geoResolutions,
  pageUrlResolutions,
  formatCsvCell,
  isValidInstant,
  projectIdSchema,
  readBoundedBytes,
  utf8Bytes,
  uuidSchema,
  validateEndpointUrl,
  validateEvent,
} from '../../protocol/src/index.js';
import {
  parseIngestAcknowledgement,
  parseIngestDryRun,
} from '../../protocol/src/ingest-response.js';
import type { SpanPage } from '../../protocol/src/traces/types.js';
import type { EventPage, StoredEvent } from '../../protocol/src/types.js';
import { withBuildArtifacts } from './artifacts.js';
import { productCommandOptions, runProductCommand } from './product-commands.js';
export interface CliIO {
  stdout(text: string): unknown;
  stderr(text: string): void;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
}
class CliError extends Error {
  constructor(
    message: string,
    public status = 1,
  ) {
    super(message);
  }
}
const contextFilters = [
  'request_id',
  'trace_id',
  'span_id',
  'user_id',
  'session_id',
  'device_id',
  'platform',
  'device_type',
  'os',
  'browser',
  'country',
  'region',
  'city',
] as const;
const filters = [
  'environment',
  'from',
  'to',
  'limit',
  'source',
  'name',
  'service',
  'release',
  ...contextFilters,
  'code',
  'fingerprint',
];
function argumentsFor(argv: string[]): { command: string; options: Record<string, string> } {
  let command = argv[0] ?? '';
  let offset = 1;
  if (
    [
      'events',
      'logs',
      'errors',
      'traces',
      'replays',
      'issues',
      'alerts',
      'analytics',
      'sourcemaps',
      'projects',
      'keys',
      'users',
      'accounts',
      'diagnostics',
    ].includes(command)
  ) {
    command += ` ${argv[1] ?? ''}`;
    offset = 2;
  }
  const options: Record<string, string> = {};
  const knownProduct = Object.hasOwn(productCommandOptions, command);
  if (
    !knownProduct &&
    ![
      'traces list',
      'traces get',
      'events list',
      'logs list',
      'logs get',
      'errors list',
      'events get',
      'errors get',
      'export',
      'import',
      'doctor',
      'symbolicate',
    ].includes(command)
  )
    throw new CliError(
      'Expected events/logs/errors/traces/replays/issues/alerts/analytics/sourcemaps/projects/keys/users/accounts/diagnostics, export, import, symbolicate or doctor.',
      2,
    );
  const allowed = knownProduct
    ? productCommandOptions[command]!
    : command.startsWith('traces ')
      ? [
          'environment',
          'from',
          'to',
          'service',
          'limit',
          'cursor',
          'trace_id',
          'span_id',
          'name',
          'status_code',
          'min_duration_ns',
          'max_duration_ns',
          'format',
          'id',
          'out',
          'credentials',
        ]
      : command === 'doctor'
        ? ['credentials']
        : command === 'symbolicate'
          ? ['input', 'build-dir']
          : command === 'export'
            ? [...filters, 'level', 'kind', 'format', 'out', 'credentials']
            : command === 'import'
              ? [
                  'file',
                  'environment',
                  'service',
                  'release',
                  'build_id',
                  'dry_run',
                  'batch_size',
                  'credentials',
                ]
              : command.endsWith('get')
                ? ['environment', 'service', 'source', 'id', 'symbolicate', 'credentials']
                : [
                    ...filters,
                    ...(command === 'logs list' ? ['level'] : []),
                    'cursor',
                    'credentials',
                  ];
  for (let index = offset; index < argv.length; index += 2) {
    const key = argv[index]?.replace(/^--/, '');
    const value = argv[index + 1];
    if (
      !argv[index]?.startsWith('--') ||
      !key ||
      !allowed.includes(key) ||
      options[key] !== undefined ||
      !value ||
      value.startsWith('--')
    )
      throw new CliError('Invalid command arguments.', 2);
    options[key] = value;
  }
  return { command, options };
}
const safeReadFlags =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
async function credentials(
  options: Record<string, string>,
  io: CliIO,
): Promise<{ token: string; endpoints: string[]; activeIndex: number }> {
  let file: { token?: unknown; endpoints?: unknown } = {};
  const path = options.credentials ?? io.env.TELEMETRY_CREDENTIALS_FILE;
  if (path) {
    const handle = await open(path, safeReadFlags);
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.size > 1024 * 1024 ||
        (info.mode & 0o777) !== 0o600 ||
        info.uid !== process.getuid?.()
      )
        throw new CliError('Credential file must be owned by the current user and have mode 0600.');
      file = JSON.parse(await handle.readFile('utf8')) as typeof file;
    } finally {
      await handle.close();
    }
  }
  const token = io.env.TELEMETRY_TOKEN ?? file.token;
  const endpoints =
    io.env.TELEMETRY_ENDPOINTS?.split(',').map((item) => item.trim()) ?? file.endpoints;
  if (
    typeof token !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}\.[^\s]{32,}$/.test(token) ||
    !Array.isArray(endpoints) ||
    !endpoints.length ||
    endpoints.length > 8 ||
    endpoints.some((item) => typeof item !== 'string')
  )
    throw new CliError(
      'Provide token and endpoints through secret injection or a 0600 credential file.',
      2,
    );
  for (const value of endpoints as string[]) {
    try {
      validateEndpointUrl(value, { requireRootPath: true });
    } catch {
      let validUrl = false;
      try {
        new URL(value);
        validUrl = true;
      } catch {}
      throw new CliError(
        validUrl
          ? 'Endpoints require HTTPS or loopback HTTP and no embedded credentials.'
          : 'Invalid endpoint.',
        2,
      );
    }
  }
  return { token, endpoints: endpoints as string[], activeIndex: 0 };
}
function ensure(options: Record<string, string>, keys: string[]): void {
  if (keys.some((key) => !options[key]))
    throw new CliError(`Required options: ${keys.map((key) => `--${key}`).join(', ')}.`, 2);
}
function query(options: Record<string, string>): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of [...filters, 'level', 'cursor'])
    if (options[key]) params.set(key, options[key]!);
  return params;
}
async function requestRawText(
  path: string,
  auth: { token: string; endpoints: string[]; activeIndex: number },
  io: CliIO,
  opts: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; retry?: boolean } = {},
): Promise<string> {
  const method = opts.method ?? 'GET';
  const retryable = opts.retry ?? method === 'GET';
  let index = auth.activeIndex % auth.endpoints.length;
  const maxAttempts = retryable ? Math.max(auth.endpoints.length, opts.retry ? 3 : 1) : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const signal = AbortSignal.timeout(10000);
    const headers: Record<string, string> = { Authorization: `Bearer ${auth.token}` };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    let response: Response;
    try {
      response = await io.fetch(new URL(path, auth.endpoints[index]!), {
        method,
        headers,
        body,
        signal,
        redirect: 'error',
      });
    } catch {
      if (attempt + 1 < maxAttempts) {
        index = (index + 1) % auth.endpoints.length;
        continue;
      }
      throw new CliError('Endpoint connection failed.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (retryable && response.status >= 500 && attempt + 1 < maxAttempts) {
        index = (index + 1) % auth.endpoints.length;
        continue;
      }
      throw new CliError(`Request failed with HTTP ${response.status}.`);
    }
    if (!response.body) throw new CliError('Endpoint returned invalid JSON.');
    let rawBytes: Uint8Array;
    try {
      rawBytes = await readBoundedBytes(response, 8 * 1024 * 1024, signal);
    } catch (error) {
      if (error instanceof Error && error.message === 'Oversized response')
        throw new CliError('Response exceeded maximum size.');
      if (attempt + 1 < maxAttempts) {
        index = (index + 1) % auth.endpoints.length;
        continue;
      }
      throw new CliError('Endpoint connection failed while reading the response.');
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      auth.activeIndex = index;
      return text;
    } catch {
      throw new CliError('Endpoint returned invalid response.');
    }
  }
  throw new CliError('No endpoints available.');
}
async function request(
  path: string,
  auth: { token: string; endpoints: string[]; activeIndex: number },
  io: CliIO,
  opts: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; retry?: boolean } = {},
): Promise<unknown> {
  const text = await requestRawText(path, auth, io, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError('Endpoint returned invalid JSON.');
  }
}
function isStoredEvent(value: unknown): value is StoredEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as StoredEvent;
  const fields: Record<string, unknown> = {};
  for (const key of [
    'id',
    'occurred_at',
    'kind',
    'level',
    'name',
    'properties',
    'context',
    'truncated',
    'sample_rate',
    'error',
  ] as const)
    if (event[key] !== undefined) fields[key] = event[key];
  if (
    event.context &&
    (Object.hasOwn(event.context, 'geo_resolution') ||
      Object.hasOwn(event.context, 'page_url_resolution'))
  ) {
    const { geo_resolution, page_url_resolution, ...clientContext } = event.context;
    if (geo_resolution !== undefined && !geoResolutions.includes(geo_resolution)) return false;
    if (
      page_url_resolution !== undefined &&
      (!pageUrlResolutions.includes(page_url_resolution) ||
        (page_url_resolution === 'backfilled') !== !!clientContext.page_url)
    )
      return false;
    fields.context = clientContext;
  }
  try {
    validateEvent(fields);
  } catch {
    return false;
  }
  return (
    typeof event.project_id === 'string' &&
    projectIdSchema.safeParse(event.project_id).success &&
    ['browser', 'server'].includes(event.source) &&
    ['environment', 'service', 'release', 'build_id', 'policy_version'].every(
      (key) =>
        typeof event[key as keyof StoredEvent] === 'string' &&
        event[key as keyof StoredEvent] !== '',
    ) &&
    typeof event.received_at === 'string' &&
    isValidInstant(event.received_at) &&
    typeof event.retain_until === 'string' &&
    isValidInstant(event.retain_until) &&
    Number.isFinite(event.clock_skew_ms)
  );
}
function validPageCursor(cursor: unknown): boolean {
  return cursor === null || (typeof cursor === 'string' && cursor.trim().length > 0);
}
function pageScope(options: Record<string, string>) {
  let { from, to } = options;
  let project: string | undefined;
  return (page: EventPage | SpanPage) => {
    const range = page.range;
    if (
      !range ||
      typeof range.from !== 'string' ||
      typeof range.to !== 'string' ||
      !isValidInstant(range.from) ||
      !isValidInstant(range.to) ||
      range.from >= range.to
    )
      return false;
    from ??= range.from;
    to ??= range.to;
    if (from !== range.from || to !== range.to) return false;
    for (const item of page.items) {
      if (
        !projectIdSchema.safeParse(item.project_id).success ||
        item.received_at < from ||
        item.received_at >= to
      )
        return false;
      project ??= item.project_id.toLowerCase();
      if (item.project_id.toLowerCase() !== project) return false;
    }
    return true;
  };
}
function matchesExport(event: StoredEvent, options: Record<string, string>): boolean {
  for (const key of [
    'environment',
    'service',
    'source',
    'release',
    'name',
    'level',
    'fingerprint',
  ] as const)
    if (options[key] && event[key] !== options[key]) return false;
  if (options.code && event.error?.code !== options.code) return false;
  for (const key of contextFilters) {
    const filter = options[key];
    if (!filter) continue;
    const actual = event.context?.[key];
    if ((key === 'browser' || key === 'os') && actual?.split(' ', 1)[0] === filter) continue;
    const expected =
      key === 'country'
        ? filter.toUpperCase()
        : options.span_id && (key === 'trace_id' || key === 'span_id')
          ? filter.toLowerCase()
          : filter;
    if (actual !== expected) return false;
  }
  return true;
}
function eventPage(value: unknown, inScope: ReturnType<typeof pageScope>): EventPage {
  const page = value as EventPage;
  if (
    !page ||
    !Array.isArray(page.items) ||
    page.items.length > 500 ||
    !page.items.every(isStoredEvent) ||
    !validPageCursor(page.next_cursor) ||
    page.consistency !== 'primary_committed' ||
    page.pagination !== 'live-pagination' ||
    typeof page.query_id !== 'string' ||
    !inScope(page)
  )
    throw new CliError('Endpoint returned an invalid page.');
  return page;
}
const exportCsvColumns = [
  'id',
  'kind',
  'name',
  'service',
  'source',
  'environment',
  'release',
  'build_id',
  'occurred_at',
  'received_at',
  'user_id',
  'session_id',
  'device_id',
  'route',
  'platform',
  'device_type',
  'os',
  'browser',
  'country',
  'region',
  'city',
  'utm_source',
  'error_type',
  'error_code',
  'fingerprint',
  'properties_json',
  'page_key',
  'content_id',
  'page_view_id',
  'tab_id',
  'tab_seq',
  'geo_resolution',
  'page_url',
  'page_url_resolution',
] as const;
function storedEventToCsvLine(event: StoredEvent): string {
  const ctx = event.context;
  const values: unknown[] = [
    event.id,
    event.kind,
    event.name,
    event.service,
    event.source,
    event.environment,
    event.release,
    event.build_id,
    event.occurred_at,
    event.received_at,
    ctx?.user_id ?? '',
    ctx?.session_id ?? '',
    ctx?.device_id ?? '',
    ctx?.route ?? '',
    ctx?.platform ?? '',
    ctx?.device_type ?? '',
    ctx?.os ?? '',
    ctx?.browser ?? '',
    ctx?.country ?? '',
    ctx?.region ?? '',
    ctx?.city ?? '',
    ctx?.utm_source ?? '',
    event.error?.type ?? '',
    event.error?.code ?? '',
    event.fingerprint ?? '',
    JSON.stringify(event.properties),
    ctx?.page_key ?? '',
    ctx?.content_id ?? '',
    ctx?.page_view_id ?? '',
    ctx?.tab_id ?? '',
    ctx?.tab_seq ?? '',
    ctx?.geo_resolution ?? '',
    ctx?.page_url ?? '',
    ctx?.page_url_resolution ?? '',
  ];
  if (event.kind === 'log')
    values.push(event.level, ctx?.request_id ?? '', ctx?.trace_id ?? '', ctx?.span_id ?? '');
  return `${values.map(formatCsvCell).join(',')}\n`;
}
async function exportEvents(
  options: Record<string, string>,
  auth: { token: string; endpoints: string[]; activeIndex: number },
  io: CliIO,
): Promise<number> {
  ensure(options, ['environment', 'from', 'to', 'out']);
  const kind = options.kind ?? 'events';
  const format = options.format ?? 'ndjson';
  if (!['events', 'errors', 'logs'].includes(kind) || (options.level && kind !== 'logs'))
    throw new CliError('Invalid export kind.', 2);
  const allowedKinds =
    kind === 'events' ? ['event', 'error'] : kind === 'errors' ? ['error'] : ['log'];
  if (!['ndjson', 'csv'].includes(format)) throw new CliError('Invalid export format.', 2);
  const path = resolve(options.out!);
  const manifestPath = `${path}.manifest.json`;
  try {
    await lstat(manifestPath);
    throw new CliError('Export manifest already exists.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const output = await open(path, 'wx', 0o600);
  let manifestHandle;
  try {
    manifestHandle = await open(manifestPath, 'wx', 0o600);
  } catch (error) {
    await output.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  const params = query(options);
  const digest = createHash('sha256').update(params.toString()).digest('hex');
  let count = 0;
  let complete = false;
  let failure = '';
  const range = { from: options.from!, to: options.to! };
  const inScope = pageScope(options);
  const seen = new Set<string>();
  try {
    if (format === 'csv') {
      const columns =
        kind === 'logs'
          ? [...exportCsvColumns, 'level', 'request_id', 'trace_id', 'span_id']
          : exportCsvColumns;
      await output.writeFile(`${columns.join(',')}\n`);
    }
    for (;;) {
      const page = eventPage(await request(`/v1/${kind}?${params}`, auth, io), inScope);
      if (
        page.items.some(
          (item) => !allowedKinds.includes(item.kind) || !matchesExport(item, options),
        )
      )
        throw new CliError('Unexpected record in export.');
      for (const event of page.items) {
        await output.writeFile(
          format === 'csv' ? storedEventToCsvLine(event) : `${JSON.stringify(event)}\n`,
        );
        count += 1;
      }
      if (page.next_cursor === null) {
        complete = true;
        break;
      }
      if (seen.has(page.next_cursor)) throw new CliError('Endpoint repeated a pagination cursor.');
      seen.add(page.next_cursor);
      params.set('cursor', page.next_cursor);
    }
  } catch {
    failure = 'Export stopped before all pages were received.';
  } finally {
    try {
      try {
        await output.sync();
      } finally {
        await output.close();
      }
      await manifestHandle.writeFile(
        `${JSON.stringify({ schema_version: '1', kind, format, range, filter_digest: digest, count, complete, pagination: 'live-pagination', limitations: 'Pages use separate snapshots; late commits and retention expiry may change the observed set.', ...(failure ? { failure } : {}) }, null, 2)}\n`,
      );
      await manifestHandle.sync();
    } finally {
      await manifestHandle.close();
    }
  }
  await io.stdout(
    `${JSON.stringify({ output: path, manifest: manifestPath, format, count, complete })}\n`,
  );
  return complete ? 0 : 3;
}
async function importEvents(
  options: Record<string, string>,
  auth: { token: string; endpoints: string[]; activeIndex: number },
  io: CliIO,
): Promise<number> {
  ensure(options, ['file', 'environment', 'service']);
  const filePath = resolve(options.file!);
  const release = options.release ?? 'import';
  const buildId = options.build_id ?? 'import';
  if (options.dry_run !== undefined && !['true', 'false'].includes(options.dry_run))
    throw new CliError('Invalid --dry_run (true or false).', 2);
  const dryRun = options.dry_run === 'true';
  const batchSize = options.batch_size ? Number(options.batch_size) : 20;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 20)
    throw new CliError('Invalid --batch_size (1..20).', 2);

  const handle = await open(filePath, safeReadFlags);
  let rawText: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 32 * 1024 * 1024)
      throw new CliError('Import file must be a regular file up to 32 MiB.', 2);
    rawText = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }

  const lines = rawText.split(/\r?\n/);
  const events: ReturnType<typeof validateEvent>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new CliError(`Invalid JSON at line ${i + 1}.`, 2);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliError(`Invalid event object at line ${i + 1}.`, 2);
    }
    const obj = parsed as Record<string, unknown>;
    const candidate = {
      id: typeof obj.id === 'string' && obj.id ? obj.id : randomUUID(),
      occurred_at:
        typeof obj.occurred_at === 'string' && obj.occurred_at
          ? obj.occurred_at
          : new Date().toISOString(),
      kind: obj.kind ?? 'event',
      ...(obj.level !== undefined ? { level: obj.level } : {}),
      name: obj.name,
      properties: obj.properties ?? {},
      ...(obj.context !== undefined ? { context: obj.context } : {}),
      ...(obj.error !== undefined ? { error: obj.error } : {}),
      ...(obj.truncated !== undefined ? { truncated: obj.truncated } : {}),
      ...(obj.sample_rate !== undefined ? { sample_rate: obj.sample_rate } : {}),
    };
    try {
      events.push(validateEvent(candidate));
    } catch {
      throw new CliError(`Invalid telemetry event at line ${i + 1}.`, 2);
    }
  }

  const envelopeOverhead = utf8Bytes(
    JSON.stringify({
      schema_version: '1',
      environment: options.environment,
      service: options.service,
      release,
      build_id: buildId,
      events: [],
    }),
  );
  const maxBatchBytes = 32 * 1024;
  const batches: ReturnType<typeof validateEvent>[][] = [];
  let current: ReturnType<typeof validateEvent>[] = [];
  let seenInBatch = new Set<string>();
  let currentBytes = envelopeOverhead;
  for (const ev of events) {
    const evBytes = utf8Bytes(JSON.stringify(ev));
    if (envelopeOverhead + evBytes > maxBatchBytes) {
      throw new CliError(`Event ${ev.id} exceeds maximum 32 KiB ingest envelope size.`, 2);
    }
    const separatorBytes = current.length > 0 ? 1 : 0;
    if (
      current.length >= batchSize ||
      seenInBatch.has(ev.id) ||
      (current.length > 0 && (current[0]!.kind === 'log') !== (ev.kind === 'log')) ||
      (current.length > 0 && currentBytes + separatorBytes + evBytes > maxBatchBytes)
    ) {
      batches.push(current);
      current = [];
      seenInBatch = new Set<string>();
      currentBytes = envelopeOverhead;
    }
    current.push(ev);
    seenInBatch.add(ev.id);
    currentBytes += (current.length > 1 ? 1 : 0) + evBytes;
  }
  if (current.length) batches.push(current);

  const route = dryRun ? '/v1/ingest/server?dry_run=true' : '/v1/ingest/server';
  let accepted = 0;
  let duplicate = 0;
  let rejected = 0;
  let projectId: string | undefined;
  for (const batch of batches) {
    const body = {
      schema_version: '1',
      environment: options.environment!,
      service: options.service!,
      release,
      build_id: buildId,
      events: batch,
    };
    const res = await request(route, auth, io, {
      method: 'POST',
      retry: true,
      body,
    });
    if (dryRun) {
      const result = parseIngestDryRun(res, body, 'server', projectId);
      if (!result) throw new CliError('Endpoint returned an invalid ingest response.');
      projectId = result.project_id;
      accepted += result.accepted_count;
      rejected += result.rejected_count;
    } else {
      const result = parseIngestAcknowledgement(res, body, 'server', projectId);
      if (!result) throw new CliError('Endpoint returned an invalid ingest response.');
      projectId = result.project_id;
      for (const ack of result.acknowledged) {
        if (ack.status === 'already_present') duplicate += 1;
        else accepted += 1;
      }
    }
  }
  await io.stdout(
    `${JSON.stringify({
      file: filePath,
      environment: options.environment,
      service: options.service,
      dry_run: dryRun,
      total_events: events.length,
      batches: batches.length,
      accepted,
      duplicate,
      rejected,
    })}\n`,
  );
  return 0;
}
function tracePage(
  value: unknown,
  options: Record<string, string>,
  inScope: ReturnType<typeof pageScope>,
): SpanPage {
  const page = value as SpanPage & { trace_id?: unknown; completeness?: unknown };
  const traceId = (options.id ?? options.trace_id)?.toLowerCase();
  const spanId = options.span_id?.toLowerCase();
  if (
    !page ||
    (options.id !== undefined && (page.trace_id !== traceId || page.completeness !== 'unknown')) ||
    !Array.isArray(page.items) ||
    page.items.length > 500 ||
    page.scope !== 'authorized_services' ||
    page.consistency !== 'primary_committed' ||
    page.pagination !== 'live-pagination' ||
    !validPageCursor(page.next_cursor) ||
    typeof page.query_id !== 'string' ||
    !page.items.every(
      (item) =>
        item &&
        typeof item.trace_id === 'string' &&
        /^[a-f0-9]{32}$/.test(item.trace_id) &&
        !/^0+$/.test(item.trace_id) &&
        (traceId === undefined || item.trace_id === traceId) &&
        typeof item.span_id === 'string' &&
        /^[a-f0-9]{16}$/.test(item.span_id) &&
        !/^0+$/.test(item.span_id) &&
        (spanId === undefined || item.span_id === spanId) &&
        item.environment === options.environment &&
        typeof item.service === 'string' &&
        (options.service === undefined || item.service === options.service) &&
        typeof item.received_at === 'string' &&
        isValidInstant(item.received_at) &&
        typeof item.duration_ns === 'string' &&
        /^\d{1,20}$/.test(item.duration_ns) &&
        (!options.name || item.name === options.name) &&
        (!options.status_code || item.status?.code === Number(options.status_code)) &&
        (!options.min_duration_ns || BigInt(item.duration_ns) >= BigInt(options.min_duration_ns)) &&
        (!options.max_duration_ns || BigInt(item.duration_ns) <= BigInt(options.max_duration_ns)) &&
        Array.isArray(item.attributes) &&
        Array.isArray(item.events) &&
        Array.isArray(item.links),
    ) ||
    !inScope(page)
  )
    throw new CliError('Endpoint returned an invalid trace page.');
  return page;
}
async function traceCommand(
  command: string,
  options: Record<string, string>,
  auth: { token: string; endpoints: string[]; activeIndex: number },
  io: CliIO,
): Promise<number> {
  ensure(options, ['environment']);
  const detail = command === 'traces get';
  const format = options.format ?? 'json';
  if (
    !['json', 'ndjson'].includes(format) ||
    (!detail && (options.id || options.out)) ||
    (options.out && format !== 'ndjson')
  )
    throw new CliError('Invalid trace output options.', 2);
  if (detail) {
    ensure(options, ['id']);
    if (
      !/^[a-fA-F0-9]{32}$/.test(options.id) ||
      /^0+$/.test(options.id) ||
      ['trace_id', 'span_id', 'name', 'status_code', 'min_duration_ns', 'max_duration_ns'].some(
        (key) => options[key],
      )
    )
      throw new CliError('Invalid trace identity or filters.', 2);
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options))
    if (!['format', 'out', 'id', 'credentials'].includes(key)) params.set(key, value);
  const route = detail ? `/v1/traces/${options.id.toLowerCase()}` : '/v1/spans';
  const inScope = pageScope(options);
  if (format === 'json') {
    await io.stdout(
      `${JSON.stringify(tracePage(await request(`${route}?${params}`, auth, io), options, inScope))}\n`,
    );
    return 0;
  }
  const file = options.out ? await open(resolve(options.out), 'wx', 0o600) : undefined;
  let complete = false,
    count = 0,
    lastKey: string | undefined;
  const seenCursors = new Set(params.getAll('cursor'));
  try {
    for (;;) {
      const page = tracePage(await request(`${route}?${params}`, auth, io), options, inScope);
      for (const item of page.items) {
        const key = `${item.received_at}:${item.trace_id}:${item.span_id}`;
        if (lastKey && key >= lastKey) throw new CliError('Trace pagination did not advance.');
        lastKey = key;
      }
      for (const item of page.items) {
        const line = `${JSON.stringify(item)}\n`;
        if (file) await file.writeFile(line);
        else await io.stdout(line);
        count++;
      }
      if (page.next_cursor === null) {
        complete = true;
        break;
      }
      if (!page.items.length || seenCursors.has(page.next_cursor))
        throw new CliError('Trace pagination did not advance.');
      seenCursors.add(page.next_cursor);
      params.set('cursor', page.next_cursor);
    }
    return 0;
  } catch {
    io.stderr('Trace export stopped before all pages were received.\n');
    return 3;
  } finally {
    if (file) {
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
    io.stderr(`${JSON.stringify({ count, complete, pagination: 'live-pagination' })}\n`);
  }
}
export async function symbolicateEvent(
  event: StoredEvent,
  buildDirectory: string,
): Promise<StoredEvent> {
  if (!isStoredEvent(event)) throw new CliError('Invalid stored input event.', 2);
  return withBuildArtifacts(buildDirectory, async (read) => {
    const manifest = JSON.parse(await read('.telemetry-build.json', 1024 * 1024)) as {
      service: string;
      release: string;
      build_id: string;
      files: Record<string, string>;
    };
    if (
      manifest.service !== event.service ||
      manifest.release !== event.release ||
      manifest.build_id !== event.build_id ||
      !manifest.files ||
      typeof manifest.files !== 'object' ||
      Array.isArray(manifest.files)
    )
      throw new CliError('Source map build metadata does not match the event.');
    const result = structuredClone(event);
    if (!result.error) return result;
    const frames = result.error.frames;
    const groups = new Map<string, typeof frames>();
    for (const frame of frames) {
      if (
        frame.line === undefined ||
        frame.column === undefined ||
        !Object.hasOwn(manifest.files, frame.file)
      )
        continue;
      const entry = manifest.files[frame.file];
      if (typeof entry !== 'string') throw new CliError('Invalid build artifact manifest.');
      const group = groups.get(entry) ?? [];
      group.push(frame);
      groups.set(entry, group);
    }
    for (const [entry, group] of groups) {
      const map = new TraceMap(
        JSON.parse(await read(entry, 16 * 1024 * 1024)) as ConstructorParameters<
          typeof TraceMap
        >[0],
      );
      for (const frame of group) {
        const position = originalPositionFor(map, { line: frame.line!, column: frame.column! });
        if (position.source !== null && position.line !== null && position.column !== null) {
          frame.file = position.source;
          frame.line = position.line;
          frame.column = position.column;
          if (position.name) frame.function = position.name;
        }
      }
    }
    return result;
  });
}
export async function runCli(argv: string[], overrides: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = {
    stdout: async (value) => {
      if (!process.stdout.write(value)) await once(process.stdout, 'drain');
    },
    stderr: (value) => process.stderr.write(value),
    env: process.env,
    fetch,
    ...overrides,
  };
  try {
    const { command, options } = argumentsFor(argv);
    if (command === 'symbolicate') {
      ensure(options, ['input', 'build-dir']);
      const handle = await open(options.input!, safeReadFlags);
      let raw: string;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 1024 * 1024)
          throw new CliError('Invalid stored input event.', 2);
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
      const event = JSON.parse(raw) as StoredEvent;
      await io.stdout(`${JSON.stringify(await symbolicateEvent(event, options['build-dir']!))}\n`);
      return 0;
    }
    const auth = await credentials(options, io);
    if (Object.hasOwn(productCommandOptions, command)) {
      return await runProductCommand(command, options, auth, {
        ensure,
        fail(message, status = 1) {
          throw new CliError(message, status);
        },
        request: (reqPath, reqAuth, reqOpts) => request(reqPath, reqAuth, io, reqOpts),
        requestText: (reqPath, reqAuth, reqOpts) => requestRawText(reqPath, reqAuth, io, reqOpts),
        writeJson: async (value) => {
          await io.stdout(`${JSON.stringify(value)}\n`);
        },
        writeRaw: async (text) => {
          await io.stdout(text);
        },
      });
    }
    if (command.startsWith('traces ')) return await traceCommand(command, options, auth, io);
    if (command === 'export') return await exportEvents(options, auth, io);
    if (command === 'import') return await importEvents(options, auth, io);
    let path: string;
    if (command === 'doctor') path = '/v1/doctor';
    else if (command.endsWith('get')) {
      ensure(options, ['environment', 'service', 'source', 'id']);
      if (
        !['browser', 'server'].includes(options.source!) ||
        !uuidSchema.safeParse(options.id).success
      )
        throw new CliError('Invalid event identity.', 2);
      const params = new URLSearchParams({
        environment: options.environment!,
        service: options.service!,
        ...(options.symbolicate ? { symbolicate: options.symbolicate } : {}),
      });
      path = `/v1/${command.split(' ')[0]}/${options.source}/${options.id}?${params}`;
    } else {
      ensure(options, ['environment']);
      path = `/v1/${command.split(' ')[0]}?${query(options)}`;
    }
    const result = await request(path, auth, io);
    await io.stdout(
      `${JSON.stringify(command === 'doctor' ? { cli_version: '0.1.0', ...(result as object) } : result)}\n`,
    );
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof CliError ? error.message : 'Operation failed.'}\n`);
    return error instanceof CliError ? error.status : 1;
  }
}
