import { describe, expect, it } from 'vitest';
import { compareCanonicalValues } from '../analytics-equivalence.js';

describe('Phase 5 dual-engine canonical equivalence comparator', () => {
  it('enforces exact integer equality, strict null-vs-zero separation, and bounded ratio tolerance', () => {
    expect(
      compareCanonicalValues({ count: 10, rate: 2 / 3 }, { count: 10, rate: 2 / 3 + 1e-14 }),
    ).toEqual([]);
    expect(compareCanonicalValues({ count: 10 }, { count: 11 })).toEqual([
      { path: '$.count', left: 10, right: 11 },
    ]);
    expect(compareCanonicalValues({ rate: null }, { rate: 0 })).toEqual([
      { path: '$.rate', left: null, right: 0 },
    ]);
    expect(compareCanonicalValues({ rate: 0.5 }, { rate: 0.5 + 1e-9 })).toHaveLength(1);
  });
});
