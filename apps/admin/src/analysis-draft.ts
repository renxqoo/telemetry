import { useLayoutEffect, useState } from 'react';
import { useApp } from './common';
import type { Row } from './model';

export function useAnalysisDraft(name: string) {
  const { drafts, filters, project, environment, range, service } = useApp();
  const key = JSON.stringify([project.id, environment, name]);
  const scope = JSON.stringify([service, range]);
  const store = name && !filters.drill && !filters.snapshot_id ? drafts : undefined;
  const [saved] = useState<Row>(() => {
    const prior = store?.get(key);
    return prior && (!Object.keys(filters).length || prior.filters === JSON.stringify(filters))
      ? prior
      : {};
  });
  useLayoutEffect(() => {
    if (!store) return;
    const entry: Row = { filters: JSON.stringify(filters), scope, scroll: 0 };
    store.delete(key);
    store.set(key, entry);
    if (store.size > 32) store.delete(store.keys().next().value!);
    const track = () => {
      entry.scroll = window.scrollY;
    };
    window.addEventListener('scroll', track);
    const frame = requestAnimationFrame(() => {
      if (saved.scope === scope && saved.scroll) window.scrollTo(0, saved.scroll);
    });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', track);
    };
  }, [store, key]);
  return { saved, store, key, scope };
}

export function useRememberAnalysis(draft: ReturnType<typeof useAnalysisDraft>, state: Row) {
  useLayoutEffect(() => {
    const target = draft.store?.get(draft.key);
    if (target) Object.assign(target, state, { scope: draft.scope });
  });
}
