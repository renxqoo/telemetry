import { describe, expect, it } from 'vitest';
import { StoreError } from '../../../storage-contract/src/index.js';
import {
  coalesceFallback,
  createCoalescingDispatcher,
  createGlobalFlusherBudget,
} from '../coalescer.js';
import { arb, forAllAsync } from '../../../../tests/support/property.js';

describe('coalescer property invariants', () => {
  it('property: short-deadline waiter timeout never poisons longer-deadline coalesced siblings', async () => {
    await forAllAsync(
      arb.record({
        longWaiters: arb.int(1, 5),
        shortDeltaMs: arb.int(10, 80),
      }),
      async ({ longWaiters, shortDeltaMs }) => {
        const budget = createGlobalFlusherBudget(2);
        let groupCalls = 0;
        let soloCalls = 0;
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
            if (ctx.operation.deadlineAtMs < Date.now() + 500) {
              throw new StoreError('storage_unavailable', 'not_committed');
            }
            ctx.markCommitStarted();
            return inputs.map((x) => `group:${x.id}`);
          },
        });

        const base = Date.now();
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
