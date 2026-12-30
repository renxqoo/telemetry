import { useState } from 'react';
import { Activity, AlertTriangle, Users, Timer, ArrowUpRight } from 'lucide-react';
import {
  cellLabel,
  useApp,
  Panel,
  Result,
  useData,
  usePage,
  DataTable,
  Empty,
  Button,
} from './common';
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
export function hasLatencySamples(row: Row) {
  return row.span_count >= 2;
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
        .map(({ metric, page, Icon }) => {
          const latency = metric === 'p95_ms';
          const sparse = latency && !hasLatencySamples(data.totals);
          const previous =
            latency && data.previous && !hasLatencySamples(data.previous)
              ? undefined
              : data.previous?.[metric];
          return (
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
                {metric === 'affected_users' ? '已识别受影响用户' : title(metric)}
                <ArrowUpRight size={15} />
              </div>
              <div className="between">
                <strong>{sparse ? '—' : display(data.totals[metric], metric)}</strong>
                {!sparse && <Spark rows={data.series} metric={metric} />}
              </div>
              <small>
                {sparse ? (
                  '样本不足 · ' + display(data.totals.span_count) + ' 个 Span'
                ) : previous && data.totals[metric] != null ? (
                  <>
                    {'较前期 '}
                    <b>{percent(data.totals[metric], previous)}</b>
                  </>
                ) : (
                  '暂无可比基线'
                )}
                {latency && !sparse ? ' · 估算' : ''}
                {metric === 'affected_users' &&
                  data.totals.anonymous_errors != null &&
                  ' · 匿名错误 ' + display(data.totals.anonymous_errors) + ' 条'}
              </small>
            </button>
          );
        })}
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
        ...(!row || !hasLatencySamples(row) ? { p50_ms: null, p95_ms: null, p99_ms: null } : {}),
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
                  {hasLatencySamples(d.totals) ? (
                    <Trend
                      previous={
                        d.previous && hasLatencySamples(d.previous) ? d.previous_series : undefined
                      }
                      rows={d.series}
                      keys="p50_ms p95_ms p99_ms"
                      style="line"
                    />
                  ) : (
                    <div className="signal-help">
                      <Timer size={24} />
                      <b>样本不足，暂不展示延迟分位数</b>
                      <span>当前范围至少需要 2 个 Span。可扩大时间范围，或检查链路采集。</span>
                      <Button variant="outline" onClick={() => go('traces')}>
                        查看链路
                      </Button>
                    </div>
                  )}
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
                <div className="issue-list compact-issues">
                  <DataTable
                    rows={d.items}
                    cols="name service error_count affected_users anonymous_errors"
                    headers={{
                      name: '错误 / 时间',
                      service: '服务 / 状态',
                      affected_users: '已识别用户',
                    }}
                    format={(key, r) =>
                      key === 'name' ? (
                        <span className="issue-id">
                          <strong>{r.code || r.error_type || r.name}</strong>
                          {r.code && <small>{r.error_type || r.name}</small>}
                          {r.first_seen_at && <small>首次出现 {display(r.first_seen_at)}</small>}
                          {r.last_seen_at && <small>最近 {display(r.last_seen_at)}</small>}
                        </span>
                      ) : key === 'service' ? (
                        <span className="issue-id">
                          {r.service}
                          <small>{cellLabel(r.status, 'status')}</small>
                          {r.regression_count > 0 ? (
                            <small>回归 {display(r.regression_count)} 次</small>
                          ) : (
                            Date.parse(r.first_seen_at) >= Date.parse(range.from) && (
                              <small>本期首次出现</small>
                            )
                          )}
                        </span>
                      ) : undefined
                    }
                    open={(r) => go('issues', { fingerprint: r.fingerprint })}
                  />
                </div>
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
              {(d) =>
                d.items.length ? (
                  <DataTable cols="created_at channel_type status attempts" rows={d.items} />
                ) : (
                  <Empty text="当前范围暂无投递，可扩大时间范围或在全部投递中查看筛选条件。" />
                )
              }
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
