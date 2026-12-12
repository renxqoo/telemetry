import { utf8Bytes } from '../../protocol/src/index.js';
import type { ProfileMutationRequest } from '../../protocol/src/types.js';
import { configuration } from './config.js';
import { createClient } from './core.js';
import { forwardLogs, registerClient } from './adapters.js';
import { safeProperties, sanitizeProfileIncrement, sanitizeProfileUnset } from './normalize.js';
import { sendProfileMutation } from './transport.js';
import type { ServerClient, ServerOptions, TrackProperties } from './types.js';

type ProfilePatch = Omit<
  ProfileMutationRequest,
  'schema_version' | 'environment' | 'service' | 'user_id'
>;

export function createServerClient(options: ServerOptions): ServerClient {
  const config = configuration(options, 'server');
  const internal = createClient(config);
  let profileLifetime = new AbortController();
  internal.onClose(() => profileLifetime.abort());

  async function mutateProfile(
    userId: string,
    prepare: () => ProfilePatch | null,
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
    const { signal } = profileLifetime;
    let patch: ProfilePatch | null;
    try {
      patch = prepare();
    } catch {
      return false;
    }
    if (!patch || signal.aborted) return false;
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
      signal,
      config.debug === 'dry_run',
      config.compression,
    );
  }

  function profileProperties(userId: string, properties: TrackProperties, once: boolean) {
    return mutateProfile(userId, () => {
      const sanitized = safeProperties(properties, {}, 'standard', config.redactKeys);
      if (!sanitized || !Object.keys(sanitized.properties).length) return null;
      return once ? { set_once: sanitized.properties } : { set: sanitized.properties };
    });
  }

  const client: ServerClient = {
    ...forwardLogs(() => internal),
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
    setEnabled(enabled) {
      internal.setEnabled(enabled);
      if (!internal.isEnabled()) profileLifetime.abort();
      else if (profileLifetime.signal.aborted) profileLifetime = new AbortController();
    },
    isEnabled: internal.isEnabled,
    profileSet(userId, properties) {
      return profileProperties(userId, properties, false);
    },
    profileSetOnce(userId, properties) {
      return profileProperties(userId, properties, true);
    },
    profileIncrement(userId, deltas) {
      return mutateProfile(userId, () => {
        const increment = sanitizeProfileIncrement(deltas);
        return increment ? { increment } : null;
      });
    },
    profileUnset(userId, keys) {
      return mutateProfile(userId, () => {
        const unset = sanitizeProfileUnset(keys);
        return unset ? { unset } : null;
      });
    },
  };
  registerClient(client, internal);
  return client;
}
