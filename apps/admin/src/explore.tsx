import { useState } from 'react';
import {
  useApp,
  cellLabel,
  usePage,
  useData,
  Panel,
  Result,
  Drawer,
  Button,
  Raw,
  Tabs,
  DataTable,
  Filters,
  Empty,
} from './common';
import { Ranking, Trend } from './charts';
import { encode, duration, display, pick, interval, type Row } from './model';
import { useEditor } from './editor';
import { useOverview } from './dashboard';
import { Services, hasLatencySamples } from './service-overview';
import { TraceFilters, DurationDistribution } from './trace-analysis';

const levels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
function Related({ record: r }: { record: Row }) {
  const { go, can, select } = useApp();
  const c = r.context ?? r;
  const link = c.trace_id
    ? { trace_id: c.trace_id }
    : c.request_id
      ? { request_id: c.request_id }
      : c.session_id
        ? { session_id: c.session_id }
        : undefined;
  return (
    <div className="row">
      {c.trace_id && can('read:traces') && (
        <Button onClick={() => go('traces', { trace_id: c.trace_id })}>链路瀑布</Button>
      )}
      {link &&
        ['logs', 'events', 'errors']
          .filter((v) => can('read:' + v))
          .map((v) => (
            <Button variant="outline" key={v} onClick={() => go(v, link)}>
              关联{v === 'logs' ? '日志' : v === 'events' ? '事件' : '错误'}
            </Button>
          ))}
      {r.kind === 'error' && can('read:replays') && (
        <Button
          onClick={() => {
            select(r.service);
            go('replays', { error_id: r.id });
          }}
        >
          定位回放
        </Button>
      )}
      {c.user_id && can('read:events') && (
        <Button onClick={() => go('people', { user_id: c.user_id })}>用户画像</Button>
      )}
    </div>
  );
}
export function EventDetail({ row, close }: { row: Row; close: () => void }) {
  const { environment, go } = useApp();
  const [symbolicate, set] = useState(false);
  const error = row.kind === 'error';
  const data = useData(row.kind + 's/' + encode(row.source) + '/' + encode(row.id), {
    environment,
    service: row.service,
    symbolicate: symbolicate || undefined,
  });
  return (
    <Drawer
      name={row.name || row.id}
      close={close}
      desc={row.service + ' · ' + display(row.received_at)}
    >
      {error && (
        <Tabs
          values={['原始位置', '还原堆栈']}
          current={symbolicate ? '还原堆栈' : '原始位置'}
          change={(v) => set(v === '还原堆栈')}
        />
      )}
      <Result value={data}>
        {(r) => (
          <>
            <Related record={r} />
            {r.fingerprint && (
              <Button
                variant="outline"
                onClick={() => go('issues', { fingerprint: r.fingerprint })}
              >
                查看同指纹错误
              </Button>
            )}
            {r.error && (
              <>
                <h2>
                  {r.error.type} · {r.error.code}
                </h2>
                <p>{r.error.safe_message}</p>
                {Array.isArray(r.error.frames) && r.error.frames.length > 0 ? (
                  <DataTable rows={r.error.frames} />
                ) : (
                  <small>该错误未附带堆栈帧</small>
                )}
              </>
            )}
            <Raw label="上下文" value={r.context ?? {}} expanded />
            <Raw value={r} expanded label="完整记录" />
          </>
        )}
      </Result>
    </Drawer>
  );
}
export function Explore() {
  const { scope, range, filters, page, go, zoom: focus, pause } = useApp();
  const logs = page === 'logs',
    error = page === 'errors';
  const [item, select] = useState<Row>();
  const q = { ...scope, ...range, ...filters };
  const list = usePage(page, { ...q, kind: page === 'events' ? 'event' : undefined, limit: 40 });
  const chart = useData('monitoring/' + (logs ? 'logs' : error ? 'issues' : 'facets'), {
    ...scope,
    ...range,
    step: interval(range),
    ...(logs
      ? pick(filters, 'release level source name trace_id request_id span_id')
      : error
        ? pick(filters, 'fingerprint source release code')
        : { field: 'event_name' }),
    limit: 8,
  });
  return (
    <>
      <Filters
        value={filters}
        apply={(v) => go(page, v)}
        fields={
          (logs ? 'level name user_id' : error ? 'fingerprint code' : 'name user_id') +
          ' source release trace_id span_id request_id session_id'
        }
        choices={{ level: levels, source: ['browser', 'server'] }}
      />
      <Panel
        name={logs ? '日志级别' : error ? '错误趋势' : '窗口事件排行'}
        note={
          logs
            ? '按日志级别和时间桶筛选，用户和会话条件仅影响明细'
            : error
              ? '按指纹、来源、版本与错误码聚合'
              : '按当前服务与时间聚合，点击名称查看明细'
        }
      >
        <Result value={chart}>
          {(d) =>
            logs ? (
              <Trend
                style="bar"
                rows={d.series}
                keys={levels.join(' ')}
                choose={(r, level) => {
                  focus({ from: r.from, to: r.to });
                  go(page, { ...filters, level });
                }}
              />
            ) : error ? (
              <Trend rows={d.series} keys="error_count affected_users" />
            ) : (
              <Ranking
                rows={d.items}
                label="value"
                metric="count"
                open={(r) => go(page, { name: r.value })}
              />
            )
          }
        </Result>
      </Panel>
      <Panel name="明细" note="按接收时间倒序">
        <Result value={list}>
          {(d) =>
            logs && !d.items.length ? (
              <div className="signal-help">
                <b>当前范围没有日志</b>
                <span>请检查服务、日志级别和时间范围，确认应用已上报日志。</span>
              </div>
            ) : (
              <>
                <DataTable
                  rows={d.items}
                  cols={'received_at ' + (logs ? 'level ' : '') + 'name service source release id'}
                  open={(r) => {
                    pause();
                    select(r);
                  }}
                />
                {list.pager}
              </>
            )
          }
        </Result>
      </Panel>
      {item && <EventDetail row={item} close={() => select(undefined)} />}
    </>
  );
}
export function Issues() {
  const { scope, range, filters, go, environment, can } = useApp();
  const queue = !can('read:errors') || filters.tab === '状态队列';
  const tab = queue ? '状态队列' : '窗口影响';
  const shared = pick(filters, 'release code status');
  const browse = (v: Row) => go('issues', { ...v, tab });
  const fp = filters.fingerprint;
  const list = usePage(queue ? 'issues' : 'monitoring/issues', {
    ...scope,
    ...range,
    ...(queue ? shared : { ...shared, fingerprint: fp, step: interval(range) }),
  });
  const detail = useData('issues/' + encode(fp), { environment }, !!fp);
  const [item, choose] = useState<Row>();
  const { editor, edit } = useEditor();
  return (
    <>
      {can('read:errors') && (
        <Tabs
          values={['窗口影响', '状态队列']}
          current={tab}
          change={(next) => go('issues', { ...shared, tab: next })}
        />
      )}
      <Filters
        fields={(queue ? '' : 'fingerprint ') + 'release code status'}
        choices={{ status: ['open', 'resolved', 'ignored'] }}
        value={filters}
        apply={browse}
      />
      {fp && (
        <Panel
          name="错误详情"
          tools={
            <Button variant="outline" onClick={() => browse(shared)}>
              返回列表
            </Button>
          }
        >
          <Result value={detail}>
            {(d) => (
              <>
                <h3>
                  {d.issue.error_type}　{d.issue.safe_message}
                </h3>
                <Raw value={d.issue} label="指纹信息" />
                {can('manage:issues', 'admin:control') && (
                  <div className="row">
                    {['resolved', 'ignored', 'open'].map((status, i) => (
                      <Button
                        key={status}
                        variant="outline"
                        onClick={() =>
                          edit({
                            name: '处理错误',
                            path: 'issues/' + encode(fp),
                            method: 'PATCH',
                            query: { environment },
                            value: {
                              status,
                              ...(status === 'resolved' && { resolved_in_release: '' }),
                            },
                            locked: ['status'],
                          })
                        }
                      >
                        {['标记解决', '忽略', '重新打开'][i]}
                      </Button>
                    ))}
                  </div>
                )}
                <DataTable
                  rows={d.recent_events}
                  cols="received_at service name release"
                  open={can('read:errors') ? choose : undefined}
                />
              </>
            )}
          </Result>
        </Panel>
      )}
      <Result value={list}>
        {(d) => (
          <>
            {!queue && (
              <Panel
                name="错误趋势"
                tools={
                  <Button
                    variant="outline"
                    onClick={() => go('errors', pick(filters, 'release code fingerprint'))}
                  >
                    查看样本
                  </Button>
                }
                note={
                  '已识别受影响用户 ' +
                  d.totals.affected_users +
                  ' 人 · 匿名错误 ' +
                  d.totals.anonymous_errors +
                  ' 条'
                }
              >
                <Trend rows={d.series} keys="error_count affected_users" />
                {d.releases && <DataTable rows={d.releases} />}
              </Panel>
            )}
            <Panel name={tab}>
              <div className="issue-list">
                <DataTable
                  rows={d.items}
                  headers={{ affected_users: '已识别用户' }}
                  cols={
                    queue
                      ? 'error_type service status last_release regression_count last_seen_at'
                      : 'name service code error_type status error_count affected_users anonymous_errors first_seen_at last_seen_at regression_count'
                  }
                  open={(r) => browse({ ...shared, fingerprint: r.fingerprint })}
                />
              </div>
              {list.pager}
            </Panel>
          </>
        )}
      </Result>
      {item && <EventDetail row={item} close={() => choose(undefined)} />}
      {editor}
    </>
  );
}
function Waterfall({ rows }: { rows: Row[] }) {
  const [scale, zoom] = useState(1),
    [span, set] = useState<Row>();
  if (!rows.length) return <Empty />;
  const start = Math.min(...rows.map((r) => Number(r.start_time_unix_nano)));
  const end = Math.max(...rows.map((r) => Number(r.end_time_unix_nano)));
  const width = Math.max(1, end - start);
  return (
    <>
      <div className="row">
        <label>
          缩放{' '}
          <input
            type="range"
            min={1}
            max={10}
            value={scale}
            onChange={(e) => zoom(Number(e.target.value))}
          />
        </label>
        <Button size="sm" variant="ghost" disabled={scale === 1} onClick={() => zoom(1)}>
          还原缩放
        </Button>
        <small>{display(width / 1e6)} ms · 仅授权片段，完整性未知</small>
      </div>
      <div className="gridscroll">
        <div style={{ width: scale * 100 + '%' }}>
          {[...rows]
            .sort((a, b) => Number(a.start_time_unix_nano) - Number(b.start_time_unix_nano))
            .map((r, i) => (
              <button
                className="water"
                key={i}
                aria-pressed={span === r}
                onClick={() => set(span === r ? undefined : r)}
              >
                <span>
                  {r.parent_span_id ? '↳ ' : ''}
                  {r.service} · {r.name}
                </span>
                <div>
                  <i
                    style={{
                      left: ((Number(r.start_time_unix_nano) - start) / width) * 100 + '%',
                      width: (Number(r.duration_ns) / width) * 100 + '%',
                      background: r.status?.code === 2 ? '#ed6657' : '#3a79e4',
                    }}
                  />
                </div>
                {display(duration(r))} ms
              </button>
            ))}
        </div>
      </div>
      {span && (
        <>
          <Related record={span} />
          <Raw value={span} expanded label="Span 属性" />
        </>
      )}
    </>
  );
}
export function Traces() {
  const { scope, range, filters, page, go, environment, can, service, select } = useApp();
  const trace = filters.trace_id;
  const allowed = can('read:traces');
  const overview = useOverview(page === 'services' || !allowed);
  const op = usePage(
    'monitoring/operations',
    { ...scope, ...range, step: interval(range), ...pick(filters, 'status_code name sort') },
    !trace && allowed,
  );
  const list = usePage(
    trace ? 'traces/' + encode(trace) : 'spans',
    {
      ...range,
      environment,
      service: service || undefined,
      ...(!trace && {
        ...scope,
        ...pick(filters, 'name status_code min_duration_ns max_duration_ns span_id'),
      }),
    },
    allowed,
  );
  if (!allowed)
    return <Result value={overview}>{(d) => <Services data={{ ...d, service }} />}</Result>;
  return (
    <>
      {page === 'services' && (
        <Result value={overview}>{(d) => <Services data={{ ...d, service }} />}</Result>
      )}
      <TraceFilters />
      {!trace && (
        <Result value={op}>
          {(d) => (
            <>
              <div className="channel-summary trace-summary">
                <span>
                  操作匹配 Span <b>{display(d.totals.span_count)}</b>
                </span>
                <span>
                  失败 <b>{display(d.totals.span_error_count)}</b>
                </span>
                <span>
                  失败率{' '}
                  <b>
                    {display(
                      d.totals.span_count ? d.totals.span_error_count / d.totals.span_count : null,
                      'failed_rate',
                    )}
                  </b>
                </span>
                <span>
                  P95{' '}
                  <b>
                    {hasLatencySamples(d.totals) && d.totals.p95_ms != null
                      ? display(d.totals.p95_ms, 'p95_ms') + ' ms'
                      : '—'}
                  </b>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  aria-pressed={filters.status_code === '2'}
                  onClick={() =>
                    go(page, {
                      ...filters,
                      status_code: filters.status_code === '2' ? undefined : '2',
                    })
                  }
                >
                  {filters.status_code === '2' ? '查看全部状态' : '只看失败'}
                </Button>
              </div>
              <div className="duo">
                <Panel name="延迟分位" note="按直方图估算，缺少样本的时段按 0 连线">
                  {hasLatencySamples(d.totals) ? (
                    <Trend rows={d.series} keys="p50_ms p95_ms p99_ms" style="line" />
                  ) : (
                    <Empty
                      text={`样本不足，当前 ${display(d.totals.span_count)} 个 Span，至少 2 个才能展示延迟分位数。`}
                    />
                  )}
                </Panel>
                <DurationDistribution data={d} />
              </div>
              <Panel
                name="操作排行"
                className="operation-ranking"
                note="点击操作名查看明细，保留状态和耗时条件。少于 2 个 Span 时不展示延迟分位数。"
              >
                <DataTable
                  rows={d.items}
                  cols="name service span_count span_error_count p50_ms p95_ms p99_ms"
                  format={(key, r) =>
                    key.endsWith('_ms') && !hasLatencySamples(r) ? '—' : undefined
                  }
                  open={(r) => {
                    select(r.service);
                    go(page, { ...filters, name: r.name });
                  }}
                />
                {op.pager}
              </Panel>
            </>
          )}
        </Result>
      )}
      <Panel
        name={trace ? '链路瀑布 · ' + trace : 'Span 明细'}
        className={trace ? 'trace-detail' : 'span-detail'}
        note={trace ? undefined : '按接收时间倒序排列，点击记录查看链路瀑布。'}
        tools={
          trace &&
          service && (
            <Button variant="outline" onClick={() => select('')}>
              查看全部授权服务的链路
            </Button>
          )
        }
      >
        <Result value={list}>
          {(d) => (
            <>
              {trace ? (
                <Waterfall
                  key={JSON.stringify([trace, service, range, d.items[0]?.span_id])}
                  rows={d.items}
                />
              ) : (
                <DataTable
                  rows={d.items.map((r: Row) => ({
                    ...r,
                    duration_ms: duration(r),
                    status_code: r.status?.code,
                  }))}
                  cols="received_at service name duration_ms status_code trace_id"
                  format={(key, r) =>
                    key === 'status_code' ? (
                      <span
                        className="badge"
                        data-value={
                          r.status_code === 2 ? 'failed' : r.status_code === 1 ? 'sent' : undefined
                        }
                      >
                        {cellLabel(r.status_code, key)}
                      </span>
                    ) : undefined
                  }
                  open={(r) => go('traces', { trace_id: r.trace_id })}
                />
              )}
              {list.pager}
            </>
          )}
        </Result>
      </Panel>
    </>
  );
}
