export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  bool(probability?: number): boolean;
  shuffle<T>(items: readonly T[]): T[];
}

export type Arbitrary<T> = (rng: Rng) => T;

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function int(min: number, max: number): number {
    return min + Math.floor(next() * (max - min + 1));
  }
  function pick<T>(items: readonly T[]): T {
    return items[int(0, items.length - 1)]!;
  }
  function bool(probability = 0.5): boolean {
    return next() < probability;
  }
  function shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = int(0, i);
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  }
  return { next, int, pick, bool, shuffle };
}

export function samples<T>(seed: number, runs: number, arbitrary: Arbitrary<T>): T[] {
  const rng = createRng(seed);
  return Array.from({ length: runs }, () => arbitrary(rng));
}

export function sampleCases<T extends string | number>(
  seed: number,
  runs: number,
  arbitrary: Arbitrary<T>,
  ...boundaries: T[]
): T[] {
  return [...new Set([...boundaries, ...samples(seed, runs, arbitrary)])];
}

function formatCounterexample(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'bigint' ? `${item}n` : item,
    );
  } catch {
    return String(value);
  }
}

export function forAll<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T, rng: Rng) => void,
  options: { seed?: number; runs?: number } = {},
): void {
  const seed = options.seed ?? 0x51a7f3c9;
  const runs = options.runs ?? 100;
  const rng = createRng(seed);
  for (let run = 0; run < runs; run++) {
    const value = arbitrary(rng);
    try {
      predicate(value, rng);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[property failed] seed=${seed} run=${run} input=${formatCounterexample(value)}: ${detail}`,
        { cause: error },
      );
    }
  }
}

export async function forAllAsync<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T, rng: Rng) => Promise<void>,
  options: { seed?: number; runs?: number } = {},
): Promise<void> {
  const seed = options.seed ?? 0x51a7f3c9;
  const runs = options.runs ?? 50;
  const rng = createRng(seed);
  for (let run = 0; run < runs; run++) {
    const value = arbitrary(rng);
    try {
      await predicate(value, rng);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[property failed] seed=${seed} run=${run} input=${formatCounterexample(value)}: ${detail}`,
        { cause: error },
      );
    }
  }
}

const lowerHex = '0123456789abcdef';
const mixedHex = '0123456789abcdefABCDEF';
const asciiPrintable = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./: ';
const utf8Pool = [
  ...'abcdefghijklmnopqrstuvwxyz0123456789_-./ '.split(''),
  '汉',
  '字',
  'é',
  'ß',
  'Ω',
  '😀',
  '🚀',
];

