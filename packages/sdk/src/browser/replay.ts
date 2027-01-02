import { browserEventTime } from '../event-clock.js';
import {
  replayEnvelopeSchema,
  replayLimits,
  type ReplayEnvelope,
  type ReplayFrame,
} from '../../../protocol/src/replay.js';
import { utf8Bytes } from '../../../protocol/src/bytes.js';
import { permitted, resolveInternalClient } from '../adapters.js';
import type { BrowserClient } from '../types.js';
import { captureLayout, observeReplay } from './replay-capture.js';
import { replayUploader, type ReplayPart } from './replay-upload.js';

export interface SessionReplayOptions {
  consent: true | (() => boolean);
  visual?: boolean;
  deviceId?: string;
  flushIntervalMs?: number;
  layoutIntervalMs?: number;
  moveIntervalMs?: number;
}

export interface ReplayDiagnostics {
  state: 'recording' | 'stopping' | 'stopped' | 'revoked' | 'failed';
  acknowledgedChunks: number;
  pendingChunks: number;
  droppedFrames: number;
  reason?:
    | 'disabled'
    | 'closed'
    | 'identity_changed'
    | 'consent_revoked'
    | 'capture_error'
    | 'rejected'
    | 'unacknowledged'
    | 'duration_limit'
    | 'queue_limit'
    | 'chunk_limit';
}

export interface SessionReplay {
  readonly replayId: string;
  flush(): Promise<ReplayDiagnostics>;
  stop(): Promise<ReplayDiagnostics>;
  revoke(): void;
  getDiagnostics(): ReplayDiagnostics;
}

const maxBuffered = 8;

function interval(value: number, minimum: number) {
  if (!Number.isSafeInteger(value) || value < minimum || value > 60000)
    throw new Error('Invalid replay interval');
  return value;
}

