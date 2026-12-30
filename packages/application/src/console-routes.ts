import { operationalFilters } from './operations.js';
import { definitions } from './definitions.js';
import { credentialRef } from './config.js';
import { reportRetentionDays } from '../../storage-contract/src/analytics-jobs.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { allowedSqlRelations, isValidInstant } from '../../protocol/src/index.js';
import {
  generatePkcePair,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from './auth-enterprise.js';
import { jsonResponse, getRequestRemoteAddress } from './http.js';
import { HttpError } from './errors.js';
import { createTokenBucket, sha256Hex } from './security.js';
import {
  analyticsQuerySchema,
  funnelSchema,
  retentionDrillSchema,
  analyticsPathSchema,
  canAnalyzeAudiences,
  metricExpression,
  type ProductRoutesRuntime,
} from './product-routes.js';
import {
  attachStaff,
  staffAccount,
  requireStaff,
  loginName,
  password,
  matches,
  hashPassword,
  settings,
  validateGrants,
  staffPermissions,
  type Staff,
} from './staff.js';
import { parse, search, pageFields, pageFor } from './console-page.js';
import { health, registerAssets, type ConsoleOptions } from './console-runtime.js';
export type { ConsoleOptions };

const memberForm = settings.extend({ login: loginName });
const version = z.number().int().positive();
const instant = z.string().refine(isValidInstant);
const filter = z.string().min(1).max(160).optional();
const chart = {
  style: z.enum(['bar', 'line']),
  width: z.union([z.literal(1), z.literal(2)]),
  height: z.number().int().min(160).max(540).optional(),
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(400).optional(),
};
const query = analyticsQuerySchema
  .pick({
    metric: true,
    metric_property: true,
    kind: true,
    event_name: true,
    filters: true,
    group_by: true,
    time_field: true,
    tag: true,
    segment: true,
    granularity: true,
    compare: true,
  })
  .extend({
    kind: z.literal('event'),
    compare: z
      .enum(['previous_period', 'previous_week', 'previous_month', 'previous_year'])
      .optional(),
  })
  .refine(
    (v) =>
      Boolean(v.metric_property) === !['count', 'unique_users', 'avg_per_user'].includes(v.metric),
  );
const transient = {
  environment: true,
  from: true,
  to: true,
  drilldown: true,
  snapshot_id: true,
  snapshot_version: true,
} as const;
const boardSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(100),
    visibility: z.enum(['private', 'project']),
    minutes: z.number().int().min(1).max(43200),
    service: z.string().min(1).max(64).optional(),
    environment: z.string().min(1).max(32).optional(),
    panels: z
      .array(
        z.union([
          z.strictObject({
            ...chart,
            metric: z.enum([
              'event_count',
              'error_count',
              'affected_users',
              'span_count',
              'span_error_count',
              'p95_ms',
              'p50_ms',
              'p99_ms',
              'error_rate',
            ]),
          }),
          z.strictObject({ ...chart, metric: z.literal('analysis'), query }),
          z.strictObject({
            ...chart,
            metric: z.enum(['pages', 'indicators']),
            operating: operationalFilters,
          }),
          z.strictObject({
            ...chart,
            metric: z.literal('pivot'),
            query: z.strictObject({
              kind: z.literal('event'),
              metric: z.enum(['count', 'unique_users', 'avg_per_user']),
              event_name: analyticsQuerySchema.shape.event_name,
              filters: analyticsQuerySchema.shape.filters,
              group_by: z
                .array(z.string().min(1).max(128))
                .length(2)
                .refine((a) => a[0] !== a[1]),
              time_field: analyticsQuerySchema.shape.time_field,
            }),
          }),
          z.strictObject({
            ...chart,
            metric: z.literal('funnel'),
            analysis: funnelSchema.omit(transient),
          }),
          z.strictObject({
            ...chart,
            metric: z.literal('retention'),
            analysis: retentionDrillSchema.omit({ ...transient, service: true }),
          }),
          z.strictObject({
            ...chart,
            metric: z.literal('path'),
            analysis: analyticsPathSchema.omit({ ...transient, service: true }),
          }),
          z.strictObject({
            ...chart,
            metric: z.literal('formula'),
            unit: z.string().trim().max(20).optional(),
            formula: metricExpression.extend({ time_field: analyticsQuerySchema.shape.time_field }),
          }),
        ]),
      )
      .min(1)
      .max(24),
  })
  .refine((board) => {
    const reports = board.panels.filter(
      (p) => 'operating' in p || 'query' in p || 'formula' in p || 'analysis' in p,
    );
    return (
      !!reports.length === !!board.environment &&
      (reports.length === board.panels.length || board.minutes <= 10080)
    );
  });
