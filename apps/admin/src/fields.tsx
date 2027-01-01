import { useState, useId } from 'react';
import { ChevronUp, Plus, X } from 'lucide-react';
import { Input, Button } from './common';
import { labels, title, formulaCounts, formulaOptions, type Row } from './model';

export type Options = Record<string, readonly string[]>;
const templates: Row = {
  links: { namespace: '', external_id: '', account_id: null, expected_account_id: null },
  terms: { events: [''], metric: 'count', filters: [] },
  filters: { field: '', op: 'eq', value: '' },
  event_mappings: { source: 'browser', from: '', to: '' },
  profile_rules: { event: '', field: '', service: '', op: 'count' },
  virtual_events: { name: '', from: [''] },
  deduplicate: { name: '', key: '' },
  tags: { name: '', kind: 'list', environment: '', user_ids: [''] },
  segments: { name: '', all: [''] },
  rules: { kind: 'click', id: '', to: '', selector: '' },
  transforms: { from: '', to: '' },
  compute: { left: '', op: 'add', right: '', to: '' },
  versions: { version: 1, rules: [] },
};
const optional: Record<string, Row> = {
  event_governance: { virtual_events: [], deduplicate: [], common_properties: {}, quality: {} },
  quality: {
    missing_rate: 0.05,
    country_missing_rate: 0.05,
    page_url_missing_rate: 0.05,
    type_errors: 1,
    unknown_events: 1,
    unknown_properties: 1,
    drift_rate: 0.05,
    deprecated_events: 1,
    invalid_rules: 1,
    silent_rules: 1,
    rejected_events: 1,
  },
  visual_rules: {
    active_version: 1,
    versions: [{ version: 1, rules: [] }],
    candidate_version: 2,
    rollout_percent: 0,
    retained_versions: [1],
  },
  event_mappings: { match: {}, transforms: [], compute: [], target_version: 1, versions: [1] },
  profile_rules: { property: '' },
  virtual_events: { match: {}, compute: [] },
  segments: { all: [], any: [], none: [] },
  resource_quotas: {
    analytics: { per_second: 1, burst: 10 },
    replay_reads: { per_second: 1, burst: 10 },
  },
  retention: { log_days: 7 },
};
const choicesByParent: Record<string, Options> = {
  event_mappings: { source: ['browser', 'server'] },
  profile_rules: { op: ['count', 'first', 'last', 'add'] },
  compute: { op: ['add', 'subtract', 'multiply', 'divide'] },
  filters: { op: ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists'] },
  terms: { metric: formulaOptions },
  tags: { kind: ['list', 'profile', 'event', 'error', 'sequence', 'trace'] },
  rules: { kind: ['click', 'exposure', 'scroll_depth', 'form_result', 'visibility'] },
  baseline: { direction: ['above', 'below'] },
  propertyRule: { type: ['string', 'number', 'boolean'] },
  traceAttribute: {
    type: ['string', 'bool', 'int', 'double', 'bytes', 'empty', 'array', 'kvlist'],
  },
};
const optionNames: Record<string, string> = {
  eq: '等于',
  neq: '不等于',
  in: '属于',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  contains: '包含',
  exists: '存在',
  standard: '标准模式',
  strict: '严格模式',
  number: '数字',
  string: '文本',
  boolean: '布尔值',
  profile: '画像',
  list: '静态名单',
  sequence: '行为序列',
  trace: '链路',
  error: '错误',
  event: '事件',
  click: '点击',
  exposure: '曝光',
  scroll_depth: '滚动深度',
  form_result: '表单结果',
  visibility: '可见时长',
  browser: '浏览器',
  server: '服务端',
  all: '全部',
  new_issue: '新增错误',
  issue_regression: '错误回归',
  error_threshold: '错误阈值',
  trace_latency: '链路延迟',
  event_threshold: '事件峰值',
  event_drop: '事件骤降',
  behavior_anomaly: '行为异常',
  log_threshold: '日志阈值',
  audience_change: '人群变化',
  data_quality: '数据质量',
  private: '仅自己',
  project: '项目共享',
  count: '次数',
  identified_count: labels.identified_count,
  unique_users: labels.unique_users,
  hour: '小时',
  day: '天',
  week: '周',
  month: '月',
  previous_period: '上一时段',
  time: '时间',
  occurred_at: '发生时间',
  active: '正常',
  deprecated: '弃用',
  retired: '停用',
  frequency: '频次分布',
  property: '属性分布',
  ordered: '按序发生',
  first: '首次',
  last: '末次',
  linear: '线性分配',
};
const traceMaps = ['resource', 'scope', 'span', 'event', 'link', 'children'];
function nestedChange(parent: string, v: Row, key: string, next: any) {
  if (parent === 'filters' && key === 'op') {
    return {
      field: v.field,
      op: next,
      ...(next !== 'exists' && {
        value: next === 'in' ? [''] : ['gt', 'gte', 'lt', 'lte'].includes(next) ? 0 : '',
      }),
    };
  }
  if (parent === 'terms' && key === 'metric') {
    const { property, ...rest } = v;
    return {
      ...rest,
      metric: next,
      ...(!formulaCounts.includes(next) && { property: property ?? '' }),
    };
  }
  if (parent === 'rules' && key === 'kind') {
    return {
      id: v.id,
      selector: v.selector,
      to: v.to,
      kind: next,
      ...(next === 'exposure' && { threshold: 0.5, min_duration_ms: 300 }),
      ...(next === 'scroll_depth' && { threshold: 50 }),
      ...(next === 'visibility' && { min_duration_ms: 300 }),
    };
  }
  if (parent === 'tags' && key === 'kind') {
    const base = { name: v.name, kind: next };
    if (next === 'list') return { ...templates.tags, ...base };
    if (next === 'sequence') return { ...base, steps: ['', ''] };
    if (next === 'profile') return { ...base, property: '', op: 'eq', value: '' };
    return { ...base, min: 1, ...(next === 'event' && { event_name: '' }) };
  }
  if (parent === 'propertyRule' && key === 'type')
    return { type: next, nullable: v.nullable, required: !!v.required };
  if (parent === 'traceAttribute' && key === 'type')
    return {
      type: next,
      ...(['string', 'bytes'].includes(next) && { max_bytes: 128 }),
      ...(next === 'array' && { items: { type: 'bool' }, max_items: 10 }),
      ...(next === 'kvlist' && { children: {} }),
    };
  return { ...v, [key]: next };
}
function labelFor(parent: string, k: string) {
  if (parent === 'event_mappings' && (k === 'from' || k === 'to'))
    return k === 'from' ? '来源事件' : '目标事件';
  if (parent === 'rules' && k === 'to') return '目标事件';
  if (parent === 'deduplicate' && k === 'key') return '去重属性';
  if (parent === 'virtual_events' && k === 'from') return '来源事件';
  if (parent === 'terms' && k === 'events') return '事件名称';
  return title(k);
}
function PropertyAdd({
  data,
  set,
  initial,
}: {
  data: Row;
  set: (r: Row) => void;
  initial: unknown;
}) {
  const [key, change] = useState('');
  const invalid =
    !!key &&
    (!key.trim() ||
      Object.hasOwn(data, key.trim()) ||
      ['__proto__', 'constructor', 'prototype'].includes(key.trim()));
  return (
    <div className="row">
      <Input
        aria-label="新增字段名"
        placeholder="输入字段名"
        value={key}
        onChange={(e) => change(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!key || invalid}
        onClick={() => {
          set({ ...data, [key.trim()]: initial });
          change('');
        }}
      >
        添加字段
      </Button>
      {invalid && <small>字段名无效或重复</small>}
    </div>
  );
}
function Scalar({
  name,
  value,
  set,
  options,
  suggest = false,
  descriptions,
  translate = false,
  typed = false,
  required = false,
  placeholder,
}: {
  name: string;
  value: any;
  set: (v: any) => void;
  options?: readonly string[];
  suggest?: boolean;
  descriptions?: Record<string, string>;
  translate?: boolean;
  typed?: boolean;
  required?: boolean;
  placeholder?: string;
}) {
  const listId = useId();
  const number = typeof value === 'number';
  const type = value === null ? 'null' : typeof value;
  return (
    <div className="scalar">
      {typed && (
        <select
          aria-label={name + '类型'}
          value={type}
          onChange={(e) =>
            set(
              e.target.value === 'number'
                ? 0
                : e.target.value === 'boolean'
                  ? true
                  : e.target.value === 'null'
                    ? null
                    : '',
            )
          }
        >
          <option value="string">文本</option>
          <option value="number">数字</option>
          <option value="boolean">布尔值</option>
          <option value="null">空值</option>
        </select>
      )}
      {suggest && options ? (
        <>
          <Input
            aria-label={name}
            value={value ?? ''}
            list={listId}
            placeholder="选择或输入事件名"
            onChange={(e) => set(e.target.value)}
          />
          <datalist id={listId}>
            {options.filter(Boolean).map((item) => (
              <option value={item} key={item} label={descriptions?.[item]} />
            ))}
          </datalist>
        </>
      ) : options ? (
        <select aria-label={name} value={value ?? ''} onChange={(e) => set(e.target.value)}>
          {(!options.includes(value) && value ? [value, ...options] : options).map((a) => (
            <option value={a} key={a}>
              {a ? (translate && Object.hasOwn(optionNames, a) ? optionNames[a] : a) : '全部'}
            </option>
          ))}
        </select>
      ) : typeof value === 'boolean' ? (
        <input
          type="checkbox"
          aria-label={name}
          checked={value}
          onChange={(e) => set(e.target.checked)}
        />
      ) : value === null && typed ? (
        <small>空值</small>
      ) : (
        <Input
          aria-label={name}
          type={number ? 'number' : 'text'}
          required={required || number}
          placeholder={placeholder}
          step="any"
          value={Number.isNaN(value) ? '' : (value ?? '')}
          onChange={(e) => set(number ? e.target.valueAsNumber : e.target.value)}
        />
      )}
    </div>
  );
}
function List({
  items,
  change,
  field,
  name,
  parent,
  dataType,
  suggestions,
  descriptions,
}: {
  items: any[];
  change: (values: any[]) => void;
  field: string;
  name: string;
  parent: string;
  dataType?: string;
  suggestions?: readonly string[];
  descriptions?: Record<string, string>;
}) {
  function append() {
    if (field === 'steps')
      return typeof items[0] === 'string' || parent === 'tags' || parent === 'sequence'
        ? ''
        : { name: '' };
    if (field === 'values' && dataType) {
      if (['number', 'double'].includes(dataType)) return 0;
      if (['bool', 'boolean'].includes(dataType)) return !items.includes(true);
    }
    if ((field === 'versions' && parent === 'event_mappings') || field === 'retained_versions')
      return Math.max(0, ...items) + 1;
    if (field === 'versions')
      return { version: Math.max(0, ...items.map((x) => x.version)) + 1, rules: [] };
    return Object.hasOwn(templates, field) ? templates[field] : '';
  }
  const cap = field === 'filters' ? 16 : field === 'group_by' ? 3 : Infinity;
  const conditions = field === 'filters' && parent === 'steps';
  return (
    <div className={conditions ? 'filter-list' : 'stack formbox'}>
      <div className={conditions ? 'row filter-tools' : 'between'}>
        {!conditions && (
          <strong>
            {name} · {items.length}
          </strong>
        )}
        <Button
          variant={conditions ? 'ghost' : 'outline'}
          size="sm"
          type="button"
          disabled={items.length >= cap}
          onClick={() => {
            change([...items, append()]);
          }}
        >
          <Plus />
          添加{name}
        </Button>
      </div>
      {items.map((value, index) => {
        const update = (next: any) => change(items.map((item, j) => (index === j ? next : item)));
        const object = value && typeof value === 'object';
        const tools = (
          <div className="row">
            {index > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={'上移' + name}
                onClick={() => {
                  const out = items.slice();
                  out.splice(index, 1);
                  out.splice(index - 1, 0, value);
                  change(out);
                }}
              >
                <ChevronUp />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={'移除' + name}
              onClick={() => change(items.filter((_, j) => index !== j))}
            >
              <X />
            </Button>
          </div>
        );
        if (conditions && object)
          return (
            <div
              key={index}
              className="filter-line"
              role="group"
              aria-label={name + ' ' + (index + 1)}
            >
              <Fields value={value} set={update} parent={field} />
              {tools}
            </div>
          );
        return object ? (
          <div key={index} className="formbox stack">
            <div className="between">
              <small>
                {name} {index + 1}
              </small>
              {tools}
            </div>
            <Fields value={value} set={update} parent={field} />
          </div>
        ) : (
          <div key={index} className="listline">
            <Scalar
              name={name + ' ' + (index + 1)}
              value={value}
              set={update}
              typed={parent === 'filters'}
              options={suggestions}
              suggest={!!suggestions}
              descriptions={descriptions}
              required
            />
            {tools}
          </div>
        );
      })}
      {conditions && items.length > 1 && (
        <Button
          className="clear-filters"
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => change([])}
        >
          清空筛选条件
        </Button>
      )}
    </div>
  );
}
export function Fields({
  value,
  set,
  choices = {},
  descriptions,
  locked = [],
  parent = '',
}: {
  value: Row;
  set: (v: Row) => void;
  choices?: Options;
  descriptions?: Record<string, string>;
  locked?: string[];
  parent?: string;
}) {
  const trace = traceMaps.includes(parent);
  const map =
    trace ||
    [
      'logs',
      'logSchema',
      'properties',
      'common_properties',
      'log_match',
      'match',
      'tracestate_rules',
    ].includes(parent);
  const typed = ['common_properties', 'log_match', 'match', 'userProperties'].includes(parent);
  const extra: Row =
    parent === 'propertyRule'
      ? {
          required: false,
          values: [
            value.type === 'number' ? (value.min ?? 0) : value.type === 'boolean' ? true : '',
          ],
          ...(value.type === 'number' && { min: 0, max: 100 }),
        }
      : Object.hasOwn(optional, parent)
        ? optional[parent]!
        : {};
  const nested = trace
    ? 'traceAttribute'
    : parent === 'logs'
      ? 'logSchema'
      : ['properties', 'logSchema'].includes(parent)
        ? 'propertyRule'
        : '';
  const adding = trace
    ? { type: 'string', max_bytes: 128 }
    : parent === 'tracestate_rules'
      ? { safe_values: [''], max_value_bytes: 64 }
      : parent === 'logs'
        ? {}
        : typed
          ? ''
          : { type: 'string', nullable: false, required: false };
  const remove = (key: string) =>
    set(Object.fromEntries(Object.entries(value).filter(([k]) => k !== key)));
  const available = Object.entries(extra).filter(([key]) => !Object.hasOwn(value, key));
  return (
    <div className="fieldgrid">
      {Object.entries(parent === 'steps' ? { filters: [], ...value } : value).map(([key, v]) => {
        const name = map || parent === 'userProperties' ? key : labelFor(parent, key);
        const change = (next: any) => set(nestedChange(parent, value, key, next));
        const options = Object.hasOwn(choices, key)
          ? choices[key]
          : Object.hasOwn(choicesByParent, parent) && Object.hasOwn(choicesByParent[parent]!, key)
            ? choicesByParent[parent]![key]
            : undefined;
        const complex = v !== null && typeof v === 'object';
        const nullable = key === 'account_id' || key === 'expected_account_id';
        const removable =
          map ||
          parent === 'userProperties' ||
          (Object.hasOwn(extra, key) &&
            key !== 'required' &&
            parent !== 'retention' &&
            key !== 'values');
        const control = locked.includes(key) ? (
          <b>{String(v)}</b>
        ) : Array.isArray(v) ? (
          <List
            field={key}
            items={v}
            change={(items) =>
              !items.length && (key === 'values' || (parent === 'steps' && key === 'filters'))
                ? remove(key)
                : change(items)
            }
            name={name}
            parent={parent}
            dataType={value.type}
            suggestions={parent === 'sequence' && key === 'steps' ? options : undefined}
            descriptions={descriptions}
          />
        ) : complex ? (
          <div className="formbox stack">
            <h3>{name}</h3>
            <Fields
              value={v}
              set={change}
              parent={
                (parent === 'traceAttribute' && key === 'items' ? 'traceAttribute' : '') ||
                nested ||
                (key === 'properties' && value.action === 'organization' ? 'userProperties' : key)
              }
            />
          </div>
        ) : key === 'page_events' && v === null ? (
          <Button
            variant="outline"
            type="button"
            onClick={() => change({ view: ['page_view'], leave: ['page_leave'] })}
          >
            配置页面事件
          </Button>
        ) : (
          <Scalar
            name={name}
            value={v}
            options={options}
            descriptions={descriptions}
            suggest={
              !!parent &&
              [
                'event_name',
                'start_event',
                'end_event',
                'anchor_event',
                'cohort_event',
                'return_event',
                'touch_event',
                'conversion_event',
              ].includes(key)
            }
            translate={[
              'kind',
              'op',
              'type',
              'source',
              'policy_mode',
              'visibility',
              'granularity',
              'time_field',
              'compare',
              'metric',
              'mode',
              'method',
            ].includes(key)}
            set={(next) => change(nullable && next === '' ? null : next)}
            typed={typed || (key === 'value' && ['filters', 'tags'].includes(parent))}
            placeholder={
              parent === 'heatmap' && key === 'page_id' ? '例如 home 或 checkout_page' : undefined
            }
          />
        );
        return (
          <div key={key} className={'fielditem' + (complex || removable ? ' wide' : '')}>
            {complex ? (
              control
            ) : typeof v === 'boolean' && !typed && key !== 'value' ? (
              <label className="checkline">
                {control}
                {name}
              </label>
            ) : (
              <>
                <span>{name}</span>
                {control}
              </>
            )}
            {removable && (
              <Button type="button" variant="ghost" size="sm" onClick={() => remove(key)}>
                移除{name}
              </Button>
            )}
            {key === 'page_events' && complex && (
              <Button type="button" variant="ghost" size="sm" onClick={() => change(null)}>
                清除页面事件
              </Button>
            )}
          </div>
        );
      })}
      {(map || parent === 'userProperties') && (
        <div className="wide">
          <PropertyAdd data={value} set={set} initial={adding} />
        </div>
      )}
      {available.length > 0 && (
        <div className="row wide">
          {available.map(([k, v]) => (
            <Button
              key={k}
              variant="outline"
              size="sm"
              type="button"
              onClick={() => set({ ...value, [k]: v })}
            >
              添加{labelFor(parent, k)}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
