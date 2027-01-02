import type { BrowserIdentity } from '../types.js';
import type { navigation, Source } from './navigation.js';

export type PageTransition = 'navigation' | 'identity_change' | 'session_rotate' | 'resume';

function segment(
  previous: Source,
  current: Source,
  reason: PageTransition,
): Record<string, string> {
  const before = previous.identity;
  const next = current.identity;
  if (reason === 'session_rotate') return { segment_reason: 'session_rotate' };
  if (before.userId === next.userId)
    return {
      segment_reason:
        before.sessionId === next.sessionId && before.deviceId === next.deviceId
          ? 'resume'
          : 'session_rotate',
    };
  if (!next.userId) return { segment_reason: 'logout' };
  if (before.userId || before.deviceId !== next.deviceId || before.sessionId !== next.sessionId)
    return { segment_reason: 'switch' };
  return { segment_reason: 'login', source_page_view_id: previous.id };
}

export function createPageLifecycle(nav?: ReturnType<typeof navigation>) {
  let tabId: string | undefined;
  let sequence = 0;
  let active: Source | undefined;
  function syncSequence(reason: 'event' | 'resume') {
    const step = reason === 'event' ? 1 : 0;
    const next = nav && tabId ? nav.syncSequence(tabId, sequence, reason) : sequence + step;
    if (next === undefined) tabId = crypto.randomUUID();
    sequence = next ?? 0;
    return next === undefined;
  }
  function replace(current?: Source) {
    const previous = active;
    if (previous) syncSequence('resume');
    active = current;
    return previous;
  }
  function prepare(current: Source, reason: PageTransition) {
    const previous = replace(current);
    const arrival =
      previous && reason === 'navigation' ? nav?.arrive(previous, current.page.pageUrl) : undefined;
    if (previous && reason !== 'navigation' && reason !== 'resume') nav?.clear();
    return (identity: BrowserIdentity) => {
      current.identity = identity;
      nav?.resolveDevice(current.id, identity);
      if (!tabId) {
        const restored = nav?.initial(current.identity, current.page.pageUrl);
        tabId = restored?.entry?.tab ?? crypto.randomUUID();
        sequence = restored?.entry?.sequence ?? 0;
        return { first: true, arrival: restored?.properties };
      }
      if (previous && reason !== 'navigation') {
        return { first: false, segment: segment(previous, current, reason) };
      }
      if (
        !previous ||
        previous.identity.userId !== current.identity.userId ||
        previous.identity.deviceId !== current.identity.deviceId ||
        previous.identity.sessionId !== current.identity.sessionId
      ) {
        return { first: false };
      }
      return { first: false, arrival };
    };
  }
  return {
    prepare,
    context(this: void, restart?: () => void) {
      const previous = tabId;
      if (syncSequence('event')) {
        if (!restart) return { tabId: previous };
        restart();
        sequence++;
      }
      return { tabId, tabSeq: sequence };
    },
    resume(this: void) {
      return syncSequence('resume');
    },
    hide(this: void) {
      if (active?.identity.sessionId && tabId) nav?.hide(active, tabId, sequence);
    },
    clear() {
      replace();
      nav?.clear();
    },
    stop() {
      active = undefined;
      tabId = undefined;
      sequence = 0;
      nav?.release();
    },
  };
}
