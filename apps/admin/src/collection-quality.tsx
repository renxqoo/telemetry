import { useQuery } from '@tanstack/react-query';
import { Button, useApp } from './common';
import { display, type Row } from './model';

function gaps(data: Row) {
  return [
    [data.insufficient_evidence, '历史证据不足'],
    [data.restricted, '路径受限'],
    [data.missing, '未采集 URL 或未标记原因'],
  ]
    .filter(([n]) => n > 0)
    .map(([n, label]) => label + ' ' + display(n) + ' 条')
    .join(' · ');
}

export function PageCoverage({ data }: { data: Row }) {
  if (!data.views) return <small>当前样本没有浏览器页面浏览事件</small>;
  const covered = data.reported + data.backfilled;
  return (
    <section className="geo-quality" aria-label="页面 URL 采集">
      <b>
        页面 URL 覆盖率　{display(covered / data.views, 'coverage_rate')} · {display(covered)} /{' '}
        {display(data.views)}
      </b>
      <small>
        浏览器上报 {display(data.reported)} 条 · 历史还原 {display(data.backfilled)} 条
      </small>
      {covered < data.views && (
        <small>{gaps(data)}。核对页面浏览事件的 page_url 和公开路径规则。</small>
      )}
    </section>
  );
}

export function UrlGaps({ data }: { data: Row }) {
  const lines = [data, data.previous_period].map((period, i) => {
    const totals: Row = { insufficient_evidence: 0, restricted: 0, missing: 0 };
    for (const row of period?.rows ?? [])
      if (row.page_url_gaps)
        for (const key of Object.keys(totals)) totals[key] += row.page_url_gaps[key];
    const line = gaps(totals);
    return line ? (
      <small key={i}>
        {i ? '对比期' : '本期'} · {line}
      </small>
    ) : null;
  });
  return lines.some(Boolean) ? (
    <section className="geo-quality" aria-label="未解析 URL 原因">
      <b>未解析具体 URL · 按返回分组的事件数统计</b>
      {lines}
    </section>
  ) : null;
}

export function CollectionAlert() {
  const { session, project, scope, request, go, focus } = useApp();
  const monitor = useQuery<Row>({
    queryKey: [session.id, project.id, 'collection-monitor', scope],
    queryFn: ({ signal }) => {
      const end = Date.now();
      return request(
        'analytics/governance',
        {},
        'POST',
        { ...scope, from: new Date(end - 900000).toISOString(), to: new Date(end).toISOString() },
        undefined,
        signal,
      );
    },
    refetchInterval: 300000,
    staleTime: 300000,
    retry: false,
  });
  if (monitor.isError) return <small role="status">采集监控暂不可用，请查看质量巡检</small>;
  const alerts: Row[] =
    monitor.data?.alerts?.filter(
      (a: Row) => a.metric === 'country_missing_rate' || a.metric === 'page_url_missing_rate',
    ) ?? [];
  if (!alerts.length) return null;
  return (
    <div className="warn" role="alert">
      近 15 分钟采集告警 ·{' '}
      {alerts
        .map(
          (a) =>
            (a.metric === 'country_missing_rate' ? '国家或地区' : '页面 URL') +
            '缺失率 ' +
            display(a.value, a.metric) +
            '（阈值 ' +
            display(a.threshold, a.metric) +
            '）',
        )
        .join(' · ')}
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          go('inspection');
          focus({ from: monitor.data!.range.from, to: monitor.data!.range.to });
        }}
      >
        查看质量巡检
      </Button>
    </div>
  );
}
