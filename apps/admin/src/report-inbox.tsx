import { Bell, ReceiptText } from 'lucide-react';
import { lazy, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  Drawer,
  Result,
  DataTable,
  useApp,
  usePage,
  client,
  Failure,
  Empty,
} from './common';
import { display, type Row } from './model';
import { metrics, timeline, availableGrains, metricValue, maxRows } from './bi-data';
import { QualityReport } from './quality-report';
import { FormulaResult } from './report-formula';
import { Trend } from './charts';
import { PageNumbers, PageRows, GoalRows } from './operating-report';
const kinds: Record<string, string> = {
  pages: '页面分析',
  indicators: '经营目标',
  query: '事件分析',
  governance: '质量巡检',
  model: '业务模型',
  funnel: '转化漏斗',
  path: '路径',
  retention: '留存',
  audience: '人群',
};
const states: Record<string, string> = {
  scheduled: '等待下次推送',
  completed: '已完成',
  queued: '排队中',
  running: '计算中',
  failed: '执行失败',
  cancelled: '已取消',
};
function reportName(r: Row) {
  return r.name || kinds[r.kind] || r.kind;
}
function labelState(state: string) {
  return states[state] ?? state;
}

export function Inbox() {
  const { request, session, project, environment, notify } = useApp();
  const [open, show] = useState(false);
  const unread = useQuery<Row>({
    queryKey: [
      session.id,
      project.id,
      'analytics/jobs',
      { environment, inbox: 'unread', limit: 100 },
    ],
    queryFn: ({ signal }) =>
      request(
        'analytics/jobs',
        { environment, inbox: 'unread', limit: 100 },
        'GET',
        undefined,
        undefined,
        signal,
      ),
    refetchInterval: 30000,
    refetchOnWindowFocus: true,
  });
  const previous = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!unread.data) return;
    const row = unread.data.items[0];
    if (row && previous.current !== undefined && row.delivered_at > previous.current)
      notify(
        '新报告 · ' +
          reportName(row) +
          (row.quality_alerts ? ' · ' + row.quality_alerts + ' 项异常' : ''),
      );
    previous.current = row?.delivered_at ?? '';
  }, [unread.data, notify]);
  const count = unread.data?.items.length ?? 0;
  return (
    <>
      <Button
        className="report-bell"
        aria-label="报告收件箱"
        title="报告收件箱"
        variant="ghost"
        size="icon"
        onClick={() => show(true)}
      >
        <Bell />
        {(count > 0 || unread.error) && (
          <span>{unread.error ? '!' : count + (unread.data?.next_cursor ? '+' : '')}</span>
        )}
      </Button>
      {open && <InboxList latest={unread.data} close={() => show(false)} />}
    </>
  );
}
function InboxList({ close, latest }: { close: () => void; latest?: Row }) {
  const { environment, go, request, session, project } = useApp();
  const [mode, choose] = useState('all');
  const [error, fail] = useState<unknown>();
  const [busy, wait] = useState(false);
  const reports = usePage('analytics/jobs', { environment, inbox: mode });
  const seen = useRef(latest);
  const { refetch } = reports;
  useEffect(() => {
    if (seen.current !== latest) {
      seen.current = latest;
      void refetch();
    }
  }, [latest, refetch]);
  return (
    <Drawer
      name="报告收件箱"
      close={close}
      desc="展示个人订阅的最新一期。点击报告查看结果和下次推送时间。"
    >
      <div className="between">
        <div className="bi-switch">
          <button aria-pressed={mode === 'all'} onClick={() => choose('all')}>
            全部报告
          </button>
          <button aria-pressed={mode === 'unread'} onClick={() => choose('unread')}>
            未读
          </button>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            close();
            go('jobs');
          }}
        >
          管理任务
        </Button>
      </div>
      <Failure error={error} />
      <Result value={reports}>
        {(d) => (
          <>
            {!d.items.length && (
              <Empty text={mode === 'all' ? '尚未收到报告，可从事件分析订阅' : '未读报告已清空'} />
            )}
            {d.items.map((r: Row) => (
              <button
                className="inbox-row"
                key={r.id}
                data-new={r.unread}
                disabled={busy}
                onClick={async () => {
                  wait(true);
                  fail(undefined);
                  try {
                    if (r.unread)
                      await request('analytics/jobs/' + r.id + '/read', { environment }, 'POST', {
                        version: r.version,
                      });
                    void client.invalidateQueries({
                      queryKey: [session.id, project.id, 'analytics/jobs'],
                    });
                    void client.invalidateQueries({
                      queryKey: [session.id, project.id, 'analytics/jobs/' + r.id],
                    });
                    close();
                    go('jobs', { id: r.id });
                  } catch (e) {
                    fail(e);
                    wait(false);
                  }
                }}
              >
                <ReceiptText size={19} />
                <span>
                  <b>
                    {reportName(r)} · 第 {r.version} 期
                  </b>
                  <small>
                    {display(r.delivered_at)} · {labelState(r.state)}
                  </small>
                </span>
                {r.quality_alerts > 0 && <strong>{r.quality_alerts} 项异常</strong>}
                {r.unread && <i />}
              </button>
            ))}
            {reports.pager}
          </>
        )}
      </Result>
    </Drawer>
  );
}

