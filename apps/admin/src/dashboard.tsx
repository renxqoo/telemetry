import { useState } from 'react';
import { Activity, AlertTriangle, Users, Timer, ArrowUpRight } from 'lucide-react';
import { useApp, Panel, Result, useData, usePage, DataTable, Empty, Button } from './common';
import { Trend, Ranking, Spark, color } from './charts';
import { display, signals, interval, percent, title, type Row } from './model';

export function useOverview() {
  const { scope, project, range } = useApp();
  const kinds = signals(project);
  return useData(
    'monitoring/overview',
    { ...scope, ...range, step: interval(range), signals: kinds, compare: 'previous_period' },
    !!kinds,
  );
}
function Kpis({ data }: { data: Row }) {
  const { go } = useApp();
  return (
    <div className="kpis">
      {[
        { metric: 'event_count', page: 'events', Icon: Activity },
        { metric: 'error_count', page: 'issues', Icon: AlertTriangle },
        { metric: 'affected_users', page: 'issues', Icon: Users },
        { metric: 'p95_ms', page: 'traces', Icon: Timer },
      ]
        .filter(({ metric }) => metric in data.totals)
        .map(({ metric, page, Icon }) => (
          <button
            className="kpi"
            title={'查看' + title(metric) + '明细'}
            key={metric}
            onClick={() => go(page)}
          >
            <div className="row">
              <span className="tile" style={{ color: color(metric) }}>
                <Icon size={16} />
              </span>
              {title(metric)}
              <ArrowUpRight size={15} />
            </div>
            <div className="between">
              <strong>{display(data.totals[metric])}</strong>
              <Spark rows={data.series} metric={metric} />
            </div>
            <small>
              {data.previous?.[metric] && data.totals[metric] != null ? (
                <>
                  {'较前期 '}
                  <b>{percent(data.totals[metric], data.previous[metric])}</b>
                </>
              ) : (
                '暂无可比基线'
              )}
              {metric === 'p95_ms' ? ' · 估算' : ''}
            </small>
          </button>
        ))}
    </div>
  );
}
export function Services({ data }: { data: Row }) {
  const { go, select, project } = useApp();
  const rows = project.services
    .filter((s) => !data.service || data.service === s)
    .map((service) => {
      const row = data.services.find((r: Row) => r.service === service);
      return {
        ...row,
        service,
        failed_rate: row?.span_count ? row.span_error_count / row.span_count : null,
      };
    });
  return (
    <Panel name="服务概况" note="点击服务查看操作排行与慢 Span">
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
          ].filter((k) => k in data.totals),
          ...('span_count' in data.totals ? ['failed_rate'] : []),
          'last_received_at',
        ].join(' ')}
        open={(r) => {
          select(r.service);
          go('services');
        }}
      />
    </Panel>
  );
}
export function Overview() {
  const { go, scope, range, can, service } = useApp();
  const query = useOverview();
  const issues = useData(
    'monitoring/issues',
    { ...scope, ...range, step: interval(range), limit: 6 },
    can('read:errors'),
  );
  const delivery = useData(
    'alerts/deliveries',
    { ...scope, ...range, limit: 5 },
    can('read:errors', 'manage:alerts', 'admin:control'),
  );
  const [show, set] = useState(false);
  return (
    <>
      <Result value={query}>
        {(d) => (
          <>
            <Kpis data={d} />
            <div className="duo">
              <Panel
                name="信号趋势"
                note={
                  d.totals.last_received_at
                    ? '最近接收 ' + display(d.totals.last_received_at)
                    : '暂无上报'
                }
                tools={
                  'error_count' in d.totals && (
                    <Button size="sm" variant="outline" onClick={() => set(!show)}>
                      {show ? '查看全部' : '仅看错误'}
                    </Button>
                  )
                }
              >
                <Trend
                  previous={d.previous_series}
                  rows={d.series}
                  keys={['event_count', 'error_count', 'span_count']
                    .filter((k) => k in d.totals && (!show || k === 'error_count'))
                    .join(' ')}
                />
              </Panel>
              {'p95_ms' in d.totals ? (
                <Panel name="链路延迟" note={display(d.totals.span_count) + ' 个 Span · 分位估算'}>
                  <Trend
                    previous={d.previous_series}
                    rows={d.series}
                    keys="p50_ms p95_ms p99_ms"
                    style="line"
                  />
                </Panel>
              ) : (
                <Panel name="服务分布">
                  <Ranking
                    rows={d.services}
                    label="service"
                    metric={'event_count' in d.totals ? 'event_count' : 'error_count'}
                  />
                </Panel>
              )}
            </div>
            <Services data={{ ...d, service }} />
          </>
        )}
      </Result>
      <div className="duo">
        {can('read:errors') && (
          <Panel
            name="错误影响排行"
            tools={
              <Button variant="ghost" onClick={() => go('issues')}>
                错误中心 <ArrowUpRight />
              </Button>
            }
          >
            <Result value={issues}>
              {(d) => (
                <DataTable
                  rows={d.items}
                  cols="name service error_count affected_users status"
                  open={(r) => go('issues', { fingerprint: r.fingerprint })}
                />
              )}
            </Result>
          </Panel>
        )}
        {can('read:errors', 'manage:alerts', 'admin:control') && (
          <Panel
            name="最近投递"
            tools={
              <Button variant="ghost" onClick={() => go('deliveries')}>
                全部 <ArrowUpRight />
              </Button>
            }
          >
            <Result value={delivery}>
              {(d) => <DataTable cols="created_at channel_type status attempts" rows={d.items} />}
            </Result>
          </Panel>
        )}
      </div>
    </>
  );
}
export function Dependencies() {
  const { scope, range, go } = useApp();
  const data = usePage('monitoring/dependencies', { ...scope, ...range, step: interval(range) });
  return (
    <Panel name="服务依赖图" note="只展示已接收且双方可见的父子 Span。点击边打开样例链路。">
      <Result value={data}>
        {(d) => (
          <>
            <small>
              未关联父级 {d.missing_parents} · {d.truncated ? '已截断' : '当前窗口'}
            </small>
            {!d.items.length && <Empty />}
            {d.items.map((r: Row, i: number) => (
              <button
                className="edge"
                key={i}
                onClick={() => go('traces', { trace_id: r.trace_id })}
              >
                <b>{r.caller}</b>
                <span>
                  {display(r.span_count)} 次调用 · {display(r.span_error_count)} 失败
                  {r.span_count > 0 && (
                    <small>
                      失败率 {display(r.span_error_count / r.span_count, 'failed_rate')}
                    </small>
                  )}
                  <i
                    style={{
                      height: Math.min(12, 1 + Math.log2(r.span_count)),
                      background: r.span_error_count ? '#ee805b' : '#2da896',
                    }}
                  />
                </span>
                <b>{r.callee}</b>
              </button>
            ))}
            {data.pager}
          </>
        )}
      </Result>
    </Panel>
  );
}
