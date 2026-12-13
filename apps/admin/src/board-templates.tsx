import { useState } from 'react';
import { Activity, ChartNoAxesCombined, Wallet, LayoutTemplate, Check } from 'lucide-react';
import { Button, Drawer, Failure, useApp, useData } from './common';
import { compact } from './editor';
import { display, title, type Row } from './model';
import { dimensions, eventLabel, metrics } from './bi-data';

function report(
  name: string,
  metric: string,
  dimension: string,
  event?: string,
  property?: string,
) {
  return {
    title: name,
    metric: 'analysis',
    style: metric === 'count' ? 'bar' : 'line',
    width: 1,
    query: compact({
      kind: 'event',
      metric,
      metric_property: property,
      group_by: [dimension],
      event_name: event,
      compare: 'previous_period',
      time_field: 'received_at',
    }),
  };
}

function templatePanels(mode: string, event: string, property: string, technical: string[]) {
  if (mode === 'health')
    return technical.map((metric, i) => ({
      metric,
      style: 'line',
      width: i === technical.length - 1 && i % 2 === 0 ? 2 : 1,
    }));
  if (mode === 'trade') {
    return [
      report('金额总计', 'sum', 'service', event, property),
      report('单次平均金额', 'avg', 'ctx.platform', event, property),
      report('交易次数', 'count', 'release', event),
      report('交易人数', 'unique_users', 'ctx.country', event),
    ];
  }
  return [
    report('触发趋势', 'count', event ? 'service' : 'name', event),
    report('用户覆盖', 'unique_users', 'ctx.platform', event),
    report('使用频次', 'avg_per_user', 'service', event),
    report('来源分布', 'count', 'source', event),
  ];
}
export function BoardTemplates({ create }: { create: (v: Row) => void }) {
  const [open, show] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => show(true)}>
        <LayoutTemplate />
        使用模板
      </Button>
      {open && <TemplatePicker close={() => show(false)} create={create} />}
    </>
  );
}

function TemplatePicker({ create, close }: { create: (v: Row) => void; close: () => void }) {
  const { can, environment, service, range } = useApp();
  const business = can('read:events');
  const [mode, pick] = useState(business ? 'usage' : 'health');
  const [event, choose] = useState('');
  const [key, select] = useState('');
  const catalog = useData('analytics/catalog', { environment }, business);
  const labels = catalog.data?.event_labels ?? {};
  const events = catalog.data?.events ?? {};
  const numbers = (name: string) =>
    Object.keys(events[name] ?? {}).filter(
      (k) => events[name][k].type === 'number' && ('prop.' + k).length <= 128,
    );
  const trade = mode === 'trade',
    monitor = mode === 'health';
  const names = Object.keys(events).filter((name) => !trade || numbers(name).length > 0);
  const properties = numbers(event);
  const property = properties.includes(key) ? key : properties[0];
  const metricsAllowed = [
    ...(business ? ['event_count'] : []),
    ...(can('read:errors') ? ['error_count', 'affected_users'] : []),
    ...(can('read:traces') ? ['span_count', 'span_error_count', 'p95_ms'] : []),
  ];
  const templates = [
    { id: 'usage', name: '事件运营', note: '触发、人数、频次与来源', icon: ChartNoAxesCombined },
    { id: 'trade', name: '交易分析', note: '金额、均值、次数与人数', icon: Wallet },
    { id: 'health', name: '服务健康', note: '自动匹配可读监控指标', icon: Activity },
  ].filter((t) => business || t.id === 'health');
  const active = templates.find((t) => t.id === mode)!;
  const ready = monitor
    ? metricsAllowed.length > 0
    : !catalog.isLoading &&
      !catalog.error &&
      (!event || names.includes(event)) &&
      (!trade || !!(event && property));
  const panels: Row[] = templatePanels(
    mode,
    event,
    property ? 'prop.' + property : '',
    metricsAllowed,
  );
  const minutes = Math.max(
    1,
    Math.min(
      monitor ? 10080 : 43200,
      Math.round((Date.parse(range.to) - Date.parse(range.from)) / 60000),
    ),
  );
  return (
    <Drawer
      name="看板模板"
      desc="选择分析场景，使用当前项目的指标创建私有草稿。下一步可调整名称、共享范围和布局。"
      close={close}
    >
      <div className="template-options">
        {templates.map(({ id, name, note, icon: Icon }) => (
          <button
            key={id}
            aria-pressed={mode === id}
            onClick={() => {
              pick(id);
              choose('');
              select('');
            }}
          >
            <Icon size={20} />
            <span>
              <b>{name}</b>
              <small>{note}</small>
            </span>
            {mode === id && <Check size={17} />}
          </button>
        ))}
      </div>
      {!monitor && (
        <>
          <Failure error={catalog.error} />
          <label>
            分析事件
            <select
              aria-label="模板事件"
              value={event}
              onChange={(e) => {
                choose(e.target.value);
                select('');
              }}
            >
              <option value="">
                {catalog.isLoading ? '读取事件中' : trade ? '请选择交易完成事件' : '全部事件'}
              </option>
              {names.map((n) => (
                <option key={n} value={n}>
                  {labels[n] ? labels[n] + ' · ' : ''}
                  {n}
                </option>
              ))}
            </select>
          </label>
          {trade &&
            (names.length ? (
              <small>仅列出有数值属性的事件。请确保金额使用同一币种和单位。</small>
            ) : (
              !catalog.isLoading &&
              !catalog.error && (
                <p className="warn">
                  没有包含数值属性的事件。可先在事件治理中登记金额字段，或改用事件运营模板。
                </p>
              )
            ))}
          {trade && event && (
            <label>
              金额属性
              <select
                aria-label="金额属性"
                value={property ?? ''}
                onChange={(e) => select(e.target.value)}
              >
                {properties.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
      <small>
        {environment} · {service || '全部授权服务'} · {display(minutes)} 分钟
      </small>
      <div className="template-panels">
        {panels.map((p) => (
          <div key={p.title ?? p.metric}>
            <b>{p.title ?? title(p.metric)}</b>
            <small>
              {p.query
                ? metrics[p.query.metric] + ' · 按' + dimensions[p.query.group_by[0]]
                : '监控趋势'}
            </small>
          </div>
        ))}
      </div>
      <Button
        disabled={!ready}
        onClick={() => {
          const name = active.name + (!monitor && event ? ' · ' + eventLabel(event, labels) : '');
          close();
          create(
            compact({
              name: Array.from(name).slice(0, 90).join(''),
              visibility: 'private',
              environment: monitor ? undefined : environment,
              service,
              minutes,
              panels,
            }),
          );
        }}
      >
        使用模板并调整
      </Button>
    </Drawer>
  );
}
