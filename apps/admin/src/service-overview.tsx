import { useState } from 'react';
import { ArrowUpRight, ChartNoAxesColumn, Table2 } from 'lucide-react';
import { Button, DataTable, Panel, useApp } from './common';
import { display, title, type Row } from './model';
import { color } from './charts';

export function hasLatencySamples(row: Row) {
  return row.span_count >= 2;
}
function metricValue(row: Row, key: string) {
  if (!Number.isFinite(row[key])) return '—';
  return display(row[key], key) + (key.endsWith('_ms') ? ' ms' : '');
}
const dimensions = [
  'p95_ms',
  'failed_rate',
  'span_error_count',
  'span_count',
  'error_count',
  'error_rate',
  'event_count',
  'p50_ms',
  'p99_ms',
];
export function Services({ data }: { data: Row }) {
  const { go, select, project, can, page, filters } = useApp();
  const [metric, choose] = useState('');
  const [table, toggle] = useState(page === 'diagnostics');
  const traces = can('read:traces');
  const next = traces ? 'services' : can('read:errors') ? 'issues' : 'events';
  const options = dimensions.filter((k) => (k === 'failed_rate' ? 'span_count' : k) in data.totals);
  const services = new Map<string, Row>(data.services.map((r: Row) => [r.service, r]));
  const rows: Row[] = project.services
    .filter((s) => !data.service || s === data.service)
    .map((service) => {
      const row = services.get(service);
      return {
        ...row,
        service,
        ...(!row || !hasLatencySamples(row) ? { p50_ms: null, p95_ms: null, p99_ms: null } : {}),
        failed_rate: row?.span_count ? row.span_error_count / row.span_count : null,
      };
    });
  const active = options.includes(metric)
    ? metric
    : (options.find((k) => rows.some((r) => Number.isFinite(r[k]))) ?? options[0]);
  const previous = page === 'services' ? filters : {};
  const open = (row: Row) => {
    select(row.service);
    go(next, previous);
  };
  const ranked = rows
    .slice()
    .sort((a, b) => (b[active] ?? -1) - (a[active] ?? -1) || a.service.localeCompare(b.service));
  const max = ranked[0]?.[active] ?? 0;
  const others = ['span_count', 'failed_rate', 'p95_ms', 'error_count', 'event_count']
    .filter((k) => k !== active && options.includes(k))
    .slice(0, 3);
  const destination = traces ? '操作排行和链路明细' : next === 'issues' ? '错误中心' : '事件明细';
  return (
    <Panel
      name="服务概况"
      className="service-overview"
      note={'选择服务查看' + destination + '。概况按全局时间和服务统计。'}
      tools={
        <div className="row">
          {data.service && (
            <Button variant="ghost" size="sm" onClick={() => select('')}>
              全部服务
            </Button>
          )}
          {!table && options.length > 0 && (
            <select value={active} aria-label="对比指标" onChange={(e) => choose(e.target.value)}>
              {options.map((k) => (
                <option key={k} value={k}>
                  {title(k)}
                </option>
              ))}
            </select>
          )}
          <Button variant="outline" size="sm" onClick={() => toggle(!table)}>
            {table ? (
              <>
                <ChartNoAxesColumn />
                服务对比
              </>
            ) : (
              <>
                <Table2 />
                完整表格
              </>
            )}
          </Button>
        </div>
      }
    >
      {table || !active ? (
        <DataTable
          rows={rows}
          cols={[
            'service',
            ...[
              'event_count',
              'error_count',
              'error_rate',
              'span_count',
              'span_error_count',
              'p50_ms',
              'p95_ms',
              'p99_ms',
              'failed_rate',
            ].filter((k) => options.includes(k)),
            'last_received_at',
          ].join(' ')}
          open={open}
        />
      ) : (
        <>
          <div className="service-bars" aria-label="服务对比" role="group">
            {ranked.map((row, i) => {
              const v = row[active];
              return (
                <button type="button" key={row.service} onClick={() => open(row)}>
                  <span className="svc-name">
                    <small>{i + 1}</small>
                    <b>{row.service}</b>
                  </span>
                  <span className="svc-bar">
                    <span className="meter">
                      <i
                        style={{
                          width: max > 0 && v != null ? (v * 100) / max + '%' : 0,
                          background: color(active),
                        }}
                      />
                    </span>
                    <strong>
                      {v == null
                        ? row.span_count === 1 && active.endsWith('_ms')
                          ? '样本不足'
                          : '暂无数据'
                        : metricValue(row, active)}
                    </strong>
                  </span>
                  <span className="svc-facts">
                    {others.map((k) => (
                      <span key={k}>
                        <small>{title(k).replace(' / ms', '')}</small>
                        <b>{metricValue(row, k)}</b>
                      </span>
                    ))}
                  </span>
                  <ArrowUpRight size={16} />
                </button>
              );
            })}
          </div>
          <small>
            按 {title(active).replace(' / ms', '')} 从高到低排列，最长条代表当前最大值。
            {active.endsWith('_ms') && '至少 2 个 Span 才能估算延迟。'}
            {active === 'error_rate' && '错误记录占比 = 错误量 /（普通事件 + 错误量）。'}
          </small>
        </>
      )}
    </Panel>
  );
}
