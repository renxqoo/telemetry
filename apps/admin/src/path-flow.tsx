import { useState } from 'react';
import { Button, DataTable, Empty } from './common';
import { display, type Row } from './model';
import { eventLabel } from './bi-data';

export function PathFlow({
  data,
  labels = {},
  select,
}: {
  data: Row;
  labels?: Record<string, string>;
  select?: (r: Row) => void;
}) {
  const [list, change] = useState(false);
  const [hover, highlight] = useState<Row>();
  const rows: Row[] = data.edges;
  const name = (v: string) => (data.mode === 'route' ? v : eventLabel(v, labels));
  const sequences: Row[] = data.top_paths ?? [];
  if (!rows.length && !sequences.length)
    return <Empty text="没有匹配的会话，可扩大日期范围或更换锚点事件" />;
  const max = Math.max(1, ...rows.map((r) => r.count));
  const count = Math.max(0, ...rows.map((r) => r.step)) + 1;
  const columns = Array.from({ length: count }, (_, i) =>
    Array.from(
      new Set<string>(
        rows.flatMap((r) => (r.step === i + 1 ? [r.from] : r.step === i ? [r.to] : [])),
      ),
    ),
  );
  const x = (i: number) => i * 218 + 2;
  const y = (i: number, node: string) => columns[i].indexOf(node) * 48 + 47;
  const info = (r: Row) =>
    name(r.from) +
    ' → ' +
    name(r.to) +
    ' · ' +
    display(r.count) +
    ' 次 · ' +
    display(r.unique_users) +
    ' 人';
  const summary = list || !rows.length;
  return (
    <div className="stack">
      <div className="between">
        <div className="row">
          <b>参与用户　{display(data.total_actors)} 人</b>
          <small>
            　{data.direction === 'backward' ? '回溯到达前的行为' : '从锚点向后探索'} ·
            每次会话取首次匹配
          </small>
        </div>
        {!!rows.length && (
          <div className="bi-tabs">
            {['路径流向', '热门路径'].map((t, i) => (
              <button key={t} aria-pressed={list === !!i} onClick={() => change(!!i)}>
                {t}
              </button>
            ))}
          </div>
        )}
      </div>
      {summary ? (
        <DataTable
          rows={sequences.map((r) => ({
            行为顺序: r.path.map(name).join(' → '),
            次数: r.count,
            人数: r.unique_users,
          }))}
        />
      ) : (
        <>
          <small>
            {hover
              ? info(hover)
              : select
                ? '连线越粗，经过次数越多。点击连线可查看本步从起点到终点的可识别账号。'
                : '连线宽度表示经过次数，悬停查看经过次数与人数。'}
          </small>
          <div className="gridscroll flow-map">
            <svg
              width={x(count - 1) + 130}
              height={Math.max(...columns.map((c) => c.length)) * 48 + 30}
              aria-label="按步骤展示行为流向"
            >
              {rows.map((r, i) => {
                const start = x(r.step - 1) + 125,
                  end = x(r.step),
                  top = y(r.step - 1, r.from),
                  bottom = y(r.step, r.to);
                return (
                  <path
                    key={i}
                    d={`M ${start} ${top} C ${start + 45} ${top}, ${end - 45} ${bottom}, ${end} ${bottom}`}
                    stroke="var(--blue)"
                    opacity={hover ? (hover === r ? 0.9 : 0.12) : 0.38}
                    strokeWidth={3 + (20 * r.count) / max}
                    fill="none"
                    onMouseEnter={() => highlight(r)}
                    onMouseLeave={() => highlight(undefined)}
                    onClick={select && (() => select(r))}
                    style={{ cursor: select ? 'pointer' : 'default' }}
                  >
                    <title>{info(r)}</title>
                  </path>
                );
              })}
              {columns.map((col, i) => (
                <g key={i}>
                  <text x={x(i) + 6} y={15} fontSize={12} fill="var(--ink-muted)">
                    第 {i + 1} 步
                  </text>
                  {col.map((v) => {
                    const active =
                      hover &&
                      ((hover.step === i && hover.to === v) ||
                        (hover.step === i + 1 && hover.from === v));
                    return (
                      <g key={v}>
                        <title>
                          {name(v)} · {v}
                        </title>
                        <rect
                          x={x(i)}
                          y={y(i, v) - 17}
                          width={125}
                          height={34}
                          rx={6}
                          stroke={active ? 'var(--blue)' : 'var(--border)'}
                          fill="var(--card)"
                        />
                        <text fill="currentColor" fontSize={12} x={x(i) + 8} y={y(i, v) + 4}>
                          {name(v).length > 8 ? name(v).slice(0, 8) + '…' : name(v)}
                        </text>
                      </g>
                    );
                  })}
                </g>
              ))}
            </svg>
          </div>
          <DataTable
            rows={rows}
            cols="step from to count unique_users"
            headers={{
              step: '步骤',
              from: '起点',
              to: '终点',
              count: '次数',
              unique_users: '人数',
            }}
            format={(k, r) =>
              k === 'from' || k === 'to'
                ? name(r[k])
                : k === 'step'
                  ? r.step + ' → ' + (r.step + 1)
                  : undefined
            }
            open={select}
            actions={
              select &&
              ((r) => (
                <Button variant="ghost" size="sm" onClick={() => select(r)}>
                  查看名单
                </Button>
              ))
            }
          />
        </>
      )}
    </div>
  );
}
