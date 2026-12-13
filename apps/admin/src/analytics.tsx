import { useState } from 'react';
import {
  Panel,
  Button,
  Result,
  DataTable,
  Raw,
  Empty,
  Failure,
  Input,
  useApp,
  useData,
} from './common';
import { Fields, JsonInput, compact } from './editor';
import { Trend } from './charts';
import { FunnelSteps, FunnelChart } from './bi-funnel';
import { FormulaFields, FormulaResult } from './report-formula';
import { QualityReport } from './quality-report';
import { SavePanel, Subscription } from './report-tools';
import { EventReport } from './bi-workbench';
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
const time = { time_zone: timezone, time_field: 'received_at' };
const models = ['lifecycle', 'sequence', 'attribution', 'metric'];
function definitions(event: string, second: string, service: string) {
  const configs: Record<string, Row> = {
    timeseries: { granularity: 'hour', event_name: '', ...cohort },
    top: { kind: 'events', limit: 20 },
    breakdown: { dimension: 'browser', kind: 'event', event_name: '' },
    distribution: { event_name: event, mode: 'frequency', property: '', ...cohort },
    interval: { start_event: event, end_event: second, join_property: '', ...cohort },
    funnel: {
      steps: [{ name: event }, { name: second }],
      window_seconds: 86400,
      group_by: '',
      join_property: '',
      ...cohort,
    },
    retention: {
      cohort_event: event,
      return_event: second || event,
      periods: 7,
      granularity: 'day',
      cohort_mode: 'first',
      ...cohort,
      ...time,
    },
    path: { anchor_event: event, direction: 'forward', mode: 'event', max_steps: 5, ...cohort },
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
      time_field: 'received_at',
    },
    governance: { include_events: false },
    sql: { sql: '', limit: 200 },
  };
  return configs;
}
export function Analytics() {
  const { scope, filters, go, can } = useApp();
  const catalog = useData('analytics/catalog', { environment: scope.environment });
  const tabs = Object.keys(titles).filter((k) =>
    can('read:events')
      ? k !== 'sql' || can('run:sql')
      : ['timeseries', 'top', 'breakdown', 'query', 'distribution'].includes(k),
  );
  const tab = tabs.includes(filters.tab) ? filters.tab : 'query';
  const common = [
    'query',
    'funnel',
    'retention',
    'path',
    'sessions',
    'distribution',
    'metric',
    'governance',
  ].filter((k) => tabs.includes(k));
  const other = tabs.filter((k) => !common.includes(k));
  return (
    <>
      <div className="bi-tabs">
        {common.map((t) => (
          <button key={t} aria-pressed={tab === t} onClick={() => go('analytics', { tab: t })}>
            {titles[t]}
          </button>
        ))}
        <select
          aria-label="更多分析"
          value={other.includes(tab) ? tab : ''}
          onChange={(e) => go('analytics', { tab: e.target.value })}
        >
          <option value="" disabled>
            更多分析
          </option>
          {other.map((t) => (
            <option key={t} value={t}>
              {titles[t]}
            </option>
          ))}
        </select>
      </div>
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
  const { project, range, environment, scope, request, can, go, filters } = useApp();
  const [subscribe, open] = useState(false);
  const [unit, selectUnit] = useState<string>(filters.unit ?? '');
  const names = Object.keys(catalog.events ?? {});
  const endpoint = models.includes(tab) ? 'model' : tab;
  const sql = tab === 'sql';
  const initial = definitions(names[0] ?? '', names[1] ?? '', scope.service || project.services[0])[
    tab
  ];
  if (!can('read:events') && initial.kind) {
    initial.kind = tab === 'top' ? 'errors' : 'error';
    initial.event_name = '';
  }
  const [value, set] = useState<Row>(
      tab === 'metric' && filters.formula ? filters.formula : initial,
    ),
    [response, show] = useState<Row>(),
    [error, fail] = useState<unknown>(),
    [busy, wait] = useState(false),
    [json, mode] = useState(false);
  const [invalid, markInvalid] = useState(false);
  const [job, save] = useState({ save_as: '', interval_seconds: '' });
  const [executed, remember] = useState<Row>();
  const customMetric = tab === 'metric';
  const inspection = tab === 'governance';
  const reusable =
    customMetric &&
    Object.keys(value).every((k) => ['operation', 'terms', 'time_field'].includes(k));
  const asyncCapable = ['funnel', 'path', 'model', 'audience', 'governance'].includes(endpoint);
  const choices = {
    event_name: ['', ...names],
    cohort_event: names,
    return_event: names,
    start_event: names,
    end_event: names,
    anchor_event: names,
    service: project.services,
    metric,
    granularity: tab === 'retention' ? ['day', 'week', 'month'] : ['hour', 'day'],
    kind: tab === 'top' ? ['events', 'errors', 'spans'] : ['event', 'error'],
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
    tag: ['', ...(catalog.tags ?? [])],
    segment: ['', ...(catalog.segments ?? [])],
    direction: ['forward', 'backward'],
    method: ['first', 'last', 'linear'],
    operation: ['add', 'subtract', 'multiply', 'divide'],
  };
  function input() {
    if (sql) return { ...value, environment };
    if (tab === 'funnel')
      return {
        ...compact(value),
        environment,
        ...range,
        steps: value.steps.map((s: Row) => compact({ ...s, service: s.service || scope.service })),
      };
    return compact({
      ...scope,
      ...range,
      ...value,
      ...(endpoint === 'model' && { model: tab }),
      ...(tab === 'audience' && { service: undefined }),
    });
  }
  async function run(kind = 'now', drill?: Row) {
    if (busy) return;
    wait(true);
    fail(undefined);
    try {
      const body = drill && executed ? { ...executed, ...drill } : input();
      if (kind === 'csv') body.format = 'csv';
      const get =
        ['timeseries', 'top', 'breakdown', 'sessions', 'heatmap'].includes(tab) ||
        (tab === 'retention' && !body.drilldown);
      const result = await request(
        'analytics/' + endpoint,
        get ? body : kind === 'job' ? { async: true, ...compact(job) } : {},
        get ? 'GET' : 'POST',
        get ? undefined : body,
      );
      if (kind === 'csv') {
        const url = URL.createObjectURL(new Blob([result], { type: 'text/csv;charset=utf-8' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'telemetry.csv';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else if (kind === 'job') go('jobs', { id: result.id });
      else {
        show(result);
        remember(body);
      }
    } catch (e) {
      fail(e);
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <Panel
        name={titles[tab]}
        note={
          sql
            ? '仅执行授权数据的只读查询。导出将重新执行当前语句。'
            : inspection
              ? '检查当前与上一时段的合规率和异常变化。每期最多 5,000 条，超限请缩短时间范围或选择服务。'
              : customMetric
                ? '拖入指标、选择事件，计算自定义指标并保存统计口径。'
                : '选择事件和指标，可直接添加筛选条件与分组。'
        }
        tools={
          !sql && (
            <Button variant="outline" disabled={invalid} onClick={() => mode(!json)}>
              {json ? '切换表单' : '高级模式'}
            </Button>
          )
        }
      >
        {sql ? (
          <textarea
            rows={6}
            aria-label="只读 SQL"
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
        ) : tab === 'funnel' ? (
          (() => {
            const { steps, ...settings } = value;
            if (!Array.isArray(steps) || steps.some((s) => !s || typeof s.name !== 'string'))
              return <Failure error="请在高级模式检查步骤中的事件名称" />;
            return (
              <>
                <FunnelSteps
                  catalog={catalog}
                  steps={steps}
                  set={(next) => set({ ...value, steps: next })}
                />
                <Fields
                  value={settings}
                  set={(next) => set({ ...next, steps })}
                  choices={choices}
                  parent={tab}
                />
              </>
            );
          })()
        ) : (
          <Fields value={value} set={set} choices={choices} parent={tab} />
        )}
        <div className="row">
          {invalid && <Failure error="JSON 格式无效，请修正后再执行" />}
          <Button disabled={busy || invalid} onClick={() => void run()}>
            {busy ? '执行中' : '执行查询'}
          </Button>
          {sql && can('export:csv') && (
            <Button disabled={busy} variant="outline" onClick={() => void run('csv')}>
              导出 CSV
            </Button>
          )}
          {reusable && (
            <SavePanel
              disabled={busy || invalid}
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
          {(reusable || (inspection && !value.candidate && !value.include_events)) && (
            <Button variant="outline" disabled={busy || invalid} onClick={() => open(true)}>
              订阅报告
            </Button>
          )}
          {subscribe && (
            <Subscription
              formula={customMetric ? value : undefined}
              quality={inspection}
              close={() => open(false)}
            />
          )}
          {asyncCapable && !reusable && (!inspection || value.include_events) && (
            <>
              <Input
                aria-label="任务名"
                placeholder="任务名（选填）"
                value={job.save_as}
                onChange={(e) => save({ ...job, save_as: e.target.value })}
              />
              <Input
                type="number"
                aria-label="周期秒数"
                placeholder="周期秒数（可选）"
                value={job.interval_seconds}
                onChange={(e) => save({ ...job, interval_seconds: e.target.value })}
              />
              <Button variant="outline" disabled={busy || invalid} onClick={() => void run('job')}>
                后台执行
              </Button>
            </>
          )}
        </div>
        <Failure error={error} />
        <Raw value={catalog} label="已登记事件、字段与人群" />
      </Panel>
      {response &&
        (!(customMetric || inspection) ||
          (!invalid && JSON.stringify(executed) === JSON.stringify(input()))) && (
          <Panel
            name="查询结果"
            note={
              response.truncated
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
              <Button
                onClick={() => void run('now', { after_user_id: response.next_after_user_id })}
              >
                下一页
              </Button>
            )}
            <Raw value={response} label="完整结果" />
          </Panel>
        )}
    </>
  );
}
function Visual({
  data: d,
  tab,
  drill,
  labels,
}: {
  labels: Record<string, string>;
  data: Row;
  tab: string;
  drill: (v: Row) => void;
}) {
  const { go } = useApp();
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
  const metric = Object.keys(first)
    .filter((k) => typeof first[k] === 'number' && !['step', 'x', 'y', 'min', 'max'].includes(k))
    .slice(0, 3)
    .join(' ');
  const x = Object.keys(first).find((k) => typeof first[k] === 'string');
  const max = Math.max(1, ...(d.cells ?? []).map((r: Row) => r.clicks));
  return (
    <>
      {d.members && (
        <Panel name={'匹配成员 · ' + d.members.total}>
          <DataTable
            rows={d.members.items}
            actions={(r) =>
              r.user_id && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => go('people', { user_id: r.user_id })}
                >
                  行为轨迹
                </Button>
              )
            }
          />
        </Panel>
      )}
      {tab === 'retention' ? (
        <div className="gridscroll">
          <table>
            <thead>
              <tr>
                <th>建组日期</th>
                <th>人数</th>
                {d.cohorts[0]?.rates.map((_: number, i: number) => (
                  <th key={i}>+{i}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {d.cohorts.map((r: Row) => (
                <tr key={r.cohort_day}>
                  <td>{r.cohort_day}</td>
                  <td>{r.cohort_size}</td>
                  {r.rates.map((v: number, i: number) => (
                    <td style={{ background: `rgba(59,130,246,${v * 0.7})` }} key={i}>
                      <button
                        onClick={() =>
                          drill({
                            drilldown: { cohort_day: r.cohort_day, period: i, status: 'retained' },
                          })
                        }
                      >
                        {display(v, 'retained_rate')}
                      </button>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
        <Paths
          rows={d.edges}
          select={(r) => drill({ drilldown: { step: r.step + 1, node: r.to } })}
        />
      ) : (
        <>
          {x && metric && rows.length > 1 && tab !== 'sql' && (
            <Trend
              rows={rows}
              keys={metric}
              x={x}
              style={tab === 'timeseries' ? 'area' : 'bar'}
              zoom={false}
            />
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
function Paths({ rows, select }: { rows: Row[]; select: (r: Row) => void }) {
  if (!rows?.length) return <Empty />;
  const max = Math.max(...rows.map((r) => r.count));
  const steps = Array.from(new Set(rows.map((r) => r.step))).sort((a, b) => a - b);
  const labels = steps.map((s) =>
    Array.from(new Set(rows.filter((r) => r.step === s).map((r) => r.to))),
  );
  labels.unshift(Array.from(new Set(rows.filter((r) => r.step === steps[0]).map((r) => r.from))));
  return (
    <>
      <div className="gridscroll">
        <svg
          width={labels.length * 195}
          height={Math.max(...labels.map((l) => l.length)) * 46 + 20}
        >
          {rows.map((r, i) => {
            const index = steps.indexOf(r.step);
            const x = index * 195 + 92,
              y = labels[index].indexOf(r.from) * 46 + 24,
              end = labels[index + 1].indexOf(r.to) * 46 + 24;
            return (
              <path
                key={i}
                d={`M ${x} ${Math.max(24, y)} C ${x + 60} ${Math.max(24, y)}, ${x + 40} ${end}, ${x + 100} ${end}`}
                stroke="#638ae4"
                opacity=".55"
                onClick={() => select(r)}
                fill="none"
                strokeWidth={1 + (20 * r.count) / max}
              >
                <title>
                  {r.from} → {r.to} · {r.count}
                </title>
              </path>
            );
          })}
          {labels.map((l, i) =>
            l.map((v, j) => (
              <text fill="currentColor" fontSize={12} key={i + ':' + j} x={i * 195} y={j * 46 + 28}>
                {String(v).slice(0, 12)}
              </text>
            )),
          )}
        </svg>
      </div>
      <DataTable rows={rows} open={select} />
    </>
  );
}
