import { definitions, pageUrl } from './definitions.js';
import { z } from 'zod';
import { isValidInstant } from '../../protocol/src/index.js';
import { logLevels } from '../../protocol/src/types.js';
import { jsonResponse } from './http.js';
import { pageFields, pageFor, parse, search } from './console-page.js';
import type { ProductRoutesRuntime } from './product-routes.js';
import type { ProductAccess } from '../../storage-contract/src/index.js';
import type { Configuration, CompiledAccount, ProjectConfiguration } from './config.js';
import { HttpError } from './errors.js';

function pageLabels(project: ProjectConfiguration, environment: string) {
  const d = definitions(project, environment);
  return Object.fromEntries(
    d.pages.flatMap((p) => [
      ['ctx.route:' + p.route, p.label],
      ...(p.url_template
        ? p.dynamic
          ? Object.entries(p.contents).map(([id, title]) => [
              'page_url:' + pageUrl(p, id),
              p.label + ' · ' + title,
            ])
          : [['page_url:' + p.url_template, p.label]]
        : []),
      ['ctx.page_key:' + p.key, p.label],
      ...(d.route_property ? [['prop.' + d.route_property + ':' + p.route, p.label]] : []),
    ]),
  );
}

const keyword = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.includes('\0'));
const option = keyword.optional();
const instant = z.string().refine(isValidInstant);
const base = { environment: keyword, service: option };
const shared = {
  ...base,
  ...pageFields,
  from: instant,
  to: instant,
  step: z.enum(['1m', '5m', '1h']).default('5m'),
};
const deliveries = {
  rule_id: z.uuid().optional(),
  channel_type: z.enum(['webhook', 'feishu', 'slack', 'dingtalk', 'email']).optional(),
  status: z.enum(['pending', 'sent', 'failed', 'suppressed']).optional(),
  is_test: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  outbox_id: z.uuid().optional(),
};
export const deliveryList = z
  .strictObject({
    ...base,
    ...deliveries,
    from: instant.optional(),
    to: instant.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: option.or(z.string().max(8192)).optional(),
  })
  .refine((v) => !v.from || !v.to || Date.parse(v.from) < Date.parse(v.to));
