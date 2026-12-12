import type { Configuration } from './config.js';

type Limits = Configuration['limits'];
type Outcome = 'admitted' | 'expired' | 'full' | 'cancelled' | 'closed' | 'stale';

interface Waiting {
  trace: boolean;
  limits: Limits;
  expires: number;
  finish(outcome: Outcome): void;
}

export function createAdmission(writeConcurrency = Infinity) {
  const waiting = new Set<Waiting>();
  const counts = new Map<Outcome, number>();
  let active = 0;
  let ingests = 0;
  let traces = 0;
  let closed = false;

  function record(outcome: Outcome) {
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  function reserve(limits: Limits, trace: boolean, ingest: boolean) {
    if (active >= limits.max_concurrent || (trace && traces >= limits.traces.max_concurrent))
      return false;
    if (ingest && limits.ingest_queue && ingests >= writeConcurrency) return false;
    active++;
    if (ingest) ingests++;
    if (trace) traces++;
    return true;
  }
  function enter(limits: Limits, trace: boolean, signal: AbortSignal, canWait: boolean) {
    if (closed) return false;
    if (reserve(limits, trace, canWait)) return true;
    const policy = limits.ingest_queue;
    if (!canWait || !policy) return false;
    if (waiting.size >= policy.capacity) {
      record('full');
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const cancel = () => entry.finish('cancelled');
      const entry: Waiting = {
        trace,
        limits,
        expires: performance.now() + policy.wait_ms,
        finish(outcome) {
          if (!waiting.delete(entry)) return;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          if (outcome !== 'admitted') record(outcome);
          resolve(outcome === 'admitted');
        },
      };
      const timer = setTimeout(() => entry.finish('expired'), policy.wait_ms);
      waiting.add(entry);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  function release(trace: boolean, ingest: boolean) {
    active--;
    if (ingest) ingests--;
    if (trace) traces--;
    for (const entry of waiting) {
      if (performance.now() >= entry.expires) entry.finish('expired');
      else if (reserve(entry.limits, entry.trace, true)) {
        entry.finish('admitted');
        break;
      }
    }
  }
  function cancelPending() {
    for (const entry of waiting) entry.finish('closed');
  }
  return {
    enter,
    release,
    cancelPending,
    confirm(trace: boolean, validate: () => Exclude<Outcome, 'full'>) {
      let outcome: Outcome;
      try {
        outcome = validate();
      } catch {
        outcome = 'stale';
      }
      record(outcome);
      if (outcome !== 'admitted') release(trace, true);
      return outcome === 'admitted';
    },
    close() {
      closed = true;
      cancelPending();
    },
    metrics() {
      return [
        `telemetry_active_trace_requests ${traces}`,
        `telemetry_ingest_waiting ${waiting.size}`,
        ...Array.from(
          counts,
          ([outcome, count]) => `telemetry_ingest_queue_total{outcome="${outcome}"} ${count}`,
        ),
      ];
    },
  };
}
