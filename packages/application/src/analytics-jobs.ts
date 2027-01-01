import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { resolveQueryPages } from './definitions.js';
import { operations } from './operations.js';
import { governanceReport } from './event-governance.js';
import {
  StoreError,
  type TelemetryStore,
  type ProductAccess,
  type OperationOptions,
} from '../../storage-contract/src/index.js';
import {
  reportRetentionDays,
  type AnalyticsTask,
  type AnalysisJob,
} from '../../storage-contract/src/analytics-jobs.js';
import { compileConfig, type ConfigManager, type CompiledAccount } from './config.js';
import { staffAccount } from './staff.js';
import { hash } from './security.js';
import { HttpError } from './errors.js';
import { queryParam, jsonResponse } from './http.js';
import type { ProductRoutesRuntime } from './product-routes.js';

export function analysisOwner(identity: CompiledAccount, environment: string) {
  return hash({
    project: identity.project.id,
    environment,
    account: identity.account,
    ...(identity.memberVersion ? { memberVersion: identity.memberVersion } : {}),
    services: identity.project.services,
  });
}
const schedule = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_.-]{0,63}$/)
    .optional(),
  interval_seconds: z.coerce
    .number()
    .int()
    .min(60)
    .max(30 * 86400)
    .optional(),
});
const id = z.uuid();
const page = z.strictObject({
  version: z.coerce.number().int().positive().max(2147483647).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after_user_id: z
    .string()
    .min(1)
    .max(128)
    .refine((s) => !s.includes('\0'))
    .optional(),
  changes: z.enum(['true', 'false']).optional(),
});
export function registerJobRoutes(
  runtime: ProductRoutesRuntime,
  resolve: (request: Request, environment: string) => ProductAccess,
) {
  const { app, store } = runtime;
  app.get('/v1/analytics/jobs/:id', async (c) => {
    const request = c.req.raw;
    const access = resolve(request, queryParam(request.url, 'environment') ?? '');
    if (!store.jobs) throw new HttpError('storage_unavailable');
    const key = id.safeParse(c.req.param('id'));
    const args = page.safeParse({
      version: queryParam(request.url, 'version'),
      limit: queryParam(request.url, 'limit'),
      after_user_id: queryParam(request.url, 'after_user_id'),
      changes: queryParam(request.url, 'changes'),
    });
    if (!key.success || !args.success) throw new HttpError('invalid_request');
    const data = await runtime.operation(request, (op) =>
      store.jobs!.read(
        key.data,
        { ...args.data, changes: args.data.changes === 'true' },
        access,
        op,
      ),
    );
    return jsonResponse(data);
  });
  app.post('/v1/analytics/jobs/:id/:action', async (c) => {
    const request = c.req.raw;
    const access = resolve(request, queryParam(request.url, 'environment') ?? '');
    if (!store.jobs) throw new HttpError('storage_unavailable');
    const key = id.safeParse(c.req.param('id'));
    if (c.req.param('action') === 'read') {
      const payload = z
        .strictObject({ version: z.number().int().positive().max(2147483647) })
        .safeParse(await runtime.readJson(request));
      if (!key.success || !payload.success) throw new HttpError('invalid_request');
      await runtime.operation(
        request,
        (op) => store.jobs!.markRead(key.data, payload.data.version, access, op),
        true,
      );
      return jsonResponse({ id: key.data, action: 'read' });
    }
    const action = z.enum(['cancel', 'retry', 'refresh']).safeParse(c.req.param('action'));
    if (!key.success || !action.success) throw new HttpError('invalid_request');
    await runtime.operation(
      request,
      (op) => store.jobs!.action(key.data, action.data, access, op),
      true,
    );
    return jsonResponse({ id: key.data, action: action.data });
  });
}
export async function enqueueAnalysis(
  runtime: ProductRoutesRuntime,
  request: Request,
  task: AnalyticsTask,
  access: ProductAccess,
) {
  const async = queryParam(request.url, 'async');
  const name = queryParam(request.url, 'save_as');
  const interval_seconds = queryParam(request.url, 'interval_seconds');
  if (async === undefined && name === undefined && interval_seconds === undefined) return;
  if (async !== 'true' || !runtime.store.jobs)
    throw new HttpError(async === 'true' ? 'storage_unavailable' : 'invalid_request');
  const parsed = schedule.safeParse({ name, interval_seconds });
  if (
    !parsed.success ||
    (parsed.data.interval_seconds &&
      parsed.data.interval_seconds >= reportRetentionDays(access.auditRetentionDays) * 86400)
  )
    throw new HttpError('invalid_request');
  if ('drilldown' in task.input && task.input.drilldown?.after_user_id)
    throw new HttpError('invalid_request');
  if (task.kind === 'query' && parsed.data.interval_seconds && task.input.compare === 'custom')
    throw new HttpError('invalid_request');
  if (task.kind === 'retention' && task.input.drilldown && parsed.data.interval_seconds)
    throw new HttpError('invalid_request');
  if (task.kind === 'audience' && task.input.after_user_id) throw new HttpError('invalid_request');
  if (!access.allowedKinds?.includes('event')) throw new HttpError('forbidden');
  access.queryDigest = hash(JSON.stringify({ task, schedule: parsed.data }));
  const job = await runtime.operation(
    request,
    (op) => runtime.store.jobs!.enqueue(task, parsed.data, access, op),
    true,
  );
  return jsonResponse({ ...job, state: 'queued' }, 202);
}

