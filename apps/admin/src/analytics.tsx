import { Braces, Play, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { PathFlow } from './path-flow';
import { RetentionMatrix, RetentionWindow } from './retention';
import { useState, useEffect, useRef } from 'react';
import { useAnalysisDraft, useRememberAnalysis } from './analysis-draft';
import { useObservedEvents } from './event-picker';
import {
  BehaviorForm,
  behaviorTitles,
  behaviorBody,
  behaviorSummary,
  behaviorIssue,
} from './behavior';
import { Panel, Button, Result, DataTable, Raw, Failure, Input, useApp, useData } from './common';
import { Fields, JsonInput, compact } from './editor';
import { Trend } from './charts';
import { FunnelChart } from './bi-funnel';
import { FormulaFields, FormulaResult } from './report-formula';
import { QualityReport } from './quality-report';
import { SavePanel, Subscription } from './report-tools';
import { lazy } from 'react';
const EventReport = lazy(() => import('./bi-workbench').then((m) => ({ default: m.EventReport })));
import { display, type Row } from './model';

const titles: Record<string, string> = {
  query: '自助查询',
  timeseries: '趋势',
  top: '排行',
  breakdown: '维度分解',
  distribution: '分布',
  interval: '间隔',
  funnel: '转化漏斗',
  retention: '留存',
  path: '路径',
  sessions: '会话',
  heatmap: '点击热图',
  lifecycle: '生命周期',
  sequence: '行为序列',
  attribution: '归因',
  metric: '组合指标',
  audience: '人群',
  governance: '质量巡检',
  sql: 'SQL',
};
const metric = [
  'count',
  'unique_users',
  'avg_per_user',
  'distinct_count',
  'sum',
  'avg',
  'min',
  'max',
  'p50',
  'p95',
  'p99',
];
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const cohort = { tag: '', segment: '' };
const time = { time_zone: timezone, time_field: 'occurred_at' };
const models = ['lifecycle', 'sequence', 'attribution', 'metric'];
const heatmapPageId = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const sessionGroups = [
  'platform',
  'device_type',
  'os',
  'browser',
  'utm_source',
  'release',
  'country',
  'region',
];
const formulaMetrics = ['count', 'unique_users', 'sum', 'avg', 'min', 'max'];
const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
function metricIssue(value: Row): { error?: string; hint?: string } {
  const terms = value.terms;
  if (!Array.isArray(terms) || terms.length < 1 || terms.length > 8)
    return { error: '组合指标需包含 1 至 8 个指标项' };
  for (const term of terms) {
    if (!term || !Array.isArray(term.events) || term.events.length < 1 || term.events.length > 32)
      return { error: '请为每个指标项选择至少一个事件' };
    if (term.events.some((event: unknown) => !nonEmpty(event)))
      return { hint: '请为每个指标项选择至少一个事件' };
    if (!formulaMetrics.includes(term.metric)) return { error: '请选择有效的指标类型' };
    if (!['count', 'unique_users'].includes(term.metric) && !nonEmpty(term.property))
      return { error: '汇总与分位指标须填写属性名' };
  }
  return {};
}
function workbenchValidation(
  tab: string,
  value: Row,
  malformed: boolean,
): { error?: string; hint?: string } {
  if (Object.hasOwn(behaviorTitles, tab)) {
    const issue = malformed ? '' : behaviorIssue(tab, value);
    return issue ? (issue.startsWith('请选择') ? { hint: issue } : { error: issue }) : {};
  }
  const validInt = (n: unknown, min: number, max: number) =>
    typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
  if (tab === 'top') {
    if (!validInt(value.limit, 1, 100)) return { error: '条数需为 1 至 100 之间的整数' };
  }
  if (tab === 'distribution') {
    if (!nonEmpty(value.event_name)) return { hint: '请选择事件名' };
    if (!['frequency', 'property'].includes(value.mode))
      return { error: '模式仅支持频次分布或属性分布' };
    if (value.mode === 'property' && !nonEmpty(value.property))
      return { error: '按属性分布时请填写属性名' };
  }
  if (tab === 'interval') {
    if (!nonEmpty(value.start_event) || !nonEmpty(value.end_event))
      return { hint: '请选择开始事件和结束事件' };
  }
  if (tab === 'sessions') {
    if (value.group_by && !sessionGroups.includes(value.group_by))
      return { error: '请选择有效的会话分组字段' };
    if (value.source && !['browser', 'server'].includes(value.source))
      return { error: '来源仅支持浏览器或服务端' };
  }
  if (tab === 'heatmap') {
    if (!nonEmpty(value.service)) return { error: '请选择服务' };
    const pageId = typeof value.page_id === 'string' ? value.page_id : '';
    if (!pageId.trim())
      return { hint: '请输入页面标识，以字母开头，仅含字母、数字、下划线、点或短横线' };
    if (!heatmapPageId.test(pageId))
      return { error: '页面标识须以字母开头，长度 1 至 64，仅含字母、数字、下划线、点或短横线' };
    if (!validInt(value.columns, 1, 100) || !validInt(value.rows, 1, 100))
      return { error: '列数与行数需为 1 至 100 之间的整数' };
  }
  if (tab === 'sequence') {
    if (!Array.isArray(value.steps) || value.steps.length < 2 || value.steps.length > 8)
      return { error: '请填写 2 至 8 个非空步骤事件' };
    if (value.steps.some((step: unknown) => !nonEmpty(step)))
      return { hint: '请填写 2 至 8 个非空步骤事件' };
    if (!['ordered', 'strict'].includes(value.mode))
      return { error: '模式仅支持按序发生或连续紧邻' };
  }
  if (tab === 'attribution') {
    if (!nonEmpty(value.touch_event) || !nonEmpty(value.conversion_event))
      return { hint: '请选择触达事件和转化事件' };
    if (!nonEmpty(value.channel)) return { error: '请填写渠道字段' };
  }
  if (tab === 'metric') return metricIssue(value);
  if (tab === 'sql') {
    const query = typeof value.sql === 'string' ? value.sql.trim() : '';
    if (!query) return { hint: '请输入只读 SELECT 或 WITH 查询语句' };
    if (query.length > 8192) return { error: 'SQL 语句长度不能超过 8,192 个字符' };
  }
  return {};
}
function definitions(event: string, second: string, service: string) {
  const configs: Record<string, Row> = {
    timeseries: { granularity: 'hour', event_name: '', ...cohort },
    top: { kind: 'events', limit: 20 },
    breakdown: { dimension: 'browser', kind: 'event', event_name: '' },
    distribution: { event_name: event, mode: 'frequency', property: '', ...cohort },
    interval: { start_event: event, end_event: second, join_property: '', ...cohort },
    funnel: {
      steps: [{ name: '' }, { name: '' }],
      window_seconds: 86400,
      group_by: '',
      join_property: '',
      ...cohort,
    },
    retention: {
      cohort_event: '',
      return_event: '',
      periods: 7,
      granularity: 'day',
      cohort_mode: 'first',
      ...cohort,
      ...time,
    },
    path: { anchor_event: '', direction: 'forward', mode: 'event', max_steps: 5, ...cohort },
    sessions: { group_by: 'platform', source: '', ...cohort },
    heatmap: { service, page_id: '', columns: 12, rows: 8 },
    audience: { ...cohort, user_id: '', limit: 50, ...time },
    lifecycle: { event_name: event, ...cohort, ...time },
    sequence: { steps: [event, second], mode: 'ordered', ...cohort, ...time },
    attribution: {
      touch_event: event,
      conversion_event: second,
      method: 'last',
      channel: 'ctx.utm_source',
      ...time,
    },
    metric: {
      operation: 'add',
      terms: [{ events: [event], metric: 'count' }],
      time_field: 'occurred_at',
    },
    governance: { include_events: false },
    sql: { sql: '', limit: 200 },
  };
  return configs;
}
export function Analytics() {
  const { scope, filters, go, can, page } = useApp();
  const catalog = useData('analytics/catalog', { environment: scope.environment });
  const extra = [
    'distribution',
    'interval',
    'sessions',
    'heatmap',
    'lifecycle',
    'sequence',
    'attribution',
    'timeseries',
    'top',
    'breakdown',
  ].filter(
    (k) => can('read:events') || ['distribution', 'timeseries', 'top', 'breakdown'].includes(k),
  );
  const tab =
    page === 'analytics'
      ? 'query'
      : page === 'inspection'
        ? 'governance'
        : page === 'models'
          ? extra.includes(filters.tab)
            ? filters.tab
            : extra[0]
          : page;
  return (
    <>
      {page === 'models' && (
        <div className="bi-tabs" role="group" aria-label="分析模型">
          {extra.map((k) => (
            <button key={k} aria-pressed={k === tab} onClick={() => go('models', { tab: k })}>
              {titles[k]}
            </button>
          ))}
        </div>
      )}
      <Result value={catalog}>
        {(d) =>
          tab === 'query' ? (
            <EventReport catalog={d} />
          ) : (
            <Workbench key={tab} tab={tab} catalog={d} />
          )
        }
      </Result>
    </>
  );
}
function Workbench({ tab, catalog }: { tab: string; catalog: Row }) {
  const { project, range, environment, scope, request, can, filters, zoom } = useApp();
  const behavior = Object.hasOwn(behaviorTitles, tab);
  const draft = useAnalysisDraft(behavior || tab === 'metric' ? tab : '');
  const prior = draft.saved;
  const [subscribe, open] = useState(false);
  const [unit, selectUnit] = useState<string>(prior.unit ?? filters.unit ?? '');
  const { observed } = useObservedEvents(
    undefined,
    [
      'distribution',
      'interval',
      'lifecycle',
      'sequence',
      'attribution',
      'timeseries',
      'top',
      'breakdown',
    ].includes(tab),
  );
  const names = [
    ...new Set<string>([
      ...Object.keys(catalog.events ?? {}),
      ...(observed.data?.items ?? []).map((r: Row) => r.value),
    ]),
  ];
  const endpoint = models.includes(tab) ? 'model' : tab;
  const sql = tab === 'sql';
  const initial = definitions(names[0] ?? '', names[1] ?? '', scope.service || project.services[0])[
    tab
  ];
  if (!can('read:events') && initial.kind) {
    initial.kind = tab === 'top' ? 'errors' : 'error';
    initial.event_name = '';
  }
  const saved = filters.analysis;
  const [value, set] = useState<Row>(
      prior.value ??
        (tab === 'metric' && filters.formula
          ? filters.formula
          : saved && tab === 'retention'
            ? {
                ...initial,
                return_event: saved.cohort_event,
                time_zone: 'UTC',
                cohort_mode: 'every',
                ...saved,
              }
            : { ...initial, ...saved }),
    ),
    [response, show] = useState<Row | undefined>(prior.response),
    [error, fail] = useState<unknown>(),
    [busy, wait] = useState(false),
    [json, mode] = useState(!!prior.json);
  const [invalid, markInvalid] = useState(false);
  const [executed, remember] = useState<Row | undefined>(prior.executed);
  const customMetric = tab === 'metric';
  const inspection = tab === 'governance';
  const reusable =
    customMetric &&
    Object.keys(value).every((k) => ['operation', 'terms', 'time_field'].includes(k));
  const asyncCapable = ['funnel', 'retention', 'path', 'model', 'audience', 'governance'].includes(
    endpoint,
  );
  const topKinds = (
    [
      ['events', 'read:events'],
      ['errors', 'read:errors'],
      ['spans', 'read:traces'],
    ] as const
  )
    .filter(([, perm]) => can(perm))
    .map(([k]) => k);
  const breakdownKinds = (
    [
      ['event', 'read:events'],
      ['error', 'read:errors'],
    ] as const
  )
    .filter(([, perm]) => can(perm))
    .map(([k]) => k);
  const choices = {
    steps: names,
    event_name: tab === 'distribution' ? names : ['', ...names],
    cohort_event: names,
    return_event: names,
    start_event: names,
    end_event: names,
    anchor_event: names,
    touch_event: names,
    conversion_event: names,
    service: project.services,
    source: ['', 'browser', 'server'],
    group_by: sessionGroups,
    ...(tab === 'distribution' && { mode: ['frequency', 'property'] }),
    ...(tab === 'sequence' && { mode: ['ordered', 'strict'] }),
    metric,
    granularity: tab === 'retention' ? ['day', 'week', 'month'] : ['hour', 'day'],
    kind:
      tab === 'top'
        ? topKinds.length
          ? topKinds
          : ['events', 'errors', 'spans']
        : breakdownKinds.length
          ? breakdownKinds
          : ['event', 'error'],
    compare: ['', 'previous_period', 'previous_week', 'previous_month', 'previous_year'],
    time_field: ['received_at', 'occurred_at'],
    dimension: [
      'browser',
      'platform',
      'device_type',
      'os',
      'route',
      'release',
      'country',
      'region',
      'city',
    ],
    cohort_mode: ['first', 'every'],
    tag: ['', ...(project.can_analyze_audiences ? (catalog.tags ?? []) : [])],
    segment: ['', ...(project.can_analyze_audiences ? (catalog.segments ?? []) : [])],
    direction: ['forward', 'backward'],
    method: ['first', 'last', 'linear'],
    operation: ['add', 'subtract', 'multiply', 'divide'],
  };
  function input() {
    if (sql) return { ...value, environment };
    if (behavior) return behaviorBody(tab, value, scope, range);
    return compact({
      ...scope,
      ...range,
      ...value,
      ...(endpoint === 'model' && { model: tab }),
      ...(tab === 'audience' && { service: undefined }),
    });
  }
  const malformed =
    (tab === 'funnel' &&
      (!Array.isArray(value.steps) ||
        value.steps.some((s: Row) => !s || typeof s.name !== 'string'))) ||
    (behavior &&
      value.filters !== undefined &&
      (!Array.isArray(value.filters) ||
        value.filters.some((f: Row) => !f || typeof f.field !== 'string')));
  const wrongGap =
    tab === 'path' &&
    value.session_gap_seconds !== undefined &&
    (!Number.isInteger(value.session_gap_seconds) ||
      value.session_gap_seconds < 60 ||
      value.session_gap_seconds > 86400);
  const missingAccess =
    !project.can_analyze_audiences && !!(value.segment || value.tag || value.snapshot_id);
  const validation = workbenchValidation(tab, value, malformed);
  const issue = validation.error ?? '';
  const hint = validation.hint ?? '';
  const blocked = invalid || malformed || wrongGap || missingAccess || !!issue || !!hint;
  const sqlTables = [
    'telemetry_events',
    'event_rollups_hourly',
    ...(can('read:errors') ? ['error_issues'] : []),
    ...(can('read:traces') ? ['trace_spans'] : []),
  ].join('、');
  const [folded, fold] = useState(!!prior.folded);
  const [submitted, saveInput] = useState<string>(prior.submitted ?? '');
  useRememberAnalysis(draft, {
    value,
    unit,
    json,
    ...(!executed?.drilldown && !response?.members && { response, executed, submitted, folded }),
  });
  const [formKey, remount] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  function reset() {
    pending.current?.abort();
    set(initial);
    remount((k) => k + 1);
    selectUnit('');
    mode(false);
    markInvalid(false);
    saveInput('');
    show(undefined);
    fail(undefined);
    remember(undefined);
    fold(false);
    wait(false);
  }
  const matching = !invalid && !malformed && submitted === JSON.stringify(input());
  const compactView = behavior && folded && matching && !json;
  useEffect(() => {
    if (!filters.drill || !behavior || blocked) return;
    const abort = new AbortController();
    const base = input();
    const body = { ...base, ...filters.drill };
    wait(true);
    void request('analytics/' + tab, {}, 'POST', body, undefined, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) {
          show(result);
          remember(body);
          fold(true);
          saveInput(JSON.stringify(base));
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) fail(e);
      })
      .finally(() => {
        if (!abort.signal.aborted) wait(false);
      });
    return () => abort.abort();
  }, [filters.drill]);
  async function run(kind = 'now', drill?: Row) {
    if (busy || blocked) return;
    const abort = new AbortController();
    pending.current = abort;
    wait(true);
    fail(undefined);
    try {
      const base = input();
      const body = drill && executed ? { ...executed, ...drill } : { ...base };
      if (kind === 'csv') body.format = 'csv';
      const get =
        ['timeseries', 'top', 'breakdown', 'sessions', 'heatmap'].includes(tab) ||
        (tab === 'retention' && !body.drilldown);
      const result = await request(
        'analytics/' + endpoint,
        get ? body : {},
        get ? 'GET' : 'POST',
        get ? undefined : body,
        undefined,
        abort.signal,
      );
      if (abort.signal.aborted) return;
      if (kind === 'csv') {
        const url = URL.createObjectURL(new Blob([result], { type: 'text/csv;charset=utf-8' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'telemetry.csv';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        saveInput(JSON.stringify(base));
        show(result);
        remember(body);
        fold(true);
      }
    } catch (e) {
      if (!abort.signal.aborted) {
        if (kind === 'now' && !drill) {
          show(undefined);
          remember(undefined);
          saveInput('');
          fold(false);
        }
        fail(e);
      }
    } finally {
      if (!abort.signal.aborted) wait(false);
    }
  }
  return (
    <>
      <Panel
        name={
          compactView
            ? behaviorSummary(tab, value, catalog.event_labels ?? {})
            : behavior
              ? '分析条件'
              : titles[tab]
        }
        note={
          compactView
            ? undefined
            : behavior
              ? (
                  {
                    funnel: '按顺序选择转化事件，可分别设置服务与属性条件。',
                    retention: '按项目可用的历史数据建组，回访观察期可延伸至所选日期之后。',
                    path: '选定起点或终点，查看同一会话内的行为流向。',
                  } as Record<string, string>
                )[tab]
              : sql
                ? '仅执行授权数据的只读查询，可用表包括 ' + sqlTables + '。导出将重新执行当前语句。'
                : tab === 'heatmap'
                  ? '按页面标识聚合点击坐标网格；页面标识须以字母开头，仅含字母、数字、下划线、点或短横线。'
                  : inspection
                    ? '检查当前与上一时段的合规率和异常变化。每期最多 5,000 条，超限请缩短时间范围或选择服务。'
                    : customMetric
                      ? '拖入指标、选择事件，计算自定义指标并保存统计口径。'
                      : '选择事件和指标，可直接添加筛选条件与分组。'
        }
        tools={
          compactView ? (
            <Button variant="outline" onClick={() => fold(false)}>
              编辑条件
            </Button>
          ) : (
            !sql && (
              <Button variant="outline" disabled={invalid} onClick={() => mode(!json)}>
                {json ? <SlidersHorizontal /> : <Braces />}
                {json ? '切换表单' : '高级模式'}
              </Button>
            )
          )
        }
      >
        {compactView ? null : sql ? (
          <textarea
            rows={6}
            aria-label="只读 SQL"
            placeholder="例如：SELECT event_name, count(*) AS total FROM telemetry_events GROUP BY 1 ORDER BY 2 DESC"
            value={value.sql}
            onChange={(e) => set({ ...value, sql: e.target.value })}
          />
        ) : json ? (
          <JsonInput value={value} set={set} onInvalid={markInvalid} />
        ) : customMetric ? (
          <>
            <FormulaFields value={value} set={set} catalog={catalog} />
            <label>
              展示单位
              <Input
                value={unit}
                maxLength={20}
                onChange={(e) => selectUnit(e.target.value)}
                placeholder="例如 元 / 人，保留原始数值"
              />
            </label>
          </>
        ) : behavior ? (
          malformed ? (
            <Failure error="请在高级模式检查步骤中的事件名称和筛选条件" />
          ) : (
            <BehaviorForm key={formKey} tab={tab} value={value} set={set} catalog={catalog} />
          )
        ) : (
          <Fields
            value={value}
            set={set}
            choices={choices}
            parent={tab}
            descriptions={Object.fromEntries(
              names.map((n) => [
                n,
                Object.hasOwn(catalog.events ?? {}, n)
                  ? [catalog.event_labels?.[n], '已登记'].filter(Boolean).join(' · ')
                  : '已收到 · 未登记',
              ]),
            )}
          />
        )}
        {tab === 'retention' && !matching && <RetentionWindow config={{ ...value, ...range }} />}
        <div className="row query-actions">
          {invalid && <Failure error="JSON 格式无效，请修正后再执行" />}
          {missingAccess && (
            <Failure error="分群分析需要全部服务及标签依赖权限，请移除分群或申请授权" />
          )}
          {issue && <Failure error={issue} />}
          {!issue && hint && <small>{hint}</small>}
          {wrongGap && <Failure error="会话间隔需在 1 分钟至 1 天之间，精确到秒" />}
          <Button disabled={busy || blocked} onClick={() => void run()}>
            <Play />
            {busy ? '执行中' : '执行查询'}
          </Button>
          {(behavior || customMetric) && (
            <Button variant="ghost" disabled={busy} onClick={reset}>
              <RotateCcw />
              重置分析
            </Button>
          )}
          {(behavior || customMetric) && (
            <small role="status">
              {busy
                ? '正在查询'
                : error
                  ? '查询失败，请重试'
                  : matching
                    ? '已应用当前条件'
                    : submitted
                      ? '条件已更改，请重新查询'
                      : '待执行查询'}
            </small>
          )}
          {sql && can('export:csv') && (
            <Button disabled={busy || blocked} variant="outline" onClick={() => void run('csv')}>
              导出 CSV
            </Button>
          )}
          {behavior && (
            <SavePanel
              disabled={busy || blocked}
              panel={{
                metric: tab,
                analysis: compact(value),
                title: filters.title ?? behaviorTitles[tab],
                description: filters.description,
                width: 2,
              }}
            />
          )}
          {reusable && (
            <SavePanel
              disabled={busy || blocked}
              panel={{
                metric: 'formula',
                title: filters.title ?? '组合指标',
                description: filters.description,
                unit,
                formula: value,
                width: 1,
              }}
            />
          )}
          {asyncCapable && (!inspection || !value.candidate) && (
            <Button variant="outline" disabled={busy || blocked} onClick={() => open(true)}>
              {tab === 'audience' ? '保存快照' : '订阅报告'}
            </Button>
          )}
          {subscribe && !malformed && (
            <Subscription task={{ endpoint, body: input() }} close={() => open(false)} />
          )}
        </div>
        <Failure error={error} />
        {inspection &&
          error instanceof Error &&
          error.cause === 'payload_too_large' &&
          !value.from &&
          !value.to &&
          Date.parse(range.to) - Date.parse(range.from) > 1 && (
            <div className="row">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const midpoint = Math.floor((Date.parse(range.from) + Date.parse(range.to)) / 2);
                  zoom({ ...range, from: new Date(midpoint).toISOString() });
                  fail(undefined);
                }}
              >
                缩短至后半段
              </Button>
              <small>保留结束时间，调整后请重新执行查询。可在顶部恢复原时间范围。</small>
            </div>
          )}
        {!compactView && <Raw value={catalog} label="已登记事件、字段与人群" />}
      </Panel>
      {response && matching && !busy && !error && (
        <Panel
          name="查询结果"
          note={
            tab === 'retention'
              ? undefined
              : response.truncated
                ? '结果已截断'
                : executed?.from
                  ? display(executed.from) + ' — ' + display(executed.to)
                  : ''
          }
        >
          {response.partial && <p className="warn">统计时段超出数据保留范围，结果可能不完整。</p>}
          {customMetric ? (
            <FormulaResult
              formula={executed}
              unit={unit}
              labels={catalog.event_labels ?? {}}
              result={response}
            />
          ) : inspection ? (
            <QualityReport data={response} labels={catalog.event_labels ?? {}} />
          ) : (
            <Visual
              data={response}
              config={executed!}
              labels={catalog.event_labels ?? {}}
              tab={tab}
              drill={(v) => void run('now', v)}
            />
          )}
          {response.members?.next_after_user_id && (
            <Button
              onClick={() =>
                void run('now', {
                  drilldown: {
                    ...executed?.drilldown,
                    after_user_id: response.members.next_after_user_id,
                  },
                })
              }
            >
              下一页成员
            </Button>
          )}
          {response.next_after_user_id && (
            <Button onClick={() => void run('now', { after_user_id: response.next_after_user_id })}>
              下一页
            </Button>
          )}
          <Raw value={response} label="完整结果" />
        </Panel>
      )}
    </>
  );
}
function Timeseries({ data, config }: { data: Row; config: Row }) {
  const { can } = useApp();
  const events = can('read:events');
  const errors = can('read:errors') && !config.tag && !config.segment && !config.snapshot_id;
  const keys = [
    ...(events ? ['event_count', 'unique_users'] : []),
    ...(errors ? ['error_count'] : []),
  ];
  const start = Date.parse(data.range.from);
  const end = Date.parse(data.range.to);
  const step = data.granularity === 'day' ? 86400000 : 3600000;
  const byTime = new Map<number, Row>(data.points.map((p: Row) => [Date.parse(p.bucket), p]));
  const idle = Object.fromEntries(keys.map((key) => [key, data.partial ? null : 0]));
  if (events && errors) keys.push('error_rate');
  const rows: Row[] = [];
  for (let bucket = Math.floor(start / step) * step; bucket < end; bucket += step) {
    const point = byTime.get(bucket) ?? idle;
    rows.push({
      ...point,
      error_rate: point.event_count || point.error_count ? point.error_rate : null,
      from: new Date(Math.max(bucket, start)).toISOString(),
      to: new Date(Math.min(bucket + step, end)).toISOString(),
    });
  }
  return <Trend rows={rows} keys={keys.join(' ')} zoom={false} />;
}
export function Visual({
  config,
  data: d,
  tab,
  drill,
  labels,
}: {
  labels: Record<string, string>;
  data: Row;
  config: Row;
  tab: string;
  drill: (v: Row) => void;
}) {
  const { go, project, can } = useApp();
  const [save, open] = useState(false);
  const rows: Row[] =
    d.points ??
    (Array.isArray(d.rows) ? d.rows : undefined) ??
    d.items ??
    d.buckets ??
    d.steps ??
    d.edges ??
    d.groups ??
    d.cells ??
    d.cohorts ??
    [];
  const first = rows[0] ?? {};
  const step =
    tab === 'funnel' && config.drilldown ? d.steps?.[config.drilldown.step - 1] : undefined;
  const dropped = config.drilldown?.status === 'dropped';
  const population = step && (dropped ? step.users - d.steps[step.step].users : step.users);
  const metric = Object.keys(first)
    .filter((k) => typeof first[k] === 'number' && !['step', 'x', 'y', 'min', 'max'].includes(k))
    .slice(0, 3)
    .join(' ');
  const x = Object.keys(first).find((k) => typeof first[k] === 'string');
  const max = Math.max(1, ...(d.cells ?? []).map((r: Row) => r.clicks));
  return (
    <>
      {d.members && (
        <Panel
          name={'匹配成员 · ' + d.members.total}
          note={
            step && !config.drilldown.group
              ? '第 ' +
                step.step +
                ' 步' +
                (dropped ? '暂未转化 ' : '到达 ') +
                population +
                ' 人，名单可查看 ' +
                d.members.total +
                ' 个账号'
              : undefined
          }
          tools={
            project.can_analyze_audiences ? (
              <Button variant="outline" disabled={!d.members.total} onClick={() => open(true)}>
                保存为分群
              </Button>
            ) : (
              <small>保存和复用分群需全部服务及标签相关权限</small>
            )
          }
        >
          {save && (
            <Subscription
              task={{
                endpoint: tab,
                body: { ...config, drilldown: { ...config.drilldown, after_user_id: undefined } },
              }}
              close={() => open(false)}
            />
          )}
          <DataTable
            rows={d.members.items}
            actions={(r) =>
              r.user_id && (
                <div className="row">
                  {can('read:journeys') && can('read:events') && (
                    <Button
                      size="sm"
                      onClick={() => go('visitors', { user_id: r.user_id, view: 'journey' })}
                    >
                      用户旅程
                    </Button>
                  )}
                  {can('read:replays') && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => go('replays', { account_id: r.user_id })}
                    >
                      会话回放
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => go('people', { user_id: r.user_id })}
                  >
                    行为轨迹
                  </Button>
                </div>
              )
            }
          />
        </Panel>
      )}
      {tab === 'retention' ? (
        <RetentionMatrix data={d} config={config} drill={drill} />
      ) : tab === 'heatmap' ? (
        <div className="heat" style={{ gridTemplateColumns: 'repeat(' + d.columns + ',1fr)' }}>
          {Array.from({ length: d.columns * d.rows }, (_, i) => {
            const n =
              d.cells.find((c: Row) => c.x === i % d.columns && c.y === Math.floor(i / d.columns))
                ?.clicks ?? 0;
            return (
              <div key={i} style={{ background: `rgba(232,101,61,${0.04 + (n / max) * 0.85})` }}>
                {n}
              </div>
            );
          })}
        </div>
      ) : tab === 'funnel' ? (
        <FunnelChart data={d} labels={labels} drill={drill} />
      ) : tab === 'path' ? (
        <PathFlow
          data={d}
          labels={labels}
          select={(r) =>
            drill({ drilldown: { step: r.step + 1, node: r.to, previous_node: r.from } })
          }
        />
      ) : (
        <>
          {tab === 'timeseries' && rows.length > 0 ? (
            <Timeseries data={d} config={config} />
          ) : (
            x &&
            metric &&
            rows.length > 1 &&
            tab !== 'sql' && <Trend rows={rows} keys={metric} x={x} style="bar" zoom={false} />
          )}
          {Array.isArray(rows) && rows.length ? (
            <DataTable rows={rows} />
          ) : (
            <Raw value={d} label="统计结果" expanded />
          )}
          {d.previous_period && (
            <Panel name="对比时段">
              <DataTable rows={d.previous_period.rows} />
            </Panel>
          )}
        </>
      )}
    </>
  );
}
export function BehaviorReport({ job }: { job: Row }) {
  const d = job.result;
  if (job.kind === 'retention' && d?.cohorts) return <RetentionMatrix data={d} config={d} />;
  if (job.kind === 'funnel' && d?.steps?.length) return <FunnelChart data={d} labels={{}} />;
  if (job.kind === 'path' && d?.edges) return <PathFlow data={d} />;
  return null;
}
