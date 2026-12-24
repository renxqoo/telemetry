import type { ConsoleStore, LlmQuery, LlmReportKind } from './console.js';
import type { AnalyticsStore, OperationOptions, ProductAccess } from './index.js';

export interface EquivalenceDiff {
  path: string;
  left: unknown;
  right: unknown;
}

export interface AnalyticsEngineDriver {
  readonly name: string;
  readonly analytics: Pick<AnalyticsStore, 'top' | 'breakdown' | 'heatmap'>;
  readonly llmReport?: ConsoleStore['llmReport'];
  watermark?(options: OperationOptions): Promise<string>;
}

export interface EquivalenceQueryCase {
  name: string;
  run(
    driver: AnalyticsEngineDriver,
    access: ProductAccess,
    options: OperationOptions,
  ): Promise<unknown>;
}

export interface EquivalenceReport {
  equivalent: boolean;
  primary: string;
  secondary: string;
  total_queries: number;
  diff_count: number;
  diffs: EquivalenceDiff[];
}

export function compareCanonicalValues(
  left: unknown,
  right: unknown,
  options: { floatTolerance?: number } = {},
  path = '$',
  diffs: EquivalenceDiff[] = [],
): EquivalenceDiff[] {
  const tolerance = options.floatTolerance ?? 1e-12;
  if (left === right) return diffs;
  if (left === null || right === null || typeof left !== typeof right) {
    diffs.push({ path, left, right });
    return diffs;
  }
  if (typeof left === 'number' && typeof right === 'number') {
    if (Number.isNaN(left) || Number.isNaN(right)) {
      diffs.push({ path, left, right });
      return diffs;
    }
    if (Number.isSafeInteger(left) && Number.isSafeInteger(right)) {
      if (left !== right) diffs.push({ path, left, right });
      return diffs;
    }
    if (Math.abs(left - right) > tolerance) diffs.push({ path, left, right });
    return diffs;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      diffs.push({ path: `${path}.length`, left: left.length, right: right.length });
      return diffs;
    }
    for (let i = 0; i < left.length; i += 1) {
      compareCanonicalValues(left[i], right[i], options, `${path}[${i}]`, diffs);
    }
    return diffs;
  }
  if (
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const lObj = left as Record<string, unknown>;
    const rObj = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(lObj), ...Object.keys(rObj)]);
    for (const key of [...keys].sort()) {
      compareCanonicalValues(lObj[key], rObj[key], options, `${path}.${key}`, diffs);
    }
    return diffs;
  }
  diffs.push({ path, left, right });
  return diffs;
}

export async function verifyDualEngineEquivalence(
  primary: AnalyticsEngineDriver,
  secondary: AnalyticsEngineDriver,
  cases: readonly EquivalenceQueryCase[],
  access: ProductAccess,
  options: OperationOptions,
  compareOptions: { floatTolerance?: number } = {},
): Promise<EquivalenceReport> {
  const diffs: EquivalenceDiff[] = [];
  for (const item of cases) {
    const [a, b] = await Promise.all([
      item.run(primary, access, options),
      item.run(secondary, access, options),
    ]);
    compareCanonicalValues(a, b, compareOptions, `$.${item.name}`, diffs);
  }
  return {
    equivalent: diffs.length === 0,
    primary: primary.name,
    secondary: secondary.name,
    total_queries: cases.length,
    diff_count: diffs.length,
    diffs,
  };
}

export type { LlmQuery, LlmReportKind };
