import { behaviorBody, behaviorSummary } from './behavior';
import { retentionCells } from './retention';
import { useState } from 'react';
import { useQueries, hashKey } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { Button, useApp } from './common';
import {
  comparisons,
  dimensions,
  eventLabel,
  downloadCsv,
  metrics,
  metricValue,
  reportQueries,
} from './bi-data';
import { display, percent, title, type Row } from './model';

function panelQueue() {
  let active = 0;
  const waiting = new Set<() => void>();
  return async (signal: AbortSignal, load: () => Promise<Row>) => {
    signal.throwIfAborted();
    if (active >= 3) {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          waiting.delete(resume);
          reject(signal.reason);
        };
        function resume() {
          waiting.delete(resume);
          signal.removeEventListener('abort', cancel);
          resolve();
        }
        waiting.add(resume);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else active++;
    try {
      signal.throwIfAborted();
      return await load();
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else active--;
    }
  };
}

export function useBoardReports(panels: Row[], source: Row, enabled: boolean) {
  const { range, session, project, request } = useApp();
  const [run] = useState(panelQueue);
  const stored = new Map<string, { path: string; body: Row }>();
  function include(path: string, body: Row) {
    const key = hashKey([path, body]);
    stored.set(key, { path, body });
    return key;
  }
  const recipes = panels.map((p) => {
    if (p.operating)
      return {
        keys: [
          include('analytics/' + p.metric, { ...source, ...range, ...p.operating, limit: 200 }),
        ],
      };
    if (p.analysis)
      return {
        keys: [include('analytics/' + p.metric, behaviorBody(p.metric, p.analysis, source, range))],
      };
    if (p.formula)
      return {
        keys: [include('analytics/model', { ...p.formula, ...source, ...range, model: 'metric' })],
      };
    if (!p.query) return;
    if (p.metric === 'pivot')
      return {
        keys: [
          include('analytics/query', {
            ...p.query,
            ...source,
            ...range,
            include_identities: true,
            limit: 200,
          }),
        ],
      };
    const { detail, summary, grouped, grain, dims } = reportQueries(p.query, range, source);
    return {
      keys: [summary, detail, grouped].map((body) => include('analytics/query', body)),
      grain,
      dims,
    };
  });
  const results = useQueries({
    queries: Array.from(stored, ([key, { path, body }]) => ({
      enabled,
      queryKey: [session.id, project.id, 'board-panel', key],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        run(signal, () =>
          path === 'analytics/retention'
            ? request(path, body, 'GET', undefined, undefined, signal)
            : request(path, {}, 'POST', body, undefined, signal),
        ),
    })),
  });
  const byKey = new Map(Array.from(stored.keys(), (key, i) => [key, results[i]]));
  return recipes.map((recipe) => {
    if (!recipe) return;
    const parts = recipe.keys.map((key) => byKey.get(key)!);
    if (parts.length === 1) return parts[0];
    const [totals, series, groups] = parts.map((q) => q.data);
    const partial = parts.some((q) => q.data?.partial || q.data?.previous_period?.partial);
    return {
      isLoading: parts.some((q) => q.isLoading),
      isFetching: parts.some((q) => q.isFetching),
      error: parts.find((q) => q.error)?.error ?? null,
      refetch: () => Promise.all(parts.filter((q) => q.error).map((q) => q.refetch())),
      data:
        totals && series && groups
          ? { series, groups, totals, dims: recipe.dims, grain: recipe.grain, partial }
          : undefined,
    };
  });
}

function grouping(query: Row) {
  const dims: string[] = query.group_by?.length ? query.group_by : ['name'];
  return dims.map((k) => dimensions[k] ?? k.replace(/^prop\./, '属性 · ')).join('、');
}
function clockLabel(panel: Row) {
  if (panel.operating) return '发生时间';
  if (panel.analysis)
    return panel.metric === 'retention'
      ? panel.analysis.time_field === 'occurred_at'
        ? '发生时间'
        : '接收时间'
      : '按接收时间筛选，按发生时间排序';
  if (!panel.query && !panel.formula) return '接收时间';
  return (panel.query ?? panel.formula).time_field === 'occurred_at' ? '发生时间' : '接收时间';
}
export function boardCaption(panel: Row, labels: Record<string, string>) {
  if (panel.operating)
    return [
      panel.metric === 'pages' ? '页面分析' : '经营目标',
      '发生时间',
      'V' + panel.operating.definition_version,
      panel.description,
    ]
      .filter(Boolean)
      .join(' · ');
  if (panel.analysis)
    return [behaviorSummary(panel.metric, panel.analysis, labels), panel.description]
      .filter(Boolean)
      .join(' · ');
  const query = panel.query;
  if (!query)
    return panel.description || (panel.formula ? '组合指标 · ' + clockLabel(panel) : '监控指标');
  const event = query.event_name ? eventLabel(query.event_name, labels) : '全部事件';
  const filters = query.filters?.length ?? 0;
  return [event, clockLabel(panel), filters && filters + ' 个条件', panel.description]
    .filter(Boolean)
    .join(' · ');
}

