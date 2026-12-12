import { performance } from 'node:perf_hooks';
import { StoreError, type OperationOptions } from '../../storage-contract/src/index.js';
import { RequestDeadlineExceeded } from './connections.js';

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
  operation: OperationOptions;
  resolve: (value: TResult) => void;
  reject: (error: unknown) => void;
  settled: boolean;
  queueExpires: number;
  timer: ReturnType<typeof setTimeout>;
  onAbort: () => void;
}

export interface CoalescedGroupContext {
  operation: OperationOptions;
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
  runSolo: (input: TInput, operation: OperationOptions) => Promise<TResult>;
  runGroup: (inputs: readonly TInput[], ctx: CoalescedGroupContext) => Promise<readonly TResult[]>;
}

export interface CoalescingDispatcher<TInput, TResult> {
  enqueue(laneKey: string, input: TInput, operation: OperationOptions): Promise<TResult>;
  rejectQueued(): void;
}

interface Lane<TInput, TResult> {
  queue: CoalesceWaiter<TInput, TResult>[];
  activeKeys: Set<string>;
  flush: () => void;
  active: number;
}

export function createCoalescingDispatcher<TInput, TResult>(
  options: CoalescingDispatcherOptions<TInput, TResult>,
): CoalescingDispatcher<TInput, TResult> {
  const lanes = new Map<string, Lane<TInput, TResult>>();
  const { budget } = options;
  let closing = false;

  function cleanupWaiter(waiter: CoalesceWaiter<TInput, TResult>): void {
    clearTimeout(waiter.timer);
    waiter.operation.signal.removeEventListener('abort', waiter.onAbort);
  }

  function createAdmissionCheck(lane: Lane<TInput, TResult>) {
    const unavailable = new Set(lane.activeKeys);
    function defer(waiter: CoalesceWaiter<TInput, TResult>) {
      for (const key of waiter.serialKeys) unavailable.add(key);
    }
    function canAdmit(waiter: CoalesceWaiter<TInput, TResult>) {
      if (!waiter.serialKeys.some((key) => unavailable.has(key))) return true;
      defer(waiter);
      return false;
    }
    return { canAdmit, defer };
  }

  function markReady(lane: Lane<TInput, TResult>): void {
    if (
      !closing &&
      lane.active < options.maxLaneFlushers &&
      lane.queue.length > 0 &&
      (!lane.activeKeys.size || lane.queue.some(createAdmissionCheck(lane).canAdmit))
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
      const admission = options.serialKeys ? createAdmissionCheck(lane) : undefined;
      const seenKeys = new Set<string>();
      let totalItems = 0;
      let idx = 0;
      while (idx < lane.queue.length) {
        const waiter = lane.queue[idx]!;
        if (waiter.settled) {
          lane.queue.splice(idx, 1);
          continue;
        }
        const expired = waiter.operation.signal.aborted || waiter.operation.deadlineAtMs <= now;
        if (expired || admittedAt >= waiter.queueExpires) {
          lane.queue.splice(idx, 1);
          waiter.settled = true;
          cleanupWaiter(waiter);
          waiter.reject(new StoreError(expired ? 'storage_unavailable' : 'overloaded'));
          continue;
        }
        if (admission && !admission.canAdmit(waiter)) {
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
          admission?.defer(waiter);
          idx += 1;
          continue;
        }
        lane.queue.splice(idx, 1);
        waiter.settled = true;
        cleanupWaiter(waiter);
        for (let j = 0; j < keys.length; j += 1) seenKeys.add(keys[j]!);
        group.push(waiter);
        totalItems += count;
      }
      if (group.length === 0) return;
      for (const waiter of group) for (const key of waiter.serialKeys) lane.activeKeys.add(key);

      if (group.length === 1) {
        const only = group[0]!;
        try {
          only.resolve(await options.runSolo(only.input, only.operation));
        } catch (error) {
          only.reject(error);
        }
        return;
      }

      const aborted = new Set<CoalesceWaiter<TInput, TResult>>();
      const groupController = new AbortController();
      const listeners: Array<{ signal: AbortSignal; fn: () => void }> = [];
      let commitStarted = false;
      let minDeadline = Infinity;
      let maxDeadline = -Infinity;
      for (let i = 0; i < group.length; i += 1) {
        const w = group[i]!;
        if (w.operation.deadlineAtMs < minDeadline) minDeadline = w.operation.deadlineAtMs;
        if (w.operation.deadlineAtMs > maxDeadline) maxDeadline = w.operation.deadlineAtMs;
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
        if (aborted.size > 0) throw coalesceFallback;
        const results = await options.runGroup(
          group.map((w) => w.input),
          {
            operation: { signal: groupController.signal, deadlineAtMs: minDeadline },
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
            } else if (deadlineMismatchRetry && w.operation.deadlineAtMs <= minDeadline) {
              w.reject(error);
            } else {
              live.push(w);
            }
          }
          for (let i = 0; i < live.length; i += 1) {
            const w = live[i]!;
            if (w.operation.signal.aborted || Date.now() >= w.operation.deadlineAtMs) {
              w.reject(new StoreError('storage_unavailable', 'not_committed'));
              continue;
            }
            try {
              w.resolve(await options.runSolo(w.input, w.operation));
            } catch (soloError) {
              w.reject(soloError);
            }
          }
        } else {
          for (let i = 0; i < group.length; i += 1) group[i]!.reject(error);
        }
      }
    } finally {
      for (const waiter of group) for (const key of waiter.serialKeys) lane.activeKeys.delete(key);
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
      const leftMs = operation.deadlineAtMs - Date.now();
      if (leftMs <= 0) return Promise.reject(new StoreError('storage_unavailable'));
      let lane = lanes.get(laneKey);
      if (!lane) {
        const created: Lane<TInput, TResult> = {
          active: 0,
          activeKeys: new Set(),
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
        const waiter: CoalesceWaiter<TInput, TResult> = {
          input,
          serialKeys: options.serialKeys?.(input) ?? [],
          operation,
          resolve,
          reject,
          settled: false,
          queueExpires: performance.now() + options.poolWaitMs,
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
          onAbort: () => withdraw('storage_unavailable'),
        };
        const withdraw = (code: 'storage_unavailable' | 'overloaded') => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanupWaiter(waiter);
          const pos = lane.queue.indexOf(waiter);
          if (pos >= 0) lane.queue.splice(pos, 1);
          removeIdleLane(laneKey, lane);
          reject(new StoreError(code));
          markReady(lane);
          pumpBudget();
        };
        waiter.timer = setTimeout(
          () =>
            withdraw(operation.deadlineAtMs <= Date.now() ? 'storage_unavailable' : 'overloaded'),
          Math.max(1, Math.min(options.poolWaitMs, leftMs)),
        );
        operation.signal.addEventListener('abort', waiter.onAbort, { once: true });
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
            waiter.reject(new StoreError('overloaded'));
          }
        }
        removeIdleLane(laneKey, lane);
      }
    },
  };
}
