import { getLocale } from './i18n';
import { enColumnLabels } from './i18n/messages';
export type Row = Record<string, any>;
export const formulaCounts = ['count', 'identified_count', 'unique_users'];
export const formulaOptions = [...formulaCounts, 'sum', 'avg', 'min', 'max'];
export interface Project {
  id: string;
  name: string;
  services: string[];
  environments: string[];
  environment_settings?: { id: string; name: string; disabled?: boolean }[];
  permissions: string[];
  can_analyze_audiences?: boolean;
}
export interface Session {
  id: string;
  csrf: string;
  display_name: string;
  login: string;
  must_change: boolean;
  platform: boolean;
  can_audit: boolean;
  report_retention_days: number;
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
function smallNumber(value: number, locale: string) {
  return value.toLocaleString(locale, {
    maximumSignificantDigits: 3,
    notation: Math.abs(value) < 1e-6 ? 'scientific' : 'standard',
  });
}
export function display(value: unknown, key = '', locale = getLocale()) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean')
    return locale === 'en-US' ? (value ? 'Yes' : 'No') : value ? '是' : '否';
  if (key.startsWith('previous.')) key = key.slice(9);
  if (typeof value === 'number' && key === 'cost_micro_usd') {
    if (!Number.isSafeInteger(value) || value < 0) return '—';
    const digits = String(value).padStart(7, '0');
    return '$' + digits.slice(0, -6) + '.' + digits.slice(-6);
  }
  if (typeof value === 'number') {
    const rate = key.endsWith('_rate');
    const scaled = rate ? value * 100 : value;
    const digits = key.endsWith('_ms') && Math.abs(value) < 1 ? 6 : 2;
    if (scaled !== 0 && Math.abs(scaled) < 10 ** -digits)
      return smallNumber(scaled, locale) + (rate ? '%' : '');
    return rate
      ? scaled.toFixed(2) + '%'
      : value.toLocaleString(locale, { maximumFractionDigits: digits });
  }
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:/.test(value))
    return new Date(value).toLocaleString(locale, { hour12: false });
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '—');
}
export const labels: Record<string, string> = {
  can_audit: '审计读取',
  provider: '供应商',
  model: '模型',
  api_key_id: 'API Key ID',
  request_count: '调用次数',
  fallback_count: '降级次数',
  fallback_from: '原模型',
  input_tokens: '输入 Token',
  cached_input_tokens: '缓存 Token',
  output_tokens: '输出 Token',
  reasoning_tokens: '推理 Token',
  total_tokens: '总 Token',
  cost_micro_usd: '费用 / USD',
  p50_ttft_ms: 'P50 TTFT / ms',
  p95_ttft_ms: 'P95 TTFT / ms',
  p99_ttft_ms: 'P99 TTFT / ms',
  p50_duration_ms: 'P50 总耗时 / ms',
  p95_duration_ms: 'P95 总耗时 / ms',
  p99_duration_ms: 'P99 总耗时 / ms',
  avg_tps: '平均 TPS',
  revision: '配置版本',
  failed_rate: 'Span 失败率',
  min_span_ms: '最短耗时 / ms',
  max_span_ms: '最长耗时 / ms',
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
  error_type: '异常类型',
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
  has_error: '关联错误',
  kind: '类型',
  baseline: '历史基线',
  correlation: '通知分组',
  group: '分组名称',
  seconds: '秒数',
  windows: '对比窗口数',
  min_samples: '最少样本',
  factor: '倍数',
  min_delta: '最小变化量',
  log_level: '日志级别',
  log_match: '日志匹配条件',
  match: '匹配条件',
  compute: '计算规则',
  transforms: '属性转换',
  target_version: '目标版本',
  retained_versions: '保留版本',
  threshold: '阈值',
  min_duration_ms: '最短停留毫秒',
  quality: '质量阈值',
  country_missing_rate: '国家或地区缺失率',
  page_url_missing_rate: '页面 URL 缺失率',
  missing_rate: '缺失率',
  type_errors: '类型错误数',
  unknown_events: '未知事件数',
  unknown_properties: '未知属性数',
  drift_rate: '漂移率',
  deprecated_events: '弃用事件数',
  invalid_rules: '无效规则数',
  silent_rules: '无数据规则数',
  rejected_events: '拒收事件数',
  children: '子属性',
  items: '元素规则',
  max_items: '最多元素数',
  left: '左操作数',
  right: '右操作数',
  replay_reads: '回放读取',
  analytics: '分析请求',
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
  unique_users: '访客数',
  identified_count: '已识别触发次数',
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
  key_id: '账号标识',
  key: '浏览器 Key',
  token: '服务令牌',
  temporary_password: '临时密码',
  dsn: '接入 DSN',
  origins: '允许来源',
  allow_logs: '允许上报日志',
  allow_replay: '允许会话回放',
  policy_mode: '采集模式',
  browser_key_count: '浏览器 Key 数',
  service_account_count: '服务账号数',
  endpoints: '采集地址',
  trusted_proxies: '可信代理',
  retention: '保留期',
  limits: '资源限制',
  event_days: '事件保留天数',
  audit_days: '审计保留天数',
  trace_days: '链路保留天数',
  receipt_days: '回执保留天数',
  log_days: '日志保留天数',
  events_per_second: '每秒事件数',
  spans_per_second: '每秒 Span 数',
  requests_per_second: '每秒请求数',
  burst: '突发容量',
  per_second: '每秒上限',
  quota: '事件配额',
  browser_ip_quota: '浏览器单 IP 配额',
  trace_quota: '链路配额',
  log_quota: '日志配额',
  query_quota: '查询配额',
  resource_quotas: '资源配额',
  error_policy: '错误策略',
  trace_policy: '链路策略',
  redact_keys: '额外脱敏字段',
  properties: '属性',
  safe_messages: '安全文案',
  codes: '错误码',
  logs: '日志定义',
  span_names: '操作名称',
  event_names: '事件名称',
  scope_names: '作用域名称',
  scope_versions: '作用域版本',
  service_versions: '服务版本',
  schema_urls: '协议地址',
  resource: '资源',
  scope: '作用域',
  span: 'Span',
  event: '事件',
  link: '关联',
  tracestate_rules: '链路状态规则',
  max_bytes: '最大字节数',
  safe_values: '允许值',
  max_value_bytes: '值的最大字节数',
  tags: '标签',
  segments: '分群',
  audiences: '标签与人群',
  user_ids: '用户标识',
  all: '全部满足',
  any: '满足其一',
  none: '全部排除',
  event_mappings: '事件映射',
  profile_rules: '画像规则',
  page_events: '页面事件',
  view: '访问',
  leave: '离开',
  event_governance: '治理规则',
  virtual_events: '虚拟事件',
  deduplicate: '去重规则',
  common_properties: '公共属性',
  visual_rules: '可视化采集',
  rules: '规则',
  versions: '版本列表',
  active_version: '生效版本',
  candidate_version: '候选版本',
  rollout_percent: '灰度比例',
  selector: '选择器',
  to_event: '目标事件',
  url: '接收地址',
  secret: '签名密钥',
  has_secret: '已配置签名',
  type: '类型',
  required: '必填',
  nullable: '允许空值',
  values: '允许值',
  min: '最小值',
  max: '最大值',
  field: '字段',
  op: '运算符',
  terms: '指标项',
  steps: '步骤',
  events: '事件',
  tag: '标签',
  segment: '分群',
  metric_property: '指标属性',
  group_by: '分组字段',
  filters: '筛选条件',
  granularity: '粒度',
  time_field: '时间字段',
  compare: '对比周期',
  dimension: '维度',
  cohort_mode: '分组方式',
  cohort_event: '起始事件',
  return_event: '回访事件',
  join_property: '关联属性',
  start_event: '开始事件',
  end_event: '结束事件',
  anchor_event: '锚点事件',
  max_steps: '最多步数',
  periods: '周期数',
  method: '方法',
  mode: '模式',
  property: '属性',
  operation: '运算',
  channel: '渠道',
  direction: '方向',
  include_events: '包含事件',
  page_id: '页面标识',
  columns: '列数',
  rows: '行数',
  touch_event: '触达事件',
  conversion_event: '转化事件',
  namespace: '命名空间',
  external_id: '外部标识',
  organization_id: '组织标识',
  members: '成员',
  links: '账号关系',
  expected_account_id: '预期账号 ID',
  expected_version: '预期版本',
  change_id: '变更标识',
  job_id: '任务标识',
  target: '目标',
  resolved_in_release: '解决版本',
};
export const title = (key: string, locale = getLocale()): string =>
  key.startsWith('previous.')
    ? (locale === 'en-US' ? 'Previous ' : '前期 ') + title(key.slice(9), locale)
    : locale === 'en-US' && Object.hasOwn(enColumnLabels, key)
      ? enColumnLabels[key]!
      : Object.hasOwn(labels, key)
        ? labels[key]!
        : key;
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
  const value =
    delta !== 0 && Math.abs(delta) < 0.1 ? smallNumber(delta, getLocale()) : delta.toFixed(1);
  return (delta > 0 ? '+' : '') + value + '%';
}
export function homePreference(member: string, project: string, environment: string) {
  return JSON.stringify(['business-home', member, project, environment]);
}
export function maxWindowDays(page: string, tab?: string) {
  if (page === 'project-report') return 31;
  return [
    'insights',
    'boards',
    'pages',
    'visitors',
    'indicators',
    'inventory',
    'people',
    'analytics',
    'funnel',
    'retention',
    'path',
    'metric',
    'segments',
    'pivot',
  ].includes(page) &&
    (!tab || !['sessions', 'heatmap'].includes(tab))
    ? 30
    : 7;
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
  const board = page === 'boards' ? args.get('id') : null;
  const valid =
    (board === null || /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(board)) &&
    !!project &&
    (!service || project.services.includes(service)) &&
    project.environments.includes(environment) &&
    span > 0 &&
    span <= maxWindowDays(page) * 86400000;
  return {
    page,
    valid,
    requested: !!raw,
    filters: valid && board ? { id: board } : {},
    project: project?.id,
    environment,
    service,
    range: { from, to },
  };
}
