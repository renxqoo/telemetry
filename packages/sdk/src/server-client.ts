import { utf8Bytes } from '../../protocol/src/index.js';
import type { ProfileMutationRequest } from '../../protocol/src/types.js';
import { configuration } from './config.js';
import { createClient } from './core.js';
import { registerClient } from './adapters.js';
import { safeProperties } from './normalize.js';
import { sendProfileMutation } from './transport.js';
import type { ServerClient, ServerOptions, TrackProperties } from './types.js';

export function createServerClient(options: ServerOptions): ServerClient {
  const config = configuration(options, 'server');
  const internal = createClient(config);

  async function mutateProfile(
    userId: string,
    patch: Omit<ProfileMutationRequest, 'schema_version' | 'environment' | 'service' | 'user_id'>,
  ): Promise<boolean> {
    if (
      !internal.isEnabled() ||
      !config.profileEndpoints.length ||
      typeof userId !== 'string' ||
      !userId ||
      userId.includes('\0') ||
      utf8Bytes(userId) > 128
    )
      return false;
    const mutation: ProfileMutationRequest = {
      schema_version: '1',
      environment: config.envelope.environment,
      service: config.envelope.service,
      user_id: userId,
      ...patch,
    };
    return sendProfileMutation(
      config.transport,
      config.profileEndpoints,
      mutation,
      config.token,
      config.limits.requestTimeoutMs,
      config.debug === 'dry_run',
      config.compression,
    );
  }

  const client: ServerClient = {
    track: internal.track,
    captureError: internal.captureError,
    registerProperties: internal.registerProperties,
    unregisterProperty: internal.unregisterProperty,
    getRegisteredProperties: internal.getRegisteredProperties,
    trackTimerStart: internal.trackTimerStart,
    trackTimerPause: internal.trackTimerPause,
    trackTimerResume: internal.trackTimerResume,
    trackTimerEnd: internal.trackTimerEnd,
    flush: internal.flush,
    close: internal.close,
    getDiagnostics: internal.getDiagnostics,
    setEnabled: internal.setEnabled,
    isEnabled: internal.isEnabled,
    async profileSet(userId: string, properties: TrackProperties): Promise<boolean> {
      const sanitized = safeProperties(properties, {}, 'standard', config.redactKeys);
      if (!sanitized || !Object.keys(sanitized.properties).length) return false;
      return mutateProfile(userId, { set: sanitized.properties });
    },
    async profileSetOnce(userId: string, properties: TrackProperties): Promise<boolean> {
      const sanitized = safeProperties(properties, {}, 'standard', config.redactKeys);
      if (!sanitized || !Object.keys(sanitized.properties).length) return false;
      return mutateProfile(userId, { set_once: sanitized.properties });
    },
    async profileIncrement(
      userId: string,
      deltas: Readonly<Record<string, number>>,
    ): Promise<boolean> {
      const valid: Record<string, number> = {};
      for (const [k, v] of Object.entries(deltas)) {
        if (
          k &&
          k !== '__proto__' &&
          !k.includes('\0') &&
          utf8Bytes(k) <= 128 &&
          typeof v === 'number' &&
          Number.isFinite(v)
        ) {
          valid[k] = v;
        }
      }
      if (!Object.keys(valid).length) return false;
      return mutateProfile(userId, { increment: valid });
    },
    async profileUnset(userId: string, keys: readonly string[]): Promise<boolean> {
      const valid = keys.filter(
        (k) =>
          typeof k === 'string' &&
          k &&
          k !== '__proto__' &&
          !k.includes('\0') &&
          utf8Bytes(k) <= 128,
      );
      if (!valid.length) return false;
      return mutateProfile(userId, { unset: valid });
    },
  };
  registerClient(client, internal);
  return client;
}
