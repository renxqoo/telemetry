import { performance } from 'node:perf_hooks';
import { StoreError, type OperationOptions } from '../../storage-contract/src/index.js';
import { RequestDeadlineExceeded, type ScheduledOperation } from './connections.js';

export const coalesceFallback = Symbol('coalesce_fallback');

export interface GlobalFlusherBudget {
  readonly maxFlushers: number;
  active: number;
  readonly ready: Set<() => void>;
  pumping: boolean;
}

export function createGlobalFlusherBudget(maxFlushers: number): GlobalFlusherBudget {
  return {
    maxFlushers: Math.max(1, maxFlushers),
    active: 0,
    ready: new Set(),
    pumping: false,
  };
}

interface CoalesceWaiter<TInput, TResult> {
  input: TInput;
  serialKeys: readonly string[];
  lane: Lane<TInput, TResult>;
  operation: OperationOptions;
  resolve: (value: TResult) => void;
  reject: (error: unknown) => void;
  settled: boolean;
  queueExpires: number;
  requestExpires: number;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
}

export interface CoalescedGroupContext {
  operation: ScheduledOperation;
  markCommitStarted: () => void;
}

export interface CoalescingDispatcherOptions<TInput, TResult> {
  budget: GlobalFlusherBudget;
  maxLaneFlushers: number;
  maxQueuePerLane: number;
  maxGroupSize: number;
  maxGroupItems: number;
  poolWaitMs: number;
  itemCount: (input: TInput) => number;
  itemKeys: (input: TInput) => readonly string[];
  serialKeys?: (input: TInput) => readonly string[];
  runSolo: (input: TInput, operation: ScheduledOperation) => Promise<TResult>;
  runGroup: (inputs: readonly TInput[], ctx: CoalescedGroupContext) => Promise<readonly TResult[]>;
}

export interface CoalescingDispatcher<TInput, TResult> {
  enqueue(laneKey: string, input: TInput, operation: OperationOptions): Promise<TResult>;
  rejectQueued(): void;
}

interface Lane<TInput, TResult> {
  queue: CoalesceWaiter<TInput, TResult>[];
  flush: () => void;
  active: number;
}

