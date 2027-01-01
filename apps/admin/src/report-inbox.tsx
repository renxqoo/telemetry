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
  archived: '历史快照',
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
export function ReportMigration({ job }: { job: Row }) {
  const { request, environment, go, notify, refresh } = useApp();
  const [plan, setPlan] = useState<Row>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const history: Row[] = job.history ?? [];
  const prior = history.find((h) => h.reversible);
  async function change(action: string) {
    setBusy(true);
    setError(undefined);
    try {
      const response = await request('analytics/migration', {}, 'POST', {
        action,
        environment,
        id: job.id,
        version: job.version,
        ...(action === 'apply'
          ? { digest: plan?.digest, definition_version: plan?.definition_version }
          : {}),
        ...(prior ? { source_version: prior.version } : {}),
      });
      if (action === 'preview') setPlan(response);
      else {
        setPlan(undefined);
        notify(
          action === 'seal'
            ? '已关闭回退，历史快照继续保留'
            : '已切换至第 ' + response.version + ' 期',
        );
        refresh();
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  if (job.state === 'archived')
    return (
      <>
        <Button onClick={() => go('jobs', { id: job.id })}>返回当前报告</Button>
        <details>
          <summary>冻结的查询条件</summary>
          <pre>{JSON.stringify(job.criteria, null, 2)}</pre>
        </details>
      </>
    );
  if (!['query', 'pages', 'indicators'].includes(job.kind)) return null;
  return (
    <div className="stack">
      {!!history.length && (
        <div className="row">
          历史快照{' '}
          {history.map((h) => (
            <Button
              key={h.version}
              size="sm"
              variant="outline"
              onClick={() => go('jobs', { id: job.id, version: h.version })}
            >
              第 {h.version} 期 · {display(h.archived_at)}
            </Button>
          ))}
        </div>
      )}
      {['completed', 'scheduled'].includes(job.state) && (
        <details>
          <summary>报告迁移与回退</summary>
          {prior ? (
            <div className="stack">
              <p>回退将恢复第 {prior.version} 期的定义和结果。确认收口后仅保留历史结果。</p>
              <div className="row">
                <Button variant="outline" disabled={busy} onClick={() => void change('rollback')}>
                  恢复第 {prior.version} 期
                </Button>
                <Button disabled={busy} onClick={() => void change('seal')}>
                  确认收口并移除回退定义
                </Button>
              </div>
            </div>
          ) : (
            <>
              <p>按该报告最近一次的范围核对已发布口径。切换后保留原快照、订阅周期和到期时间。</p>
              <Button disabled={busy} variant="outline" onClick={() => void change('preview')}>
                预演迁移
              </Button>
              {plan &&
                (plan.ready ? (
                  <div className="stack">
                    <p>
                      原报告 {plan.before} 次 · V{plan.definition_version} 复算 {plan.after} 次 ·
                      完整时长 {plan.quality.complete} 次 · 未识别 {plan.quality.unresolved} 次
                    </p>
                    <small>
                      {plan.source_clock === 'received_at'
                        ? '原报告按接收时间，迁移后按发生时间。'
                        : '按发生时间。'}
                      周期报告后续按新口径计算。
                    </small>
                    <Button disabled={busy} onClick={() => void change('apply')}>
                      冻结原报告并切换到 V{plan.definition_version}
                    </Button>
                  </div>
                ) : (
                  <p className="warn">
                    {plan.reason === 'incomparable'
                      ? '对账未通过，保留原报告。差异项 ' + plan.differences.join('、')
                      : '未发布可迁移版本，或统计条件没有等价映射。保留原报告。'}
                  </p>
                ))}
            </>
          )}
          <Failure error={error} />
        </details>
      )}
    </div>
  );
}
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
            value: metricValue(r, metric, d.metric),
          }))}
          cols={(granularity ? 'bucket ' : '') + 'group value event_count unique_users'}
          headers={{
            bucket: '时间',
            group: '分组',
            value: label,
            event_count: '记录数',
            unique_users: metrics.unique_users,
          }}
        />
      </>
    );
  }
  return (
    <>
      {granularity && canTrend(d) && (
        <Trend
          rows={timeline({ range, rows: d.rows, partial: d.partial, metric }, granularity, metric)}
          keys={label}
          previous={
            previous && canTrend(previous)
              ? timeline({ ...previous, metric }, granularity, metric)
              : undefined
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
