import { StoreError, type OperationOptions } from '../../storage-contract/src/index.js';

export const coalesceFallback = Symbol('coalesce_fallback');

export interface GlobalFlusherBudget {
  readonly maxFlushers: number;
  active: number;
  readonly listeners: Set<() => void>;
}

export function createGlobalFlusherBudget(maxFlushers: number): GlobalFlusherBudget {
  return {
    maxFlushers: Math.max(1, maxFlushers),
    active: 0,
    listeners: new Set(),
  };
}

interface CoalesceWaiter<TInput, TResult> {
  input: TInput;
  operation: OperationOptions;
  resolve: (value: TResult) => void;
  reject: (error: unknown) => void;
  settled: boolean;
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
  runSolo: (input: TInput, operation: OperationOptions) => Promise<TResult>;
  runGroup: (inputs: readonly TInput[], ctx: CoalescedGroupContext) => Promise<readonly TResult[]>;
}

export interface CoalescingDispatcher<TInput, TResult> {
  enqueue(laneKey: string, input: TInput, operation: OperationOptions): Promise<TResult>;
  rejectQueued(): void;
}

interface Lane<TInput, TResult> {
  queue: CoalesceWaiter<TInput, TResult>[];
  active: number;
}

export function createCoalescingDispatcher<TInput, TResult>(
  options: CoalescingDispatcherOptions<TInput, TResult>,
): CoalescingDispatcher<TInput, TResult> {
  const lanes = new Map<string, Lane<TInput, TResult>>();
  const pendingLaneKeys = new Set<string>();
  const { budget } = options;
  let closing = false;

  function cleanupWaiter(waiter: CoalesceWaiter<TInput, TResult>): void {
    clearTimeout(waiter.timer);
    waiter.operation.signal.removeEventListener('abort', waiter.onAbort);
  }

  function schedulePendingLanes(): void {
    if (closing || budget.active >= budget.maxFlushers) return;
    for (const laneKey of pendingLaneKeys) {
      if (budget.active >= budget.maxFlushers) break;
      const lane = lanes.get(laneKey);
      if (!lane || lane.queue.length === 0) {
        pendingLaneKeys.delete(laneKey);
        if (lane && lane.active === 0) lanes.delete(laneKey);
        continue;
      }
      if (lane.active < options.maxLaneFlushers) {
        pendingLaneKeys.delete(laneKey);
        void drainLane(laneKey, lane);
      }
    }
  }

  budget.listeners.add(schedulePendingLanes);

  function notifyBudgetListeners(): void {
    for (const listener of budget.listeners) {
      if (budget.active >= budget.maxFlushers) break;
      listener();
    }
  }

  async function drainLane(laneKey: string, lane: Lane<TInput, TResult>): Promise<void> {
    lane.active += 1;
    budget.active += 1;
    try {
      while (lane.queue.length > 0 && !closing) {
        const now = Date.now();
        const group: CoalesceWaiter<TInput, TResult>[] = [];
        const seenKeys = new Set<string>();
        let totalItems = 0;
        let idx = 0;
        while (idx < lane.queue.length) {
          const waiter = lane.queue[idx]!;
          if (waiter.settled) {
            lane.queue.splice(idx, 1);
            continue;
          }
          if (waiter.operation.signal.aborted || waiter.operation.deadlineAtMs <= now) {
            lane.queue.splice(idx, 1);
            waiter.settled = true;
            cleanupWaiter(waiter);
            waiter.reject(new StoreError('storage_unavailable'));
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
          totalItems += count;
        }
        if (group.length === 0) break;

        if (group.length === 1) {
          const only = group[0]!;
          try {
            only.resolve(await options.runSolo(only.input, only.operation));
          } catch (error) {
            only.reject(error);
          }
          continue;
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
            !commitStarted &&
            minDeadline < maxDeadline &&
            error instanceof StoreError &&
            error.code === 'storage_unavailable' &&
            error.outcome === 'not_committed';
          if (
            error === coalesceFallback ||
            (!commitStarted && aborted.size > 0) ||
            deadlineMismatchRetry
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
      }
    } finally {
      lane.active -= 1;
      budget.active -= 1;
      if (lane.queue.length > 0 && !closing) {
        if (lane.active < options.maxLaneFlushers && budget.active < budget.maxFlushers) {
          void drainLane(laneKey, lane);
        } else {
          pendingLaneKeys.add(laneKey);
        }
      } else if (lane.active === 0 && lane.queue.length === 0) {
        pendingLaneKeys.delete(laneKey);
        lanes.delete(laneKey);
      }
      notifyBudgetListeners();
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
        lane = { queue: [], active: 0 };
        lanes.set(laneKey, lane);
      }
      if (lane.queue.length >= options.maxQueuePerLane) {
        return Promise.reject(new StoreError('overloaded'));
      }
      return new Promise<TResult>((resolve, reject) => {
        const waiter: CoalesceWaiter<TInput, TResult> = {
          input,
          operation,
          resolve,
          reject,
          settled: false,
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
          onAbort: () => {
            if (waiter.settled) return;
            waiter.settled = true;
            clearTimeout(waiter.timer);
            const pos = lane.queue.indexOf(waiter);
            if (pos >= 0) lane.queue.splice(pos, 1);
            reject(new StoreError('storage_unavailable'));
          },
        };
        waiter.timer = setTimeout(
          () => {
            if (waiter.settled) return;
            waiter.settled = true;
            operation.signal.removeEventListener('abort', waiter.onAbort);
            const pos = lane.queue.indexOf(waiter);
            if (pos >= 0) lane.queue.splice(pos, 1);
            reject(new StoreError('overloaded'));
          },
          Math.max(1, Math.min(options.poolWaitMs, leftMs)),
        );
        operation.signal.addEventListener('abort', waiter.onAbort, { once: true });
        lane.queue.push(waiter);
        if (lane.active < options.maxLaneFlushers && budget.active < budget.maxFlushers) {
          void drainLane(laneKey, lane);
        } else {
          pendingLaneKeys.add(laneKey);
        }
      });
    },
    rejectQueued(): void {
      closing = true;
      budget.listeners.delete(schedulePendingLanes);
      pendingLaneKeys.clear();
      for (const lane of lanes.values()) {
        for (const waiter of lane.queue.splice(0)) {
          if (!waiter.settled) {
            waiter.settled = true;
            cleanupWaiter(waiter);
            waiter.reject(new StoreError('overloaded'));
          }
        }
      }
    },
  };
}