function summary(p: Row, result: Row) {
  if (p.operating) {
    if (p.metric === 'pages')
      return { current: result.totals.values.views, previous: null, label: '浏览次数' };
    return {
      current: JSON.stringify({ goals: result.rows, growth: result.growth }),
      previous: null,
      label: '经营目标',
    };
  }
  if (p.analysis) {
    if (p.metric === 'funnel')
      return {
        current: result.steps[0]?.users ? result.steps.at(-1).conversion_from_start : null,
        previous: null,
        label: '整体转化率（0–1）',
      };
    if (p.metric === 'path')
      return { current: result.edges.length, previous: null, label: '展示路径边数' };
    const rows = retentionCells(result, p.analysis).filter((r) => r.cells[1] && !r.cells[1].state);
    const count = rows.reduce((sum, row) => sum + row.size, 0);
    return {
      current: count ? rows.reduce((sum, row) => sum + row.cells[1].count, 0) / count : null,
      previous: null,
      label: '完整建组加权次期留存率（0–1）',
    };
  }
  if (p.metric === 'pivot')
    return { current: result.rows.length, previous: null, label: '展示交叉组合数' };
  if (p.formula) return { current: result.value, previous: null, label: '组合指标' };
  if (!p.query) return { current: result.totals[p.metric], previous: null, label: title(p.metric) };
  const { metric, metric_property } = p.query;
  return {
    current: metricValue(result.totals.rows[0], metric),
    previous: result.partial ? null : metricValue(result.totals.previous_period?.rows[0], metric),
    label: metrics[metric] + (metric_property ? ' · ' + metric_property : ''),
  };
}

export function BoardTotal({ panel, result }: { panel: Row; result: Row }) {
  const { current, previous } = summary(panel, result);
  return (
    <div className="board-total">
      <strong>{display(current)}</strong>
      {panel.query.metric_property && (
        <span>{String(panel.query.metric_property).replace(/^prop\./, '')}</span>
      )}
      <span>按{grouping(panel.query)}分组</span>
      {panel.query.compare && (
        <span>
          {comparisons[panel.query.compare]} {display(previous)} <b>{percent(current, previous)}</b>
        </span>
      )}
    </div>
  );
}

export function BoardExport({
  board,
  results,
  linked,
}: {
  board: Row;
  results: (Row | undefined)[];
  linked: (i: number) => string | undefined;
}) {
  const { can, project, environment, range } = useApp();
  if (!can('export:csv')) return null;
  const d = board.definition;
  const ready = results.every((q, i) => {
    if (!q?.data || q.isFetching || q.error || q.data.partial) return false;
    const p = d.panels[i];
    return !!(
      p.operating ||
      p.analysis ||
      p.query ||
      p.formula ||
      Object.hasOwn(q.data.totals, p.metric)
    );
  });
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!ready}
      title={ready ? '导出各面板整窗汇总' : '所有面板加载完整后可以导出'}
      onClick={() => {
        if (!ready) return;
        downloadCsv(
          '看板汇总',
          d.panels.map((p: Row, i: number) => {
            const { current, previous, label } = summary(p, results[i]!.data);
            const compare = p.query?.compare;
            return {
              项目: project.name,
              环境: environment,
              服务: d.service || '全部授权服务',
              看板: d.name,
              版本: board.version,
              开始时间: range.from,
              结束时间: range.to,
              面板: p.title || label,
              指标: label,
              单位: p.unit || (p.metric === 'error_rate' ? '比例（0–1）' : ''),
              统计值: current,
              事件: p.query ? p.query.event_name || '全部事件' : '',
              统计时间: clockLabel(p),
              分组: p.query ? grouping(p.query) : '',
              对比方式: comparisons[compare] ?? '',
              对比值: previous,
              变化率: compare ? percent(current, previous) : '',
              口径: p.operating ? 'V' + p.operating.definition_version : (p.description ?? ''),
              ...(linked(i) && { 联动筛选: linked(i) }),
            };
          }),
        );
      }}
    >
      <Download />
      导出看板
    </Button>
  );
}
