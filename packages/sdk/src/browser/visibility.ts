import type { createPageLifecycle } from './page-lifecycle.js';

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
  handoff: Pick<ReturnType<typeof createPageLifecycle>, 'hide' | 'resume' | 'context'>;
  restart: (visit: T) => void;
  resume: () => void;
  checkpoint: (visit: T, ms: number, reason: 'hidden' | 'heartbeat') => void;
  leave: (visit: T, ms: number | undefined, reason: EndReason, next?: Next) => void;
}

export function createPageSession<T, Next = never>(signals: PageSignals<T, Next>) {
  let active: T | undefined;
  let closing: { tabId?: string } | undefined;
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
  function restart() {
    if (!active) return;
    const visit = active;
    stop();
    signals.restart(visit);
  }
  function context() {
    let resumed: T | undefined;
    if (closing?.tabId) return { tab: closing, resumed };
    const tab = signals.handoff.context(
      closing
        ? undefined
        : () => {
            restart();
            freeze();
            elapsed = 0;
            resumed = active;
          },
    );
    if (closing && tab.tabSeq === undefined) closing = tab;
    return { tab, resumed };
  }
  function resume() {
    if (!active || start !== undefined) return;
    safely(() => {
      if (signals.handoff.resume()) restart();
      else signals.resume();
    });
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
  function exit(persisted: boolean) {
    if (!active) return;
    safely(() => {
      if (persisted) hide();
      else end('pagehide');
    });
    safely(signals.handoff.hide);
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
    if (signals.observeExit)
      window.addEventListener('pagehide', (event) => exit(event.persisted), {
        capture: true,
        signal,
      });
  }
  function detach() {
    controller?.abort();
    controller = undefined;
    freeze();
  }
  function begin(visit: T) {
    const restoring = suspended === visit;
    detach();
    suspended = undefined;
    active = visit;
    safely(watch);
    safely(restoring ? resume : beginTiming);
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
    if (!visit || closing) return;
    freeze();
    const ms = duration();
    const eligible = ms >= (signals.minimumDuration ?? 0);
    try {
      closing = {};
      signals.leave(visit, eligible ? ms : undefined, reason, next);
    } finally {
      closing = undefined;
      if (signals.observeExit && reason === 'pagehide' && !eligible) {
        suspended = visit;
        active = undefined;
      } else stop();
    }
  }
  return {
    begin,
    context,
    end,
    exit,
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
