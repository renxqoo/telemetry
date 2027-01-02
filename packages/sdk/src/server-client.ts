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

export function createDeviceQueue() {
  const pending = new Map<string, () => Promise<unknown>>();
  return function enqueue<T>(
    device: string,
    work: () => Promise<T>,
    after?: (run: () => Promise<void>) => void,
  ) {
    const previous = pending.get(device);
    let result: Promise<T> | undefined;
    function run() {
      return (result ??= Promise.resolve()
        .then(previous)
        .then(work, work)
        .finally(() => {
          if (pending.get(device) === run) pending.delete(device);
        }));
    }
    after?.(async () => {
      await run();
    });
    pending.set(device, run);
    return run;
  };
}

export function createServerClient(options: ServerOptions): ServerClient {
  const enqueue = createDeviceQueue();
  const config = configuration(options, 'server');
  const internal = createClient(config);
  let profileLifetime = new AbortController();
  internal.onClose(() => profileLifetime.abort());

  async function mutateProfile(
    userId: string,
    prepare: () => ProfilePatch | null,
    idempotencyKey?: string,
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
    const send = async () =>
      (await sendProfileMutation(config, mutation, signal, idempotencyKey)) === true;
    return mutation.device_id ? enqueue(mutation.device_id, send)() : send();
  }

  function profileProperties(userId: string, properties: TrackProperties, once: boolean) {
    return mutateProfile(userId, () => {
      const sanitized = safeProperties(
        properties,
        {},
        { mode: 'standard', redactKeys: config.redactKeys },
        'profile',
      );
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
    bindDevice(userId, deviceId, idempotencyKey) {
      return mutateProfile(
        userId,
        () => ({ device_id: deviceId }),
        idempotencyKey ?? crypto.randomUUID(),
      );
    },
    unlinkDevice(userId, deviceId, idempotencyKey) {
      return mutateProfile(
        userId,
        () => ({ device_id: deviceId, unlink: true }),
        idempotencyKey ?? crypto.randomUUID(),
      );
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
