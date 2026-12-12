import { eligible } from './visual-support.js';
import type { VisualRule } from './visual-rules.js';

type Signal = (id: string, props: Record<string, string | number | boolean>) => boolean;
type Timed = Extract<VisualRule, { kind: 'visibility' | 'exposure' }>;
interface Target {
  element: Element;
  rule: Timed;
  ratio: number;
  started?: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function executeRules(rules: VisualRule[], missingAfterMs: number, emit: Signal) {
  const controller = new AbortController();
  const { signal } = controller;
  const listener = { capture: true, passive: true, signal };
  const clicks = rules.filter((r) => r.kind === 'click');
  const forms = rules.filter((r) => r.kind === 'form_result');
  const missing = new Map<string, ReturnType<typeof setTimeout> | null>();
  const reached = new WeakMap<Element, Set<string>>();
  const targets = new Map<Element, Target[]>();
  let observer: IntersectionObserver | undefined;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  const changes = new MutationObserver(schedule);
  function stop() {
    controller.abort();
    clearTimeout(scanTimer);
    changes.disconnect();
    observer?.disconnect();
    for (const group of targets.values()) for (const item of group) reset(item);
    for (const timer of missing.values()) if (timer !== null) clearTimeout(timer);
    targets.clear();
    missing.clear();
  }
  function mark(element: Element, id: string) {
    const ids = reached.get(element) ?? new Set<string>();
    ids.add(id);
    reached.set(element, ids);
  }
  function reset(item: Target) {
    clearTimeout(item.timer);
    item.timer = undefined;
    item.started = undefined;
  }
  function check(item: Target) {
    const { element, rule, ratio } = item;
    if (
      signal.aborted ||
      document.hidden ||
      ratio <= 0 ||
      !eligible(element) ||
      !element.matches(rule.selector) ||
      reached.get(element)?.has(rule.id) ||
      (rule.kind === 'exposure' && ratio < rule.threshold) ||
      element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false
    )
      return reset(item);
    const now = performance.now();
    item.started ??= now;
    const duration_ms = Math.floor(now - item.started);
    if (duration_ms >= rule.min_duration_ms) {
      reset(item);
      mark(element, rule.id);
      emit(
        rule.id,
        rule.kind === 'exposure' ? { duration_ms, visible_ratio: ratio } : { duration_ms },
      );
    } else {
      item.timer ??= setTimeout(
        () => {
          item.timer = undefined;
          check(item);
        },
        Math.min(2147483647, rule.min_duration_ms - duration_ms),
      );
    }
  }
  function depth(element: Element) {
    if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false)
      return 0;
    const rect = element.getBoundingClientRect();
    if (rect.height <= 0 || rect.top >= window.innerHeight || rect.bottom <= 0) return 0;
    const ratio =
      element.scrollHeight > element.clientHeight && element.clientHeight > 0
        ? (element.scrollTop + Math.min(element.clientHeight, window.innerHeight - rect.top)) /
          element.scrollHeight
        : (window.innerHeight - rect.top) / rect.height;
    return Math.max(0, Math.min(100, Math.floor(100 * ratio)));
  }
  function checkMissing(rule: VisualRule, found: boolean) {
    if (found) {
      const timer = missing.get(rule.id);
      if (timer) clearTimeout(timer);
      missing.delete(rule.id);
    } else if (!missing.has(rule.id)) {
      missing.set(
        rule.id,
        setTimeout(() => {
          if (signal.aborted) return;
          if (document.querySelector(rule.selector)) {
            missing.delete(rule.id);
            return;
          }
          missing.set(rule.id, null);
          emit(rule.id, { status: 'selector_missing' });
        }, missingAfterMs),
      );
    }
  }
  function scan() {
    scanTimer = undefined;
    if (signal.aborted) return;
    const next = new Map<Element, Target[]>();
    let total = 0;
    for (const rule of rules) {
      if (signal.aborted) return;
      if (rule.kind === 'click' || rule.kind === 'form_result') {
        checkMissing(rule, Boolean(document.querySelector(rule.selector)));
        continue;
      }
      const matched = document.querySelectorAll(rule.selector);
      checkMissing(rule, matched.length > 0);
      for (let i = 0; i < Math.min(matched.length, 64) && total < 512; i++) {
        if (signal.aborted) return;
        const element = matched[i]!;
        if (!eligible(element) || reached.get(element)?.has(rule.id)) continue;
        total++;
        if (rule.kind === 'scroll_depth') {
          const value = depth(element);
          if (!document.hidden && value >= rule.threshold) {
            mark(element, rule.id);
            emit(rule.id, { depth: value });
          }
          continue;
        }
        const observed = targets.get(element);
        const current = observed?.find((item) => item.rule === rule);
        const item = current ?? { rule, element, ratio: observed?.[0]?.ratio ?? 0 };
        const group = next.get(element) ?? [];
        group.push(item);
        next.set(element, group);
        if (observed) check(item);
        else if (group.length === 1) observer!.observe(element);
      }
    }
    for (const [element, group] of targets) {
      const keep = next.get(element);
      if (!keep) observer?.unobserve(element);
      for (const item of group) if (!keep?.includes(item)) reset(item);
    }
    targets.clear();
    for (const [element, group] of next) targets.set(element, group);
  }
  function schedule() {
    if (!signal.aborted) scanTimer ??= setTimeout(scan, 80);
  }
  try {
    const timed = rules.filter((r) => r.kind === 'visibility' || r.kind === 'exposure');
    if (timed.length) {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            for (const item of targets.get(entry.target) ?? []) {
              item.ratio = entry.isIntersecting ? entry.intersectionRatio : 0;
              check(item);
            }
          }
        },
        {
          threshold: [
            0,
            0.000001,
            ...timed.map((rule) => (rule.kind === 'exposure' ? rule.threshold : 0)),
          ],
        },
      );
    }
    if (clicks.length)
      document.addEventListener(
        'click',
        (event) => {
          if (document.hidden || !eligible(event.target)) return;
          for (const rule of clicks) if (event.target.closest(rule.selector)) emit(rule.id, {});
        },
        listener,
      );
    if (rules.some((r) => r.kind === 'scroll_depth')) {
      window.addEventListener('scroll', schedule, listener);
      window.addEventListener('resize', schedule, listener);
    }
    document.addEventListener(
      'visibilitychange',
      () => {
        for (const group of targets.values()) for (const item of group) check(item);
        schedule();
      },
      listener,
    );
    changes.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        'id',
        'class',
        'hidden',
        'style',
        'inert',
        'contenteditable',
        'data-telemetry-sensitive',
        'data-telemetry-ignore',
        'data-telemetry-mask',
      ],
    });
    scan();
  } catch (error) {
    stop();
    throw error;
  }
  return {
    stop,
    reportFormResult(form: Element, success: boolean) {
      if (
        signal.aborted ||
        typeof success !== 'boolean' ||
        !eligible(form, true) ||
        form.tagName !== 'FORM'
      )
        return 0;
      let count = 0;
      for (const rule of forms)
        if (form.matches(rule.selector) && emit(rule.id, { success })) count++;
      return count;
    },
  };
}
