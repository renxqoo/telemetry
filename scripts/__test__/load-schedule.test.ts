import { expect, it } from 'vitest';
import { createLoadSchedule } from '../load-schedule.js';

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
