import { expect, it } from 'vitest';
import { arb, forAll } from '../../tests/support/property.js';
import { createLoadSchedule } from '../load-schedule.js';

it.each([1, 20])(
  'property: a batch limit of %i counts refused and missed launches exactly once before the exclusive deadline',
  (limit) => {
    forAll(
      arb.record({
        duration: arb.int(1, 2000),
        rate: arb.int(0, limit === 1 ? 500 : 5000),
        polls: arb.array(
          arb.record({ elapsed: arb.int(0, 2000), available: arb.boolean() }),
          1,
          24,
        ),
      }),
      ({ duration, rate, polls }) => {
        const schedule = createLoadSchedule(duration, rate, limit);
        const batch = Math.min(rate, limit);
        const launches: number[] = [];
        for (let i = 0; i * batch * 1000 < duration * rate; i++) launches.push(i * batch * 1000);
        let attempted = 0;
        let refused = 0;
        for (const { elapsed, available } of polls.toSorted((a, b) => a.elapsed - b.elapsed)) {
          const due =
            elapsed < duration &&
            attempted < launches.length &&
            launches[attempted]! <= elapsed * rate;
          expect(schedule.take(elapsed, available)).toBe(due ? batch : 0);
          if (due) {
            attempted++;
            if (!available) refused++;
          }
        }
        expect(schedule.take(duration, true)).toBe(0);
        const missed = launches.length - attempted;
        expect(schedule).toMatchObject({
          expected: launches.length * batch,
          scheduled: attempted * batch,
          sent: (attempted - refused) * batch,
          unsent: (refused + missed) * batch,
        });
      },
      { seed: 811 },
    );
  },
);

it('fractional launch intervals do not drift into an extra batch at the exclusive deadline', () => {
  const writes = createLoadSchedule(1000, 60, 20);
  expect(writes.take(0, true)).toBe(20);
  expect(writes.take(333, true)).toBe(0);
  expect(writes.take(334, true)).toBe(20);
  expect(writes.take(667, true)).toBe(20);
  expect(writes.take(999.999, true)).toBe(0);
  expect(writes).toMatchObject({ expected: 60, scheduled: 60, sent: 60, unsent: 0 });
  const reads = createLoadSchedule(3600000, 97);
  expect(reads.expected).toBe(349200);
  expect(reads.take(0, true)).toBe(1);
  expect(reads.take(3600000, true)).toBe(0);
});

it('unsent counts include concurrency refusals and missed launches without counting either twice', () => {
  const writes = createLoadSchedule(101, 500, 20);
  expect(writes.take(0, true)).toBe(20);
  expect(writes.take(41, false)).toBe(20);
  expect(writes.take(101, true)).toBe(0);
  expect(writes).toMatchObject({ expected: 60, scheduled: 40, sent: 20, unsent: 40 });
});

it('a disabled flow stays idle while a low-rate flow launches one smaller batch immediately', () => {
  const off = createLoadSchedule(100, 0, 20);
  expect(off.take(0, true)).toBe(0);
  expect(off.unsent).toBe(0);
  const slow = createLoadSchedule(100, 3, 20);
  expect(slow.take(0, true)).toBe(3);
  expect(slow.take(99, true)).toBe(0);
  expect(slow.unsent).toBe(0);
});
