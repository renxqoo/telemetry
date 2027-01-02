import {
  canonicalize,
  isValidCalendarDate,
  isValidInstant,
  logLevels,
  utf8Bytes,
  validateEvent,
} from '../../protocol/src/index.js';
import type {
  Envelope,
  EventKind,
  LogLevel,
  Mechanism,
  PropertyValue,
  TelemetryEvent,
} from '../../protocol/src/types.js';
import { viewEvent } from '../../protocol/src/page.js';
import { browserDetailFields } from '../../protocol/src/browser-info.js';
import { permitted } from './adapters.js';
import { browserEventTime, browserTimeOrigin } from './event-clock.js';
import { maximumTimerDelayMs, type Configuration } from './config.js';
import { normalizeContext, normalizeError, read, safeProperties } from './normalize.js';
import { sendKeepalive, sendAttempt, type AttemptResult } from './transport.js';
import type {
  CaptureContext,
  FlushOptions,
  FlushResult,
  InternalClient,
  QueuePersistenceAdapter,
  StoredEvent,
  SuperProperties,
  SuperPropertyValue,
  TrackProperties,
} from './types.js';

const detailKeys = ['viewport', ...browserDetailFields] as const;

function hasDetails({ context }: TelemetryEvent) {
  return context && detailKeys.some((key) => Object.hasOwn(context, key));
}

interface Entry {
  details?: 'pending' | 'sent';
  event: TelemetryEvent;
  bytes: number;
  attempts: number;
  firstSent?: number;
  readyAt: number;
  inFlight: boolean;
  supplemented: boolean;
  regrouped: boolean;
  split: boolean;
  batchLimit: number;
}
interface Observer {
  acknowledged: Set<string>;
  wake: () => void;
}

interface TimerState {
  accumulatedMs: number;
  startedAt: number | null;
}

const uuidV4InputPattern =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const isoDateTimePattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function resolveEventMeta(
  context: CaptureContext | undefined,
): { id: string; occurredAt?: string } | null {
  const rawId = read(context, 'eventId');
  let id: string;
  if (rawId === undefined) {
    id = crypto.randomUUID();
  } else if (typeof rawId === 'string' && uuidV4InputPattern.test(rawId.trim())) {
    id = rawId.trim().toLowerCase();
  } else {
    return null;
  }

  const rawOccurredAt = read(context, 'occurredAt');
  if (rawOccurredAt === undefined) return { id };
  let occurredAt: string;
  if (rawOccurredAt instanceof Date) {
    const ms = rawOccurredAt.getTime();
    if (!Number.isFinite(ms)) return null;
    occurredAt = rawOccurredAt.toISOString();
    if (!isValidInstant(occurredAt)) return null;
  } else if (typeof rawOccurredAt === 'string') {
    if (isValidInstant(rawOccurredAt)) {
      occurredAt = rawOccurredAt;
    } else if (isoDateTimePattern.test(rawOccurredAt)) {
      const year = Number(rawOccurredAt.slice(0, 4));
      const month = Number(rawOccurredAt.slice(5, 7));
      const day = Number(rawOccurredAt.slice(8, 10));
      const hour = Number(rawOccurredAt.slice(11, 13));
      const minute = Number(rawOccurredAt.slice(14, 16));
      const second = Number(rawOccurredAt.slice(17, 19));
      if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
        return null;
      }
      const ms = Date.parse(rawOccurredAt);
      if (!Number.isFinite(ms)) return null;
      occurredAt = new Date(ms).toISOString();
      if (!isValidInstant(occurredAt)) return null;
    } else {
      return null;
    }
  } else {
    return null;
  }

  return { id, occurredAt };
}

