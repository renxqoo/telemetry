import { Plus } from 'lucide-react';
import { EventPicker } from './event-picker';
import { useState } from 'react';
import { Button, Input, useApp } from './common';
import { Fields, compact } from './editor';
import { FunnelSteps } from './bi-funnel';
import { dimensions, eventLabel } from './bi-data';
import { type Row } from './model';

export const behaviorTitles: Record<string, string> = {
  funnel: '转化漏斗',
  retention: '留存矩阵',
  path: '路径流向',
};
export function behaviorIssue(tab: string, config: Row) {
  const valid = (value: number, low: number, high: number) =>
    Number.isInteger(value) && value >= low && value <= high;
  if (tab === 'funnel') {
    if (!valid(config.steps.length, 2, 8) || config.steps.some((s: Row) => !s.name.trim()))
      return '请选择 2 至 8 个步骤的事件';
    if (!valid(config.window_seconds ?? 3600, 1, 2592000))
      return '转化窗口需在 1 秒至 30 天之间，精确到秒';
  }
  if (tab === 'path') {
    if (
      config.filters?.some(
        (f: Row) => f.field === 'name' && f.op === 'neq' && f.value === config.anchor_event,
      )
    )
      return '不能排除锚点事件';
    if ((config.filters?.length ?? 0) > 16) return '筛选条件最多 16 个';
    if (!config.anchor_event) return '请选择锚点事件';
    if (!valid(config.max_steps ?? 5, 2, 8)) return '最多步数需为 2 至 8 之间的整数';
  }
  if (tab === 'retention') {
    if (!config.cohort_event) return '请选择起始事件';
    if (!valid(config.periods ?? 7, 1, 30)) return '观察期数需为 1 至 30 之间的整数';
  }
  return '';
}
export function behaviorSummary(tab: string, config: Row, labels: Record<string, string>) {
  const name = (k: string) => eventLabel(k, labels);
  const duration = (seconds: number) => {
    const unit = [86400, 3600, 60, 1].find((n) => seconds % n === 0) ?? 1;
    return (
      seconds / unit +
      ' ' +
      ({ 86400: '天', 3600: '小时', 60: '分钟', 1: '秒' } as Record<number, string>)[unit]
    );
  };
  const details =
    tab === 'funnel'
      ? [
          config.steps
            .map((s: Row) => [name(s.name), s.service].filter(Boolean).join(' / '))
            .join(' → '),
          '转化窗口 ' + duration(config.window_seconds ?? 3600),
          config.group_by && '分组 ' + (dimensions[config.group_by] ?? config.group_by),
          config.join_property && '关联 ' + config.join_property,
        ]
      : tab === 'retention'
        ? [
            name(config.cohort_event) + ' → ' + name(config.return_event || config.cohort_event),
            config.cohort_mode === 'first' ? '首次发生' : '每期发生',
            (config.periods ?? 7) +
              ' ' +
              ({ day: '天', week: '周', month: '个月' } as Record<string, string>)[
                config.granularity ?? 'day'
              ],
            config.time_zone || 'UTC',
          ]
        : [
            (config.direction === 'backward' ? '到达前 · ' : '出发后 · ') +
              name(config.anchor_event),
            config.mode === 'route' ? '页面路径' : '事件',
            config.anchor_route,
            config.collapse_repeats && config.mode !== 'route' && '合并相邻重复事件',
            (config.max_steps ?? 5) + ' 步',
            '会话间隔 ' + duration(config.session_gap_seconds ?? 1800),
          ];
  const count =
    (config.filters?.length ?? 0) +
    (tab === 'funnel'
      ? config.steps.reduce((n: number, s: Row) => n + (s.filters?.length ?? 0), 0)
      : 0);
  return [...details, config.segment, config.tag, count && count + ' 个筛选条件']
    .filter(Boolean)
    .join(' · ');
}
export function behaviorBody(tab: string, definition: Row, source: Row, range: Row) {
  if (tab === 'funnel')
    return compact({
      ...definition,
      environment: source.environment,
      ...range,
      steps: definition.steps.map((s: Row) =>
        compact({ ...s, service: s.service || source.service }),
      ),
    });
  return compact({ ...definition, ...source, ...range });
}

