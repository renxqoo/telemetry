import { useQuery } from '@tanstack/react-query';
import { useApp } from './common';
import { compact } from './editor';
import { labels as fieldLabels, type Row, type Range } from './model';

export const metrics: Record<string, string> = {
  count: '触发次数',
  unique_users: fieldLabels.unique_users,
  avg_per_user: '人均次数',
  distinct_count: '属性去重数',
  sum: '属性总和',
  avg: '属性平均值',
  min: '最小值',
  max: '最大值',
  p50: '中位数',
  p95: 'P95',
  p99: 'P99',
};
export const dimensions: Record<string, string> = {
  name: '事件名称',
  service: '服务',
  release: '版本',
  source: '采集来源',
  'ctx.platform': '平台',
  'ctx.device_type': '设备类型',
  'ctx.browser': '浏览器',
  'ctx.os': '操作系统',
  'ctx.viewport': '窗口尺寸',
  'ctx.browser_version': '浏览器版本',
  'ctx.os_version': '系统版本',
  'ctx.screen': '屏幕尺寸',
  'ctx.pixel_ratio': '设备像素比',
  'ctx.browser_language': '浏览器语言',
  'ctx.time_zone': '时区',
  'ctx.network_type': '网络类型',
  'ctx.effective_connection': '有效网络等级',
  'ctx.cpu_cores': '逻辑处理器数',
  'ctx.device_memory_gb': '设备内存（GB）',
  page_url: '具体页面 URL',
  'ctx.route': '页面路由模板',
  'ctx.page_key': '页面标识',
  'ctx.content_id': '内容标识',
  'ctx.country': '国家',
  'ctx.region': '地区',
  'ctx.city': '城市',
  'ctx.utm_source': '推广来源',
  'ctx.utm_medium': '推广媒介',
  'ctx.utm_campaign': '推广活动',
  'ctx.referrer_host': '来源网站',
  'ctx.locale': '语言',
  account_id: '归并账号 ID',
  'ctx.user_id': '原始用户 ID',
  'ctx.session_id': '会话 ID',
  'ctx.device_id': '设备 ID',
  error_code: '错误码',
};
export const grains: Record<string, string> = { minute: '分钟', hour: '小时', day: '天' };
export const comparisons: Record<string, string> = {
  previous_period: '上一时段',
  previous_week: '上周同期',
  previous_month: '上月同期',
  previous_year: '去年同期',
};
export const basic = ['count', 'unique_users', 'avg_per_user'];
export const maxRows = 200;
export function autoGrain(range: Range) {
  const hours = (Date.parse(range.to) - Date.parse(range.from)) / 3600000;
  return hours <= 3 ? 'minute' : hours <= 72 ? 'hour' : 'day';
}
export function availableGrains(range: Range) {
  const hours = (Date.parse(range.to) - Date.parse(range.from)) / 3600000;
  return Object.keys(grains).filter(
    (k) => k === 'day' || (k === 'hour' ? hours : hours * 60) <= maxRows - 1,
  );
}
export function eventLabel(name: string, labels: Record<string, string>) {
  return Object.hasOwn(labels, name) ? labels[name] : name;
}
export function missingGroup(field: string, value: string) {
  return field !== 'account_id' && value === 'unknown';
}
export function groupLabel(k: string, v: string, labels: Record<string, string>, title?: string) {
  if (k === 'page_url' && title) return title + ' · ' + v;
  if (missingGroup(k, v)) return k === 'page_url' ? '未解析具体 URL' : '未知';
  if (k === 'name') return eventLabel(v, labels);
  const path = k + ':' + v;
  if (Object.hasOwn(labels, path)) return labels[path] + ' · ' + v;
  if (k === 'source') return v === 'browser' ? '浏览器' : v === 'server' ? '服务端' : v;
  return v;
}
export function groupComparison(groups: Row, metric: string) {
  const prior = groups.previous_period;
  const limited =
    !!groups.partial ||
    !!prior?.partial ||
    groups.rows.length >= maxRows ||
    prior?.rows.length >= maxRows;
  const zero = !!prior && !limited && ['count', 'unique_users', 'distinct_count'].includes(metric);
  return { limited, zero };
}
export function metricValue(r: Row | undefined, metric: string, sourceMetric?: string) {
  if (!r) return null;
  if (metric === 'count') return r.event_count;
  if (metric === 'unique_users') return r.unique_users;
  if (metric === 'avg_per_user') {
    if (!r.unique_users) return null;
    if (!r.identities && sourceMetric === metric && r.value !== undefined) return r.value;
    return (r.event_count - (r.identities?.unidentified_events ?? 0)) / r.unique_users;
  }
  return r.value;
}
export function timeline(
  period: { range: Range; rows: Row[]; partial?: boolean; metric?: string },
  grain: string,
  metric: string,
) {
  const { range, rows } = period;
  const start = Date.parse(range.from),
    end = Date.parse(range.to);
  const byTime = new Map(rows.map((r) => [Date.parse(r.bucket), r]));
  const idle = !period.partial && [...basic, 'distinct_count', 'sum'].includes(metric) ? 0 : null;
  const date = new Date(start);
  if (grain === 'day') date.setHours(0, 0, 0, 0);
  else
    date.setTime(
      start -
        date.getMilliseconds() -
        date.getSeconds() * 1000 -
        (grain === 'hour' ? date.getMinutes() * 60000 : 0),
    );
  const points: Row[] = [];
  while (date.getTime() < end && points.length < maxRows) {
    const bucket = date.getTime();
    const row = byTime.get(bucket);
    if (grain === 'day') date.setHours(24, 0, 0, 0);
    else date.setTime(bucket + (grain === 'hour' ? 3600000 : 60000));
    points.push({
      from: new Date(Math.max(start, bucket)).toISOString(),
      to: new Date(Math.min(end, date.getTime())).toISOString(),
      [metrics[metric]]: row ? metricValue(row, metric, period.metric) : idle,
    });
  }
  return points;
}
export function reportQueries(input: Row, range: Range, scope: Row) {
  const { group_by, granularity, ...base } = input;
  const grain = availableGrains(range).includes(granularity) ? granularity : autoGrain(range);
  const query = compact({ ...base, ...scope, ...range, include_identities: true, limit: maxRows });
  const detail = {
    ...query,
    granularity: grain,
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  const dims: string[] = group_by?.length ? group_by : ['name'];
  const local =
    input.tag ||
    input.segment ||
    ['previous_week', 'previous_month', 'previous_year'].includes(input.compare);
  const summary: Row = local ? { ...query, time_zone: detail.time_zone } : query;
  return { detail, summary, grouped: { ...summary, group_by: dims }, dims, grain };
}
export function useReport(input: Row, split: string | undefined, refreshKey: number) {
  const { session, project, request, scope, range } = useApp();
  const { detail, summary, grouped, dims, grain } = reportQueries(input, range, scope);
  const report = useQuery({
    queryKey: [session.id, project.id, 'analytics/query', detail, dims, refreshKey],
    queryFn: async ({ signal }) => {
      const read = (body: Row) => request('analytics/query', {}, 'POST', body, undefined, signal);
      const series = await read(detail);
      const [sum, groups] = await Promise.all([read(summary), read(grouped)]);
      const partial = [series, sum, groups].some((r) => r.partial);
      const previousPartial = [series, sum, groups].some((r) => r.previous_period?.partial);
      return {
        partial,
        previousPartial,
        series,
        totals: sum.rows[0],
        prior: sum.previous_period?.rows[0],
        groups,
      };
    },
  });
  const breakdown = useQuery<Row>({
    queryKey: [
      session.id,
      project.id,
      'analytics/query/split',
      scope,
      range,
      split,
      input.time_field,
    ],
    enabled: !!split && !!report.data,
    queryFn: ({ signal }) =>
      request(
        'analytics/query',
        {},
        'POST',
        {
          ...scope,
          ...range,
          time_field: input.time_field,
          metric: 'count',
          kind: 'event',
          group_by: [split],
          limit: maxRows,
        },
        undefined,
        signal,
      ),
  });
  return { report, breakdown, detail, grain, dims };
}
export function downloadCsv(name: string, rows: Row[]) {
  if (!rows.length) return;
  const cell = (v: unknown) => {
    const raw = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);
    const safe = typeof v === 'string' && /^(?:\s*[+=@-]|[\t\r\n])/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const keys = Object.keys(rows[0]);
  const out = [
    keys.map(cell).join(','),
    ...rows.map((row) => keys.map((k) => cell(row[k])).join(',')),
  ];
  const url = URL.createObjectURL(
    new Blob(['\uFEFF', out.join('\r\n')], { type: 'text/csv;charset=utf-8' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name + '.csv';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
