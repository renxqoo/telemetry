import { useId, useState } from 'react';
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowUpRight } from 'lucide-react';
import { display, title, type Row } from './model';
import { Empty, useApp, DataTable } from './common';

const palette = ['#346ce3', '#05a58b', '#f39b35', '#9a68ee', '#ee6170', '#6298bd'];
export function color(key: string, i = 0) {
  const fixed: Record<string, string> = {
    event_count: '#386be7',
    error_count: '#ed5960',
    span_count: '#3593dc',
    span_error_count: '#ec596d',
    p95_ms: '#8659dc',
    affected_users: '#079d88',
    pending: '#9286d6',
    suppressed: '#94a3b8',
    sent: '#0aa187',
    failed: '#e65766',
    INFO: '#4281e9',
    ERROR: '#ea6262',
    DEBUG: '#20ac94',
    WARN: '#efac3f',
    TRACE: '#9baabf',
    FATAL: '#b33d95',
  };
  return fixed[key] ?? palette[i % palette.length];
}
export function Trend({
  rows,
  keys,
  style = 'area',
  height = 244,
  choose,
  x = 'from',
  zoom = true,
  previous,
}: {
  rows: Row[];
  keys: string;
  style?: 'line' | 'area' | 'bar';
  height?: number;
  choose?: (row: Row, key?: string) => void;
  x?: string;
  zoom?: boolean;
  previous?: Row[];
}) {
  const { focus } = useApp();
  const [start, setStart] = useState<number>(),
    [end, setEnd] = useState<number>();
  const [hidden, toggle] = useState<string[]>([]);
  const [table, view] = useState(false),
    [compare, setCompare] = useState(false);
  const id = useId().replaceAll(':', '');
  const metrics = keys.split(' ').filter(Boolean);
  if (!rows?.length || !metrics.length) return <Empty />;
  const time = x === 'from' && rows[0].to;
  const format = (v: any) =>
    time
      ? new Date(v).toLocaleString('zh-CN', {
          ...(rows.length > 72 && Date.parse(rows[0].to) - Date.parse(rows[0].from) >= 3600000
            ? { month: 'numeric', day: 'numeric' }
            : {}),
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      : display(v);
  const canZoom = zoom && time;
  const endSelection = (i: number) => {
    if (start !== undefined && rows[i]) {
      const a = rows[Math.min(start, i)],
        b = rows[Math.max(start, i)];
      if (start !== i || !choose) focus({ from: a.from, to: b.to });
    }
    setStart(undefined);
    setEnd(undefined);
  };
  return (
    <div className="trend">
      <div className="legend">
        {metrics.map((key, i) => (
          <button
            key={key}
            aria-pressed={!hidden.includes(key)}
            onClick={() =>
              toggle(hidden.includes(key) ? hidden.filter((v) => v !== key) : hidden.concat(key))
            }
          >
            <i style={{ background: color(key, i) }} />
            {title(key)}
          </button>
        ))}
        {previous && (
          <button aria-pressed={compare} onClick={() => setCompare(!compare)}>
            对比前期
          </button>
        )}
        <button onClick={() => view(!table)}>{table ? '图表' : '表格'}</button>
        {canZoom && !table && <small>拖选放大</small>}
      </div>
      {table ? (
        <DataTable
          rows={rows}
          cols={x + ' ' + keys}
          open={canZoom ? (r) => focus({ from: r.from, to: r.to }) : undefined}
        />
      ) : (
        <div style={{ height }}>
          <ResponsiveContainer
            width="100%"
            height="100%"
            minWidth={0}
            minHeight={height}
            initialDimension={{ width: 360, height }}
          >
            <ComposedChart
              syncId={time ? 'window' : undefined}
              data={
                previous && compare ? rows.map((r, i) => ({ ...r, previous: previous[i] })) : rows
              }
              margin={{ top: 12, right: 12, bottom: 0, left: -16 }}
              onMouseDown={(e) => {
                if (canZoom && e.activeTooltipIndex != null) setStart(Number(e.activeTooltipIndex));
              }}
              onMouseMove={(e) => {
                if (start !== undefined) setEnd(Number(e.activeTooltipIndex));
              }}
              onMouseUp={(e) => endSelection(Number(e.activeTooltipIndex))}
              onMouseLeave={() => setStart(undefined)}
              onClick={(e) => {
                const row = rows[Number(e.activeTooltipIndex)];
                if (row && choose && style !== 'bar') choose(row);
              }}
            >
              <defs>
                {metrics.map((k, i) => (
                  <linearGradient id={id + i} key={k} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={color(k, i)} stopOpacity={0.26} />
                    <stop offset="100%" stopColor={color(k, i)} stopOpacity={0.015} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="4 4" />
              <XAxis
                dataKey={x}
                axisLine={false}
                tickLine={false}
                tickMargin={10}
                minTickGap={29}
                tickFormatter={format}
                fontSize={11}
              />
              <YAxis
                axisLine={false}
                tickLine={false}
                tickMargin={6}
                fontSize={11}
                width={62}
                tickFormatter={(v) => Intl.NumberFormat('en', { notation: 'compact' }).format(v)}
              />
              <Tooltip
                labelFormatter={format}
                formatter={(v, k) => [display(v, String(k)), title(String(k))]}
                contentStyle={{
                  borderRadius: 10,
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  fontSize: 12,
                }}
              />
              {metrics.map((key, i) => {
                const props = {
                  dataKey: key,
                  hide: hidden.includes(key),
                  isAnimationActive: false,
                  stroke: color(key, i),
                  strokeWidth: 2,
                  dot: false,
                };
                return style === 'bar' ? (
                  <Bar
                    key={key}
                    dataKey={key}
                    hide={props.hide}
                    isAnimationActive={false}
                    fill={color(key, i)}
                    stackId="a"
                    onClick={(_, index) => choose?.(rows[index], key)}
                  />
                ) : style === 'line' ? (
                  <Line key={key} {...props} />
                ) : (
                  <Area key={key} {...props} fill={`url(#${id + i})`} />
                );
              })}
              {previous &&
                compare &&
                metrics.map((k, i) => (
                  <Line
                    key={'previous-' + k}
                    dataKey={'previous.' + k}
                    isAnimationActive={false}
                    hide={hidden.includes(k)}
                    stroke={color(k, i)}
                    strokeWidth={1.5}
                    strokeOpacity={0.7}
                    strokeDasharray="4 4"
                    dot={false}
                  />
                ))}
              {start !== undefined && end !== undefined && rows[start] && rows[end] && (
                <ReferenceArea
                  x1={rows[start][x]}
                  x2={rows[end][x]}
                  fill="#3478eb"
                  fillOpacity={0.16}
                />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
export function Spark({ rows, metric }: { rows: Row[]; metric: string }) {
  const nums = rows.map((row) => row[metric]);
  if (!nums.some((v) => v != null)) return null;
  const max = Math.max(...nums, 1);
  return (
    <svg width="86" height="38" viewBox="0 0 86 38" aria-hidden="true">
      <path
        fill="none"
        stroke={color(metric)}
        strokeWidth="1.8"
        strokeLinejoin="round"
        d={nums
          .map((v, i) =>
            v == null
              ? ''
              : (i && nums[i - 1] != null ? 'L' : 'M') +
                (1 + (84 * i) / Math.max(1, nums.length - 1)) +
                ',' +
                (36 - (v / max) * 33),
          )
          .join(' ')}
      />
    </svg>
  );
}
export function Ranking({
  rows,
  label,
  metric,
  open,
}: {
  rows: Row[];
  label: string;
  metric: string;
  open?: (r: Row) => void;
}) {
  if (!rows?.length) return <Empty />;
  const max = Math.max(...rows.map((r) => Number(r[metric]) || 0), 1);
  return (
    <div className="ranking">
      {rows.map((r, i) => (
        <button disabled={!open} key={i} onClick={() => open?.(r)}>
          <span>{display(r[label])}</span>
          <b>{display(r[metric])}</b>
          {open && <ArrowUpRight size={14} />}
          <i
            style={{ width: ((r[metric] || 0) * 100) / max + '%', background: color(metric, i) }}
          />
        </button>
      ))}
    </div>
  );
}