export function registerConsole(runtime: ProductRoutesRuntime, options: ConsoleOptions) {
  const { app, store } = runtime;
  const db = store.console;
  if (!db) throw new Error('Console storage required');
  registerAssets(app, options);
  const secure = options.origin.startsWith('https://');
  const name = secure ? '__Host-telemetry' : 'telemetry_local';
  const cookie = (token: string) =>
    name +
    '=' +
    token +
    '; Path=/; HttpOnly; SameSite=Strict' +
    (secure ? '; Secure' : '') +
    (token ? '' : '; Max-Age=0');
  const throttle = createTokenBucket(undefined, 4096);
  let deriving = 0;
  async function passwordWork<T>(fn: () => Promise<T>) {
    if (deriving >= 2) throw new HttpError('overloaded');
    deriving++;
    try {
      return await fn();
    } finally {
      deriving--;
    }
  }
  function profile(request: Request, staff: Staff) {
    const configuration = runtime.context(request).configuration;
    const { member, csrf, expires } = staff;
    const basic = {
      login: member.login,
      id: member.id,
      display_name: member.display_name,
      must_change: member.must_change,
      expires_at: expires,
      csrf,
    };
    if (member.must_change) return { ...basic, projects: [], platform: false };
    return {
      ...basic,
      platform: member.platform,
      can_audit: member.can_audit,
      report_retention_days: reportRetentionDays(configuration.retention.audit_days),
      config_source: options.source,
      revision: configuration.revision,
      permissions: staffPermissions,
      projects: configuration.projects.flatMap((project) => {
        const identity = staffAccount(configuration, member, project.id);
        if (!identity && !member.platform) return [];
        return [
          {
            id: project.id,
            name: project.name ?? project.id,
            services: identity?.sortedServices ?? [],
            environments: identity ? [...identity.environments] : [],
            ...(identity && project.environment_settings?.length
              ? {
                  environment_settings: project.environment_settings.filter((s) =>
                    identity.environments.has(s.id),
                  ),
                }
              : {}),
            permissions: identity ? [...identity.permissions] : [],
            can_analyze_audiences: !!identity && canAnalyzeAudiences(identity),
          },
        ];
      }),
    };
  }
  const session = '/v1/console/session';
  app.use('/v1/*', async (c, next) => {
    const request = c.req.raw;
    const { route, configuration } = runtime.context(request);
    const raw = request.headers
      .get('cookie')
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(name + '='))
      ?.slice(name.length + 1);
    const signing =
      (route === session ||
        route === '/v1/console/oidc/start' ||
        route === '/v1/console/oidc/callback') &&
      request.method === 'POST';
    const leaving = route === session && request.method === 'DELETE';
    if (!raw && !signing && !leaving) return next();
    if (request.headers.has('authorization')) throw new HttpError('forbidden');
    const change = request.method !== 'GET' && request.method !== 'HEAD';
    const origin = request.headers.get('origin');
    if ((change || origin) && origin !== options.origin) throw new HttpError('forbidden');
    if (signing) return next();
    if (!raw || !/^[a-f0-9]{64}$/.test(raw)) {
      if (leaving) return next();
      throw new HttpError('unauthenticated');
    }
    const digest = sha256Hex(raw);
    const found = await runtime.operation(request, (op) => db.session(digest, op));
    if (!found) {
      if (leaving) return next();
      throw new HttpError('unauthenticated');
    }
    const csrf = sha256Hex('csrf/' + raw);
    if (change && request.headers.get('x-csrf-token') !== csrf) throw new HttpError('forbidden');
    const { member } = found;
    if (member.must_change && route !== session && route !== '/v1/console/password')
      throw new HttpError('forbidden');
    const project = request.headers.get('x-project-id') ?? '';
    const staff = {
      actor: 'member:' + member.id,
      scopeRevision: options.source === 'database' ? configuration.revision : undefined,
      days: configuration.retention.audit_days,
      csrf,
      member,
      project,
      identity: staffAccount(configuration, member, project),
      expires: found.expires_at,
    };
    attachStaff(request, staff);
    const admin = route.startsWith('/v1/admin/');
    if (admin && route.includes(':id') && new URL(request.url).pathname.split('/')[4] !== project)
      throw new HttpError('forbidden');
    if (admin && change) {
      if (options.source !== 'database') throw new HttpError('forbidden');
      if (request.headers.get('if-match') !== '"' + configuration.revision + '"')
        throw new HttpError('config_conflict');
    }
    if (
      !route.startsWith('/v1/console/') &&
      !route.startsWith('/v1/monitoring/') &&
      !route.startsWith('/v1/boards') &&
      !admin &&
      change
    )
      await runtime.operation(
        request,
        (op) =>
          db.record(
            staff,
            request.method + ' ' + route,
            staff.identity?.project.id ?? null,
            'requested',
            op,
          ),
        true,
      );
    await next();
    if (admin && c.res.ok)
      c.res.headers.set(
        'etag',
        '"' + (change ? configuration.revision + 1 : configuration.revision) + '"',
      );
  });
  app.post(session, async (c) => {
    const req = c.req.raw;
    const { configuration } = runtime.context(req);
    const body = parse(
      z.strictObject({
        login: loginName,
        password: z.string().min(1).max(256),
        totp_code: z
          .string()
          .regex(/^\d{6}$/)
          .optional(),
        recovery_code: z.string().min(6).max(32).optional(),
      }),
      await runtime.readJson(req, 4096),
    );
    throttle(configuration, 'login:' + body.login, 1, 1 / 10, 6);
    throttle(configuration, 'remote:' + (getRequestRemoteAddress(req) ?? 'local'), 1, 2, 30);
    const found = await runtime.operation(req, (op) => db.credentials(body.login, op));
    const good = await passwordWork(() => matches(body.password, found?.digest));
    const days = configuration.retention.audit_days;
    if (!good || !found) {
      await runtime.operation(
        req,
        (op) => db.record({ days, actor: 'guest' }, 'login', null, 'denied', op),
        true,
      );
      throw new HttpError('unauthenticated');
    }
    const { member } = found;
    if (db.getTotp) {
      const totp = await runtime.operation(req, (op) => db.getTotp!(member.id, op));
      if (totp?.enabled) {
        let mfaOk = false;
        if (body.totp_code && db.consumeTotpStep) {
          const check = verifyTotpCode(totp.secret, body.totp_code, runtime.now(), {
            lastUsedStep: totp.last_used_step,
          });
          if (check.valid && check.step !== undefined) {
            mfaOk = await runtime.operation(
              req,
              (op) => db.consumeTotpStep!(member.id, check.step!, op),
              true,
            );
          }
        } else if (body.recovery_code && db.consumeRecoveryHash) {
          mfaOk = await runtime.operation(
            req,
            (op) => db.consumeRecoveryHash!(member.id, hashRecoveryCode(body.recovery_code!), op),
            true,
          );
        }
        if (!mfaOk) {
          await runtime.operation(
            req,
            (op) =>
              db.record({ days, actor: 'member:' + member.id }, 'login:mfa', null, 'denied', op),
            true,
          );
          throw new HttpError('unauthenticated');
        }
      }
    }
    const raw = randomBytes(32).toString('hex');
    const expires = new Date(runtime.now() + 8 * 3600000).toISOString();
    await runtime.operation(req, (op) => db.login(member, sha256Hex(raw), expires, days, op), true);
    return jsonResponse(
      profile(req, {
        member,
        actor: 'member:' + member.id,
        project: '',
        days,
        expires,
        csrf: sha256Hex('csrf/' + raw),
      }),
      200,
      { 'set-cookie': cookie(raw) },
    );
  });
  app.get(session, (c) => jsonResponse(profile(c.req.raw, requireStaff(c.req.raw))));
  app.delete(session, async (c) => {
    const req = c.req.raw;
    const token = req.headers
      .get('cookie')
      ?.split(';')
      .map((k) => k.trim())
      .find((k) => k.startsWith(name + '='))
      ?.slice(name.length + 1);
    if (token) await runtime.operation(req, (op) => db.logout(sha256Hex(token), op), true);
    return new Response(null, { status: 204, headers: { 'set-cookie': cookie('') } });
  });
  app.post('/v1/console/password', async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req);
    const body = parse(
      z.strictObject({ current: z.string().max(256), password }),
      await runtime.readJson(req, 4096),
    );
    throttle(runtime.context(req).configuration, staff.actor, 1, 1 / 10, 5);
    const found = await runtime.operation(req, (op) => db.credentials(staff.member.login, op));
    const digest = await passwordWork(async () => {
      if (!(await matches(body.current, found?.digest)) || body.current === body.password)
        throw new HttpError('invalid_request');
      return hashPassword(body.password);
    });
    await runtime.operation(
      req,
      (op) => db.update(staff.member.id, staff.member.version, { digest, reset: false }, staff, op),
      true,
    );
    return new Response(null, { status: 204, headers: { 'set-cookie': cookie('') } });
  });
  app.get('/v1/console/health', async (c) => {
    requireStaff(c.req.raw, true);
    const snapshot = await runtime.operation(c.req.raw, (op) => health(options, op.signal));
    const recordFlag = new URL(c.req.raw.url).searchParams.get('record') === 'true';
    if (recordFlag && db.recordHealthSamples) {
      const days = runtime.context(c.req.raw).configuration.retention.audit_days;
      await runtime.operation(
        c.req.raw,
        (op) =>
          db.recordHealthSamples!(
            snapshot.instances.map((inst) => ({
              probe_name: inst.name,
              role: inst.role,
              sampled_at: snapshot.checked_at,
              live: Boolean(inst.live),
              ready: Boolean(inst.ready),
              revision: typeof inst.revision === 'number' ? inst.revision : null,
              metrics: Array.isArray(inst.metrics) ? inst.metrics : [],
            })),
            days,
            op,
          ),
        true,
      );
    }
    return jsonResponse(snapshot);
  });
  app.get('/v1/console/health/history', async (c) => {
    requireStaff(c.req.raw, true);
    if (!db.listHealthSamples) throw new HttpError('storage_unavailable');
    const input = parse(
      z.strictObject({
        probe_name: filter,
        from: instant.optional(),
        to: instant.optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      }),
      search(c.req.raw),
    );
    const items = await runtime.operation(c.req.raw, (op) => db.listHealthSamples!(input, op));
    return jsonResponse({ items });
  });
  app.post('/v1/console/totp/setup', async (c) => {
    const staff = requireStaff(c.req.raw);
    if (!db.saveTotp) throw new HttpError('storage_unavailable');
    const secret = generateTotpSecret();
    const recovery = generateRecoveryCodes(8);
    await runtime.operation(
      c.req.raw,
      (op) =>
        db.saveTotp!(
          staff.member.id,
          { secret, enabled: false, recovery_hashes: recovery.hashes },
          staff,
          op,
        ),
      true,
    );
    const uri = `otpauth://totp/OneAster%20Telemetry:${encodeURIComponent(staff.member.login)}?secret=${secret}&issuer=OneAster%20Telemetry`;
    return jsonResponse({ secret, otpauth_uri: uri, recovery_codes: recovery.plaintext });
  });
  app.post('/v1/console/totp/enable', async (c) => {
    const req = c.req.raw;
    const staff = requireStaff(req);
    if (!db.getTotp || !db.saveTotp || !db.consumeTotpStep)
      throw new HttpError('storage_unavailable');
    const body = parse(
      z.strictObject({ code: z.string().regex(/^\d{6}$/) }),
      await runtime.readJson(req, 1024),
    );
    const existing = await runtime.operation(req, (op) => db.getTotp!(staff.member.id, op));
    if (!existing) throw new HttpError('invalid_request');
    const check = verifyTotpCode(existing.secret, body.code, runtime.now());
    if (!check.valid || check.step === undefined) throw new HttpError('invalid_request');
    await runtime.operation(
      req,
      (op) =>
        db.saveTotp!(
          staff.member.id,
          { secret: existing.secret, enabled: true, recovery_hashes: existing.recovery_hashes },
          staff,
          op,
        ),
      true,
    );
    await runtime.operation(
      req,
      (op) => db.consumeTotpStep!(staff.member.id, check.step!, op),
      true,
    );
    return jsonResponse({ enabled: true });
  });
  app.post('/v1/console/totp/disable', async (c) => {
    const req = c.req.raw;
    const staff = requireStaff(req);
    if (!db.disableTotp) throw new HttpError('storage_unavailable');
    await runtime.operation(req, (op) => db.disableTotp!(staff.member.id, staff, op), true);
    return new Response(null, { status: 204, headers: { 'set-cookie': cookie('') } });
  });
  app.post('/v1/console/oidc/start', async (c) => {
    const req = c.req.raw;
    if (!options.oidc || !db.saveOidcState) throw new HttpError('forbidden');
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const pkce = generatePkcePair();
    const expiresAt = new Date(runtime.now() + 10 * 60_000).toISOString();
    await runtime.operation(
      req,
      (op) =>
        db.saveOidcState!(
          {
            state_hash: sha256Hex(state),
            provider: options.oidc!.provider,
            nonce,
            code_verifier: pkce.verifier,
            redirect_uri: options.oidc!.redirectUri,
            expires_at: expiresAt,
          },
          op,
        ),
      true,
    );
    const authUrl = new URL(options.oidc.authorizationUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', options.oidc.clientId);
    authUrl.searchParams.set('redirect_uri', options.oidc.redirectUri);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    return jsonResponse({ state, nonce, authorization_url: authUrl.href });
  });
  app.post('/v1/console/oidc/callback', async (c) => {
    const req = c.req.raw;
    if (!options.oidc || !db.consumeOidcState || !db.findMemberByIdentity)
      throw new HttpError('forbidden');
    const body = parse(
      z.strictObject({
        state: z.string().min(8).max(256),
        nonce: z.string().min(8).max(256),
        code: z.string().min(1).max(1024),
      }),
      await runtime.readJson(req, 4096),
    );
    const consumed = await runtime.operation(
      req,
      (op) => db.consumeOidcState!(sha256Hex(body.state), body.nonce, op),
      true,
    );
    if (!consumed) throw new HttpError('unauthenticated');
    let identityInfo: { subject: string; nonce: string };
    try {
      identityInfo = await options.oidc.exchangeCode({
        code: body.code,
        codeVerifier: consumed.code_verifier,
        nonce: consumed.nonce,
        redirectUri: consumed.redirect_uri,
      });
    } catch {
      throw new HttpError('unauthenticated');
    }
    if (identityInfo.nonce !== consumed.nonce) throw new HttpError('unauthenticated');
    const member = await runtime.operation(req, (op) =>
      db.findMemberByIdentity!(consumed.provider, identityInfo.subject, op),
    );
    if (!member) throw new HttpError('unauthenticated');
    const days = runtime.context(req).configuration.retention.audit_days;
    const raw = randomBytes(32).toString('hex');
    const expires = new Date(runtime.now() + 8 * 3600000).toISOString();
    await runtime.operation(req, (op) => db.login(member, sha256Hex(raw), expires, days, op), true);
    return jsonResponse(
      profile(req, {
        member,
        actor: 'member:' + member.id,
        project: '',
        days,
        expires,
        csrf: sha256Hex('csrf/' + raw),
      }),
      200,
      { 'set-cookie': cookie(raw) },
    );
  });
  app.post('/v1/console/identities', async (c) => {
    const req = c.req.raw;
    const staff = requireStaff(req, true);
    if (!db.linkIdentity) throw new HttpError('storage_unavailable');
    const body = parse(
      z.strictObject({
        provider: z.string().min(1).max(64),
        subject: z.string().min(1).max(256),
        member_id: z.uuid(),
      }),
      await runtime.readJson(req, 2048),
    );
    await runtime.operation(
      req,
      (op) => db.linkIdentity!(body.provider, body.subject, body.member_id, staff, op),
      true,
    );
    return jsonResponse({ linked: true }, 201);
  });
  app.get('/v1/projects/:id/onboarding-status', async (c) => {
    const req = c.req.raw;
    const staff = requireStaff(req);
    if (!db.onboardingStatus) throw new HttpError('storage_unavailable');
    const projectId = parse(z.uuid(), c.req.param('id'));
    const q = parse(z.strictObject({ environment: z.string().min(1).max(32) }), search(req));
    const configuration = runtime.context(req).configuration;
    const identity = staffAccount(configuration, staff.member, projectId);
    if (!identity || !identity.environments.has(q.environment)) throw new HttpError('forbidden');
    const status = await runtime.operation(req, (op) =>
      db.onboardingStatus!(
        {
          projectId,
          environment: q.environment,
          allowedServices: identity.sortedServices,
          allowedKinds: ['event', 'error', 'span'],
          actorKeyId: identity.account.key_id,
          requestId: 'onboarding',
          queryDigest: sha256Hex(projectId + ':' + q.environment),
          auditRetentionDays: configuration.retention.audit_days,
        },
        op,
      ),
    );
    return jsonResponse(status);
  });
  app.get('/v1/analytics/sql/schema', (c) => {
    const req = c.req.raw;
    const staff = requireStaff(req);
    const identity = staff.identity;
    if (!identity || !identity.permissions.has('run:sql')) throw new HttpError('forbidden');
    const relations = allowedSqlRelations({
      allowErrors: identity.permissions.has('read:errors'),
      allowTraces: identity.permissions.has('read:traces'),
    });
    return jsonResponse({ tables: relations });
  });
  const members = '/v1/console/members';
  app.get(members, async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req, true);
    const input = parse(
      z.strictObject({
        ...pageFields,
        query: filter,
        state: z.enum(['active', 'disabled']).optional(),
      }),
      search(req),
    );
    const page = pageFor(runtime.cursorKeys, runtime.now, [members, staff.actor], input);
    return jsonResponse(
      page.wrap(
        await runtime.operation(req, (op) => db.members({ ...input, offset: page.offset }, op)),
      ),
    );
  });
  app.post(members, async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req, true);
    const input = parse(memberForm, await runtime.readJson(req));
    validateGrants(input, runtime.context(req).configuration);
    const temporary_password = randomBytes(20).toString('base64url');
    const digest = await passwordWork(() => hashPassword(temporary_password));
    const member = await runtime.operation(
      req,
      (op) => db.create({ ...input, digest }, staff, op),
      true,
    );
    return jsonResponse({ member, temporary_password }, 201);
  });
  app.patch(members + '/:id', async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req, true);
    const { version: v, ...input } = parse(
      settings.extend({ version }),
      await runtime.readJson(req),
    );
    const id = parse(z.uuid(), c.req.param('id'));
    validateGrants(input, runtime.context(req).configuration);
    return jsonResponse(
      await runtime.operation(req, (op) => db.update(id, v, input, staff, op), true),
    );
  });
  app.post(members + '/:id/reset-password', async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req, true);
    const { version: v } = parse(z.strictObject({ version }), await runtime.readJson(req));
    const id = parse(z.uuid(), c.req.param('id'));
    const temporary_password = randomBytes(20).toString('base64url');
    const digest = await passwordWork(() => hashPassword(temporary_password));
    const member = await runtime.operation(
      req,
      (op) => db.update(id, v, { digest, reset: true }, staff, op),
      true,
    );
    return jsonResponse({ member, temporary_password });
  });
  app.get('/v1/console/audit', async (c) => {
    const req = c.req.raw,
      staff = requireStaff(req, true);
    if (!staff.member.can_audit) throw new HttpError('forbidden');
    const input = parse(
      z.strictObject({
        ...pageFields,
        from: instant,
        to: instant,
        source: filter,
        actor: filter,
        action: filter,
        project: filter,
        result: filter,
      }),
      search(req),
    );
    const diff = Date.parse(input.to) - Date.parse(input.from);
    if (diff <= 0 || diff > 90 * 86400000) throw new HttpError('invalid_request');
    const page = pageFor(runtime.cursorKeys, runtime.now, ['audit', staff.actor], input);
    return jsonResponse(
      page.wrap(
        await runtime.operation(req, (op) => db.audit({ ...input, offset: page.offset }, op)),
      ),
    );
  });
  app.get('/v1/console/connections', async (c) => {
    const req = c.req.raw,
      staff = owner(req),
      identity = staff.identity!;
    const { environment } = parse(
      z.strictObject({ environment: z.string().min(1).max(32) }),
      c.req.query(),
    );
    if (
      !identity.environments.has(environment) ||
      (!staff.member.platform && !identity.permissions.has('admin:control'))
    )
      throw new HttpError('forbidden');
    const kinds = (
      [
        ['event', 'read:events'],
        ['error', 'read:errors'],
        ['log', 'read:logs'],
        ['span', 'read:traces'],
      ] as const
    )
      .filter(([, p]) => identity.permissions.has(p))
      .map(([k]) => k);
    const data = await runtime.operation(req, (op) =>
      db.connections(
        {
          project: staff.project,
          environment,
          services: identity.sortedServices,
          kinds,
          readers:
            staff.member.platform && staff.member.can_audit
              ? identity.project.service_accounts
                  .filter(
                    (a) =>
                      a.environments.includes(environment) &&
                      !a.permissions.some((p) => p.startsWith('write:')),
                  )
                  .map((a) => ({ id: a.key_id, since: a.issued_at }))
              : [],
        },
        op,
      ),
    );
    const byRef = new Map<string, string>();
    for (const k of identity.project.browser_keys)
      if (k.environment === environment)
        byRef.set(credentialRef('browser', k.key, k.issued_at), k.key);
    for (const a of identity.project.service_accounts)
      if (a.environments.includes(environment))
        byRef.set(credentialRef('server', a.key_id, a.issued_at), a.key_id);
    return jsonResponse({
      kinds,
      services: data.services,
      receipts: data.receipts.flatMap((r) =>
        byRef.has(r.credential) ? [{ ...r, credential: byRef.get(r.credential) }] : [],
      ),
      queries: data.queries,
    });
  });
  const boards = '/v1/boards';
  function owner(req: Request) {
    const staff = requireStaff(req);
    if (!staff.identity) throw new HttpError('forbidden');
    return staff;
  }
  function boardAccess(s: Staff) {
    const identity = s.identity!;
    return {
      actor: s.actor,
      project: s.project,
      services: identity.sortedServices,
      environments: identity.permissions.has('read:events') ? [...identity.environments] : [],
    };
  }
  app.post(boards + '/:id/favorite', async (c) => {
    const req = c.req.raw,
      s = owner(req);
    const id = parse(z.uuid(), c.req.param('id'));
    const { favorite } = parse(
      z.strictObject({ favorite: z.boolean() }),
      await runtime.readJson(req),
    );
    await runtime.operation(req, (op) => db.favoriteBoard(boardAccess(s), id, favorite, op), true);
    return jsonResponse({ id, favorite });
  });
  for (const detail of [false, true]) {
    const path = detail ? boards + '/:id' : boards;
    app.get(path, async (c) => {
      const req = c.req.raw,
        s = owner(req);
      const id = detail ? parse(z.uuid(), c.req.param('id')) : undefined;
      const input = parse(
        z.strictObject({
          ...pageFields,
          q: filter,
          visibility: z.enum(['private', 'project']).optional(),
          favorite: z.literal('true').optional(),
          reports: z.string().min(1).max(32).optional(),
        }),
        search(req),
      );
      const page = pageFor(runtime.cursorKeys, runtime.now, [path, boardAccess(s)], input);
      const rows = await runtime.operation(req, (op) =>
        db.boards(
          boardAccess(s),
          id,
          {
            ...page,
            query: input.q,
            visibility: input.visibility,
            favorite: input.favorite,
            reports: input.reports,
          },
          op,
        ),
      );
      if (id && !rows.length) throw new HttpError('not_found');
      return jsonResponse(id ? rows[0] : page.wrap(rows));
    });
  }
  async function save(req: Request, key?: string) {
    const staff = owner(req);
    const id = key ? parse(z.uuid(), key) : undefined;
    const rev = id
      ? parse(
          z.coerce.number().int().positive(),
          req.headers.get('if-match')?.replace(/^"(\d+)"$/, '$1'),
        )
      : undefined;
    const body = req.method === 'DELETE' ? null : parse(boardSchema, await runtime.readJson(req));
    if (body?.environment && !boardAccess(staff).environments.includes(body.environment))
      throw new HttpError('forbidden');
    if (body?.service && !staff.identity!.services.has(body.service))
      throw new HttpError('forbidden');
    for (const panel of body?.panels ?? []) {
      if ('operating' in panel) {
        const active = definitions(
          staff.identity!.project,
          body!.environment!,
          panel.operating.definition_version,
        );
        const goal = panel.operating.goal;
        if (
          goal &&
          !active.goals.some((g) => g.key === goal && staff.identity!.services.has(g.service))
        )
          throw new HttpError('forbidden');
      }
      if (
        panel.metric === 'funnel' &&
        panel.analysis.steps.some(
          (step) => step.service && !staff.identity!.services.has(step.service),
        )
      )
        throw new HttpError('forbidden');
    }
    const item = await runtime.operation(
      req,
      (op) => db!.saveBoard(staff.project, staff, id, rev, body, op),
      true,
    );
    return body ? jsonResponse(item, id ? 200 : 201) : new Response(null, { status: 204 });
  }
  app.post(boards, (c) => save(c.req.raw));
  app.patch(boards + '/:id', (c) => save(c.req.raw, c.req.param('id')));
  app.delete(boards + '/:id', (c) => save(c.req.raw, c.req.param('id')));
}
