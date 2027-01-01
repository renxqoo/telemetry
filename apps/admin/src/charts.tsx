import { useId, useState, useRef } from 'react';
import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  type DotItemDotProps,
  Line,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowUpRight,
  Maximize2,
  Minimize2,
  Table2,
  ChartNoAxesCombined,
  GitCompareArrows,
} from 'lucide-react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from './components/ui/dialog';
import { display, title, type Row } from './model';
import { Empty, useApp, DataTable } from './common';

const palette = ['#346ce3', '#05a58b', '#f39b35', '#9a68ee', '#ee6170', '#6298bd'];
export function color(key: string, i = 0) {
  const fixed: Record<string, string> = {
    count: '#306ae8',
    unique_users: '#0ba58b',
    avg_per_user: '#9665de',
    event_count: '#386be7',
    error_count: '#ed5960',
    span_count: '#09a79c',
    span_error_count: '#ec596d',
    error_rate: '#ec596d',
    failed_rate: '#ec596d',
    cost_micro_usd: '#089579',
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
function isolatedDot({ cx, cy, stroke, index, points, dataKey }: DotItemDotProps) {
  if (cx == null || cy == null || points[index - 1]?.y != null || points[index + 1]?.y != null)
    return null;
  return (
    <circle
      cx={cx}
      cy={cy}
      r={3}
      stroke={stroke}
      strokeWidth={1.5}
      fill={String(dataKey).startsWith('previous.') ? 'var(--card)' : stroke}
    />
  );
}
const compactTicks = Intl.NumberFormat('en', { notation: 'compact' });
const moneyTicks = Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 4 });
const percentTicks = Intl.NumberFormat('en', { style: 'percent', maximumSignificantDigits: 3 });
const rateDomain = [0, (max: number) => max || 1] as const;
function isRate(key: string) {
  return key.endsWith('_rate');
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
  comparisonLabel,
  seriesLabels = {},
}: {
  rows: Row[];
  keys: string;
  style?: 'line' | 'area' | 'bar';
  height?: number;
  choose?: (row: Row, key?: string) => void;
  x?: string;
  zoom?: boolean;
  previous?: Row[];
  comparisonLabel?: string;
  seriesLabels?: Record<string, string>;
}) {
  const { zoom: focus } = useApp();
  const [expanded, expand] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [start, setStart] = useState<number>(),
    [end, setEnd] = useState<number>();
  const [hidden, toggle] = useState<string[]>([]);
  const [table, view] = useState(false),
    [compare, setCompare] = useState(!!comparisonLabel);
  const id = useId().replaceAll(':', '');
  const label = (k: string) => (Object.hasOwn(seriesLabels, k) ? seriesLabels[k] : title(k));
  const metrics = keys.split(' ').filter(Boolean);
  if (!rows?.length || !metrics.length) return <Empty />;
  const visible = metrics.filter((k) => !hidden.includes(k));
  const shown = visible.length ? visible : metrics;
  const ratesOnly = shown.every(isRate);
  const costOnly = shown.every((k) => k === 'cost_micro_usd');
  const mixed = !ratesOnly && shown.some(isRate);
  const axis = (key: string) => (mixed && isRate(key) ? 1 : 0);
  const chartHeight = expanded ? Math.max(280, Math.round(window.innerHeight * 0.61)) : height;
  const comparing = previous && previous.length > 0 && compare;
  const hasValue = (row: Row) => shown.some((key) => Number.isFinite(row[key]));
  const hasData = rows.some(hasValue) || (comparing && previous.some(hasValue));
  const time = x === 'from' && rows[0].to;
  const aligned =
    comparing && previous.length > rows.length
      ? [...rows, ...previous.slice(rows.length).map((p) => ({ [x]: '仅对比 · ' + display(p[x]) }))]
      : rows;
  const tableRows = comparing
    ? aligned.map((r, i) => ({
        ...r,
        ...Object.fromEntries([x, ...shown].map((k) => ['previous.' + k, previous[i]?.[k]])),
      }))
    : rows;
  const format = (v: any) =>
    time && !String(v).startsWith('仅对比 · ')
      ? new Date(v).toLocaleString('zh-CN', {
          ...(Date.parse(rows[rows.length - 1].to) - Date.parse(rows[0].from) >= 86400000
            ? { month: 'numeric', day: 'numeric' }
            : {}),
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      : display(v);
  const canZoom = zoom && time && rows.length > 1;
  const endSelection = (i: number) => {
    if (start !== undefined && rows[start] && rows[i]) {
      const a = rows[Math.min(start, i)],
        b = rows[Math.max(start, i)];
      if (start !== i || !choose) focus({ from: a.from, to: b.to });
    }
    setStart(undefined);
    setEnd(undefined);
  };
  const body = (
    <div className="trend">
      <div className="legend">
        {metrics.map((key, i) => (
          <button
            type="button"
            key={key}
            aria-pressed={shown.includes(key)}
            disabled={shown.length === 1 && shown.includes(key)}
            title={
              shown.includes(key)
                ? shown.length === 1
                  ? '至少保留一项指标'
                  : '隐藏该指标'
                : '显示该指标'
            }
            onClick={() =>
              toggle(
                shown.includes(key)
                  ? metrics.filter((k) => !shown.includes(k) || k === key)
                  : metrics.filter((k) => !shown.includes(k) && k !== key),
              )
            }
          >
            <i style={{ background: color(key, i) }} />
            {label(key)}
            {axis(key) === 1 && '（右轴）'}
          </button>
        ))}
        <div className="plot-tools">
          {!!previous?.length && (
            <button
              type="button"
              aria-pressed={compare}
              onClick={() => setCompare(!compare)}
              title="虚线代表对比时段"
            >
              <GitCompareArrows size={14} />
              {comparisonLabel ?? '对比前期'}
            </button>
          )}
          <button type="button" onClick={() => view(!table)}>
            {table ? <ChartNoAxesCombined size={14} /> : <Table2 size={14} />}
            {table ? '图表' : '表格'}
          </button>
          <button
            type="button"
            ref={expanded ? undefined : trigger}
            onClick={() => expand(!expanded)}
            aria-label={expanded ? '收起图表' : '放大图表'}
            title={expanded ? '收起图表' : '放大图表'}
          >
            {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
        </div>
      </div>
      {table ? (
        <DataTable
          rows={tableRows}
          headers={seriesLabels}
          cols={[
            x,
            ...(comparing ? ['previous.' + x] : []),
            ...shown.flatMap((k) => (comparing ? [k, 'previous.' + k] : [k])),
          ].join(' ')}
          open={canZoom ? (r) => r.to && focus({ from: r.from, to: r.to }) : undefined}
        />
      ) : !hasData ? (
        <Empty />
      ) : (
        <div style={{ height: chartHeight }}>
          <ResponsiveContainer
            width="100%"
            height="100%"
            minWidth={0}
            minHeight={chartHeight}
            initialDimension={{ width: 360, height: chartHeight }}
          >
            <ComposedChart
              syncId={time && !expanded ? 'window' : undefined}
              data={tableRows}
              margin={{ top: 12, right: 12, bottom: 0, left: 0 }}
              onMouseDown={(e) => {
                if (canZoom && e.activeTooltipIndex != null) setStart(Number(e.activeTooltipIndex));
              }}
              onMouseMove={(e) => {
                if (start !== undefined) setEnd(Number(e.activeTooltipIndex));
              }}
              onMouseUp={(e) => endSelection(Number(e.activeTooltipIndex))}
              onMouseLeave={() => {
                setStart(undefined);
                setEnd(undefined);
              }}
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
              {(mixed ? [false, true] : [ratesOnly]).map((rate, i) => (
                <YAxis
                  key={i}
                  yAxisId={i}
                  allowDecimals={
                    rate ||
                    !shown
                      .filter((k) => !isRate(k))
                      .every(
                        (k) =>
                          k.endsWith('_count') ||
                          k.endsWith('_tokens') ||
                          [
                            'count',
                            'sent',
                            'failed',
                            'pending',
                            'suppressed',
                            'TRACE',
                            'DEBUG',
                            'INFO',
                            'WARN',
                            'ERROR',
                            'FATAL',
                            '次数',
                            'affected_users',
                            'unique_users',
                            '触发次数',
                            '去重标识数',
                            '属性去重数',
                          ].includes(k),
                      )
                  }
                  domain={rate ? rateDomain : undefined}
                  orientation={i ? 'right' : 'left'}
                  axisLine={false}
                  tickLine={false}
                  tickMargin={6}
                  fontSize={11}
                  width={costOnly ? 88 : 62}
                  tickFormatter={(v) =>
                    costOnly
                      ? '$' + moneyTicks.format(v / 1e6)
                      : (rate ? percentTicks : compactTicks).format(v)
                  }
                />
              ))}
              <Tooltip
                labelFormatter={(v) => (time ? display(v) : format(v))}
                cursor={
                  style === 'bar'
                    ? { fill: 'var(--tone)' }
                    : { stroke: 'var(--muted-foreground)', strokeDasharray: '3 4' }
                }
                filterNull={false}
                formatter={(value, k, { hide }) =>
                  hide ? null : [display(value, String(k)), label(String(k))]
                }
                contentStyle={{
                  borderRadius: 10,
                  boxShadow: '0 8px 28px #132d5017',
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  fontSize: 12,
                }}
              />
              {metrics.map((key, i) => {
                const props = {
                  dataKey: key,
                  yAxisId: axis(key),
                  hide: !shown.includes(key),
                  isAnimationActive: false,
                  stroke: color(key, i),
                  strokeWidth: 2,
                  dot: isolatedDot,
                };
                return style === 'bar' ? (
                  <Bar
                    key={key}
                    dataKey={key}
                    yAxisId={props.yAxisId}
                    hide={props.hide}
                    isAnimationActive={false}
                    fill={color(key, i)}
                    stackId="a"
                    onClick={(_, index) => choose?.(rows[index], key)}
                  />
                ) : style === 'line' || props.yAxisId === 1 ? (
                  <Line key={key} {...props} />
                ) : (
                  <Area key={key} {...props} fill={`url(#${id + i})`} />
                );
              })}
              {comparing &&
                metrics.map((k, i) => (
                  <Line
                    key={'previous-' + k}
                    dataKey={'previous.' + k}
                    yAxisId={axis(k)}
                    isAnimationActive={false}
                    hide={!shown.includes(k)}
                    stroke={color(k, i)}
                    strokeWidth={1.5}
                    strokeOpacity={0.7}
                    strokeDasharray="4 4"
                    dot={isolatedDot}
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
      {!table && hasData && (canZoom || comparing) && (
        <small className="plot-note">
          {comparing && '虚线为前期数据'}
          {comparing && canZoom && ' · '}
          {canZoom && '拖选时间段放大'}
        </small>
      )}
    </div>
  );
  return expanded ? (
    <Dialog open onOpenChange={expand}>
      <DialogContent
        showCloseButton={false}
        className="expanded-chart"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
      >
        <DialogTitle>{metrics.map(label).join(' · ')}</DialogTitle>
        <DialogDescription>
          {time ? display(rows[0].from) + ' – ' + display(rows[rows.length - 1].to) + ' · ' : ''}按
          Esc 退出放大
        </DialogDescription>
        {body}
      </DialogContent>
    </Dialog>
  ) : (
    body
  );
}
export function Spark({ rows, metric }: { rows: Row[]; metric: string }) {
  const id = useId();
  const values = rows.map((row) => row[metric]).filter(Number.isFinite);
  if (!values.length) return null;
  const min = Math.min(0, ...values);
  const span = Math.max(0, ...values) - min || 1;
  const y = (v: number) => 35 - ((v - min) / span) * 32;
  const segments: { x: number; y: number }[][] = [];
  rows.forEach((row, i) => {
    if (!Number.isFinite(row[metric])) return;
    if (!Number.isFinite(rows[i - 1]?.[metric])) segments.push([]);
    const x = rows.length === 1 ? 43 : 3 + (80 * i) / (rows.length - 1);
    segments.at(-1)!.push({ x, y: y(row[metric]) });
  });
  return (
    <svg width="86" height="38" viewBox="0 0 86 38" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor={color(metric)} stopOpacity=".26" />
          <stop offset="1" stopColor={color(metric)} stopOpacity=".015" />
        </linearGradient>
      </defs>
      {segments.map((segment) => {
        const start = segment[0];
        if (segment.length === 1)
          return <circle key={start.x} cx={start.x} cy={start.y} r={2.5} fill={color(metric)} />;
        const path = 'M' + segment.map((p) => p.x + ',' + p.y).join(' L');
        return (
          <g key={start.x}>
            <path
              fill={`url(#${id})`}
              d={path + ' L' + segment.at(-1)!.x + ',' + y(0) + ' L' + start.x + ',' + y(0) + ' Z'}
            />
            <path
              fill="none"
              stroke={color(metric)}
              strokeWidth="1.8"
              strokeLinejoin="round"
              d={path}
            />
          </g>
        );
      })}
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
          <small>{String(i + 1).padStart(2, '0')}</small>
          <span title={display(r[label])}>{display(r[label])}</span>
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
