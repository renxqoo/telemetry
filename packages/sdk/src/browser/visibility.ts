function safely(run: () => void) {
  try {
    run();
  } catch {
    return;
  }
}

type EndReason = 'route_change' | 'identity_change' | 'session_rotate' | 'unmount' | 'pagehide';

interface PageSignals<T, Next> {
  heartbeatMs?: number;
  minimumDuration?: number;
  observeExit?: boolean;
  resume: () => void;
  checkpoint: (visit: T, ms: number, reason: 'hidden' | 'heartbeat') => void;
  leave: (visit: T, ms: number | undefined, reason: EndReason, next?: Next) => void;
}

export function createPageSession<T, Next = never>(signals: PageSignals<T, Next>) {
  let active: T | undefined;
  let suspended: T | undefined;
  let start: number | undefined;
  let elapsed = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let controller: AbortController | undefined;

  function visible() {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }
  function duration() {
    return Math.round(elapsed + (start === undefined ? 0 : Math.max(0, performance.now() - start)));
  }
  function checkpoint() {
    if (!active || start === undefined || !visible()) return;
    const ms = duration();
    const visit = active;
    if (ms > 0) safely(() => signals.checkpoint(visit, ms, 'heartbeat'));
  }
  function resume() {
    if (!active || start !== undefined || !visible()) return;
    safely(signals.resume);
    beginTiming();
  }
  function beginTiming() {
    if (!active || start !== undefined || !visible()) return;
    start = performance.now();
    if (signals.heartbeatMs) heartbeat = setInterval(checkpoint, signals.heartbeatMs);
  }
  function freeze() {
    clearInterval(heartbeat);
    heartbeat = undefined;
    if (start === undefined) return;
    elapsed += Math.max(0, performance.now() - start);
    start = undefined;
  }
  function hide() {
    if (!active || start === undefined) return;
    freeze();
    const ms = duration();
    if (ms > 0) signals.checkpoint(active, ms, 'hidden');
  }
  function exit(event: PageTransitionEvent) {
    safely(() => {
      if (event.persisted) hide();
      else end('pagehide');
    });
  }
  function watch() {
    if (typeof document === 'undefined') return;
    controller = new AbortController();
    const { signal } = controller;
    const visibility = () => safely(visible() ? resume : hide);
    document.addEventListener('visibilitychange', visibility, { capture: true, signal });
    document.addEventListener('freeze', hide, { capture: true, signal });
    document.addEventListener('resume', resume, { signal });
    window.addEventListener(
      'pageshow',
      () => {
        if (suspended) {
          active = suspended;
          suspended = undefined;
        }
        resume();
      },
      { signal },
    );
    if (signals.observeExit) window.addEventListener('pagehide', exit, { capture: true, signal });
  }
  function detach() {
    controller?.abort();
    controller = undefined;
    freeze();
  }
  function begin(visit: T) {
    detach();
    suspended = undefined;
    active = visit;
    safely(watch);
    safely(beginTiming);
  }
  function pause() {
    safely(hide);
    detach();
    suspended ??= active;
    active = undefined;
  }
  function stop() {
    detach();
    suspended = active = undefined;
    elapsed = 0;
  }
  function end(reason: EndReason, next?: Next) {
    const visit = active ?? suspended;
    if (!visit) return;
    freeze();
    const ms = duration();
    const eligible = ms >= (signals.minimumDuration ?? 0);
    try {
      signals.leave(visit, eligible ? ms : undefined, reason, next);
    } finally {
      if (signals.observeExit && reason === 'pagehide' && !eligible) {
        suspended = visit;
        active = undefined;
      } else stop();
    }
  }
  return {
    begin,
    end,
    stop,
    pause,
    duration,
    get active() {
      return active;
    },
    get current() {
      return active ?? suspended;
    },
  };
}