const BehaviorReport = lazy(() =>
  import('./analytics').then((m) => ({ default: m.BehaviorReport })),
);
export function JobReport({ job }: { job: Row }) {
  const d = job.result;
  return (
    <>
      <div className="between">
        <b>
          {reportName(job)} · {labelState(job.state)}
        </b>
        <small>
          {job.interval_seconds ? '每 ' + display(job.interval_seconds / 60) + ' 分钟' : '单次执行'}{' '}
          · 第 {job.version} 期
        </small>
      </div>
      {job.next_run && (
        <small>
          下次执行　{display(job.next_run)}　到期　{display(job.expires_at)}
        </small>
      )}
      {job.error && (
        <Failure
          error={job.error === 'payload_too_large' ? '数据量超出上限，请缩短时间范围' : job.error}
        />
      )}
      {d?.range && (
        <small>
          {display(d.range.from)} – {display(d.range.to)}
        </small>
      )}
      {(d?.partial || d?.previous_period?.partial) && (
        <p className="warn">统计时段或对比期超出数据保留范围，结果可能不完整。</p>
      )}
      {d && ['retention', 'path', 'funnel'].includes(job.kind) && <BehaviorReport job={job} />}
      {d?.totals && ['pages', 'indicators'].includes(job.kind) && (
        <>
          <small>发生时间 · 口径 V{d.definition_version}</small>
          <PageNumbers data={d} />
          {job.kind === 'pages' ? <PageRows data={d} /> : <GoalRows data={d} />}
        </>
      )}
      {job.kind === 'governance' && d?.quality && <QualityReport data={d} />}
      {job.kind === 'model' && d?.terms && <FormulaResult result={d} />}
      {job.kind === 'query' && d?.rows && <QueryResult data={d} />}
    </>
  );
}

function QueryResult({ data: d }: { data: Row }) {
  const { metric, granularity, range } = d;
  const previous = d.partial || d.previous_period?.partial ? undefined : d.previous_period;
  const label = metrics[metric] ?? metric;
  const canTrend = (period: Row) =>
    period.range &&
    availableGrains(period.range).includes(granularity) &&
    (granularity === 'minute' ||
      (d.time_zone ?? 'UTC') === Intl.DateTimeFormat().resolvedOptions().timeZone) &&
    period.rows.every((r: Row) => !Object.keys(r.group).length);
  function table(rows: Row[]) {
    return (
      <>
        {rows.length >= maxRows && <p className="warn">已达到 {maxRows} 行上限，结果可能不完整</p>}
        <DataTable
          rows={rows.map((r) => ({
            ...r,
            group: Object.values(r.group).join(' / ') || '整体',
            value: metricValue(r, metric),
          }))}
          cols={(granularity ? 'bucket ' : '') + 'group value event_count unique_users'}
          headers={{
            bucket: '时间',
            group: '分组',
            value: label,
            event_count: '记录数',
            unique_users: '人数',
          }}
        />
      </>
    );
  }
  return (
    <>
      {granularity && canTrend(d) && (
        <Trend
          rows={timeline({ range, rows: d.rows, partial: d.partial }, granularity, metric)}
          keys={label}
          previous={
            previous && canTrend(previous) ? timeline(previous, granularity, metric) : undefined
          }
          comparisonLabel="对比期"
          zoom={false}
          style="line"
        />
      )}
      {table(d.rows)}
      {previous && (
        <details>
          <summary>对比期明细</summary>
          {table(previous.rows)}
        </details>
      )}
    </>
  );
}
