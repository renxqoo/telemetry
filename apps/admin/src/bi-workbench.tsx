import { EventPicker } from './event-picker';
import { lazy, useState, type ReactNode } from 'react';
import { ArrowRight, Filter, Plus, RotateCcw, X, Timer } from 'lucide-react';
import { Button, Input, Drawer, Failure, useApp, Result, useData, Empty } from './common';
import { compact, JsonInput } from './editor';
import { useAnalysisDraft, useRememberAnalysis } from './analysis-draft';
import { homePreference, encode, type Row } from './model';
import { BiReport } from './bi-charts';
import { basic, dimensions, eventLabel, metrics, comparisons, availableGrains } from './bi-data';
import { SavePanel, Subscription } from './report-tools';
import { MetricShelf, Presets, dragMetric } from './analysis-presets';

const operators: Record<string, string> = {
  eq: '等于',
  neq: '不等于',
  contains: '包含',
  exists: '有值',
  gt: '大于',
  gte: '不小于',
  lt: '小于',
  lte: '不大于',
  in: '属于任一值',
};
function Select({
  name,
  value,
  change,
  options,
  empty,
}: {
  name: string;
  value: string;
  change: (v: string) => void;
  options: Record<string, string>;
  empty?: string;
}) {
  return (
    <select aria-label={name} value={value} onChange={(e) => change(e.target.value)}>
      {empty && <option value="">{empty}</option>}
      {value && !Object.hasOwn(options, value) && <option value={value}>{value}</option>}
      {Object.entries(options).map(([k, v]) => (
        <option key={k} value={k}>
          {v}
        </option>
      ))}
    </select>
  );
}
function validField(key: unknown) {
  return (
    typeof key === 'string' &&
    (Object.hasOwn(dimensions, key) ||
      key === 'kind' ||
      /^(prop|user|ctx)\.[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key))
  );
}
function validFilter(row: Row) {
  if (
    !row ||
    !validField(row.field) ||
    typeof row.op !== 'string' ||
    !Object.hasOwn(operators, row.op)
  )
    return false;
  const scalar = (v: unknown) =>
    typeof v === 'string'
      ? !!v.trim() && v.length <= (row.field === 'page_url' ? 2048 : 256)
      : typeof v === 'boolean' || Number.isFinite(v) || v === null;
  if (row.op === 'exists') return true;
  if (row.op === 'in')
    return (
      Array.isArray(row.value) &&
      row.value.length > 0 &&
      row.value.length <= 64 &&
      row.value.every(scalar)
    );
  if (row.op === 'contains') return typeof row.value === 'string' && scalar(row.value);
  if (row.op === 'eq' || row.op === 'neq') return scalar(row.value);
  return Number.isFinite(row.value);
}
function Conditions({
  initial,
  apply,
  close,
  fields,
  catalog,
}: {
  initial: Row;
  apply: (patch: Row) => void;
  close: () => void;
  fields: Record<string, string>;
  catalog: Row;
}) {
  const [state, set] = useState<Row>({
    filters: initial.filters,
    group_by: initial.group_by,
    time_field: initial.time_field,
    tag: initial.tag,
    segment: initial.segment,
  });
  const [advanced, mode] = useState(false);
  const [invalid, mark] = useState(false);
  const [error, fail] = useState('');
  const update = (key: string, v: unknown) => set({ ...state, [key]: v });
  const rows: Row[] = state.filters;
  const automatic = Array.isArray(rows)
    ? rows.findIndex((r) => r?.field === 'ctx.device_type' && r.op === 'neq' && r.value === 'bot')
    : -1;
  const groups: string[] = state.group_by;
  const { project } = useApp();
  const unsupported = Object.keys(state).filter(
    (k) => !['filters', 'group_by', 'time_field', 'tag', 'segment'].includes(k),
  );
  const valid =
    !unsupported.length &&
    Array.isArray(rows) &&
    rows.length <= 16 &&
    rows.every(validFilter) &&
    Array.isArray(groups) &&
    groups.length <= 3 &&
    groups.every(validField) &&
    new Set(groups).size === groups.length &&
    ['received_at', 'occurred_at'].includes(state.time_field) &&
    [state.tag, state.segment].every((v) => v === undefined || typeof v === 'string');
  function submit() {
    if (!valid) {
      fail('请补全筛选字段与值，分组最多选三个且不能重复');
      return;
    }
    apply({
      filters: rows,
      group_by: groups,
      time_field: state.time_field,
      tag: state.tag ?? '',
      segment: state.segment ?? '',
    });
    close();
  }
  return (
    <Drawer
      name="筛选与分组"
      desc="条件之间为「且」的关系，趋势展示筛选后的整体数据。分组明细按整个时段计算。"
      close={close}
    >
      <div className="between">
        <h3>分析条件</h3>
        <Button
          size="sm"
          variant="outline"
          onClick={() => mode(!advanced)}
          disabled={invalid || (advanced && !valid)}
        >
          {advanced ? '表单模式' : '高级模式'}
        </Button>
      </div>
      {advanced ? (
        <>
          <JsonInput value={state} set={set} onInvalid={mark} />
          {unsupported.length > 0 && (
            <Failure error={'不支持的条件字段 ' + unsupported.join('、')} />
          )}
        </>
      ) : (
        <>
          <div className="formbox stack">
            <div className="between">
              <b>筛选条件</b>
              {fields['ctx.device_type'] && (
                <Button
                  variant="outline"
                  size="sm"
                  aria-pressed={automatic !== -1}
                  disabled={automatic === -1 && rows.length >= 16}
                  onClick={() =>
                    update(
                      'filters',
                      automatic === -1
                        ? [...rows, { field: 'ctx.device_type', op: 'neq', value: 'bot' }]
                        : rows.filter((_, index) => index !== automatic),
                    )
                  }
                >
                  排除自动化
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={rows.length >= 16}
                onClick={() =>
                  update('filters', [...rows, { field: 'service', op: 'eq', value: '' }])
                }
              >
                <Plus />
                添加条件
              </Button>
            </div>
            {!rows.length && <small>未添加条件，统计所选范围内的全部记录。</small>}
            {rows.map((r, i) => {
              const modify = (v: Row) =>
                update(
                  'filters',
                  rows.map((item, j) => (i === j ? v : item)),
                );
              const numeric = ['gt', 'gte', 'lt', 'lte'].includes(r.op);
              const choices =
                ['eq', 'neq'].includes(r.op) && r.value !== null
                  ? r.field === 'service' && project.services.length
                    ? Object.fromEntries(project.services.map((s) => [s, s]))
                    : r.field === 'source'
                      ? { browser: '浏览器', server: '服务端' }
                      : undefined
                  : undefined;
              return (
                <div className="bi-condition" key={i}>
                  <Select
                    name={'筛选字段 ' + (i + 1)}
                    value={r.field}
                    options={fields}
                    change={(field) => modify({ field, op: 'eq', value: '' })}
                  />
                  <Select
                    name={'筛选关系 ' + (i + 1)}
                    value={r.op}
                    options={operators}
                    change={(op) =>
                      modify({
                        field: r.field,
                        op,
                        ...(op !== 'exists' && { value: op === 'in' ? [''] : '' }),
                      })
                    }
                  />
                  {choices ? (
                    <Select
                      name={'筛选值 ' + (i + 1)}
                      value={r.value}
                      empty="请选择"
                      options={choices}
                      change={(value) => modify({ ...r, value })}
                    />
                  ) : r.op !== 'exists' ? (
                    <Input
                      type={numeric ? 'number' : 'text'}
                      aria-label={'筛选值 ' + (i + 1)}
                      placeholder={
                        r.value === null
                          ? '空值'
                          : r.op === 'in'
                            ? '多个值用逗号分隔'
                            : '输入筛选值'
                      }
                      value={Array.isArray(r.value) ? r.value.join(',') : (r.value ?? '')}
                      onChange={(e) => {
                        const v = e.target.value;
                        modify({
                          ...r,
                          value:
                            numeric && v !== '' ? Number(v) : r.op === 'in' ? v.split(/[,，]/) : v,
                        });
                      }}
                    />
                  ) : (
                    <span />
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={'删除条件 ' + (i + 1)}
                    onClick={() =>
                      update(
                        'filters',
                        rows.filter((_, j) => i !== j),
                      )
                    }
                  >
                    <X />
                  </Button>
                </div>
              );
            })}
          </div>
          <div className="formbox stack">
            <div className="between">
              <b>分组维度</b>
              <Button
                size="sm"
                variant="outline"
                disabled={groups.length >= 3}
                onClick={() =>
                  update('group_by', [
                    ...groups,
                    Object.keys(fields).find((k) => !groups.includes(k)),
                  ])
                }
              >
                <Plus />
                添加维度
              </Button>
            </div>
            {groups.map((k, i) => (
              <div className="row" key={i}>
                <Select
                  name={'分组维度 ' + (i + 1)}
                  value={k}
                  options={fields}
                  change={(v) =>
                    update(
                      'group_by',
                      groups.map((s, j) => (j === i ? v : s)),
                    )
                  }
                />
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={'删除维度 ' + (i + 1)}
                  onClick={() =>
                    update(
                      'group_by',
                      groups.filter((_, j) => i !== j),
                    )
                  }
                >
                  <X />
                </Button>
              </div>
            ))}
          </div>
          <label>
            时间口径
            <Select
              name="时间口径"
              value={state.time_field}
              options={{ received_at: '接收时间', occurred_at: '发生时间' }}
              change={(v) => update('time_field', v)}
            />
          </label>
          {initial.kind === 'event' &&
            (project.can_analyze_audiences || initial.tag || initial.segment) &&
            ['tag', 'segment'].map((k) => {
              const options: string[] = catalog[k + 's'] ?? [];
              const label = k === 'tag' ? '用户标签' : '用户分群';
              return options.length ? (
                <label key={k}>
                  {label}
                  <Select
                    name={label}
                    empty="全部"
                    value={state[k]}
                    options={Object.fromEntries(options.map((s) => [s, s]))}
                    change={(v) => update(k, v)}
                  />
                </label>
              ) : null;
            })}
        </>
      )}
      <Failure
        error={
          invalid || (advanced && !valid)
            ? '请修正高级条件的字段、取值和分组格式'
            : valid
              ? ''
              : error
        }
      />
      <div className="row editbar">
        <Button variant="ghost" onClick={close}>
          取消
        </Button>
        <Button disabled={invalid} onClick={submit}>
          应用条件
        </Button>
      </div>
    </Drawer>
  );
}
const BoardPlots = lazy(() => import('./boards').then((m) => ({ default: m.BoardPlots })));
export function BusinessOverview() {
  const { project, session, scope, environment, service, go } = useApp();
  const key = homePreference(session.id, project.id, environment);
  const [id, pin] = useState(() => localStorage.getItem(key));
  const [overview, change] = useState(!id);
  const board = useData(id ? 'boards/' + encode(id) : '', {}, !!id);
  const mismatch = !!service && board.data && board.data.definition.service !== service;
  const events = overview || mismatch;
  const catalog = useData('analytics/catalog', { environment: scope.environment }, !!events);
  const views = (
    <div className="between bi-overview">
      <div className="bi-switch" role="group" aria-label="概览视图">
        <button aria-pressed={!events} onClick={() => change(false)} disabled={!!mismatch}>
          业务概览
        </button>
        <button aria-pressed={!!events} onClick={() => change(true)}>
          采集概览
        </button>
      </div>
      {mismatch && <small>当前服务与首页看板范围不同，已切换至事件总览。</small>}
      {id && (
        <div className="row">
          {board.data && (
            <Button variant="outline" size="sm" onClick={() => go('boards', { id })}>
              打开看板
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              localStorage.removeItem(key);
              pin(null);
            }}
          >
            取消业务首页
          </Button>
        </div>
      )}
    </div>
  );
  return (
    <>
      {(!events || !catalog.data || catalog.error) && views}
      {!events && !id ? (
        <div className="signal-help formbox">
          <b>为当前项目选择业务指标</b>
          <span>
            从看板选择注册、激活、付费或留存指标，打开看板后点击「设为业务首页」。技术上报和埋点覆盖可在采集概览查看。
          </span>
          <div className="row">
            <Button onClick={() => go('boards')}>选择业务看板</Button>
            <Button variant="outline" onClick={() => go('funnel')}>
              创建转化漏斗
            </Button>
          </div>
        </div>
      ) : events ? (
        <Result value={catalog}>
          {(d) => (
            <EventReport home catalog={d}>
              {views}
            </EventReport>
          )}
        </Result>
      ) : (
        <Result value={board}>
          {(d) => (
            <>
              <h2>{d.definition.name}</h2>
              <BoardPlots key={d.id + d.version} board={d} />
            </>
          )}
        </Result>
      )}
    </>
  );
}
export function EventReport({
  home = false,
  catalog,
  children,
}: {
  home?: boolean;
  catalog: Row;
  children?: ReactNode;
}) {
  const { go, range, filters, can, notify } = useApp();
  const labels = { ...catalog.event_labels, ...catalog.page_labels };
  function eventGroup(name: string) {
    if (!name) return 'name';
    const events = catalog.page_events;
    return events?.view?.includes(name) || events?.leave?.includes(name) ? 'page_url' : 'service';
  }

  const defaults = {
    kind: can('read:events') ? 'event' : 'error',
    metric: 'count',
    event_name: '',
    metric_property: '',
    filters: [],
    group_by: ['name'],
    time_field: 'received_at',
    tag: '',
    segment: '',
    compare: 'previous_period',
    granularity: '',
  };
  const draft = useAnalysisDraft(home ? '' : 'analytics');
  const [value, set] = useState<Row>(
    draft.saved.value ?? {
      ...defaults,
      metric: filters.metric ?? 'count',
      compare: filters.compare ?? (filters.report ? '' : defaults.compare),
      event_name: filters.event_name ?? '',
      filters: filters.conditions ?? [],
      group_by: [eventGroup(filters.event_name)],
      ...filters.report,
    },
  );
  useRememberAnalysis(draft, { value });
  const [turn, refresh] = useState(0);
  const [drawer, show] = useState('');
  const close = () => show('');
  const update = (v: Row) => set({ ...value, ...v });
  const groups: string[] = value.group_by?.length ? value.group_by : ['name'];
  const schemas: Row[] =
    value.kind === 'error'
      ? [catalog.errors?.fields]
      : value.event_name
        ? [catalog.events?.[value.event_name]]
        : Object.values(catalog.events ?? {});
  const properties = Array.from(new Set(schemas.flatMap((schema) => Object.keys(schema ?? {}))));
  const metricFields = (metric: string) =>
    metric === 'distinct_count'
      ? properties
      : properties.filter((k) => schemas.some((s) => s?.[k]?.type === 'number'));
  const fields: Record<string, string> = {
    ...dimensions,
    ...Object.fromEntries(properties.map((k) => ['prop.' + k, '属性 · ' + k])),
  };
  if (value.kind === 'event') delete fields.error_code;
  if (value.kind !== 'event') delete fields.page_url;
  const changeEvent = (v: string) => {
    update({
      event_name: v,
      group_by: [eventGroup(v)],
      metric_property: '',
      metric: basic.includes(value.metric) ? value.metric : 'count',
    });
    close();
  };
  const changeMetric = (metric: string) => {
    const candidates = metricFields(metric);
    update({
      metric,
      metric_property: basic.includes(metric)
        ? ''
        : candidates.includes(value.metric_property)
          ? value.metric_property
          : (candidates[0] ?? ''),
    });
  };
  const grainOptions = availableGrains(range);
  const [configure, expand] = useState(false);
  const compare = (
    <Select
      name="对比时段"
      value={value.compare}
      change={(compare) => update({ compare })}
      empty="不对比"
      options={comparisons}
    />
  );
  const ready = basic.includes(value.metric) || value.metric_property.trim().length > 0;
  const prepared =
    properties.includes(value.metric_property) && value.metric_property.includes('.')
      ? { ...value, metric_property: 'prop.' + value.metric_property }
      : value;
  function group(row: Row, dims: string[]) {
    if (home) {
      go('analytics', {
        tab: 'query',
        event_name: row.group.name,
        conditions: [],
        metric: value.metric,
        compare: value.compare,
      });
      return;
    }
    const conditions = dims.map((field) => ({ field, op: 'eq', value: row.group[field] }));
    if (conditions.some((c) => c.value === 'unknown')) {
      notify('未知分组包含缺失值，无法直接按值筛选');
      return;
    }
    if (dims.length === 1 && dims[0] === 'name') {
      update({ event_name: row.group.name, group_by: [eventGroup(row.group.name)] });
      return;
    }
    if (value.filters.length + conditions.length > 16) {
      notify('筛选条件最多 16 个');
      return;
    }
    update({ filters: [...value.filters, ...conditions], group_by: ['name'] });
  }
  return (
    <>
      {home ? (
        <div className="bi-welcome">
          {children}
          <small>包含技术上报 · 按接收时间统计 · 人数在时段内去重</small>
          <div className="row">
            {compare}
            <Button variant="outline" onClick={() => go('boards')}>
              选择业务看板
            </Button>
            <Button onClick={() => go('analytics')}>
              分析事件
              <ArrowRight />
            </Button>
          </div>
        </div>
      ) : (
        <div className="bi-controls">
          <div className="row">
            {can('read:errors') && can('read:events') && (
              <Select
                name="数据类型"
                value={value.kind}
                change={(kind) => set({ ...defaults, kind })}
                options={{ event: '普通事件', error: '异常' }}
              />
            )}
            <EventPicker
              name="事件名"
              value={value.event_name}
              catalog={catalog}
              empty={value.kind === 'event' ? '全部事件' : '全部异常'}
              change={changeEvent}
              error={value.kind === 'error'}
            />
            <Select name="分析指标" value={value.metric} options={metrics} change={changeMetric} />
            {!basic.includes(value.metric) && (
              <Input
                aria-label="指标属性"
                list="bi-properties"
                key={value.metric + ':' + value.metric_property}
                defaultValue={value.metric_property}
                placeholder="输入属性后回车"
                maxLength={128}
                onBlur={(e) => update({ metric_property: e.target.value.trim() })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            )}
            <datalist id="bi-properties">
              {metricFields(value.metric).map((k) => (
                <option key={k} value={k} />
              ))}
            </datalist>
            <Select
              name="分组"
              value={groups.join('|')}
              options={{
                ...Object.fromEntries(
                  Object.entries(fields).map(([k, v]) => [k, '按' + v + '分组']),
                ),
                ...(groups.length > 1
                  ? { [groups.join('|')]: groups.map((k) => fields[k] ?? k).join(' / ') }
                  : {}),
              }}
              change={(v) => update({ group_by: v.split('|') })}
            />
            {compare}
            <Button variant="outline" onClick={() => show('filter')}>
              <Filter />
              筛选{value.filters.length ? ' · ' + value.filters.length : ''}
            </Button>
            <Button onClick={() => refresh(turn + 1)} disabled={!ready}>
              刷新结果
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="重置分析"
              title="重置分析"
              onClick={() => set(defaults)}
            >
              <RotateCcw />
            </Button>
          </div>
          <div className="between report-actions">
            <div className="row">
              <Presets apply={update} />
              <Button variant="ghost" aria-expanded={configure} onClick={() => expand(!configure)}>
                配置指标
              </Button>
            </div>
            <div className="row">
              {value.snapshot_id && (
                <span className="chip">
                  个人分群 · 第 {value.snapshot_version} 期{' '}
                  <button
                    onClick={() => update({ snapshot_id: undefined, snapshot_version: undefined })}
                  >
                    移除
                  </button>
                </span>
              )}
              {value.kind === 'event' && can('read:events') && (
                <Button variant="outline" onClick={() => go('pages')}>
                  页面与停留
                </Button>
              )}
              {value.kind === 'event' && !value.snapshot_id && (
                <SavePanel
                  disabled={!ready}
                  panel={{
                    metric: 'analysis',
                    query: compact(prepared),
                    title:
                      filters.title ??
                      (value.event_name ? eventLabel(value.event_name, labels) : '全部事件') +
                        ' · ' +
                        metrics[value.metric],
                    description: filters.description,
                  }}
                />
              )}
              {can('read:events') && (
                <Button
                  variant="outline"
                  aria-label="订阅报告"
                  title="后台执行与定时推送"
                  disabled={!ready || !!value.snapshot_id}
                  onClick={() => show('job')}
                >
                  <Timer />
                  订阅报告
                </Button>
              )}
            </div>
          </div>
          {configure && (
            <div className="metric-config">
              <MetricShelf
                items={Object.keys(metrics)}
                active={value.metric}
                select={changeMetric}
              />
              <div
                className="drop-metric"
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes(dragMetric)) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const metric = e.dataTransfer.getData(dragMetric);
                  if (Object.hasOwn(metrics, metric)) changeMetric(metric);
                }}
              >
                <small>点击指标，或拖到这里</small>
                <b>{metrics[value.metric]}</b>
              </div>
            </div>
          )}
          {(value.filters.length > 0 || value.tag || value.segment) && (
            <div className="row conditions">
              {['tag', 'segment'].map(
                (k) =>
                  value[k] && (
                    <button key={k} onClick={() => update({ [k]: '' })}>
                      <span>
                        {k === 'tag' ? '用户标签' : '用户分群'} · {value[k]}
                      </span>
                      <X size={14} />
                    </button>
                  ),
              )}
              {value.filters.map((v: Row, i: number) => (
                <button
                  key={i}
                  onClick={() =>
                    update({ filters: value.filters.filter((_: Row, j: number) => i !== j) })
                  }
                >
                  <span>
                    {fields[v.field] ?? v.field} {operators[v.op]}{' '}
                    {v.value === null ? '空值' : String(v.value ?? '')}
                  </span>
                  <X size={14} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {ready ? (
        <BiReport
          home={home}
          registered={catalog.events}
          refreshKey={turn}
          value={prepared}
          labels={labels}
          grainOptions={grainOptions}
          onMetric={changeMetric}
          onGrain={(granularity) => update({ granularity })}
          onGroup={group}
        />
      ) : (
        <Empty text="选择或输入要计算的事件属性" />
      )}
      {drawer === 'filter' && (
        <Conditions
          initial={value}
          catalog={catalog}
          fields={fields}
          apply={update}
          close={close}
        />
      )}
      {drawer === 'job' && <Subscription query={prepared} close={close} />}
    </>
  );
}