export function createCoalescingDispatcher<TInput, TResult>(
  options: CoalescingDispatcherOptions<TInput, TResult>,
): CoalescingDispatcher<TInput, TResult> {
  type Waiter = CoalesceWaiter<TInput, TResult>;
  const lanes = new Map<string, Lane<TInput, TResult>>();
  const serialQueues = new Map<string, Set<Waiter>>();
  const { budget } = options;
  let closing = false;

  function cleanupWaiter(waiter: CoalesceWaiter<TInput, TResult>): void {
    clearTimeout(waiter.timer);
    waiter.operation.signal.removeEventListener('abort', waiter.onAbort);
  }

  function deadline(waiter: Waiter, wall: number, monotonic: number) {
    return Math.min(
      waiter.operation.deadlineAtMs,
      wall + Math.ceil(waiter.requestExpires - monotonic),
    );
  }

  async function runSolo(waiter: Waiter) {
    const { signal } = waiter.operation;
    const now = Date.now();
    const deadlineAtMs = deadline(waiter, now, performance.now());
    if (signal.aborted || deadlineAtMs <= now) {
      waiter.reject(new RequestDeadlineExceeded());
      return;
    }
    try {
      waiter.resolve(
        await options.runSolo(waiter.input, {
          signal,
          deadlineAtMs,
          requestExpires: waiter.requestExpires,
        }),
      );
    } catch (error) {
      waiter.reject(error);
    }
  }

  function canAdmit(waiter: Waiter, grouped?: Set<Waiter>): boolean {
    for (const key of waiter.serialKeys) {
      for (const earlier of serialQueues.get(key)!) {
        if (earlier === waiter) break;
        if (!grouped?.has(earlier)) return false;
      }
    }
    return true;
  }

  function releaseKeys(waiter: Waiter) {
    for (const key of waiter.serialKeys) {
      const queue = serialQueues.get(key)!;
      const wasFirst = queue.values().next().value === waiter;
      queue.delete(waiter);
      if (!queue.size) serialQueues.delete(key);
      else if (wasFirst) {
        const next = queue.values().next().value!;
        if (!next.settled && next.lane !== waiter.lane) markReady(next.lane);
      }
    }
  }

  function markReady(lane: Lane<TInput, TResult>): void {
    if (
      !closing &&
      lane.active < options.maxLaneFlushers &&
      lane.queue.length > 0 &&
      (!serialQueues.size || lane.queue.some((waiter) => canAdmit(waiter)))
    ) {
      budget.ready.add(lane.flush);
    } else {
      budget.ready.delete(lane.flush);
    }
  }

  function pumpBudget(): void {
    if (budget.pumping) return;
    budget.pumping = true;
    try {
      for (const flush of budget.ready) {
        if (budget.active >= budget.maxFlushers) break;
        budget.ready.delete(flush);
        flush();
      }
    } finally {
      budget.pumping = false;
    }
  }

  function removeIdleLane(laneKey: string, lane: Lane<TInput, TResult>): void {
    if (lane.queue.length !== 0) return;
    budget.ready.delete(lane.flush);
    if (lane.active === 0) lanes.delete(laneKey);
  }

  async function drainLane(laneKey: string, lane: Lane<TInput, TResult>): Promise<void> {
    lane.active += 1;
    budget.active += 1;
    const group: CoalesceWaiter<TInput, TResult>[] = [];
    try {
      const now = Date.now();
      const admittedAt = performance.now();
      const grouped = serialQueues.size ? new Set<Waiter>() : undefined;
      const seenKeys = new Set<string>();
      let totalItems = 0;
      let idx = 0;
      while (idx < lane.queue.length) {
        const waiter = lane.queue[idx]!;
        if (waiter.settled) {
          lane.queue.splice(idx, 1);
          continue;
        }
        const expired = waiter.operation.signal.aborted || deadline(waiter, now, admittedAt) <= now;
        if (expired || admittedAt >= waiter.queueExpires) {
          lane.queue.splice(idx, 1);
          waiter.settled = true;
          cleanupWaiter(waiter);
          releaseKeys(waiter);
          waiter.reject(new StoreError(expired ? 'storage_unavailable' : 'overloaded'));
          continue;
        }
        if (!canAdmit(waiter, grouped)) {
          idx += 1;
          continue;
        }
        const count = options.itemCount(waiter.input);
        if (
          group.length > 0 &&
          (group.length >= options.maxGroupSize || totalItems + count > options.maxGroupItems)
        ) {
          break;
        }
        const keys = options.itemKeys(waiter.input);
        let collides = false;
        for (let j = 0; j < keys.length; j += 1) {
          if (seenKeys.has(keys[j]!)) {
            collides = true;
            break;
          }
        }
        if (collides) {
          idx += 1;
          continue;
        }
        lane.queue.splice(idx, 1);
        waiter.settled = true;
        cleanupWaiter(waiter);
        for (let j = 0; j < keys.length; j += 1) seenKeys.add(keys[j]!);
        group.push(waiter);
        grouped?.add(waiter);
        totalItems += count;
      }
      if (group.length === 0) return;

      if (group.length === 1) {
        await runSolo(group[0]!);
        return;
      }

      const aborted = new Set<CoalesceWaiter<TInput, TResult>>();
      const groupController = new AbortController();
      const listeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
      let commitStarted = false;
      let minDeadline = Infinity;
      let maxDeadline = -Infinity;
      let requestExpires = Infinity;
      for (let i = 0; i < group.length; i += 1) {
        const w = group[i]!;
        const end = deadline(w, now, admittedAt);
        minDeadline = Math.min(minDeadline, end);
        maxDeadline = Math.max(maxDeadline, end);
        requestExpires = Math.min(requestExpires, w.requestExpires);
        const fn = () => {
          aborted.add(w);
          if (!commitStarted || aborted.size === group.length) groupController.abort();
        };
        w.operation.signal.addEventListener('abort', fn, { once: true });
        listeners.push({ signal: w.operation.signal, fn });
        if (w.operation.signal.aborted) fn();
      }
      const detach = () => {
        for (let i = 0; i < listeners.length; i += 1) {
          const entry = listeners[i]!;
          entry.signal.removeEventListener('abort', entry.fn);
        }
      };

      try {
        if (aborted.size > 0 || performance.now() >= requestExpires || Date.now() >= minDeadline)
          throw coalesceFallback;
        const results = await options.runGroup(
          group.map((w) => w.input),
          {
            operation: {
              signal: groupController.signal,
              deadlineAtMs: minDeadline,
              requestExpires,
            },
            markCommitStarted: () => {
              commitStarted = true;
            },
          },
        );
        detach();
        for (let i = 0; i < group.length; i += 1) {
          const w = group[i]!;
          if (aborted.has(w)) {
            w.reject(new StoreError('confirmation_unknown', 'unknown'));
            continue;
          }
          w.resolve(results[i]!);
        }
      } catch (error) {
        detach();
        const deadlineMismatchRetry =
          minDeadline < maxDeadline && error instanceof RequestDeadlineExceeded;
        if (
          !commitStarted &&
          (error === coalesceFallback || aborted.size > 0 || deadlineMismatchRetry)
        ) {
          const live: CoalesceWaiter<TInput, TResult>[] = [];
          for (let i = 0; i < group.length; i += 1) {
            const w = group[i]!;
            if (aborted.has(w) || w.operation.signal.aborted) {
              w.reject(new StoreError('storage_unavailable', 'not_committed'));
            } else if (deadlineMismatchRetry && deadline(w, now, admittedAt) <= minDeadline) {
              w.reject(error);
            } else {
              live.push(w);
            }
          }
          for (const waiter of live) await runSolo(waiter);
        } else {
          for (let i = 0; i < group.length; i += 1) group[i]!.reject(error);
        }
      }
    } finally {
      for (const waiter of group) releaseKeys(waiter);
      lane.active -= 1;
      budget.active -= 1;
      removeIdleLane(laneKey, lane);
      markReady(lane);
      pumpBudget();
    }
  }

  return {
    enqueue(laneKey: string, input: TInput, operation: OperationOptions): Promise<TResult> {
      if (closing) return Promise.reject(new StoreError('overloaded'));
      if (operation.signal.aborted) return Promise.reject(new StoreError('storage_unavailable'));
      const entered = performance.now();
      const leftMs = operation.deadlineAtMs - Date.now();
      if (!Number.isFinite(leftMs) || leftMs <= 0)
        return Promise.reject(new StoreError('storage_unavailable'));
      let lane = lanes.get(laneKey);
      if (!lane) {
        const created: Lane<TInput, TResult> = {
          active: 0,
          queue: [],
          flush() {
            void drainLane(laneKey, created);
            markReady(created);
          },
        };
        lane = created;
        lanes.set(laneKey, created);
      }
      if (lane.queue.length >= options.maxQueuePerLane) {
        return Promise.reject(new StoreError('overloaded'));
      }
      return new Promise<TResult>((resolve, reject) => {
        const keys = options.serialKeys?.(input) ?? [];
        const waiter: Waiter = {
          input,
          lane,
          serialKeys: keys.length > 1 ? [...new Set(keys)] : keys,
          operation,
          resolve,
          reject,
          settled: false,
          queueExpires: entered + options.poolWaitMs,
          requestExpires: entered + leftMs,
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
          onAbort: () => withdraw('storage_unavailable'),
        };
        const withdraw = (code: 'storage_unavailable' | 'overloaded') => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanupWaiter(waiter);
          const pos = lane.queue.indexOf(waiter);
          if (pos >= 0) lane.queue.splice(pos, 1);
          releaseKeys(waiter);
          removeIdleLane(laneKey, lane);
          reject(new StoreError(code));
          markReady(lane);
          pumpBudget();
        };
        waiter.timer = setTimeout(
          () =>
            withdraw(
              operation.deadlineAtMs <= Date.now() || performance.now() >= waiter.requestExpires
                ? 'storage_unavailable'
                : 'overloaded',
            ),
          Math.max(1, Math.min(options.poolWaitMs, leftMs)),
        );
        operation.signal.addEventListener('abort', waiter.onAbort, { once: true });
        for (const key of waiter.serialKeys) {
          const queue = serialQueues.get(key);
          if (queue) queue.add(waiter);
          else serialQueues.set(key, new Set([waiter]));
        }
        lane.queue.push(waiter);
        markReady(lane);
        pumpBudget();
      });
    },
    rejectQueued(): void {
      closing = true;
      for (const [laneKey, lane] of lanes) {
        budget.ready.delete(lane.flush);
        for (const waiter of lane.queue.splice(0)) {
          if (!waiter.settled) {
            waiter.settled = true;
            cleanupWaiter(waiter);
            releaseKeys(waiter);
            waiter.reject(new StoreError('overloaded'));
          }
        }
        removeIdleLane(laneKey, lane);
      }
    },
  };
}