export const arb = {
  boolean:
    (probability = 0.5): Arbitrary<boolean> =>
    (rng) =>
      rng.bool(probability),

  constantFrom:
    <T>(...values: readonly T[]): Arbitrary<T> =>
    (rng) =>
      rng.pick(values),

  oneOf:
    <T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> =>
    (rng) =>
      rng.pick(arbs)(rng),

  map:
    <A, B>(source: Arbitrary<A>, fn: (value: A, rng: Rng) => B): Arbitrary<B> =>
    (rng) =>
      fn(source(rng), rng),

  int: (min: number, max: number): Arbitrary<number> => {
    const edges = [min, max, 0, 1, -1].filter((v) => v >= min && v <= max);
    return (rng) => (edges.length && rng.bool(0.15) ? rng.pick(edges) : rng.int(min, max));
  },

  bigInt: (min: bigint, max: bigint): Arbitrary<bigint> => {
    const span = max - min;
    const candidates = [
      min,
      max,
      0n,
      1n,
      -1n,
      9007199254740991n,
      -9007199254740991n,
      9223372036854775807n,
      -9223372036854775808n,
      18446744073709551615n,
    ].filter((v) => v >= min && v <= max);
    return (rng) => {
      if (candidates.length && rng.bool(0.2)) return rng.pick(candidates);
      let bits = 0n;
      for (let i = 0; i < 3; i++)
        bits = (bits << 32n) | BigInt(Math.floor(rng.next() * 4294967296));
      return min + (bits % (span + 1n));
    };
  },

  float:
    (min = 0, max = 1): Arbitrary<number> =>
    (rng) => {
      if (rng.bool(0.1)) return rng.bool() ? min : max;
      return min + rng.next() * (max - min);
    },

  ieeeRate: (): Arbitrary<number> => (rng) => {
    const special = [
      0,
      -0,
      1,
      0.5,
      0.25,
      0.125,
      0.1,
      0.01,
      Number.MIN_VALUE,
      Number.MIN_VALUE * 2,
      2 ** -1022,
      2 ** -1022 * 1.5,
      2 ** -64,
      2 ** -65,
      2 ** -63,
      2 ** -53,
      1 - 2 ** -53,
      1 - 2 ** -52,
    ];
    if (rng.bool(0.25)) return rng.pick(special);
    if (rng.bool(0.3)) {
      const exp = rng.int(-1074, -1);
      const mant = 1 + rng.next();
      return Math.min(1, mant * 2 ** exp);
    }
    return rng.next();
  },

  finiteDouble: (): Arbitrary<number> => (rng) => {
    const special = [
      0,
      -0,
      1,
      -1,
      0.5,
      1.25,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 2,
      -Number.MAX_SAFE_INTEGER - 2,
      1e20,
      -1e20,
      1e308,
      -1e308,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
    ];
    if (rng.bool(0.3)) return rng.pick(special);
    const sign = rng.bool() ? 1 : -1;
    const exp = rng.int(-30, 30);
    return sign * (1 + rng.next()) * 10 ** exp;
  },

  string:
    (
      alphabet: string | readonly string[] = asciiPrintable,
      minLen = 0,
      maxLen = 24,
    ): Arbitrary<string> =>
    (rng) => {
      const len = rng.int(minLen, maxLen);
      let out = '';
      for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)]!;
      return out;
    },

  utf8String:
    (minLen = 0, maxLen = 24): Arbitrary<string> =>
    (rng) => {
      const len = rng.int(minLen, maxLen);
      let out = '';
      for (let i = 0; i < len; i++) out += rng.pick(utf8Pool);
      return out;
    },

  hex:
    (length: number, nonZero = true, mixedCase = false): Arbitrary<string> =>
    (rng) => {
      const chars = mixedCase ? mixedHex : lowerHex;
      for (;;) {
        let out = '';
        for (let i = 0; i < length; i++) out += chars[rng.int(0, chars.length - 1)]!;
        if (!nonZero || !/^0+$/.test(out)) return out;
      }
    },

  uuidV4:
    (mixedCase = false): Arbitrary<string> =>
    (rng) => {
      const chars = mixedCase ? mixedHex : lowerHex;
      const variant = mixedCase ? '89abAB' : '89ab';
      const chunk = (n: number) => {
        let s = '';
        for (let i = 0; i < n; i++) s += chars[rng.int(0, chars.length - 1)]!;
        return s;
      };
      return `${chunk(8)}-${chunk(4)}-4${chunk(3)}-${variant[rng.int(0, variant.length - 1)]}${chunk(3)}-${chunk(12)}`;
    },

  uuidAnyVersion:
    (mixedCase = false): Arbitrary<string> =>
    (rng) => {
      const chars = mixedCase ? mixedHex : lowerHex;
      const version = String(rng.int(1, 8));
      const variant = mixedCase ? '89abAB' : '89ab';
      const chunk = (n: number) => {
        let s = '';
        for (let i = 0; i < n; i++) s += chars[rng.int(0, chars.length - 1)]!;
        return s;
      };
      return `${chunk(8)}-${chunk(4)}-${version}${chunk(3)}-${variant[rng.int(0, variant.length - 1)]}${chunk(3)}-${chunk(12)}`;
    },

  instant:
    (minYear = 1970, maxYear = 2099): Arbitrary<string> =>
    (rng) => {
      const year = rng.int(minYear, maxYear);
      const month = rng.int(0, 11);
      const day = rng.int(1, 28);
      const hour = rng.int(0, 23);
      const minute = rng.int(0, 59);
      const second = rng.int(0, 59);
      const ms = rng.int(0, 999);
      const d = new Date(0);
      d.setUTCFullYear(year, month, day);
      d.setUTCHours(hour, minute, second, ms);
      return d.toISOString();
    },

  array:
    <T>(item: Arbitrary<T>, minLen = 0, maxLen = 8): Arbitrary<T[]> =>
    (rng) => {
      const len = rng.int(minLen, maxLen);
      const out: T[] = [];
      for (let i = 0; i < len; i++) out.push(item(rng));
      return out;
    },

  record:
    <S extends Record<string, Arbitrary<unknown>>>(
      shape: S,
    ): Arbitrary<{ [K in keyof S]: ReturnType<S[K]> }> =>
    (rng) => {
      const out: Record<string, unknown> = {};
      for (const [key, gen] of Object.entries(shape)) out[key] = gen(rng);
      return out as { [K in keyof S]: ReturnType<S[K]> };
    },
};
