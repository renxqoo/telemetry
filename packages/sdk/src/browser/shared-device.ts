import type { BrowserClient } from '../types.js';

interface Identity {
  deviceId: string | null;
  userId?: string;
}

interface Snapshot extends Identity {
  detached: boolean;
}

export function sharedDevice(deviceCookie: string) {
  const prefix = `${deviceCookie}=`;
  const matches = document.cookie.split(/;\s*/).filter((pair) => pair.startsWith(prefix));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(prefix.length);
  return /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function restore(sessionKey: string): Snapshot | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null');
    if (typeof value?.detached !== 'boolean') return null;
    if (value.deviceId !== null && typeof value.deviceId !== 'string') return null;
    if (value.userId !== undefined && typeof value.userId !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}

function signedDevice(signedDeviceKey: string) {
  try {
    return localStorage.getItem(signedDeviceKey);
  } catch {
    return null;
  }
}

function transition(
  previous: Snapshot | null,
  { deviceId, userId }: Identity,
  previouslySigned: boolean,
) {
  const changed = previous ? previous.deviceId !== deviceId : false;
  const switched = !!previous?.userId && previous.userId !== userId;
  const detached = !changed && previous?.detached === true;
  return {
    reset: changed || switched || (detached ? !!userId : previouslySigned),
    detached: !userId && !!deviceId && (detached || previouslySigned || (switched && !changed)),
  };
}

export function createBrowserIdentity(scope: string) {
  const sessionKey = scope + '_identity';
  const signedDeviceKey = scope + '_signed_device';
  let previous: Snapshot | null | undefined;
  return (client: BrowserClient, identity: Identity) => {
    if (previous === undefined) previous = restore(sessionKey);
    const { deviceId, userId } = identity;
    const sdkDevice = client.getIdentity().deviceId;
    const previouslySigned = !userId && signedDevice(signedDeviceKey) === (deviceId ?? sdkDevice);
    const { reset, detached } = transition(previous, identity, previouslySigned);
    if (reset) client.reset({ resetDevice: !userId });
    client.identify(userId ?? null);
    if (
      previous?.deviceId !== deviceId ||
      previous.userId !== userId ||
      previous.detached !== detached
    ) {
      previous = { deviceId, userId, detached };
      const signed = deviceId ?? sdkDevice;
      if (userId && signed) {
        try {
          localStorage.setItem(signedDeviceKey, signed);
        } catch {}
      }
      try {
        sessionStorage.setItem(sessionKey, JSON.stringify(previous));
      } catch {}
    }
    const current = client.getIdentity();
    if (!detached && deviceId) current.deviceId = deviceId;
    return { identity: current, detached, reset };
  };
}
