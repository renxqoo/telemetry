export const navigationClockMetric = 'oneaster-clock';

const maximumUncertaintyMs = 1000;
const clockKey = Symbol.for('oneaster.telemetry.event-clock.v1');

function navigationOrigin() {
  const [navigation, duplicate] = performance.getEntriesByType(
    'navigation',
  ) as PerformanceNavigationTiming[];
  if (
    !navigation ||
    duplicate ||
    new URL(navigation.name).origin !== window.location.origin ||
    !(navigation.transferSize > 0) ||
    navigation.workerStart ||
    ('deliveryType' in navigation && navigation.deliveryType) ||
    (navigation.responseStatus !== undefined && navigation.responseStatus !== 200)
  )
    return null;
  const { requestStart, responseStart } = navigation;
  if (
    !(
      requestStart > 0 &&
      requestStart <= responseStart &&
      responseStart <= performance.now() &&
      responseStart - requestStart <= maximumUncertaintyMs
    )
  )
    return null;
  const [sample, extra] = navigation.serverTiming.filter(
    ({ name }) => name === navigationClockMetric,
  );
  if (!sample || extra || !/^[1-9]\d{12}$/.test(sample.description)) return null;
  const stamp = Number(sample.description);
  const earliest = stamp - responseStart;
  const latest = stamp - requestStart;
  return performance.timeOrigin >= earliest && performance.timeOrigin <= latest
    ? performance.timeOrigin
    : earliest;
}

export function browserTimeOrigin() {
  if (typeof window === 'undefined') return Date.now() - performance.now();
  const target = globalThis as typeof globalThis & {
    [clockKey]?: WeakMap<Window, number>;
  };
  const origins = (target[clockKey] ??= new WeakMap<Window, number>());
  let origin = origins.get(window);
  if (origin === undefined) {
    try {
      origin = navigationOrigin() ?? undefined;
    } catch {}
    origin ??= Date.now() - performance.now();
    origins.set(window, origin);
  }
  return origin;
}

export function browserNow() {
  return Math.trunc(browserTimeOrigin() + performance.now());
}

export function browserEventTime() {
  return new Date(browserNow());
}
