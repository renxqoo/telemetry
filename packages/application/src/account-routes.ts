import { z } from 'zod';
import {
  isSensitiveKey,
  isValidInstant,
  redactProperties,
  utf8Bytes,
} from '../../protocol/src/index.js';
import type { CompiledAccount, Configuration } from './config.js';
import type { ProductAccess } from '../../storage-contract/src/index.js';
import type { ProductRoutesRuntime } from './product-routes.js';
import { HttpError } from './errors.js';
import { jsonResponse } from './http.js';
import { authenticateAccount, compiledProjectPolicy } from './security.js';

const id = z
  .string()
  .min(1)
  .max(128)
  .refine((x) => !x.includes('\0') && utf8Bytes(x) <= 128);
const alias = { namespace: z.string().regex(/^[a-z][a-z0-9_.-]{0,31}$/), external_id: id };
const time = z.string().refine(isValidInstant);
const change = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('bind'),
    links: z
      .array(
        z.strictObject({
          ...alias,
          project_id: z.uuid().optional(),
          account_id: id.nullable(),
          expected_account_id: id.nullable(),
        }),
      )
      .min(1)
      .max(100),
  }),
  z.strictObject({ action: z.literal('merge'), source: id, target: id }),
  z.strictObject({ action: z.literal('undo'), change_id: z.uuid() }),
  z.strictObject({
    action: z.literal('organization'),
    organization_id: id,
    expected_version: z.number().int().min(0).max(2147483646),
    members: z.array(id).max(500),
    properties: z
      .record(
        z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/),
        z.union([z.string().max(512), z.boolean(), z.number().finite(), z.null()]),
      )
      .refine((p) => Object.keys(p).length <= 64 && utf8Bytes(JSON.stringify(p)) <= 8192),
  }),
  z.strictObject({ action: z.literal('forget'), account_id: id }),
]);
const read = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('resolve'), ...alias, as_of: time.optional() }),
  z.strictObject({ action: z.literal('history'), account_id: id }),
  z.strictObject({
    action: z.literal('profile'),
    user_id: id,
    version: z.number().int().positive().max(2147483647).optional(),
    as_of: time.optional(),
  }),
  z.strictObject({
    action: z.literal('behavior'),
    account_id: id,
    property: z
      .string()
      .regex(/^[a-z][a-z0-9_.-]{0,63}$/)
      .optional(),
    from: time,
    to: time,
  }),
  z.strictObject({ action: z.literal('organization'), organization_id: id }),
  z.strictObject({ action: z.literal('erasure'), job_id: z.uuid() }),
]);
const environment = z.string().min(1).max(32);
const management = z.strictObject({
  environment,
  projects: z.array(z.uuid()).min(1).max(10),
  change,
});
const reading = z.strictObject({ environment, query: read });

export function registerAccountRoutes(
  runtime: ProductRoutesRuntime,
  authorizeAdmin: (r: Request) => {
    configuration: Configuration;
    actorKeyId: string;
    scopedProjectId?: string;
  },
  authorizeAny: (
    r: Request,
    permissions: string[],
  ) => { configuration: Configuration; identity: CompiledAccount },
  access: (r: Request, c: Configuration, a: CompiledAccount, e: string) => ProductAccess,
) {
  const { app, store } = runtime;
  app.post('/v1/accounts/manage', async (c) => {
    const request = c.req.raw;
    const admin = authorizeAdmin(request);
    const parsed = management.safeParse(await runtime.readJson(request));
    if (!parsed.success) throw new HttpError('invalid_request');
    const { environment, projects, change } = parsed.data;
    if (new Set(projects).size !== projects.length) throw new HttpError('invalid_request');
    if (
      change.action === 'bind' &&
      change.links.some((l) => l.project_id && !projects.includes(l.project_id))
    )
      throw new HttpError('invalid_request');
    if (admin.scopedProjectId) {
      const who = authenticateAccount(
        admin.configuration,
        request.headers.get('authorization') ?? '',
      );
      if (
        projects.length !== 1 ||
        projects[0] !== admin.scopedProjectId ||
        !who.environments.has(environment) ||
        !who.project.services.every((s) => who.services.has(s))
      )
        throw new HttpError('forbidden');
    }
    if (projects.length > 1 && change.action !== 'bind' && change.action !== 'undo')
      throw new HttpError('invalid_request');
    const scopes = projects.sort().map((projectId) => {
      const project = admin.configuration.projects.find((p) => p.id === projectId);
      if (!project?.environments.includes(environment)) throw new HttpError('forbidden');
      const quota = project.query_quota;
      runtime.consumeQueryQuota(
        admin.configuration,
        projectId,
        1,
        quota.requests_per_second,
        quota.burst,
      );
      if (change.action === 'organization')
        change.properties = redactProperties(
          change.properties,
          compiledProjectPolicy(project).redactKeys,
        ).properties;
      return { projectId, environment };
    });
    if (!store.accounts) throw new HttpError('storage_unavailable');
    const result = await runtime.operation(
      request,
      (op) => store.accounts!.manage(scopes, admin.actorKeyId, change, op),
      true,
    );
    return jsonResponse(result, change.action === 'forget' ? 202 : 200);
  });
  app.post('/v1/accounts/query', async (c) => {
    const request = c.req.raw;
    const { configuration, identity } = authorizeAny(request, ['read:events']);
    if (!identity.project.services.every((s) => identity.services.has(s)))
      throw new HttpError('forbidden');
    const parsed = reading.safeParse(await runtime.readJson(request));
    if (!parsed.success) throw new HttpError('invalid_request');
    const { environment, query } = parsed.data;
    if (query.action === 'profile' && query.version !== undefined && query.as_of)
      throw new HttpError('invalid_request');
    if (
      query.action === 'behavior' &&
      !(
        Date.parse(query.to) > Date.parse(query.from) &&
        Date.parse(query.to) - Date.parse(query.from) <= 90 * 86400000
      )
    )
      throw new HttpError('invalid_request');
    if (!store.accounts) throw new HttpError('storage_unavailable');
    if (query.action === 'behavior' && query.property) {
      const key = query.property;
      if (
        isSensitiveKey(key, compiledProjectPolicy(identity.project).redactKeys) ||
        !Object.values(identity.project.events).some((p) => Object.hasOwn(p, key))
      )
        throw new HttpError('invalid_request');
    }
    const scope = access(request, configuration, identity, environment);
    return jsonResponse(
      await runtime.operation(request, (op) => store.accounts!.read(scope, query, op)),
    );
  });
}
