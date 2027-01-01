import { z } from 'zod';
import type { OperationOptions, ProductAccess } from '../../storage-contract/src/index.js';
import type { Board } from '../../storage-contract/src/console.js';
import type { AnalyticsTask } from '../../storage-contract/src/analytics-jobs.js';
import type { CompiledAccount, Configuration } from './config.js';
import { enqueueAnalysis } from './analytics-jobs.js';
import { parse } from './console-page.js';
import { HttpError } from './errors.js';
import { hash } from './security.js';
import { queryParam, jsonResponse } from './http.js';
import { definitions, publishDefinition, resolveQueryPages } from './definitions.js';
import type { ProductRoutesRuntime, analyticsQuerySchema } from './product-routes.js';
import { migrationRequest, previewMigration } from './report-migration.js';
import { operations, operationsQuery, operationalFilters } from './operations.js';

import {
  byteLimit,
  inventory,
  inventoryQuery,
  operationalPage,
  operationWindow,
  boundedWindow,
} from './inventory.js';

export function registerOperatingRoutes(
  runtime: ProductRoutesRuntime,
  authorizeAny: (
    req: Request,
    permissions: string[],
  ) => { configuration: Configuration; identity: CompiledAccount },
  buildProductAccess: (
    request: Request,
    configuration: Configuration,
    identity: CompiledAccount,
    environment: string,
    service?: string,
  ) => ProductAccess,
  runHeavyAnalytics: <T>(
    request: Request,
    configuration: Configuration,
    work: (op: OperationOptions) => Promise<T>,
  ) => Promise<T>,
  querySchema: typeof analyticsQuerySchema,
) {
  const { app, store } = runtime;
  for (const report of ['pages', 'indicators', 'visits', 'visitors', 'journey'] as const) {
    app.post('/v1/analytics/' + report, async (c) => {
      const request = c.req.raw;
      const { configuration, identity } = authorizeAny(request, ['read:events']);
      const aggregate = report === 'pages' || report === 'indicators';
      if (!aggregate && !identity.permissions.has('read:journeys'))
        throw new HttpError('forbidden');
      const q = parse(operationsQuery, await runtime.readJson(request));
      if (
        aggregate &&
        (q.action ||
          q.release ||
          q.has_error !== undefined ||
          q.user_id ||
          q.subject_ref ||
          q.session_ref ||
          q.status ||
          q.outcome)
      )
        throw new HttpError('invalid_request');
      if (report === 'journey' && !q.user_id && !q.subject_ref && !q.session_ref)
        throw new HttpError('invalid_request');
      if (q.history_window && (report !== 'journey' || (!q.user_id && !q.subject_ref)))
        throw new HttpError('invalid_request');
      const access = buildProductAccess(request, configuration, identity, q.environment, q.service);
      access.readReplays = !aggregate && identity.permissions.has('read:replays');
      access.readLogs = !aggregate && identity.permissions.has('read:logs');
      const project = identity.project;
      const definition = definitions(project, q.environment, q.definition_version);
      const earlier = (n: number) => new Date(Date.parse(q.from) - n * 30 * 86400000).toISOString();
      const input = {
        environment: q.environment,
        from: q.history_window ? earlier(q.history_window) : q.from,
        to: q.history_window ? earlier(q.history_window - 1) : q.to,
        service: q.service,
        group_by: q.group_by,
        page_key: q.page_key,
        content_id: q.content_id,
        page_url: q.page_url,
        mapping: q.mapping,
        channel: q.channel,
        goal: q.goal,
        rules: definition.rules,
        definition_version: definition.version,
      };
      if (!store.analytics) throw new HttpError('storage_unavailable');
      if (report === 'pages' || report === 'indicators') {
        if (q.cursor && queryParam(request.url, 'async')) throw new HttpError('invalid_request');
        const queued = await enqueueAnalysis(runtime, request, { kind: report, input }, access);
        if (queued) return queued;
      }
      const page = operationalPage(runtime, access, q, configuration.revision, report);
      const result = await runHeavyAnalytics(request, configuration, (op) =>
        operations(
          store.analytics!,
          project,
          access,
          op,
          report,
          input,
          page.asOf,
          aggregate ? undefined : { secret: runtime.cursorKeys[0]!.secret, query: q },
        ),
      );
      return jsonResponse({
        ...result,
        revision: configuration.revision,
        ...page.wrap<unknown>(result.rows),
      });
    });
  }
  app.post('/v1/analytics/panel-preview', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const q = parse(
      z
        .strictObject({
          ...operationWindow,
          id: z.uuid(),
          version: z.int().positive(),
          index: z.int().nonnegative(),
        })
        .omit({ cursor: true, limit: true, service: true })
        .refine(boundedWindow),
      await runtime.readJson(request),
    );
    const access = buildProductAccess(request, configuration, identity, q.environment);
    if (!store.console || !store.analytics || access.memberVersion === undefined)
      throw new HttpError('forbidden');
    access.queryDigest = hash(q);
    const [item] = await runtime.operation(request, (op) =>
      store.console!.boards(
        {
          actor: access.actorKeyId,
          project: access.projectId,
          services: identity.sortedServices,
          environments: [q.environment],
        },
        q.id,
        { offset: 0, limit: 1 },
        op,
      ),
    );
    if (!item || item.owner !== access.actorKeyId) throw new HttpError('not_found');
    if (item.version !== q.version) throw new HttpError('config_conflict');
    const board = item.definition as Board;
    const panel = board.panels[q.index];
    if (!panel || board.environment !== q.environment) throw new HttpError('invalid_request');
    const range = { from: q.from, to: q.to, service: board.service };
    const asOf = new Date(runtime.now()).toISOString();
    const unsupported = { ready: false, reason: 'unsupported_scope' };
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, async (op) => {
        const analytics = store.analytics!;
        const project = identity.project;
        async function compare(task: AnalyticsTask, result: Record<string, unknown>) {
          const plan = await previewMigration(
            analytics,
            { version: q.version, task, result },
            project,
            access,
            op,
            q,
            asOf,
            configuration.revision,
          );
          if (!plan.ready) return plan;
          const { task: _task, result: _result, ...summary } = plan;
          return summary;
        }
        if (panel.metric === 'analysis' && panel.query) {
          const {
            environment: _env,
            tag,
            segment,
            snapshot_id,
            snapshot_version,
            ...query
          } = parse(querySchema, {
            ...panel.query,
            ...range,
            limit: 200,
            environment: q.environment,
          });
          if (
            tag ||
            segment ||
            snapshot_id ||
            snapshot_version ||
            query.kind !== 'event' ||
            query.metric !== 'count' ||
            query.compare ||
            query.granularity ||
            query.filters?.length
          )
            return unsupported;
          const input = { ...query, ...range };
          return compare(
            { kind: 'query', input },
            {
              ...(await analytics.query(
                resolveQueryPages(input, project, q.environment),
                access,
                op,
              )),
            },
          );
        }
        if (panel.operating && (panel.metric === 'pages' || panel.metric === 'indicators')) {
          const filter = operationalFilters.parse(panel.operating);
          const rules = definitions(project, q.environment, filter.definition_version).rules;
          const input = { ...range, ...filter, environment: q.environment, rules };
          const data = await operations(analytics, project, access, op, panel.metric, input, asOf);
          return compare({ kind: panel.metric, input }, data);
        }
        return unsupported;
      }),
    );
  });
  app.post('/v1/analytics/preview', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    if (!identity.permissions.has('admin:control')) throw new HttpError('forbidden');
    const q = parse(
      z
        .strictObject({
          ...operationWindow,
          version: z.int().positive(),
          ...publishDefinition.shape,
        })
        .omit({ cursor: true, limit: true })
        .refine(boundedWindow),
      await runtime.readJson(request),
    );
    if (q.expected_revision !== configuration.revision) throw new HttpError('config_conflict');
    const project = identity.project;
    const draft = project.definitions?.find(
      (d) => d.environment === q.environment && d.version === q.version && !d.published_at,
    );
    if (!draft) throw new HttpError('not_found');
    const access = buildProductAccess(request, configuration, identity, q.environment, q.service);
    const { jobs, analytics } = store;
    if (!jobs || !analytics) throw new HttpError('storage_unavailable');
    const asOf = new Date(runtime.now()).toISOString();
    const active = definitions(project, q.environment);
    access.queryDigest = hash(q);
    const preview = { ...project, definitions: [{ ...draft, published_at: asOf }] };
    return jsonResponse(
      await runHeavyAnalytics(request, configuration, async (op) => {
        async function evaluate(p: typeof project, d: typeof active) {
          const data = await operations(
            analytics!,
            p,
            access,
            op,
            'indicators',
            {
              environment: q.environment,
              from: q.from,
              to: q.to,
              service: q.service,
              definition_version: d.version,
              rules: d.rules,
              group_by: 'template',
            },
            asOf,
          );
          if (!('growth' in data)) throw new HttpError('invalid_request');
          return { version: d.version, totals: data.totals, goals: data.rows, growth: data.growth };
        }
        return {
          as_of: asOf,
          revision: configuration.revision,
          range: { from: q.from, to: q.to },
          references: await jobs.references(active.version, access, op),
          active: await evaluate(project, active),
          candidate: await evaluate(preview, draft),
        };
      }),
    );
  });
  app.post('/v1/analytics/migration', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const q = parse(migrationRequest, await runtime.readJson(request));
    const access = buildProductAccess(request, configuration, identity, q.environment);
    access.queryDigest = hash(q);
    const { jobs, analytics } = store;
    if (!jobs || !analytics) throw new HttpError('storage_unavailable');
    const source = await runtime.operation(request, (op) => jobs.migrationSource(q.id, access, op));
    if (
      source.version !== q.version ||
      !source.result ||
      !['completed', 'scheduled'].includes(source.state)
    )
      throw new HttpError('config_conflict');
    if ('source_version' in q) {
      return jsonResponse(
        await runtime.operation(
          request,
          (op) => jobs.changeReport(q.id, q.version, q, access, op),
          true,
        ),
      );
    }
    if (source.rollback_version !== null) throw new HttpError('config_conflict');
    const plan = await runHeavyAnalytics(request, configuration, (op) =>
      previewMigration(
        analytics,
        source,
        identity.project,
        access,
        op,
        q,
        new Date(runtime.now()).toISOString(),
        configuration.revision,
      ),
    );
    if (q.action === 'preview') {
      if (!plan.ready) return jsonResponse(plan);
      const { task: _input, result: _result, ...summary } = plan;
      return jsonResponse(summary);
    }
    if (
      !plan.ready ||
      q.digest !== plan.digest ||
      configuration.revision !== runtime.config.current().value.revision
    )
      throw new HttpError('config_conflict');
    return jsonResponse(
      await runtime.operation(
        request,
        (op) =>
          jobs.changeReport(
            q.id,
            q.version,
            { action: 'apply', task: plan.task, result: plan.result },
            access,
            op,
          ),
        true,
      ),
    );
  });
  app.post('/v1/analytics/inventory', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    const input = parse(inventoryQuery, await runtime.readJson(request));
    const access = buildProductAccess(
      request,
      configuration,
      identity,
      input.environment,
      input.service,
    );
    access.readLogs = identity.permissions.has('read:logs');
    const page = operationalPage(runtime, access, input, configuration.revision, 'inventory');
    if (!store.analytics) throw new HttpError('storage_unavailable');
    const facts = await runHeavyAnalytics(request, configuration, (op) =>
      store.analytics!.facts(
        { ...input, inventory: true, as_of: page.asOf, max_bytes: byteLimit(identity.project) },
        access,
        op,
      ),
    );
    const definition = definitions(identity.project, input.environment);
    const services = input.service ? [input.service] : access.allowedServices;
    const rows = inventory(facts, identity.project, definition, input.sheet, services);
    return jsonResponse({
      ...page.wrap<unknown>(rows),
      definition_version: definition.version,
      sheet: input.sheet,
      services,
      signals: [
        'event',
        ...(access.allowedKinds?.includes('error') ? ['error'] : []),
        ...(access.readLogs ? ['log'] : []),
      ],
      observed: facts.length,
      range: { from: input.from, to: input.to },
      time_field: input.time_field,
    });
  });
}