const source = z.enum(['browser', 'server']).optional();
const fields = {
  overview: {
    signals: z.string().regex(/^(event|error|span)(,(event|error|span)){0,2}$/),
    compare: z.literal('previous_period').optional(),
  },
  facets: {
    field: z.enum(['event_name', 'error_code', 'release', 'log_name', 'span_name']),
    prefix: option,
  },
  issues: {
    source,
    release: option,
    code: option,
    fingerprint: option,
    status: z.enum(['open', 'resolved', 'ignored']).optional(),
    sort: z.enum(['count', 'affected_users', 'last_seen_at']).optional(),
  },
  logs: {
    level: z.enum(logLevels).optional(),
    source,
    name: option,
    release: option,
    request_id: option,
    trace_id: option,
    span_id: option,
  },
  operations: {
    name: option,
    status_code: z.coerce.number().int().min(0).max(2).optional(),
    sort: z.enum(['count', 'p95_ms', 'error_count']).optional(),
  },
  dependencies: {},
  deliveries,
};
const signalPermissions: Record<string, string> = {
  event: 'read:events',
  error: 'read:errors',
  log: 'read:logs',
  span: 'read:traces',
};
type Auth = { configuration: Configuration; identity: CompiledAccount };
export function registerMonitoring(
  runtime: ProductRoutesRuntime,
  authorize: (req: Request, permissions: string[]) => Auth,
  build: (
    req: Request,
    c: Configuration,
    i: CompiledAccount,
    e: string,
    s?: string,
  ) => ProductAccess,
  run: <T>(
    request: Request,
    configuration: Configuration,
    fn: (op: import('../../storage-contract/src/index.js').OperationOptions) => Promise<T>,
  ) => Promise<T>,
) {
  const { app, store, cursorKeys, now } = runtime;
  const db = store.console;
  if (!db) return;
  for (const type of Object.keys(fields) as (keyof typeof fields)[]) {
    app.get('/v1/monitoring/' + type, async (c) => {
      const req = c.req.raw;
      const { configuration, identity } = authorize(
        req,
        type === 'deliveries'
          ? ['read:errors', 'manage:alerts', 'admin:control']
          : Object.values(signalPermissions),
      );
      const q = parse(z.strictObject({ ...shared, ...fields[type] }), search(req)) as z.infer<
        z.ZodObject<typeof shared>
      > &
        Partial<
          z.infer<z.ZodObject<typeof fields.overview & typeof fields.facets & typeof fields.logs>>
        >;
      const window = Date.parse(q.to) - Date.parse(q.from);
      if (
        window <= 0 ||
        window > { '1m': 6, '5m': 24, '1h': 168 }[q.step] * 3600000 ||
        (q.span_id && !q.trace_id)
      )
        throw new HttpError('invalid_request');
      const access = build(req, configuration, identity, q.environment, q.service);
      const signals =
        type === 'deliveries'
          ? []
          : type === 'facets'
            ? q.field === 'release'
              ? ['event', 'error', 'log'].filter((v) =>
                  identity.permissions.has(signalPermissions[v]),
                )
              : [q.field!.split('_')[0]!]
            : type === 'overview'
              ? [...new Set(q.signals!.split(','))]
              : [type === 'issues' ? 'error' : type === 'logs' ? 'log' : 'span'];
      if (
        (!signals.length && type !== 'deliveries') ||
        signals.some((s) => !identity.permissions.has(signalPermissions[s]))
      )
        throw new HttpError('forbidden');
      const page = pageFor(cursorKeys, now, [type, access.actorKeyId, access.jobScope], q);
      const result = await run(req, configuration, (op) =>
        db.report(type, { ...q, signals, offset: page.offset, previous: !!q.compare }, access, op),
      );
      const days = signals.map((s) =>
        s === 'span'
          ? configuration.retention.trace_days
          : s === 'log'
            ? (configuration.retention.log_days ?? configuration.retention.event_days)
            : configuration.retention.event_days,
      );
      return jsonResponse({
        from: q.from,
        to: q.to,
        step: q.step,
        signals,
        partial: Date.parse(q.from) < now() - Math.min(...days) * 86400000,
        ...result,
        ...(Array.isArray(result.items) && page.wrap(result.items)),
      });
    });
  }
  app.get('/v1/analytics/jobs', async (c) => {
    const req = c.req.raw;
    const { configuration, identity } = authorize(req, ['read:events']);
    const q = parse(
      z.strictObject({
        ...pageFields,
        environment: keyword,
        state: option,
        kind: option,
        inbox: z.enum(['all', 'unread']).optional(),
        subscriptions: z.literal('true').optional(),
        snapshots: z.literal('true').optional(),
      }),
      search(req),
    );
    const access = build(req, configuration, identity, q.environment);
    const page = pageFor(cursorKeys, now, ['jobs', access.jobScope], q);
    return jsonResponse(
      page.wrap(
        await runtime.operation(req, (op) => db.jobs(access, { ...q, offset: page.offset }, op)),
      ),
    );
  });
  app.get('/v1/analytics/catalog', (c) => {
    const req = c.req.raw;
    const { configuration, identity } = authorize(req, [
      'read:events',
      'read:errors',
      'read:logs',
      'read:traces',
    ]);
    const q = parse(z.strictObject(base), search(req));
    build(req, configuration, identity, q.environment, q.service);
    const { project, permissions: p } = identity;
    return jsonResponse({
      ...(p.has('read:events') && {
        events: project.events,
        page_labels: pageLabels(project, q.environment),
        page_events: definitions(project, q.environment).rules,
        event_labels: Object.fromEntries(
          Object.entries(project.event_metadata ?? {}).map(([name, meta]) => [
            name,
            meta.display_name,
          ]),
        ),
        tags:
          project.audiences?.tags
            .filter((t) => !('environment' in t) || t.environment === q.environment)
            .map((t) => t.name) ?? [],
        segments: project.audiences?.segments.map((s) => s.name) ?? [],
        models: ['lifecycle', 'sequence', 'attribution', 'metric'],
      }),
      ...(p.has('read:logs') && { logs: project.logs ?? {} }),
      ...(p.has('read:errors') && {
        errors: { codes: project.error_policy.codes, fields: project.error_policy.properties },
      }),
    });
  });
}
