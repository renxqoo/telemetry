export type Row = Record<string, any>;
export interface Project {
  id: string;
  name: string;
  services: string[];
  environments: string[];
  permissions: string[];
}
export interface Session {
  id: string;
  csrf: string;
  display_name: string;
  login: string;
  must_change: boolean;
  platform: boolean;
  can_audit: boolean;
  expires_at: string;
  projects: Project[];
  permissions: string[];
  config_source: string;
  revision: number;
}
export type Range = { from: string; to: string };
export function period(minutes: number, end = Date.now()): Range {
  return { from: new Date(end - minutes * 60000).toISOString(), to: new Date(end).toISOString() };
}
export function interval({ from, to }: Range) {
  const duration = Date.parse(to) - Date.parse(from);
  return duration <= 6 * 3600000 ? '1m' : duration <= 86400000 ? '5m' : '1h';
}
export function params(values: Row = {}) {
  const pairs = Object.entries(values)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([key, v]) => [key, String(v)]);
  return pairs.length ? '?' + new URLSearchParams(pairs) : '';
}
export function pick(value: Row, keys: string) {
  return Object.fromEntries(
    keys
      .split(' ')
      .filter((k) => value[k] !== undefined && value[k] !== null)
      .map((k) => [k, value[k]]),
  );
}
export function display(value: unknown, key = '') {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number')
    return key.endsWith('_rate')
      ? (value * 100).toFixed(2) + '%'
      : value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:/.test(value))
    return new Date(value).toLocaleString('zh-CN', { hour12: false });
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '—');
}
export const labels: Record<string, string> = {
  can_audit: '审计读取',
  revision: '配置版本',
  failed_rate: 'Span 失败率',
  min_duration_ns: '最短耗时 / ns',
  max_duration_ns: '最长耗时 / ns',
  event_count: '普通事件',
  error_count: '错误量',
  affected_users: '影响用户',
  span_count: 'Span 量',
  span_error_count: '失败 Span',
  p95_ms: 'P95 / ms',
  p50_ms: 'P50 / ms',
  p99_ms: 'P99 / ms',
  error_rate: '错误记录占比',
  log_count: '日志量',
  anonymous_errors: '匿名错误',
  name: '名称',
  service: '服务',
  first_seen_at: '首次出现',
  last_seen_at: '最后出现',
  last_received_at: '最后接收',
  received_at: '接收时间',
  release: '版本',
  status: '状态',
  status_code: '状态码',
  source: '来源',
  fingerprint: '错误指纹',
  event_id: '事件 ID',
  user_id: '用户 ID',
  kind: '类型',
  count: '次数',
  value: '值',
  time: '时间',
  code: '错误码',
  level: '级别',
  duration_ms: '耗时 / ms',
  request_id: '请求 ID',
  session_id: '会话 ID',
  last_release: '最近版本',
  regression_count: '回归次数',
  trace_id: 'Trace ID',
  span_id: 'Span ID',
  rule_id: '规则 ID',
  channel_type: '通道',
  created_at: '创建时间',
  updated_at: '更新时间',
  sent: '已发送',
  failed: '失败',
  pending: '等待',
  suppressed: '已抑制',
  success_rate: '成功率',
  enabled: '启用',
  state: '状态',
  version: '版本',
  display_name: '显示名',
  actor: '操作人',
  action: '动作',
  project_id: '项目',
  result: '结果',
  id: '标识',
  file_path: '文件',
  build_id: '构建',
  login: '登录名',
  disabled: '禁用',
  platform: '平台管理',
  services: '服务',
  environments: '环境',
  permissions: '权限',
  role: '角色',
  ready: '就绪',
  live: '存活',
  metric: '指标',
  expires_at: '过期时间',
  next_run: '下次运行',
  is_test: '测试',
  outbox_id: '队列 ID',
  attempts: '尝试次数',
  last_error: '最近错误',
  caller: '调用方',
  callee: '被调方',
  reason: '原因',
  environment: '环境',
  account_id: '账号 ID',
  from: '开始',
  to: '结束',
  replay_id: '回放 ID',
  started_at: '开始时间',
  ended_at: '结束时间',
  event_name: '事件名',
  unique_users: '独立用户',
  message: '消息',
  channels: '通道',
  service_name: '服务',
  error_code: '错误码',
  ratio: '占比',
  window_seconds: '窗口 / 秒',
  cooldown_seconds: '冷却 / 秒',
  threshold_value: '阈值',
  sort: '排序',
  limit: '条数',
  time_zone: '时区',
  visibility: '可见性',
  minutes: '时间窗 / 分钟',
  grants: '项目授权',
  panels: '面板',
  query: '关键词',
  interval_seconds: '周期 / 秒',
};
export const title = (key: string): string =>
  key.startsWith('previous.') ? '前期 ' + title(key.slice(9)) : (labels[key] ?? key);
export function signals(p: Project) {
  return [
    ['event', 'read:events'],
    ['error', 'read:errors'],
    ['span', 'read:traces'],
  ]
    .filter(([, perm]) => p.permissions.includes(perm))
    .map(([key]) => key)
    .join(',');
}
export const encode = encodeURIComponent;
export function asRows(value: unknown): Row[] {
  if (Array.isArray(value))
    return value.map((v) => (typeof v === 'object' && v !== null ? v : { value: v }));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).map(([name, value]) => ({ name, value }));
}
export function duration(row: Row) {
  return row.duration_ns != null
    ? Number(row.duration_ns) / 1e6
    : row.end_ns && row.start_ns
      ? Number(BigInt(row.end_ns) - BigInt(row.start_ns)) / 1e6
      : null;
}
export function percent(current: number, previous: number | undefined) {
  if (previous == null || current == null || !previous) return '—';
  const delta = 100 * (current / previous - 1);
  return (delta > 0 ? '+' : '') + delta.toFixed(1) + '%';
}
export function sharedView(session: Session, fragment: string) {
  const [page, raw] = fragment.replace(/^#/, '').split('?');
  const args = new URLSearchParams(raw);
  const project = session.projects.find((p) => p.id === args.get('project'));
  const service = args.get('service') ?? '',
    environment = args.get('environment') ?? '';
  const from = args.get('from') ?? '',
    to = args.get('to') ?? '';
  const span = Date.parse(to) - Date.parse(from);
  const valid =
    !!project &&
    (!service || project.services.includes(service)) &&
    project.environments.includes(environment) &&
    span > 0 &&
    span <= 604800000;
  return {
    page,
    valid,
    requested: !!raw,
    project: project?.id,
    environment,
    service,
    range: { from, to },
  };
}
