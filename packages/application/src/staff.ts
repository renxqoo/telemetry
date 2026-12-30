import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { CompiledAccount, Configuration } from './config.js';
import type { Member, StaffRequest } from '../../storage-contract/src/console.js';
import { HttpError } from './errors.js';
import { authenticateAccount } from './security.js';
import { z } from 'zod';

export const staffPermissions = [
  'read:events',
  'read:errors',
  'read:traces',
  'read:logs',
  'read:journeys',
  'read:replays',
  'delete:replays',
  'admin:control',
  'manage:issues',
  'manage:alerts',
  'manage:sourcemaps',
  'run:sql',
  'export:csv',
] as const;
const list = z.array(z.string().min(1).max(64)).min(1).max(512);
export const settings = z.strictObject({
  display_name: z.string().trim().min(1).max(100),
  platform: z.boolean(),
  can_audit: z.boolean().default(false),
  disabled: z.boolean(),
  grants: z
    .array(
      z.strictObject({
        project_id: z.uuid(),
        services: list,
        environments: list,
        permissions: z.array(z.enum(staffPermissions)).min(1).max(staffPermissions.length),
      }),
    )
    .max(256),
});
export const loginName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._@-]{1,95}$/);
export const password = z.string().min(12).max(256);

export function validateGrants(input: z.infer<typeof settings>, configuration: Configuration) {
  const seen = new Set<string>();
  for (const grant of input.grants) {
    const project = configuration.projects.find((p) => p.id === grant.project_id);
    if (
      !project ||
      seen.has(grant.project_id) ||
      grant.environments.some((v) => !project.environments.includes(v)) ||
      grant.services.some((v) => !project.services.includes(v)) ||
      (grant.permissions.includes('admin:control') &&
        (!project.services.every((v) => grant.services.includes(v)) ||
          !project.environments.every((v) => grant.environments.includes(v))))
    )
      throw new HttpError('invalid_request');
    seen.add(grant.project_id);
  }
}
function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 64, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}
export async function hashPassword(value: string) {
  const salt = randomBytes(24).toString('hex');
  return salt + ':' + (await derive(value, salt)).toString('hex');
}
export async function matches(value: string, digest?: string) {
  const [salt, expected] = digest?.split(':') ?? [];
  const actual = await derive(value, salt ?? randomBytes(24).toString('hex'));
  return (
    !!expected && expected.length === 128 && timingSafeEqual(actual, Buffer.from(expected, 'hex'))
  );
}
export function staffAccount(
  configuration: Configuration,
  member: Member,
  projectId: string,
): CompiledAccount | undefined {
  const project = configuration.projects.find((p) => p.id === projectId);
  const grant = member.grants.find((g) => g.project_id === projectId);
  if (!project || !grant || member.disabled || member.must_change) return;
  const services = project.services.filter((v) => grant.services.includes(v));
  const environments = project.environments.filter((v) => grant.environments.includes(v));
  if (!services.length || !environments.length) return;
  const permissions = grant.permissions.filter(
    (v) =>
      v !== 'admin:control' ||
      (project.services.length === services.length &&
        project.environments.length === environments.length),
  );
  const account = {
    key_id: 'member:' + member.id,
    services,
    environments,
    permissions: permissions.filter(
      (v): v is CompiledAccount['account']['permissions'][number] =>
        v !== 'run:sql' && v !== 'export:csv',
    ),
  };
  return {
    memberVersion: member.version,
    project,
    account,
    services: new Set(services),
    sortedServices: [...services].sort(),
    environments: new Set(environments),
    permissions: new Set(permissions),
  };
}
export interface Staff extends StaffRequest {
  identity?: CompiledAccount;
  member: Member;
  project: string;
  csrf: string;
  expires: string;
}
const identities = new WeakMap<Request, Staff>();
export function attachStaff(request: Request, staff: Staff) {
  identities.set(request, staff);
}
export function staffFor(request: Request) {
  return identities.get(request);
}
export function requireStaff(request: Request, platform = false) {
  const staff = staffFor(request);
  if (!staff) throw new HttpError('unauthenticated');
  if (platform && !staff.member.platform) throw new HttpError('forbidden');
  return staff;
}
export function queryAccount(configuration: Configuration, request: Request) {
  const staff = staffFor(request);
  if (!staff)
    return authenticateAccount(configuration, request.headers.get('authorization') ?? undefined);
  if (!staff.identity) throw new HttpError('forbidden');
  return staff.identity;
}