export function createClient(
  config: Configuration,
  queuePersistence?: QueuePersistenceAdapter,
): InternalClient {
  const queue: Entry[] = [];
  const epoch = queuePersistence ? browserTimeOrigin() : 0;
  const dropped: Record<string, number> = {};
  const observers = new Set<Observer>();
  const cleanups = new Set<() => void>();
  const superProps = new Map<string, SuperPropertyValue>();
  const timers = new Map<string, TimerState>();
  const dryRunMode = config.debug === 'dry_run';
  let totalDropped = 0;
  let queuedBytes = 0;
  let ordinaryCount = 0;
  const ordinaryLimit = config.limits.queueCapacity - config.limits.errorReserve;
  let state: 'active' | 'flushing' | 'closing' | 'closed' = 'active';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let controller: AbortController | undefined;
  let closePromise: Promise<FlushResult> | undefined;
  let endpoint = 0;
  let cooldownUntil = 0;
  let readingRateLimit = false;
  let expectedProject = config.projectId;
  let contextProvider: ((interaction: boolean) => Partial<CaptureContext>) | undefined;
  let eventAuthorizationFailed = false;
  let logAuthorizationFailed = false;
  let enabled = true;
  let generation = 0;
  let supplementing = false;
  let keepalive: AbortController | undefined;
  let deduplication = new WeakMap<object, { id: string; time: number }>();
  let deduplicatedCount = 0;
  let filtering = false;
  const envelopeOverhead = utf8Bytes(canonicalize({ ...config.envelope, events: [] }));

  function eventTime(instant?: string) {
    return instant ?? (config.source === 'browser' ? browserEventTime() : new Date()).toISOString();
  }

  function closed(): boolean {
    return state === 'closed';
  }

  function cancelRequests(): void {
    controller?.abort();
    controller = undefined;
    keepalive?.abort();
    keepalive = undefined;
  }

  function notify(): void {
    for (const observer of observers) observer.wake();
  }

  function persistQueue() {
    return queuePersistence?.save(
      queue.map(({ event, details, firstSent, attempts, readyAt }) => {
        const snapshot =
          details === 'pending' ? { ...event, pendingDetails: true as const } : event;
        if (firstSent === undefined) return snapshot;
        return {
          ...snapshot,
          retry: {
            attempts,
            expiresAt: Math.floor(epoch + firstSent + config.limits.retryBudgetMs),
            readyAt: Math.ceil(epoch + Math.max(readyAt, cooldownUntil)),
          },
        };
      }),
    );
  }

  function debugLog(level: 'debug' | 'warn', message: string, detail?: unknown): void {
    if (!config.debug) return;
    const fn = level === 'warn' ? console.warn : console.debug;
    try {
      if (detail !== undefined) fn(`[telemetry] ${message}`, detail);
      else fn(`[telemetry] ${message}`);
    } catch {}
  }

  function count(reason: string): void {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
    totalDropped += 1;
    debugLog('warn', `dropped: ${reason}`);
  }

  function removeQuiet(entry: Entry, reason?: string): boolean {
    const index = queue.indexOf(entry);
    if (index < 0) return false;
    queue.splice(index, 1);
    queuedBytes -= entry.bytes;
    if (entry.event.kind !== 'error') ordinaryCount -= 1;
    if (reason) count(reason);
    return true;
  }

  function remove(entry: Entry, reason?: string): void {
    if (!removeQuiet(entry, reason)) return;
    persistQueue();
    notify();
  }

  function freezeEvent(event: TelemetryEvent): TelemetryEvent {
    if (event.error) {
      for (const frame of event.error.frames) Object.freeze(frame);
      Object.freeze(event.error.frames);
    }
    for (const value of Object.values(event))
      if (value && typeof value === 'object') Object.freeze(value);
    return Object.freeze(event);
  }

  function offline() {
    return queuePersistence && read(read(globalThis, 'navigator'), 'onLine') === false;
  }

  function schedule(delay?: number): void {
    if (state === 'closed' || running || queue.length === 0) return;
    if (timer !== undefined) clearTimeout(timer);
    if (offline()) return;
    const now = performance.now();
    const readyAt = Math.max(
      cooldownUntil,
      delay === undefined ? Math.min(...queue.map((entry) => entry.readyAt)) : now + delay,
    );
    const expiry = Math.min(
      ...queue.map((entry) =>
        entry.firstSent === undefined ? Infinity : entry.firstSent + config.limits.retryBudgetMs,
      ),
    );
    const wait = Math.min(maximumTimerDelayMs, Math.max(0, Math.min(readyAt, expiry) - now));
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, wait);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  }

  function envelope(entries: Entry[]): Envelope {
    return { ...config.envelope, events: entries.map((entry) => entry.event) };
  }

  function applyDetailChoice(entries: Entry[], phase: 'restore' | 'send' | 'keepalive') {
    const detailed = entries.filter((entry) => entry.details);
    if (!detailed.length) {
      if (phase === 'send') persistQueue();
      return;
    }
    const before = generation;
    const authorized = permitted(config.browserDetails);
    if (generation !== before) {
      entries.length = 0;
      return;
    }
    if (authorized && phase === 'restore') return;
    let changed = false;
    for (const entry of detailed) {
      const saved = queuePersistence?.get(entry.event.id);
      const removed = saved === 'removed';
      const sealed = entry.details === 'sent' || (saved && !removed && !saved.pendingDetails);
      const stripped = saved && !removed && !hasDetails(saved);
      if (removed || (sealed && !stripped && !authorized)) {
        removeQuiet(entry, removed ? 'no_longer_pending' : 'details_revoked');
        entries.splice(entries.indexOf(entry), 1);
        changed = true;
        continue;
      }
      if (!authorized || stripped) {
        const context = { ...entry.event.context };
        for (const key of detailKeys) delete context[key];
        entry.event = freezeEvent({ ...entry.event, context });
        const bytes = utf8Bytes(canonicalize(entry.event));
        queuedBytes += bytes - entry.bytes;
        entry.bytes = bytes;
        entry.details = undefined;
        changed = true;
      } else if (entry.details === 'pending') {
        entry.details = 'sent';
        changed = true;
      }
    }
    if (!changed && phase !== 'send') return;
    const notSaved = persistQueue();
    if (notSaved?.size) {
      for (const entry of detailed) {
        if (!notSaved.has(entry.event.id) || !entries.includes(entry)) continue;
        entry.details = 'pending';
        entries.splice(entries.indexOf(entry), 1);
        if (phase === 'send') {
          entry.inFlight = false;
          retry(entry);
        }
      }
    }
    notify();
  }

  function prepareDelivery(
    entries: Entry[],
    batch: Envelope,
    phase: 'send' | 'keepalive',
  ): Envelope {
    applyDetailChoice(entries, phase);
    return entries.length === batch.events.length &&
      entries.every((entry, i) => entry.event === batch.events[i])
      ? batch
      : envelope(entries);
  }

  function validRetry(retry: StoredEvent['retry'], now: number) {
    return (
      !!retry &&
      Number.isSafeInteger(retry.attempts) &&
      retry.attempts > 0 &&
      retry.attempts < config.limits.maxAttempts &&
      Number.isSafeInteger(retry.expiresAt) &&
      retry.expiresAt > epoch + now &&
      retry.expiresAt <= epoch + now + config.limits.retryBudgetMs &&
      Number.isSafeInteger(retry.readyAt) &&
      retry.readyAt < retry.expiresAt
    );
  }

  function select(forBeacon = false): Entry[] {
    const now = performance.now();
    let removedAny = false;
    const saved =
      queuePersistence && new Map(queuePersistence.snapshot().map((row) => [row.id, row.retry]));
    for (const entry of queue.slice()) {
      const retry = saved?.get(entry.event.id);
      if (retry && !entry.inFlight && retry.attempts >= entry.attempts) {
        if (!validRetry(retry, now)) {
          if (removeQuiet(entry, 'retry_budget')) removedAny = true;
          continue;
        }
        entry.attempts = retry.attempts;
        entry.firstSent = Math.min(
          entry.firstSent ?? Infinity,
          retry.expiresAt - epoch - config.limits.retryBudgetMs,
        );
        entry.readyAt = Math.max(entry.readyAt, retry.readyAt - epoch);
      }
      if (entry.firstSent !== undefined && now - entry.firstSent >= config.limits.retryBudgetMs) {
        if (removeQuiet(entry, 'retry_budget')) removedAny = true;
      }
    }
    if (removedAny) {
      persistQueue();
      notify();
    }
    if (offline() || now < cooldownUntil) return [];
    function eligibleForAttempt(entry: Entry): boolean {
      return entry.attempts < config.limits.maxAttempts && (!forBeacon || !entry.supplemented);
    }
    const due = queue.filter((entry) => entry.readyAt <= now && eligibleForAttempt(entry));
    if (due.length === 0) return [];
    const logBatch = due.every((entry) => entry.event.kind === 'log');
    const ordinaryKind = logBatch ? 'log' : 'event';
    const coalesceOrdinary = due.some(
      (entry) => entry.attempts === 0 && entry.event.kind === ordinaryKind,
    );
    const eligible = queue
      .filter(
        (entry) =>
          (entry.event.kind === 'log') === logBatch &&
          eligibleForAttempt(entry) &&
          (entry.readyAt <= now ||
            (coalesceOrdinary &&
              !entry.inFlight &&
              entry.attempts === 0 &&
              entry.event.kind === ordinaryKind)),
      )
      .sort(
        (left, right) => Number(right.event.kind === 'error') - Number(left.event.kind === 'error'),
      );
    const selected: Entry[] = [];
    const selectedIds = new Set<string>();
    let batchLimit = config.limits.batchSize;
    let batchBytes = envelopeOverhead;
    for (const entry of eligible) {
      if (selectedIds.has(entry.event.id)) continue;
      const limit = Math.min(batchLimit, entry.batchLimit);
      if (selected.length >= limit) break;
      const candidateBytes = batchBytes + entry.bytes + (selected.length > 0 ? 1 : 0);
      if (candidateBytes > config.limits.batchBytes) {
        if (selected.length === 0) remove(entry, 'payload_too_large');
        continue;
      }
      selected.push(entry);
      selectedIds.add(entry.event.id);
      batchBytes = candidateBytes;
      batchLimit = limit;
    }
    return selected;
  }

  function noteRateLimit(delay: number) {
    cooldownUntil = Math.max(cooldownUntil, performance.now() + delay);
    persistQueue();
  }

  async function attempt(entries: Entry[]): Promise<AttemptResult> {
    const currentController = new AbortController();
    controller = currentController;
    const now = performance.now();
    for (const entry of entries) {
      entry.attempts += 1;
      entry.firstSent ??= now;
      entry.inFlight = true;
    }
    const budget = Math.min(
      config.limits.requestTimeoutMs,
      ...entries.map((entry) => config.limits.retryBudgetMs - (now - (entry.firstSent ?? now))),
    );
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let abortResult: AttemptResult = { status: 0 };
    const cutoff = new Promise<AttemptResult>((resolve) => {
      onAbort = () => resolve(abortResult);
      currentController.signal.addEventListener('abort', onAbort, { once: true });
      requestTimer = setTimeout(() => currentController.abort(), Math.max(1, budget));
    });
    try {
      return await Promise.race([
        sendAttempt(
          config.transport,
          config.endpoints[endpoint],
          envelope(entries),
          config.source,
          config.token,
          expectedProject,
          currentController,
          (result) => {
            if (currentController.signal.aborted) return;
            abortResult = result;
            if (result.status === 429) {
              readingRateLimit = true;
              noteRateLimit(result.retryAfterMs ?? 0);
            }
          },
          dryRunMode,
          config.compression,
          config.source === 'browser'
            ? (batch) => prepareDelivery(entries, batch, 'send')
            : undefined,
        ).catch(() => abortResult),
        cutoff,
      ]);
    } finally {
      if (requestTimer !== undefined) clearTimeout(requestTimer);
      if (onAbort) currentController.signal.removeEventListener('abort', onAbort);
      readingRateLimit = false;
      if (controller === currentController) controller = undefined;
      for (const entry of entries) {
        entry.inFlight = false;
        entry.supplemented = false;
      }
    }
  }

  function retry(entry: Entry, retryAfterMs = 0, deferPersist = false): number {
    const now = performance.now();
    const delay = Math.max(
      retryAfterMs,
      Math.min(config.limits.retryMaxMs, config.limits.retryBaseMs * 2 ** (entry.attempts - 1)) *
        (0.5 + Math.random() * 0.5),
    );
    const readyAt = now + Math.ceil(delay);
    const removeFn = deferPersist ? removeQuiet : remove;
    if (entry.attempts >= config.limits.maxAttempts) removeFn(entry, 'retry_attempts');
    else if (readyAt - (entry.firstSent ?? now) >= config.limits.retryBudgetMs)
      removeFn(entry, 'retry_budget');
    else entry.readyAt = readyAt;
    return readyAt;
  }

  function handle(entries: Entry[], result: AttemptResult): void {
    if (state === 'closed') return;
    let mutated = false;
    const dropEntry = (entry: Entry, reason?: string) => {
      if (removeQuiet(entry, reason)) mutated = true;
    };
    const finish = () => {
      persistQueue();
      if (mutated) notify();
    };
    if (result.dryRun) {
      expectedProject ??= result.dryRun.projectId;
      if (result.dryRun.valid) {
        debugLog('debug', `dry_run accepted ${result.dryRun.acceptedCount} event(s)`);
        for (const entry of entries) {
          for (const observer of observers) observer.acknowledged.add(entry.event.id);
          dropEntry(entry);
        }
      } else {
        debugLog('warn', 'dry_run rejected batch', result.dryRun.errors);
        for (const entry of entries) dropEntry(entry, 'dry_run_rejected');
      }
      finish();
      return;
    }
    if (result.acknowledgement) {
      expectedProject ??= result.acknowledgement.project_id;
      debugLog('debug', `acknowledged ${entries.length} event(s)`);
      for (const entry of entries) {
        for (const observer of observers) observer.acknowledged.add(entry.event.id);
        dropEntry(entry);
      }
      finish();
      return;
    }
    if (result.status === 401 || result.status === 403) {
      const logBatch = entries[0]!.event.kind === 'log';
      if (result.status === 401 || logBatch) logAuthorizationFailed = true;
      if (result.status === 401 || !logBatch) eventAuthorizationFailed = true;
      for (const entry of queue.slice()) {
        if (result.status === 401 || (entry.event.kind === 'log') === logBatch)
          dropEntry(entry, 'authorization');
      }
      finish();
      return;
    }
    if (result.status === 400 || result.status === 404 || result.status === 415) {
      for (const entry of entries) dropEntry(entry, 'invalid_request');
      finish();
      return;
    }
    if ([409, 410, 422].includes(result.status)) {
      const items = result.error?.error.items;
      if (!items?.length) {
        for (const entry of entries)
          dropEntry(entry, result.status === 410 ? 'event_expired' : 'invalid_response_items');
        finish();
        return;
      }
      const invalid = new Set(items.map((item) => item.index));
      for (const [index, entry] of entries.entries()) {
        if (invalid.has(index))
          dropEntry(
            entry,
            result.status === 409
              ? 'event_conflict'
              : result.status === 410
                ? 'event_expired'
                : 'invalid_event',
          );
        else if (entry.regrouped) dropEntry(entry, 'regroup_limit');
        else {
          entry.regrouped = true;
          const prevLen = queue.length;
          retry(entry, 0, true);
          if (queue.length !== prevLen) mutated = true;
        }
      }
      finish();
      return;
    }
    if (result.status === 413) {
      const items = result.error?.error.items;
      if (items?.length) {
        const invalid = new Set(items.map((item) => item.index));
        for (const [index, entry] of entries.entries()) {
          if (invalid.has(index)) dropEntry(entry, 'payload_too_large');
          else if (entry.regrouped) dropEntry(entry, 'regroup_limit');
          else {
            entry.regrouped = true;
            const prevLen = queue.length;
            retry(entry, 0, true);
            if (queue.length !== prevLen) mutated = true;
          }
        }
        finish();
        return;
      }
      for (const entry of entries) {
        if (entries.length === 1 || entry.split) dropEntry(entry, 'payload_too_large');
        else {
          entry.split = true;
          entry.batchLimit = Math.ceil(entries.length / 2);
          const prevLen = queue.length;
          retry(entry, 0, true);
          if (queue.length !== prevLen) mutated = true;
        }
      }
      finish();
      return;
    }
    if (result.status !== 429) endpoint = (endpoint + 1) % config.endpoints.length;
    for (const entry of entries) {
      const prevLen = queue.length;
      const readyAt = retry(entry, result.status === 429 ? result.retryAfterMs : 0, true);
      if (queue.length !== prevLen) mutated = true;
      if (result.status === 429) cooldownUntil = Math.max(cooldownUntil, readyAt);
    }
    finish();
  }

  async function drain(): Promise<void> {
    if (running || state === 'closed') return;
    running = true;
    if (state === 'active') state = 'flushing';
    try {
      while (!closed()) {
        const selected = select();
        if (selected.length === 0) break;
        const attemptGeneration = generation;
        const result = await attempt(selected);
        if (selected.length && generation === attemptGeneration) handle(selected, result);
      }
    } finally {
      running = false;
      if (state === 'flushing') state = 'active';
      notify();
      schedule();
    }
  }

  function reserveSpace(kind: EventKind, bytes: number): boolean {
    const reserved = kind !== 'error' && ordinaryCount >= ordinaryLimit;
    const { queueBytes, queueCapacity } = config.limits;
    if (!reserved && queue.length < queueCapacity && queuedBytes + bytes <= queueBytes) return true;
    if (kind !== 'log' && bytes <= queueBytes) {
      const evictable: Entry[] = [];
      let projectedBytes = queuedBytes + bytes;
      for (const target of ['log', 'event'] as const) {
        if (target === 'event' && kind !== 'error') break;
        for (const entry of queue) {
          if (entry.inFlight || entry.event.kind !== target) continue;
          evictable.push(entry);
          projectedBytes -= entry.bytes;
          if (projectedBytes <= queueBytes) {
            for (const item of evictable)
              removeQuiet(item, item.event.kind === 'log' ? 'evicted_log' : 'evicted_event');
            return true;
          }
        }
      }
    }
    count(reserved ? 'error_reserve' : 'queue_capacity');
    return false;
  }

  function enqueue(event: TelemetryEvent, captureGeneration: number): string | null {
    if (!allowed(captureGeneration, event.kind === 'log')) return null;
    const serialized = canonicalize(event);
    const snapshot = freezeEvent(validateEvent(JSON.parse(serialized)));
    const eventFilter = config.eventFilter;
    if (eventFilter) {
      let decision: unknown;
      filtering = true;
      try {
        decision = eventFilter(snapshot);
      } catch {
        count('filter_failure');
        return null;
      } finally {
        filtering = false;
      }
      if (decision !== true) {
        if (decision !== null && typeof decision === 'object')
          void Promise.resolve(decision).catch(() => undefined);
        count(decision === false ? 'filtered' : 'filter_failure');
        return null;
      }
      if (!allowed(captureGeneration, snapshot.kind === 'log')) return null;
    }
    const bytes = utf8Bytes(serialized);
    if (!reserveSpace(snapshot.kind, bytes)) return null;
    if (snapshot.kind !== 'error') ordinaryCount += 1;
    const enqueuedAt = performance.now();
    queue.push({
      event: snapshot,
      details: config.source === 'browser' && hasDetails(snapshot) ? 'pending' : undefined,
      bytes,
      attempts: 0,
      readyAt: enqueuedAt + (snapshot.kind === 'error' ? 0 : config.limits.flushIntervalMs),
      inFlight: false,
      supplemented: false,
      regrouped: false,
      split: false,
      batchLimit: config.limits.batchSize,
    });
    queuedBytes += bytes;
    const freshOrdinary =
      snapshot.kind === 'error'
        ? []
        : queue.filter(
            (entry) =>
              !entry.inFlight &&
              entry.attempts === 0 &&
              entry.event.kind === snapshot.kind &&
              entry.readyAt > enqueuedAt,
          );
    let freshBytes = envelopeOverhead;
    let fullCount = 0;
    for (let index = 0; index < freshOrdinary.length; index += 1) {
      const candidateBytes = freshBytes + freshOrdinary[index]!.bytes + (index > 0 ? 1 : 0);
      if (index + 1 >= config.limits.batchSize || candidateBytes >= config.limits.batchBytes) {
        fullCount = candidateBytes > config.limits.batchBytes && index > 0 ? index : index + 1;
        break;
      }
      freshBytes = candidateBytes;
    }
    if (fullCount > 0) {
      for (let index = 0; index < fullCount; index += 1) freshOrdinary[index]!.readyAt = enqueuedAt;
    }
    notify();
    persistQueue();
    schedule();
    return snapshot.id;
  }

  if (queuePersistence) {
    const target = window;
    const resume = () => schedule();
    target.addEventListener('online', resume);
    cleanups.add(() => target.removeEventListener('online', resume));
    const restored = queuePersistence.load();
    const seenIds = new Set<string>();
    let pruned = false;
    for (const rawEvent of restored) {
      try {
        const { pendingDetails, retry, ...event } = rawEvent;
        const now = performance.now();
        if (retry !== undefined && !validRetry(retry, now)) {
          pruned = true;
          continue;
        }
        const validated = freezeEvent(validateEvent(event));
        if (seenIds.has(validated.id)) {
          pruned = true;
          continue;
        }
        if (validated.kind !== 'error' && ordinaryCount >= ordinaryLimit) {
          pruned = true;
          continue;
        }
        const serialized = canonicalize(validated);
        const bytes = utf8Bytes(serialized);
        if (
          queue.length < config.limits.queueCapacity &&
          queuedBytes + bytes <= config.limits.queueBytes
        ) {
          seenIds.add(validated.id);
          if (validated.kind !== 'error') ordinaryCount += 1;
          queue.push({
            event: validated,
            details: hasDetails(validated)
              ? pendingDetails === true
                ? 'pending'
                : 'sent'
              : undefined,
            bytes,
            attempts: retry?.attempts ?? 0,
            firstSent: retry ? retry.expiresAt - epoch - config.limits.retryBudgetMs : undefined,
            readyAt: retry ? retry.readyAt - epoch : now,
            inFlight: false,
            supplemented: false,
            regrouped: false,
            split: false,
            batchLimit: config.limits.batchSize,
          });
          queuedBytes += bytes;
        } else {
          pruned = true;
        }
      } catch {
        pruned = true;
      }
    }
    if (pruned) persistQueue();
    applyDetailChoice(queue.slice(), 'restore');
    if (queue.length > 0) schedule(0);
  }

  function evaluateSuperProperties(): Record<string, PropertyValue> {
    const out: Record<string, PropertyValue> = {};
    for (const [key, raw] of superProps.entries()) {
      let resolved: PropertyValue | undefined;
      if (typeof raw === 'function') {
        try {
          resolved = raw();
        } catch {
          continue;
        }
      } else {
        resolved = raw;
      }
      if (resolved !== undefined) out[key] = resolved;
    }
    return out;
  }

  function allowed(captureGeneration = generation, log = false): boolean {
    if (filtering) {
      count('filter_failure');
      return false;
    }
    if (!enabled || generation !== captureGeneration) {
      count('disabled');
      return false;
    }
    const authorizationFailed = log ? logAuthorizationFailed : eventAuthorizationFailed;
    if (state === 'closing' || state === 'closed' || authorizationFailed) {
      count(state === 'closed' || state === 'closing' ? 'closed' : 'authorization');
      return false;
    }
    return true;
  }

  function capture(
    error: unknown,
    context: CaptureContext | undefined,
    mechanism: Mechanism,
    handled: boolean,
  ): string | null {
    try {
      if (!allowed()) return null;
      const captureGeneration = generation;
      const object =
        (typeof error === 'object' && error !== null) || typeof error === 'function'
          ? (error as object)
          : undefined;
      if (object) {
        const previous = deduplication.get(object);
        if (previous && performance.now() - previous.time <= config.limits.dedupeWindowMs)
          return previous.id;
      }
      const rate = config.sampleRate.error;
      if (rate < 1 && Math.random() >= rate) {
        count('sampled');
        return null;
      }
      const effectiveHandled =
        typeof read(context, 'handled') === 'boolean' ? Boolean(read(context, 'handled')) : handled;
      const normalized = normalizeError(
        error,
        mechanism,
        effectiveHandled,
        config.errorCodes,
        config.safeMessages,
        {
          mode: config.mode,
          captureStackFrames: config.captureStackFrames,
          captureSafeMessage: config.captureSafeMessage,
        },
      );
      const normalizedContext = normalizeContext(
        context,
        contextProvider?.(false),
        config.source === 'browser' ? false : undefined,
      );
      const operation = read(context, 'operation');
      const propertiesResult = safeProperties(
        operation === undefined ? {} : { operation },
        config.errorProperties,
        config,
        'error',
      );
      if (!propertiesResult) {
        count('invalid_properties');
        return null;
      }
      const eventMeta = resolveEventMeta(context);
      if (!eventMeta) {
        count('invalid_event');
        return null;
      }
      const wasTruncated =
        normalizedContext.truncated || normalized.truncated || propertiesResult.truncated;
      const event: TelemetryEvent = {
        id: eventMeta.id,
        occurred_at: eventTime(eventMeta.occurredAt),
        kind: 'error',
        name: 'runtime.error',
        properties: propertiesResult.properties,
        context: normalizedContext.context,
        error: normalized.error,
        ...(rate < 1 ? { sample_rate: rate } : {}),
        ...(wasTruncated ? { truncated: true } : {}),
      };
      const id = enqueue(event, captureGeneration);
      if (id && object) {
        if (deduplicatedCount >= config.limits.maxDeduplicatedErrors) {
          deduplication = new WeakMap();
          deduplicatedCount = 0;
        }
        deduplication.set(object, { id, time: performance.now() });
        deduplicatedCount += 1;
      }
      return id;
    } catch {
      count('capture_failure');
      return null;
    }
  }

  async function flush(options: FlushOptions = {}): Promise<FlushResult> {
    const timeout = options.timeoutMs ?? 5000;
    const timeoutMs = Number.isFinite(timeout) && timeout >= 0 ? Math.min(timeout, 60000) : 5000;
    const deadline = performance.now() + timeoutMs;
    const before = totalDropped;
    const observer: Observer = { acknowledged: new Set(), wake: () => undefined };
    observers.add(observer);
    let timedOut = false;
    try {
      for (const entry of queue) if (entry.attempts === 0) entry.readyAt = performance.now();
      schedule(0);
      while (queue.length > 0 && state !== 'closed') {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          timedOut = true;
          break;
        }
        await new Promise<void>((resolve) => {
          let wakeTimer: ReturnType<typeof setTimeout> | undefined;
          observer.wake = () => {
            if (wakeTimer !== undefined) clearTimeout(wakeTimer);
            observer.wake = () => undefined;
            resolve();
          };
          wakeTimer = setTimeout(observer.wake, remaining);
        });
      }
      return {
        acknowledgedIds: [...observer.acknowledged],
        pendingIds: queue.map((entry) => entry.event.id),
        droppedCount: totalDropped - before,
        timedOut,
      };
    } finally {
      observers.delete(observer);
    }
  }

  function captureNamed(
    interaction: boolean,
    level: LogLevel | undefined,
    name: string,
    properties: TrackProperties = {},
    context?: CaptureContext,
  ): string | null {
    try {
      if (!allowed(generation, level !== undefined)) return null;
      if (level && logLevels.indexOf(level) < logLevels.indexOf(config.logLevel)) {
        count('log_level');
        return null;
      }
      const captureGeneration = generation;
      const registry = level ? config.logs : config.events;
      const validName =
        typeof name === 'string' && /^[a-z][a-z0-9_.-]*$/.test(name) && utf8Bytes(name) <= 64;
      if (!validName || (config.mode === 'strict' && !Object.hasOwn(registry, name))) {
        count(level ? 'unregistered_log' : 'unregistered_event');
        return null;
      }
      const rate = level ? config.sampleRate.log : config.sampleRate.event;
      if (rate < 1 && Math.random() >= rate) {
        count('sampled');
        return null;
      }
      const effectiveProperties: TrackProperties =
        !interaction && superProps.size > 0
          ? { ...evaluateSuperProperties(), ...properties }
          : properties;
      const sanitized = safeProperties(
        effectiveProperties,
        Object.hasOwn(registry, name) ? registry[name]! : {},
        config,
        level ? 'log' : 'event',
      );
      if (!sanitized) {
        count('invalid_properties');
        return null;
      }
      const eventMeta = resolveEventMeta(context);
      if (!eventMeta) {
        count('invalid_event');
        return null;
      }
      const normalized = normalizeContext(
        context,
        contextProvider?.(interaction),
        config.source === 'browser'
          ? !level && name === viewEvent && permitted(config.browserDetails)
          : undefined,
      );
      const wasTruncated = normalized.truncated || sanitized.truncated;
      return enqueue(
        {
          id: eventMeta.id,
          occurred_at: eventTime(eventMeta.occurredAt),
          kind: level ? 'log' : 'event',
          ...(level ? { level } : {}),
          name,
          properties: sanitized.properties,
          context: normalized.context,
          ...(wasTruncated ? { truncated: true } : {}),
          ...(rate < 1 ? { sample_rate: rate } : {}),
        },
        captureGeneration,
      );
    } catch {
      count('capture_failure');
      return null;
    }
  }

  const track = captureNamed.bind(undefined, false, undefined);
  return {
    track,
    captureInteraction: captureNamed.bind(undefined, true, undefined),
    trace: captureNamed.bind(undefined, false, 'TRACE'),
    debug: captureNamed.bind(undefined, false, 'DEBUG'),
    info: captureNamed.bind(undefined, false, 'INFO'),
    warn: captureNamed.bind(undefined, false, 'WARN'),
    error: captureNamed.bind(undefined, false, 'ERROR'),
    fatal: captureNamed.bind(undefined, false, 'FATAL'),
    registerProperties(properties: SuperProperties) {
      if (state === 'closing' || state === 'closed') return;
      for (const [key, value] of Object.entries(properties)) {
        if (!key || key === '__proto__' || key.includes('\0') || utf8Bytes(key) > 128) continue;
        if (value === undefined) {
          superProps.delete(key);
        } else if (superProps.has(key) || superProps.size < 32) {
          superProps.set(key, value);
        }
      }
    },
    unregisterProperty(key: string) {
      superProps.delete(key);
    },
    getRegisteredProperties() {
      return evaluateSuperProperties();
    },
    trackTimerStart(eventName: string) {
      if (!allowed() || !eventName || timers.size >= 64) return;
      timers.set(eventName, { accumulatedMs: 0, startedAt: performance.now() });
    },
    trackTimerPause(eventName: string) {
      const current = timers.get(eventName);
      if (!current || current.startedAt === null) return;
      current.accumulatedMs += Math.max(0, performance.now() - current.startedAt);
      current.startedAt = null;
    },
    trackTimerResume(eventName: string) {
      const current = timers.get(eventName);
      if (!current || current.startedAt !== null) return;
      current.startedAt = performance.now();
    },
    trackTimerEnd(eventName: string, properties: TrackProperties = {}, context?: CaptureContext) {
      const current = timers.get(eventName);
      if (!current) return null;
      timers.delete(eventName);
      const elapsed =
        current.accumulatedMs +
        (current.startedAt !== null ? Math.max(0, performance.now() - current.startedAt) : 0);
      const durationMs = Math.max(0, Math.round(elapsed));
      const captureGeneration = generation;
      try {
        const merged: TrackProperties = { ...properties, event_duration_ms: durationMs };
        if (!allowed(captureGeneration)) return null;
        return track(eventName, merged, context);
      } catch {
        count('capture_failure');
        return null;
      }
    },
    setEnabled(nextEnabled: boolean) {
      if (state === 'closing' || state === 'closed') return;
      enabled = Boolean(nextEnabled);
      if (!enabled) {
        generation++;
        deduplication = new WeakMap();
        deduplicatedCount = 0;
        timers.clear();
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        cancelRequests();
        for (const entry of queue.slice()) removeQuiet(entry, 'disabled');
        queuePersistence?.clear();
        notify();
      }
    },
    isEnabled() {
      return enabled && state !== 'closing' && state !== 'closed';
    },
    captureError(error, context) {
      return capture(error, context, 'manual', true);
    },
    captureWithMechanism: capture,
    flush,
    close(options = {}) {
      closePromise ??= (async () => {
        state = 'closing';
        for (const cleanup of cleanups) {
          try {
            cleanup();
          } catch {}
        }
        cleanups.clear();
        const before = totalDropped;
        const result = await flush(options);
        if (queuePersistence) {
          applyDetailChoice(queue.slice(), 'restore');
          persistQueue();
        }
        for (const entry of queue.slice()) {
          const saved = queuePersistence?.get(entry.event.id);
          removeQuiet(entry, saved && saved !== 'removed' ? undefined : 'close_unconfirmed');
        }
        state = 'closed';
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        cancelRequests();
        deduplication = new WeakMap();
        contextProvider = undefined;
        config.token = undefined;
        config.events = {};
        config.logs = {};
        config.errorProperties = {};
        config.errorCodes = [];
        config.safeMessages = {};
        config.eventFilter = undefined;
        config.browserDetails = undefined;
        superProps.clear();
        timers.clear();
        result.droppedCount = totalDropped - before;
        notify();
        return result;
      })();
      return closePromise;
    },
    getDiagnostics() {
      return { dropped: { ...dropped }, queuedEvents: queue.length, queuedBytes, state };
    },
    setContextProvider(provider) {
      if (state === 'active' || state === 'flushing') contextProvider = provider;
    },
    onClose(cleanup) {
      cleanups.add(cleanup);
    },
    supplementWithKeepalive() {
      if (
        !enabled ||
        readingRateLimit ||
        supplementing ||
        (state !== 'active' && state !== 'flushing') ||
        config.source !== 'browser'
      )
        return;
      supplementing = true;
      try {
        const now = performance.now();
        for (const entry of queue) if (entry.attempts === 0) entry.readyAt = now;
        const entries = select(true);
        if (!entries.length) return;
        const batch = prepareDelivery(entries, envelope(entries), 'keepalive');
        if (!entries.length) return;
        keepalive ??= new AbortController();
        const signal = AbortSignal.any([
          keepalive.signal,
          AbortSignal.timeout(config.limits.requestTimeoutMs),
        ]);
        sendKeepalive(
          config.transport,
          config.endpoints[endpoint],
          batch,
          dryRunMode,
          signal,
          (delay) => {
            noteRateLimit(delay || config.limits.retryBaseMs);
            schedule();
          },
        );
        for (const entry of entries) {
          entry.firstSent ??= now;
          entry.attempts += 1;
          if (entry.inFlight) entry.supplemented = true;
          else retry(entry);
        }
        persistQueue();
      } catch {
      } finally {
        supplementing = false;
        schedule();
      }
    },
  };
}
