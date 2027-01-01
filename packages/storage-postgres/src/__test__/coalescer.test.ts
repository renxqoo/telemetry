import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { StoreError } from '../../../storage-contract/src/index.js';
import { RequestDeadlineExceeded, budget, remaining } from '../connections.js';
import {
  coalesceFallback,
  createCoalescingDispatcher,
  createGlobalFlusherBudget,
} from '../coalescer.js';
import { sampleCases, samples, arb, forAllAsync } from '../../../../tests/support/property.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('coalescer property invariants', () => {
  it('property: duplicate items cannot reorder a chain of shared issue keys across lanes', async () => {
    await forAllAsync(
      arb.record({ count: arb.int(3, 9), width: arb.int(1, 4), group: arb.int(2, 6) }),
      async ({ count, width, group }) => {
        const held = gate();
        const actual: number[] = [];
        const dispatcher = createCoalescingDispatcher<number, number>({
          budget: createGlobalFlusherBudget(1),
          maxLaneFlushers: 1,
          maxQueuePerLane: 12,
          maxGroupItems: 12,
          maxGroupSize: group,
          poolWaitMs: 2000,
          itemCount: () => 1,
          itemKeys: (i) => [String(Math.floor(i / 2))],
          serialKeys: (i) => [String(i), String(i + 1)],
          runSolo: async (i) => {
            if (i === -1) await held.promise;
            else actual.push(i);
            return i;
          },
          runGroup: async (items) => {
            actual.push(...items);
            return items;
          },
        });
        const order = Array.from({ length: count }, (_, i) => i);
        const pending = Promise.all(
          [-1, ...order].map((i) =>
            dispatcher.enqueue(String(i % width), i, {
              signal: new AbortController().signal,
              deadlineAtMs: Date.now() + 5000,
            }),
          ),
        );
        held.resolve();
        expect(await pending).toEqual([-1, ...order]);
        expect(actual).toEqual(order);
      },
      { seed: 710, runs: 40 },
    );
  });

  it('a duplicate event ID must not let later writes overtake a waiting issue fingerprint', async () => {
    const held = gate();
    const batches: string[][] = [];
    type Input = { id: string; events: string[]; issues: string[] };
    const dispatcher = createCoalescingDispatcher<Input, string>({
      budget: createGlobalFlusherBudget(1),
      maxLaneFlushers: 1,
      maxQueuePerLane: 8,
      maxGroupSize: 4,
      maxGroupItems: 8,
      poolWaitMs: 1000,
      itemCount: (input) => input.events.length,
      itemKeys: (input) => input.events,
      serialKeys: (input) => input.issues,
      runSolo: async ({ id }) => {
        if (id === 'hold') await held.promise;
        else batches.push([id]);
        return id;
      },
      runGroup: async (inputs) => {
        const ids = inputs.map(({ id }) => id);
        batches.push(ids);
        return ids;
      },
    });
    const enqueue = (id: string, events: string[], issues: string[]) =>
      dispatcher.enqueue(
        'events',
        { id, events, issues },
        {
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5000,
        },
      );
    const pending = Promise.all([
      enqueue('hold', ['h'], []),
      enqueue('first', ['x'], ['a']),
      enqueue('replay', ['x', 'y'], ['a', 'b']),
      enqueue('later', ['z'], ['b']),
    ]);
    held.resolve();
    await pending;
    const replay = batches.findIndex((ids) => ids.includes('replay'));
    const later = batches.findIndex((ids) => ids.includes('later'));
    expect(replay).toBeGreaterThan(0);
    expect(later).toBeGreaterThanOrEqual(replay);
  });

  it('keeps overlapping keys in order and wakes independent work when a blocked batch is cancelled', async () => {
    const held = gate();
    const started: string[] = [];
    const dispatcher = createCoalescingDispatcher<{ id: string; keys: string[] }, string>({
      budget: createGlobalFlusherBudget(2),
      maxLaneFlushers: 2,
      maxQueuePerLane: 8,
      maxGroupSize: 4,
      maxGroupItems: 8,
      poolWaitMs: 1000,
      itemCount: () => 1,
      itemKeys: (input) => [input.id],
      serialKeys: (input) => input.keys,
      runSolo: async ({ id }) => {
        started.push(id);
        if (id === 'first') await held.promise;
        return id;
      },
      runGroup: async (inputs) => {
        const ids = inputs.map(({ id }) => id);
        started.push(...ids);
        return ids;
      },
    });
    const enqueue = (id: string, keys: string[], controller = new AbortController()) =>
      dispatcher.enqueue(
        'events',
        { id, keys },
        { signal: controller.signal, deadlineAtMs: Date.now() + 5000 },
      );
    const controller = new AbortController();
    const first = enqueue('first', ['a']);
    const mixed = enqueue('mixed', ['a', 'b'], controller);
    const second = enqueue('second', ['b']);
    try {
      await expect(enqueue('independent', ['c'])).resolves.toBe('independent');
      expect(started).toEqual(['first', 'independent']);
      controller.abort();
      await expect(mixed).rejects.toMatchObject({
        code: 'storage_unavailable',
        outcome: 'not_committed',
      });
      await expect(second).resolves.toBe('second');
    } finally {
      held.resolve();
      await Promise.allSettled([first, mixed, second]);
    }
    await expect(enqueue('last', ['a', 'b'])).resolves.toBe('last');
  });

  it.each(['complete', 'cancel', 'expire'])(
    'serializes overlapping issues across lanes and wakes successors on %s',
    async (outcome) => {
      const held = gate();
      const started: string[] = [];
      const dispatcher = createCoalescingDispatcher<{ id: string; keys: string[] }, string>({
        budget: createGlobalFlusherBudget(2),
        maxLaneFlushers: 2,
        maxQueuePerLane: 8,
        maxGroupSize: 4,
        maxGroupItems: 8,
        poolWaitMs: 1000,
        itemCount: () => 1,
        itemKeys: (input) => [input.id],
        serialKeys: (input) => input.keys,
        runSolo: async ({ id }) => {
          started.push(id);
          if (id === 'first') await held.promise;
          return id;
        },
        runGroup: async (inputs) => {
          const ids = inputs.map(({ id }) => id);
          started.push(...ids);
          return ids;
        },
      });
      const cancel = new AbortController();
      const enqueue = (lane: string, id: string, keys: string[]) =>
        dispatcher.enqueue(
          lane,
          { id, keys },
          {
            signal: id === 'bridge' ? cancel.signal : new AbortController().signal,
            deadlineAtMs: Date.now() + (id === 'bridge' && outcome === 'expire' ? 50 : 5000),
          },
        );
      const first = enqueue('v1', 'first', ['a']);
      const bridge = enqueue('v2', 'bridge', ['a', 'b', 'b']);
      const second = enqueue('v3', 'second', ['b']);
      const last = enqueue('v1', 'last', ['a']);
      const pending = Promise.allSettled([first, bridge, second, last]);
      try {
        await expect(enqueue('v1', 'independent', ['c'])).resolves.toBe('independent');
        expect(started).toEqual(['first', 'independent']);
        if (outcome === 'complete') {
          held.resolve();
          await expect(bridge).resolves.toBe('bridge');
        } else {
          if (outcome === 'cancel') cancel.abort();
          await expect(bridge).rejects.toMatchObject({
            code: 'storage_unavailable',
            outcome: 'not_committed',
          });
          await expect(second).resolves.toBe('second');
          expect(started).toEqual(['first', 'independent', 'second']);
        }
      } finally {
        held.resolve();
        await pending;
      }
      await expect(Promise.all([first, second, last])).resolves.toEqual([
        'first',
        'second',
        'last',
      ]);
      if (outcome === 'complete') {
        expect(started.indexOf('bridge')).toBeLessThan(started.indexOf('second'));
        expect(started.indexOf('bridge')).toBeLessThan(started.indexOf('last'));
      }
      await expect(enqueue('v4', 'reused', ['a', 'b'])).resolves.toBe('reused');
    },
  );

  it('property: short-deadline waiter timeout never poisons longer-deadline coalesced siblings', async () => {
    await forAllAsync(
      arb.record({
        longWaiters: arb.int(1, 5),
        shortDeltaMs: arb.int(40, 90),
        queuedMs: arb.int(0, 10),
      }),
      async ({ longWaiters, shortDeltaMs, queuedMs }) => {
        const budget = createGlobalFlusherBudget(2);
        let groupCalls = 0;
        let soloCalls = 0;
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const monotone = vi.spyOn(performance, 'now').mockReturnValue(0);
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        const dispatcher = createCoalescingDispatcher<{ id: string; tag: string }, string>({
          budget,
          maxLaneFlushers: 2,
          maxQueuePerLane: 64,
          maxGroupSize: 16,
          maxGroupItems: 64,
          poolWaitMs: 5000,
          itemCount: () => 1,
          itemKeys: (input) => [input.id],
          runSolo: async (input) => {
            soloCalls += 1;
            if (input.tag === 'blocker') await gate;
            return `solo:${input.id}`;
          },
          runGroup: async (inputs, ctx) => {
            groupCalls += 1;
            if (inputs.some((input) => input.tag === 'short')) {
              expect(ctx.operation.deadlineAtMs).toBe(base + shortDeltaMs - queuedMs);
              clock.mockReturnValue(base + shortDeltaMs - 26);
              throw new RequestDeadlineExceeded();
            }
            ctx.markCommitStarted();
            return inputs.map((x) => `group:${x.id}`);
          },
        });

        try {
          const blocker = dispatcher.enqueue(
            'same-lane',
            { id: 'blk', tag: 'blocker' },
            { signal: new AbortController().signal, deadlineAtMs: base + 10_000 },
          );
          const blocker2 = dispatcher.enqueue(
            'same-lane',
            { id: 'blk2', tag: 'blocker' },
            { signal: new AbortController().signal, deadlineAtMs: base + 10_000 },
          );
          const shortPromise = dispatcher.enqueue(
            'same-lane',
            { id: 'short-1', tag: 'short' },
            { signal: new AbortController().signal, deadlineAtMs: base + shortDeltaMs },
          );
          const longPromises = Array.from({ length: longWaiters }, (_, i) =>
            dispatcher.enqueue(
              'same-lane',
              { id: `long-${i}`, tag: 'long' },
              { signal: new AbortController().signal, deadlineAtMs: base + 10_000 },
            ),
          );
          monotone.mockReturnValue(queuedMs);
          releaseGate();
          await expect(blocker).resolves.toBe('solo:blk');
          await expect(blocker2).resolves.toBe('solo:blk2');
          await expect(shortPromise).rejects.toMatchObject({
            code: 'storage_unavailable',
            outcome: 'not_committed',
          });
          const longResults = await Promise.all(longPromises);
          expect(longResults).toEqual(
            Array.from({ length: longWaiters }, (_, i) => `solo:long-${i}`),
          );
          expect(groupCalls).toBeGreaterThanOrEqual(1);
          expect(soloCalls).toBeGreaterThanOrEqual(2 + longWaiters);
        } finally {
          monotone.mockRestore();
          clock.mockRestore();
        }
      },
      { seed: 701, runs: 15 },
    );
  });

  it('property: global flusher budget caps total concurrent flushers across independent event and span dispatchers', async () => {
    await forAllAsync(
      arb.record({
        cap: arb.int(1, 4),
        eventLanes: arb.int(2, 6),
        spanLanes: arb.int(2, 6),
      }),
      async ({ cap, eventLanes, spanLanes }) => {
        const budget = createGlobalFlusherBudget(cap);
        let active = 0;
        let peak = 0;
        const makeDispatcher = () =>
          createCoalescingDispatcher<{ id: string }, string>({
            budget,
            maxLaneFlushers: cap + 4,
            maxQueuePerLane: 64,
            maxGroupSize: 8,
            maxGroupItems: 32,
            poolWaitMs: 5000,
            itemCount: () => 1,
            itemKeys: (input) => [input.id],
            runSolo: async (input) => {
              active += 1;
              if (active > peak) peak = active;
              await new Promise((resolve) => setTimeout(resolve, 2));
              active -= 1;
              return input.id;
            },
            runGroup: async (inputs) => {
              active += 1;
              if (active > peak) peak = active;
              await new Promise((resolve) => setTimeout(resolve, 2));
              active -= 1;
              return inputs.map((x) => x.id);
            },
          });

        const ev = makeDispatcher();
        const sp = makeDispatcher();
        const op = () => ({
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5000,
        });
        const jobs: Promise<string>[] = [];
        for (let i = 0; i < eventLanes; i += 1) {
          jobs.push(ev.enqueue(`ev:${i}`, { id: `e-${i}-a` }, op()));
          jobs.push(ev.enqueue(`ev:${i}`, { id: `e-${i}-b` }, op()));
        }
        for (let i = 0; i < spanLanes; i += 1) {
          jobs.push(sp.enqueue(`sp:${i}`, { id: `s-${i}-a` }, op()));
          jobs.push(sp.enqueue(`sp:${i}`, { id: `s-${i}-b` }, op()));
        }
        const results = await Promise.all(jobs);
        expect(results).toHaveLength((eventLanes + spanLanes) * 2);
        expect(peak).toBeLessThanOrEqual(cap);
        expect(active).toBe(0);
      },
      { seed: 702, runs: 15 },
    );
  });

  it('property: cancelling or closing queued lanes preserves FIFO admission among all surviving lanes', async () => {
    for (const { mask, width } of [
      ...Array.from({ length: 8 }, (_, mask) => ({ mask, width: 3 })),
      ...samples(7058, 20, (rng) => {
        const width = rng.int(4, 12);
        return { width, mask: rng.int(0, 2 ** width - 1) };
      }),
    ]) {
      for (const closeEvents of [false, true]) {
        const budget = createGlobalFlusherBudget(1);
        const blocker = gate();
        const started: string[] = [];
        const dispatcher = () =>
          createCoalescingDispatcher<string, string>({
            budget,
            maxLaneFlushers: 1,
            maxQueuePerLane: 4,
            maxGroupSize: 4,
            maxGroupItems: 4,
            poolWaitMs: 5000,
            itemCount: () => 1,
            itemKeys: (id) => [id],
            runSolo: async (id) => {
              started.push(id);
              if (id === 'active') await blocker.promise;
              return id;
            },
            runGroup: async (ids) => {
              started.push(...ids);
              return ids;
            },
          });
        const events = dispatcher();
        const spans = dispatcher();
        const operation = (controller = new AbortController()) => ({
          signal: controller.signal,
          deadlineAtMs: Date.now() + 5000,
        });
        const active = events.enqueue('active', 'active', operation());
        const lanes = Array.from({ length: width }, (_, i) => (i % 2 === 0 ? events : spans));
        const controllers = lanes.map(() => new AbortController());
        const queued = Promise.allSettled(
          lanes.map((lane, i) => lane.enqueue(String(i), String(i), operation(controllers[i]))),
        );
        controllers.forEach((controller, i) => {
          if (mask & (1 << i)) controller.abort();
        });
        if (closeEvents) events.rejectQueued();
        const last = spans.enqueue('last', 'last', operation());
        blocker.resolve();
        const expected = ['active'];
        const outcomes = await queued;
        for (const [i, outcome] of outcomes.entries()) {
          if (mask & (1 << i)) {
            expect(outcome).toMatchObject({
              status: 'rejected',
              reason: { code: 'storage_unavailable' },
            });
          } else if (closeEvents && lanes[i] === events) {
            expect(outcome).toMatchObject({ status: 'rejected', reason: { code: 'overloaded' } });
          } else {
            expected.push(String(i));
            expect(outcome).toEqual({ status: 'fulfilled', value: String(i) });
          }
        }
        await expect(active).resolves.toBe('active');
        await expect(last).resolves.toBe('last');
        if (closeEvents)
          await expect(events.enqueue('new', 'new', operation())).rejects.toMatchObject({
            code: 'overloaded',
          });
        expect(started).toEqual([...expected, 'last']);
      }
    }
  });

  it('property: earlier pending spans cannot starve behind a continuous event lane', async () => {
    await forAllAsync(
      arb.int(1, 6),
      async (capacity) => {
        const budget = createGlobalFlusherBudget(capacity);
        const initial = gate();
        const entered: string[] = [];
        const dispatcher = () =>
          createCoalescingDispatcher<string, string>({
            budget,
            maxLaneFlushers: capacity,
            maxQueuePerLane: 64,
            maxGroupSize: 4,
            maxGroupItems: 32,
            poolWaitMs: 1000,
            itemCount: () => 1,
            itemKeys: (id) => [id],
            runSolo: async (id) => {
              entered.push(id);
              if (id.startsWith('initial-')) await initial.promise;
              return id;
            },
            runGroup: async (ids) => {
              entered.push(...ids);
              return ids;
            },
          });
        const events = dispatcher();
        const traces = dispatcher();
        const operation = () => ({
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5000,
        });
        const first = Array.from({ length: capacity }, (_, i) =>
          events.enqueue('events', `initial-${i}`, operation()),
        );
        const span = traces.enqueue('spans', 'early-span', operation());
        const next = Array.from({ length: capacity * 2 }, (_, i) =>
          events.enqueue('events', `later-${i}`, operation()),
        );
        initial.resolve();
        await expect(Promise.all([...first, span, ...next])).resolves.toHaveLength(
          capacity * 3 + 1,
        );
        expect(entered.slice(capacity, capacity + 1)).toEqual(['early-span']);
      },
      { seed: 704, runs: 12 },
    );
  });

  it.each(['queue', 'fallback', 'live'] as const)(
    'property: clock rollback cannot renew a write budget during %s',
    async (stage) => {
      await forAllAsync(
        arb.record({ budgetMs: arb.int(1000, 4000), rollback: arb.int(1, 60000) }),
        async ({ budgetMs, rollback }) => {
          const hold = gate();
          const base = Date.now();
          const wall = vi.spyOn(Date, 'now').mockReturnValue(base);
          const monotone = vi.spyOn(performance, 'now').mockReturnValue(0);
          const elapsed = stage === 'live' ? budgetMs - 20 : budgetMs;
          function shift() {
            monotone.mockReturnValue(elapsed);
            wall.mockReturnValue(base - rollback);
          }
          const started: string[] = [];
          const dispatcher = createCoalescingDispatcher<string, string>({
            budget: createGlobalFlusherBudget(1),
            maxLaneFlushers: 1,
            maxQueuePerLane: 4,
            maxGroupSize: 4,
            maxGroupItems: 4,
            poolWaitMs: 5000,
            itemCount: () => 1,
            itemKeys: (id) => [id],
            runSolo: async (id, op) => {
              started.push(id);
              if (id === 'hold') await hold.promise;
              if (id === 'first') shift();
              if (id === 'late') expect(op.deadlineAtMs - Date.now()).toBe(20);
              return id;
            },
            runGroup: async () => {
              throw coalesceFallback;
            },
          });
          const enqueue = (id: string) =>
            dispatcher.enqueue('lane', id, {
              signal: new AbortController().signal,
              deadlineAtMs: base + budgetMs,
            });
          try {
            const first = enqueue('hold');
            const sibling = stage === 'fallback' ? enqueue('first') : undefined;
            const late = enqueue('late');
            const result = Promise.allSettled([first, sibling, late]);
            if (!sibling) shift();
            hold.resolve();
            const outcomes = await result;
            expect(outcomes[0]).toMatchObject({ status: 'fulfilled', value: 'hold' });
            if (sibling) expect(outcomes[1]).toMatchObject({ status: 'fulfilled', value: 'first' });
            if (stage === 'live')
              expect(outcomes[2]).toEqual({ status: 'fulfilled', value: 'late' });
            else {
              expect(started).not.toContain('late');
              expect(outcomes[2]).toMatchObject({
                status: 'rejected',
                reason: { code: 'storage_unavailable', outcome: 'not_committed' },
              });
            }
          } finally {
            hold.resolve();
            wall.mockRestore();
            monotone.mockRestore();
          }
        },
        { seed: 709, runs: 12 },
      );
    },
  );

  it.each(
    (['assembly', 'transaction'] as const).flatMap((stage) =>
      sampleCases(7039, 5, arb.int(1, 500000), 30000).map((rollback) => [stage, rollback] as const),
    ),
  )(
    'property: wall clock rollback during %s cannot extend a grouped write past its original budget (%s)',
    async (stage, rollback) => {
      const offset = Date.now();
      const wall = vi.spyOn(Date, 'now').mockReturnValue(offset);
      const mono = vi.spyOn(performance, 'now').mockReturnValue(0);
      const hold = gate();
      const entered: string[] = [];
      function jump() {
        mono.mockReturnValue(1000);
        wall.mockReturnValue(offset - rollback);
      }
      const dispatcher = createCoalescingDispatcher<string, string>({
        budget: createGlobalFlusherBudget(1),
        maxLaneFlushers: 1,
        maxQueuePerLane: 4,
        maxGroupItems: 4,
        maxGroupSize: 4,
        poolWaitMs: 5000,
        itemCount: () => 1,
        itemKeys: (id) => {
          if (stage === 'assembly' && id === 'second') jump();
          return [id];
        },
        runSolo: async (id) => {
          if (id === 'hold') await hold.promise;
          else entered.push(id);
          return id;
        },
        runGroup: async (items, context) => {
          if (stage === 'transaction') jump();
          remaining(budget(context.operation));
          entered.push(...items);
          return items;
        },
      });
      try {
        const outcomes = Promise.allSettled(
          ['hold', 'first', 'second'].map((id) =>
            dispatcher.enqueue('lane', id, {
              signal: new AbortController().signal,
              deadlineAtMs: offset + 1000,
            }),
          ),
        );
        mono.mockReturnValue(999);
        wall.mockReturnValue(offset + 999);
        hold.resolve();
        expect(await outcomes).toMatchObject([
          { status: 'fulfilled' },
          ...Array.from({ length: 2 }, () => ({
            status: 'rejected',
            reason: { code: 'storage_unavailable', outcome: 'not_committed' },
          })),
        ]);
        expect(entered).toEqual([]);
      } finally {
        hold.resolve();
        wall.mockRestore();
        mono.mockRestore();
      }
    },
  );

  it('property: an expired queued write cannot start when completion beats the delayed admission timer', async () => {
    await forAllAsync(
      arb.int(12, 25),
      async (waitMs) => {
        const active = gate();
        const dispatcher = createCoalescingDispatcher<string, string>({
          budget: createGlobalFlusherBudget(1),
          maxLaneFlushers: 1,
          maxQueuePerLane: 4,
          maxGroupSize: 4,
          maxGroupItems: 4,
          poolWaitMs: waitMs,
          itemCount: () => 1,
          itemKeys: (id) => [id],
          runSolo: async (id) => {
            if (id === 'active') await active.promise;
            return id;
          },
          runGroup: async (ids) => ids,
        });
        const operation = () => ({
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5000,
        });
        const first = dispatcher.enqueue('events', 'active', operation());
        const queued = dispatcher.enqueue('events', 'queued', operation());
        const outcome = Promise.allSettled([first, queued]);
        active.resolve();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs + 10);
        expect(await outcome).toEqual([
          { status: 'fulfilled', value: 'active' },
          {
            status: 'rejected',
            reason: expect.objectContaining({ code: 'overloaded', outcome: 'not_committed' }),
          },
        ]);
        await expect(dispatcher.enqueue('events', 'recovered', operation())).resolves.toBe(
          'recovered',
        );
      },
      { seed: 705, runs: 8 },
    );
  });

  it.each([0, 4990])(
    'property: unrelated pre-COMMIT storage failures at %i ms do not replay live siblings',
    async (elapsedMs) => {
      await forAllAsync(
        arb.int(2, 8),
        async (count) => {
          const initial = gate();
          const base = Date.now();
          const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
          const dispatcher = createCoalescingDispatcher<string, string>({
            budget: createGlobalFlusherBudget(1),
            maxLaneFlushers: 1,
            maxQueuePerLane: 16,
            maxGroupSize: 16,
            maxGroupItems: 16,
            poolWaitMs: 1000,
            itemCount: () => 1,
            itemKeys: (id) => [id],
            runSolo: async (id) => {
              if (id === 'initial') await initial.promise;
              return id;
            },
            runGroup: async () => {
              clock.mockReturnValue(base + elapsedMs);
              throw new StoreError('storage_unavailable');
            },
          });
          const operation = (offset: number) => ({
            signal: new AbortController().signal,
            deadlineAtMs: base + 5000 + offset,
          });
          try {
            const first = dispatcher.enqueue('events', 'initial', operation(0));
            const jobs = Array.from({ length: count }, (_, index) =>
              dispatcher.enqueue('events', String(index), operation(index)),
            );
            const outcomes = Promise.allSettled(jobs);
            initial.resolve();
            await expect(first).resolves.toBe('initial');
            expect(await outcomes).toEqual(
              Array.from({ length: count }, () => ({
                status: 'rejected',
                reason: expect.objectContaining({
                  code: 'storage_unavailable',
                  outcome: 'not_committed',
                }),
              })),
            );
          } finally {
            clock.mockRestore();
          }
        },
        { seed: 706, runs: 12 },
      );
    },
  );

  it('property: overlapping itemKeys are never coalesced together, and post-commit abort returns confirmation_unknown', async () => {
    await forAllAsync(
      arb.int(2, 6),
      async (count) => {
        const budget = createGlobalFlusherBudget(1);
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const ac = new AbortController();
        const dispatcher = createCoalescingDispatcher<{ id: string; key: string }, string>({
          budget,
          maxLaneFlushers: 1,
          maxQueuePerLane: 64,
          maxGroupSize: 16,
          maxGroupItems: 64,
          poolWaitMs: 5000,
          itemCount: () => 1,
          itemKeys: (input) => [input.key],
          runSolo: async (input) => {
            if (input.id === 'seed') await firstGate;
            return `ok:${input.id}`;
          },
          runGroup: async (inputs, ctx) => {
            const seen = new Set<string>();
            for (const item of inputs) {
              if (seen.has(item.key)) throw new Error('duplicate itemKey coalesced');
              seen.add(item.key);
            }
            if (inputs.some((x) => x.id === 'fallback')) throw coalesceFallback;
            ctx.markCommitStarted();
            if (inputs.some((x) => x.id === 'abort-me')) {
              ac.abort();
            }
            return inputs.map((x) => `grp:${x.id}`);
          },
        });

        const seed = dispatcher.enqueue(
          'lane',
          { id: 'seed', key: 'seed-key' },
          { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
        );
        const dupJobs = Array.from({ length: count }, (_, i) =>
          dispatcher.enqueue(
            'lane',
            { id: `dup-${i}`, key: 'shared-key' },
            { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
          ),
        );
        const abortedDuringCommit = dispatcher.enqueue(
          'lane',
          { id: 'abort-me', key: 'unique-a' },
          { signal: ac.signal, deadlineAtMs: Date.now() + 5000 },
        );
        const healthySibling = dispatcher.enqueue(
          'lane',
          { id: 'healthy', key: 'unique-b' },
          { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000 },
        );
        releaseFirst();
        await expect(seed).resolves.toBe('ok:seed');
        const dupResults = await Promise.all(dupJobs);
        expect(dupResults).toHaveLength(count);
        await expect(healthySibling).resolves.toBe('grp:healthy');
        await expect(abortedDuringCommit).rejects.toMatchObject({
          code: 'confirmation_unknown',
          outcome: 'unknown',
        });
      },
      { seed: 703, runs: 10 },
    );
  });
});
