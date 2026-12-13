import { useState } from 'react';
import { ArrowUpRight, ChartNoAxesCombined, ChevronDown, ChevronUp, Download } from 'lucide-react';
import { Button, useApp } from './common';
import {
  comparisons,
  dimensions,
  downloadCsv,
  groupLabel,
  maxRows,
  metrics,
  metricValue,
} from './bi-data';
import { display, type Row } from './model';

function signed(v: number | null) {
  if (v == null) return '—';
  if (v === 0) return '0';
  return (v > 0 ? '+' : '−') + (Math.abs(v) < 0.01 ? '<0.01' : display(Math.abs(v)));
}

function difference(current: number, prior: number) {
  return Number((current - prior).toPrecision(12));
}

function changes(groups: Row, dims: string[], metric: string, labels: Record<string, string>) {
  const prior = groups.previous_period;
  const limited =
    groups.partial ||
    prior.partial ||
    groups.rows.length >= maxRows ||
    prior.rows.length >= maxRows;
  const zero = !limited && ['count', 'unique_users', 'distinct_count'].includes(metric);
  function byGroup(rows: Row[]) {
    return new Map(rows.map((r) => [JSON.stringify(dims.map((d) => r.group[d])), r]));
  }
  const a = byGroup(groups.rows),
    b = byGroup(prior.rows);
  const measure = (r?: Row) => (r ? metricValue(r, metric) : zero ? 0 : null);
  const rows = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const row = a.get(key) ?? b.get(key)!;
    const current = measure(a.get(key)),
      previous = measure(b.get(key));
    if (current == null || previous == null || current === previous) continue;
    rows.push({
      key,
      row,
      current,
      previous,
      delta: difference(current, previous),
      name: dims.map((k) => groupLabel(k, row.group[k], labels)).join(' / '),
    });
  }
  rows.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  return { rows, limited, zero };
}

export function ChangeReview({
  data,
  dims,
  labels,
  metric,
  compare,
  current,
  previous,
  open,
}: {
  data: Row;
  dims: string[];
  labels: Record<string, string>;
  metric: string;
  compare: string;
  current: number | null;
  previous: number | null;
  open: (row: Row) => void;
}) {
  const { can } = useApp();
  const [expanded, show] = useState(false);
  const [direction, choose] = useState('all');
  const [limit, setLimit] = useState(6);
  if (!compare || !data.previous_period) return null;
  const { rows, limited, zero } = changes(data, dims, metric, labels);
  const delta = current != null && previous != null ? difference(current, previous) : null;
  const selected =
    direction === 'all'
      ? rows
      : rows.filter((r) => (direction === 'up' ? r.delta > 0 : r.delta < 0));
  const dimension = dims.map((k) => dimensions[k] ?? k.replace(/^prop\./, '属性 · ')).join(' / ');
  const peak = Math.abs(selected[0]?.delta ?? 0) || 1;
  const rise = rows.find((r) => r.delta > 0),
    fall = rows.find((r) => r.delta < 0);
  if (!rows.length && !limited && !delta) return null;
  return (
    <section className="change-review" aria-label="变化解读">
      <div className="change-head">
        <span className="change-total">
          <ChartNoAxesCombined size={17} />
          <b>变化解读</b>
          <span>
            {metrics[metric]}较{comparisons[compare]}
          </span>
          <strong>{signed(delta)}</strong>
        </span>
        {rows.length > 0 && (
          <div className="change-highlights">
            {[rise, fall].map(
              (item, i) =>
                item && (
                  <span key={item.key} data-rise={item.delta > 0}>
                    <span>{(limited ? '已返回组中' : '') + (i ? '减少最多' : '增加最多')}</span>
                    <b title={item.name}>{item.name}</b>
                    <strong>{signed(item.delta)}</strong>
                  </span>
                ),
            )}
          </div>
        )}
        <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => show(!expanded)}>
          {expanded ? '收起变化明细' : '展开变化明细'}
          {expanded ? <ChevronUp /> : <ChevronDown />}
        </Button>
      </div>
      {expanded && (
        <div className="change-detail">
          <div className="between">
            <div className="row">
              <b>按{dimension}查看变化量</b>
              <div className="bi-switch">
                {Object.entries({ all: '全部', up: '上升', down: '下降' }).map(([v, text]) => (
                  <button
                    key={v}
                    aria-pressed={direction === v}
                    onClick={() => {
                      choose(v);
                      setLimit(6);
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
            {can('export:csv') && (
              <Button
                size="sm"
                variant="outline"
                disabled={!selected.length}
                onClick={() =>
                  downloadCsv(
                    '变化明细',
                    selected.map((r) => ({
                      ...Object.fromEntries(dims.map((d) => [d, r.row.group[d]])),
                      分组: r.name,
                      指标: metrics[metric],
                      本期: r.current,
                      对比期: r.previous,
                      变化量: r.delta,
                      本期开始: data.range.from,
                      本期结束: data.range.to,
                      对比期开始: data.previous_period.range.from,
                      对比期结束: data.previous_period.range.to,
                    })),
                  )
                }
              >
                <Download />
                导出变化
              </Button>
            )}
          </div>
          <small>
            {limited
              ? '分组可能截断，只比较两期均有数据的分组。'
              : zero
                ? '未出现的分组按零计算。'
                : '只比较两期均有数据的分组。'}
            按变化量绝对值排序，仅列有变化的分组。
            {metric !== 'count' && '整体数值独立统计，不累加分组。'}
          </small>
          <div className="change-columns" aria-hidden="true">
            <span>{dimension}</span>
            <span>{comparisons[compare]}</span>
            <span>本期</span>
            <span>下降　/　上升</span>
            <span>变化量</span>
          </div>
          {!selected.length && <small>没有符合条件的变化</small>}
          {selected.slice(0, limit).map((r) => (
            <button
              className="change-columns"
              key={r.key}
              data-rise={r.delta > 0}
              aria-label={'分析 ' + r.name}
              onClick={() => open(r.row)}
            >
              <b>
                {r.name}
                <ArrowUpRight size={13} />
              </b>
              <span>{display(r.previous)}</span>
              <span>{display(r.current)}</span>
              <span className="delta-axis">
                <i style={{ width: Math.max(0.5, (50 * Math.abs(r.delta)) / peak) + '%' }} />
              </span>
              <strong>{signed(r.delta)}</strong>
            </button>
          ))}
          {selected.length > limit && (
            <Button variant="ghost" size="sm" onClick={() => setLimit(limit + 20)}>
              查看更多 · 还有 {selected.length - limit} 组
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