function Duration({
  value,
  set,
  max,
  min = 1,
  name,
}: {
  value: number;
  set: (v: number) => void;
  max: number;
  min?: number;
  name: string;
}) {
  const units = [86400, 3600, 60, 1];
  const [factor, choose] = useState(() => units.find((n) => value >= n && value % n === 0) ?? 1);
  return (
    <div>
      <b>{name}</b>
      <div className="time-input">
        <Input
          aria-label={name}
          type="number"
          min={Math.ceil(min / factor)}
          max={Math.floor(max / factor)}
          value={value ? value / factor : ''}
          onChange={(e) => set(Number(e.target.value) * factor)}
        />
        <select
          aria-label={name + '单位'}
          value={factor}
          onChange={(e) => {
            const f = Number(e.target.value);
            choose(f);
            set(Math.min(max, Math.max(Math.ceil(min / f), Math.ceil(value / f)) * f));
          }}
        >
          {units.map((n, i) => (
            <option key={n} value={n}>
              {['天', '小时', '分钟', '秒'][i]}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
export function EventChoice({
  name,
  value,
  set,
  catalog,
  all = false,
}: {
  name: string;
  value: string;
  set: (v: string) => void;
  catalog: Row;
  all?: boolean;
}) {
  return (
    <div className="behavior-event">
      <span>{name}</span>
      <EventPicker
        name={name}
        value={value}
        catalog={catalog}
        change={set}
        empty={all ? '全部事件' : name === '回访事件' ? '与起始事件相同' : '选择事件'}
      />
    </div>
  );
}
export function FieldSelect({
  name,
  value,
  options,
  set,
  empty,
}: {
  name: string;
  value?: string;
  options: Record<string, string>;
  set: (v: string) => void;
  empty?: string;
}) {
  return (
    <label>
      {name}
      <select aria-label={name} value={value ?? ''} onChange={(e) => set(e.target.value)}>
        {empty && <option value="">{empty}</option>}
        {value && !Object.hasOwn(options, value) && <option>{value}</option>}
        {Object.entries(options).map(([id, label]) => (
          <option value={id} key={id}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}
export function groupFields(catalog: Row, event?: string) {
  const fields = event ? [catalog.events?.[event]] : Object.values(catalog.events ?? {});
  const opts = {
    ...dimensions,
    ...Object.fromEntries(
      fields.flatMap((f) => Object.keys(f ?? {})).map((k) => ['prop.' + k, '属性 · ' + k]),
    ),
  };
  delete opts.error_code;
  delete opts.page_url;
  delete opts.account_id;
  return opts;
}
export function BehaviorForm({
  tab,
  value: v,
  set,
  catalog,
}: {
  tab: string;
  value: Row;
  set: (v: Row) => void;
  catalog: Row;
}) {
  const { project } = useApp();
  const put = (key: string) => (x: unknown) =>
    set({ ...v, [key]: x, ...(key === 'mode' && x === 'event' && { anchor_route: undefined }) });
  const select = (key: string, name: string, options: Record<string, string>, empty?: string) => (
    <FieldSelect value={v[key]} name={name} set={put(key)} options={options} empty={empty} />
  );
  const event = (key: string, name: string) => (
    <EventChoice value={v[key]} name={name} set={put(key)} catalog={catalog} />
  );
  const num = (key: string, name: string, min: number, max: number) => (
    <label>
      {name}
      <Input
        aria-label={name}
        type="number"
        min={min}
        max={max}
        value={v[key] || ''}
        onChange={(e) => put(key)(Number(e.target.value))}
      />
    </label>
  );
  const opts = (names: string[]) => Object.fromEntries((names ?? []).map((k) => [k, k]));
  return (
    <div className="stack">
      {tab === 'funnel' && <FunnelSteps catalog={catalog} steps={v.steps} set={put('steps')} />}
      <div className="studio-grid">
        {tab === 'funnel' ? (
          <>
            <Duration
              name="转化窗口"
              value={v.window_seconds}
              set={put('window_seconds')}
              max={2592000}
            />
            {select('group_by', '按首步分组', groupFields(catalog, v.steps[0]?.name), '不分组')}
            {select('join_property', '步骤关联', groupFields(catalog), '按用户关联')}
          </>
        ) : tab === 'retention' ? (
          <>
            {event('cohort_event', '起始事件')}
            {event('return_event', '回访事件')}
            {select('cohort_mode', '建组方式', { first: '首次发生', every: '每期发生' })}
            {select('granularity', '留存周期', { day: '按日', week: '按周', month: '按月' })}
            {num('periods', '观察期数', 1, 30)}
            {select('time_field', '统计时间', { received_at: '接收时间', occurred_at: '发生时间' })}
            <label>
              统计时区
              <Input
                list="zone-list"
                placeholder="UTC"
                value={v.time_zone ?? ''}
                onChange={(e) => put('time_zone')(e.target.value)}
              />
            </label>
            <datalist id="zone-list">
              {['UTC', ...Intl.supportedValuesOf('timeZone')].map((z) => (
                <option key={z}>{z}</option>
              ))}
            </datalist>
          </>
        ) : (
          <>
            {event('anchor_event', '锚点事件')}
            {select('direction', '探索方向', { forward: '之后去了哪里', backward: '之前来自哪里' })}
            {select('mode', '节点类型', { event: '事件', route: '页面路径' })}
            {v.mode === 'route' && (
              <label>
                锚点路径
                <Input
                  value={v.anchor_route ?? ''}
                  onChange={(e) => put('anchor_route')(e.target.value)}
                />
              </label>
            )}
            {num('max_steps', '最多步数', 2, 8)}
            <label className="row">
              <input
                type="checkbox"
                checked={v.mode === 'route' || !!v.collapse_repeats}
                disabled={v.mode === 'route'}
                onChange={(e) => put('collapse_repeats')(e.target.checked)}
              />
              合并相邻重复节点
            </label>
            <div>
              <b>排除技术事件</b>
              <EventPicker
                name="排除技术事件"
                value=""
                catalog={catalog}
                empty="选择要排除的事件"
                exclude={[
                  v.anchor_event,
                  ...(v.filters ?? [])
                    .filter((f: Row) => f.field === 'name' && f.op === 'neq')
                    .map((f: Row) => f.value),
                ]}
                change={(name) => {
                  if (name)
                    put('filters')([
                      ...(v.filters ?? []),
                      { field: 'name', op: 'neq', value: name },
                    ]);
                }}
              />
            </div>
            <Duration
              name="会话间隔"
              min={60}
              value={v.session_gap_seconds ?? 1800}
              max={86400}
              set={put('session_gap_seconds')}
            />
          </>
        )}
        {((project.can_analyze_audiences && catalog.segments?.length > 0) || v.segment) &&
          select('segment', '用户分群', opts(catalog.segments), '全部分群')}
        {((project.can_analyze_audiences && catalog.tags?.length > 0) || v.tag) &&
          select('tag', '用户标签', opts(catalog.tags), '全部标签')}
      </div>
      {tab !== 'retention' && (
        <div className="stack">
          {v.filters?.length ? (
            <Fields
              parent="steps"
              value={{ filters: v.filters }}
              set={(n) => put('filters')(n.filters)}
            />
          ) : (
            <div>
              <Button
                className="global-filter"
                variant="ghost"
                size="sm"
                onClick={() => put('filters')([{ field: 'service', op: 'eq', value: '' }])}
              >
                <Plus />
                添加全局筛选
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