export function withConsoleRetention<
  T extends { range: { from: string }; previous_period?: { range: { from: string } } },
>(data: T, identity: CompiledAccount, days: number, now: number): T {
  if (!identity.memberVersion) return data;
  const cutoff = now - days * 86400000;
  const previous = data.previous_period;
  return {
    ...data,
    ...(Date.parse(data.range.from) < cutoff && { partial: true }),
    ...(previous &&
      Date.parse(previous.range.from) < cutoff && {
        previous_period: { ...previous, partial: true },
      }),
  };
}

async function compute(
  store: TelemetryStore,
  job: AnalysisJob,
  op: OperationOptions,
  owner: CompiledAccount,
  revision: number,
  days: number,
) {
  const { access, task } = job;
  if (!store.analytics) throw new StoreError('storage_unavailable');
  if (job.interval_seconds) {
    const end = Date.now(),
      window = Date.parse(task.input.to) - Date.parse(task.input.from);
    task.input.from = new Date(end - window).toISOString();
    task.input.to = new Date(end).toISOString();
  }
  if (task.kind === 'audience') return {};
  if (task.kind === 'query')
    return {
      result: withConsoleRetention(
        await store.analytics.query(
          resolveQueryPages(task.input, owner.project, access.environment),
          access,
          op,
        ),
        owner,
        days,
        Date.now(),
      ),
    };
  if (task.kind === 'pages' || task.kind === 'indicators')
    return {
      result: await operations(
        store.analytics,
        owner.project,
        access,
        op,
        task.kind,
        task.input,
        new Date().toISOString(),
      ),
    };
  if (task.kind === 'governance')
    return {
      result: await governanceReport(store, owner.project, revision, task.input, access, op, {
        days,
        now: Date.now(),
      }),
    };
  if ('drilldown' in task.input && task.input.drilldown) task.input.drilldown.limit = 50001;
  const observed = Date.now();
  const result =
    task.kind === 'retention'
      ? await store.analytics.retention(task.input, access, op)
      : task.kind === 'path'
        ? await store.analytics.path(task.input, access, op)
        : task.kind === 'model'
          ? await store.analytics.model(task.input, access, op)
          : await store.analytics.funnel(task.input, access, op);
  if ('model' in result && result.model === 'metric')
    return { result: withConsoleRetention(result, owner, days, Date.now()) };
  if (owner.memberVersion && task.kind === 'retention' && !result.members) {
    return {
      result: {
        ...result,
        range: { from: task.input.from, to: task.input.to },
        cohort_mode: task.input.cohort_mode ?? 'every',
        observed_at: new Date(observed).toISOString(),
        available_from: new Date(observed - days * 86400000).toISOString(),
        time_zone: task.input.time_zone ?? 'UTC',
        granularity: task.input.granularity ?? 'day',
        time_field: task.input.time_field ?? 'received_at',
      },
    };
  }
  if (!result.members) return { result };
  if (result.members.next_after_user_id || result.members.total !== result.members.items.length)
    throw new StoreError('payload_too_large');
  return { members: result.members.items.map((item) => item.user_id) };
}

export async function runAnalysisJob(
  store: TelemetryStore,
  config: ConfigManager,
  signal: AbortSignal,
) {
  if (!store.jobs) return false;
  const next = () => ({ signal, deadlineAtMs: Date.now() + 15000 });
  const job = await store.jobs.claim(next());
  if (!job) return false;
  try {
    const active = config.current().value;
    const compiled = compileConfig(active);
    const { actorKeyId, projectId } = job.access;
    const person = actorKeyId.startsWith('member:')
      ? await store.console?.member(actorKeyId.slice(7), next())
      : undefined;
    const owner = person
      ? staffAccount(active, person, projectId)
      : compiled.serviceAccountsByKeyId.get(actorKeyId);
    if (!owner || analysisOwner(owner, job.access.environment) !== job.access.jobScope)
      throw new StoreError('forbidden');
    job.access.trafficExclusions = owner.project.traffic_exclusions?.[job.access.environment];
    const output = await compute(
      store,
      job,
      next(),
      owner,
      active.revision,
      active.retention.event_days,
    );
    await store.jobs.finish(job, output, next());
  } catch (error) {
    if (signal.aborted) throw error;
    const code =
      error instanceof StoreError || error instanceof HttpError
        ? error.code
        : 'storage_unavailable';
    await store.jobs.finish(job, { error: code }, next());
  }
  return true;
}

export async function runAnalysisLoop(
  store: TelemetryStore,
  config: ConfigManager,
  signal: AbortSignal,
) {
  while (!signal.aborted) {
    let idle = true;
    try {
      idle = !(await runAnalysisJob(store, config, signal));
    } catch {
      if (!signal.aborted) process.stderr.write('Analytics job polling failed\n');
    }
    if (idle && !signal.aborted)
      await delay(1000, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
