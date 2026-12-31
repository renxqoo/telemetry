import { parseProfileMutation } from '../../protocol/src/index.js';
import type { ProfileMutationRequest } from '../../protocol/src/types.js';
import { configuration } from './config.js';
import { createClient } from './core.js';
import { forwardLogs, registerClient } from './adapters.js';
import { safeProperties } from './normalize.js';
import { sendProfileMutation } from './transport.js';
import type { ServerClient, ServerOptions, TrackProperties } from './types.js';

type ProfilePatch = Pick<
  ProfileMutationRequest,
  'set' | 'set_once' | 'increment' | 'device_id' | 'unlink'
> & {
  unset?: readonly string[];
};

export function createServerClient(options: ServerOptions): ServerClient {
  const config = configuration(options, 'server');
  const internal = createClient(config);
  let profileLifetime = new AbortController();
  internal.onClose(() => profileLifetime.abort());

  async function mutateProfile(
    userId: string,
    prepare: () => ProfilePatch | null,
  ): Promise<boolean> {
    if (!internal.isEnabled() || !config.profileEndpoints.length) return false;
    const { signal } = profileLifetime;
    let mutation: ProfileMutationRequest;
    try {
      const patch = prepare();
      if (!patch) return false;
      mutation = parseProfileMutation({
        schema_version: '1',
        environment: config.envelope.environment,
        service: config.envelope.service,
        user_id: userId,
        ...patch,
      });
      if (mutation.unset) mutation.unset = [...new Set(mutation.unset)];
    } catch {
      return false;
    }
    if (signal.aborted) return false;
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
    bindDevice(userId, deviceId) {
      return mutateProfile(userId, () => ({ device_id: deviceId }));
    },
    unlinkDevice(userId, deviceId) {
      return mutateProfile(userId, () => ({ device_id: deviceId, unlink: true }));
    },
    profileSet(userId, properties) {
      return profileProperties(userId, properties, false);
    },
    profileSetOnce(userId, properties) {
      return profileProperties(userId, properties, true);
    },
    profileIncrement(userId, deltas) {
      return mutateProfile(userId, () => ({ increment: deltas }));
    },
    profileUnset(userId, keys) {
      return mutateProfile(userId, () => ({ unset: keys }));
    },
  };
  registerClient(client, internal);
  return client;
}