export function startSessionReplay(
  client: BrowserClient,
  options: SessionReplayOptions,
): SessionReplay {
  const consent = options?.consent;
  const authorized = () => consent === true || permitted(consent);
  if (!authorized()) throw new Error('Session replay requires explicit consent');
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement)
    throw new Error('Session replay requires a browser document');
  const active = resolveInternalClient(client)?.browserSession;
  if (!active || !client.isEnabled() || active.config.debug === 'dry_run')
    throw new Error('Session replay requires an active browser client');
  const session = active;
  if (session.notify) throw new Error('Session replay already active');
  const flushIntervalMs = interval(options.flushIntervalMs ?? 5000, 250);
  const layoutIntervalMs = interval(options.layoutIntervalMs ?? 250, 100);
  const moveIntervalMs = interval(options.moveIntervalMs ?? 50, 16);
  const { config } = session;
  const { sessionId, deviceId: initialDevice, userId } = client.getIdentity();
  const deviceId = options.deviceId ?? initialDevice;
  const replayId = crypto.randomUUID();
  const delivery = new AbortController();
  const capture = new AbortController();
  const upload = replayUploader(config, replayId, delivery.signal, current);
  function envelope(seq: number, frames: ReplayFrame[]): ReplayEnvelope {
    return {
      schema_version: '1',
      project_key: config.envelope.project_key!,
      environment: config.envelope.environment,
      service: config.envelope.service,
      chunk: {
        replay_id: replayId,
        ...(seq === 0 ? { started_at: startedAt } : {}),
        session_id: sessionId,
        seq,
        frames,
        ...(deviceId !== undefined ? { device_id: deviceId } : {}),
        ...(userId !== undefined ? { user_id: userId } : {}),
      },
    };
  }
  const startedAt = browserEventTime().toISOString();
  const started = performance.now();
  const now = () =>
    Math.min(replayLimits.durationMs, Math.max(0, Math.floor(performance.now() - started)));
  const visual = options.visual === true;
  const initial = captureLayout(0, visual);
  if (!replayEnvelopeSchema.safeParse(envelope(0, [initial])).success)
    throw new Error('Invalid replay identity or configuration');
  const reserved = utf8Bytes(
    JSON.stringify(envelope(0, [{ type: 'end', t: replayLimits.durationMs }])),
  );
  let state: ReplayDiagnostics['state'] = 'recording';
  let reason: ReplayDiagnostics['reason'];
  let acknowledgedChunks = 0;
  let droppedFrames = 0;
  const parts: ReplayPart[] = [];
  let frames: ReplayFrame[] = [];
  let bytes = reserved;
  let running: Promise<void> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  let flushLayout: (() => void) | undefined;
  let duration: ReturnType<typeof setTimeout> | undefined;

  function getDiagnostics(): ReplayDiagnostics {
    return {
      state,
      acknowledgedChunks,
      pendingChunks: parts.length + Number(frames.length > 0),
      droppedFrames,
      ...(reason ? { reason } : {}),
    };
  }
  function stopCapture() {
    if (capture.signal.aborted) return;
    clearInterval(periodic);
    clearTimeout(duration);
    capture.abort();
    flushLayout = undefined;
  }
  function discard(next: 'revoked' | 'failed', why: ReplayDiagnostics['reason']) {
    if (state !== 'recording' && state !== 'stopping') return;
    state = next;
    reason = why;
    droppedFrames += frames.length + parts.reduce((n, part) => n + part.frames, 0);
    parts.length = frames.length = 0;
    delete session.notify;
    stopCapture();
    delivery.abort();
  }
  function current() {
    if (delivery.signal.aborted) return false;
    if (!authorized()) discard('revoked', 'consent_revoked');
    return !delivery.signal.aborted;
  }
  function checkIdentity(change?: 'disabled' | 'closed') {
    if (change) return discard('revoked', change);
    if (!client.isEnabled()) return discard('revoked', 'disabled');
    const current = client.getIdentity();
    if (
      current.userId !== userId ||
      current.deviceId !== initialDevice ||
      current.sessionId !== sessionId
    )
      discard('revoked', 'identity_changed');
  }
  async function drain() {
    try {
      while (parts.length) {
        const outcome = await upload(parts[0]!);
        if (delivery.signal.aborted) return;
        if (outcome !== 'stored') return discard('failed', outcome);
        parts.shift();
        acknowledgedChunks++;
      }
      if (state === 'stopping') {
        state = 'stopped';
        delete session.notify;
      }
    } catch {
      discard('failed', 'unacknowledged');
    } finally {
      running = undefined;
    }
  }
  function seal(keepalive: boolean) {
    const seq = acknowledgedChunks + parts.length;
    const body = JSON.stringify(envelope(seq, frames));
    parts.push({ seq, body, frames: frames.length, keepalive });
    frames = [];
    bytes = reserved;
    running ??= Promise.resolve().then(drain);
  }
  function finish(why?: ReplayDiagnostics['reason'], keepalive = false) {
    if (state !== 'recording' || !current()) return;
    if (why !== 'queue_limit' && why !== 'chunk_limit') flushLayout?.();
    if (state !== 'recording') return;
    state = 'stopping';
    reason = why;
    stopCapture();
    frames.push({ type: 'end', t: now() });
    seal(keepalive);
  }
  function flush(keepalive = false) {
    if (keepalive) for (const part of parts) part.keepalive = true;
    if (state !== 'recording' || !current() || !frames.length) return;
    if (acknowledgedChunks + parts.length === replayLimits.chunks - 1)
      finish('chunk_limit', keepalive);
    else if (parts.length === maxBuffered - 1) finish('queue_limit', keepalive);
    else seal(keepalive);
  }
  function emit(frame: ReplayFrame) {
    if (state !== 'recording') return;
    const size = utf8Bytes(JSON.stringify(frame)) + 1;
    if (bytes + size > replayLimits.chunkBytes) {
      flush();
      if (capture.signal.aborted) {
        droppedFrames++;
        return;
      }
    }
    frames.push(frame);
    bytes += size;
    if (frames.length === replayLimits.frames - 1) flush();
  }
  async function result() {
    await running;
    return getDiagnostics();
  }
  session.notify = checkIdentity;
  checkIdentity();
  if (!current()) throw new Error('Replay identity or consent changed during setup');
  try {
    emit(initial);
    if (document.visibilityState === 'hidden') emit({ type: 'hidden', t: 0 });
    periodic = setInterval(flush, flushIntervalMs);
    duration = setTimeout(() => finish('duration_limit'), replayLimits.durationMs);
    flushLayout = observeReplay({
      initial,
      visual,
      signal: capture.signal,
      current,
      layoutIntervalMs,
      moveIntervalMs,
      now,
      emit,
      hide: () => flush(true),
      leave: () => finish(undefined, true),
      fail: () => discard('failed', 'capture_error'),
    });
  } catch {
    discard('failed', 'capture_error');
    throw new Error('Session replay could not attach to this document');
  }
  return {
    replayId,
    getDiagnostics,
    flush() {
      flush();
      return result();
    },
    stop() {
      finish();
      return result();
    },
    revoke() {
      discard('revoked', 'consent_revoked');
    },
  };
}
