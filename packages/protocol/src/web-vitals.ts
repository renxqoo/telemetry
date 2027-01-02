import type { Moment } from './page-measurements.js';
export const webVitalEvent = 'web_vital';

export function percentile(sorted: number[], q: number) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q,
    a = sorted[Math.floor(i)]!,
    b = sorted[Math.ceil(i)]!;
  return a + (b - a) * (i - Math.floor(i));
}

export function createVitalSamples() {
  type Sample = Moment & { value: number; poor: boolean; conflict: boolean };
  type Candidates = { ordered?: Sample; unordered?: Sample };
  const samples = new Map<string, Map<string, Candidates>>();
  function add(
    view: string,
    name: string,
    properties: Record<string, unknown>,
    { at, sequence }: Moment,
  ) {
    if (name !== webVitalEvent) return;
    const { metric, value, rating } = properties;
    if (
      typeof metric !== 'string' ||
      !['LCP', 'CLS', 'INP', 'TTFB', 'FCP'].includes(metric) ||
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0
    )
      return;
    const byView = samples.get(metric) ?? new Map<string, Candidates>();
    const candidates = byView.get(view) ?? {};
    const kind = sequence === undefined ? 'unordered' : 'ordered';
    const previous = candidates[kind];
    const poor = rating === 'poor';
    if (previous && previous.at === at && previous.sequence === sequence)
      previous.conflict ||= previous.value !== value || previous.poor !== poor;
    else candidates[kind] = { at, sequence, value, poor, conflict: false };
    byView.set(view, candidates);
    samples.set(metric, byView);
  }
  function summary() {
    return Array.from(samples, ([metric, byView]) => {
      const rows = Array.from(byView.values()).flatMap(({ ordered, unordered }) => {
        if (
          ordered &&
          unordered &&
          ordered.at === unordered.at &&
          (ordered.value !== unordered.value ||
            ordered.poor !== unordered.poor ||
            unordered.conflict)
        )
          return [];
        const last = !ordered || (unordered && unordered.at > ordered.at) ? unordered : ordered;
        return last && !last.conflict ? [last] : [];
      });
      const values = rows.map((row) => row.value).sort((a, b) => a - b);
      return {
        metric,
        samples: values.length,
        p75: percentile(values, 0.75),
        poor: rows.filter((row) => row.poor).length,
      };
    }).filter((row) => row.samples > 0);
  }
  return { add, summary };
}
