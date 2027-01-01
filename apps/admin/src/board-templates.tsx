import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { EventPicker, useObservedEvents } from './event-picker';
import { activationSteps, matchEvents } from './funnel-templates';
import {
  Activity,
  ChartNoAxesCombined,
  Wallet,
  LayoutTemplate,
  Check,
  Workflow,
} from 'lucide-react';
import { Button, Drawer, Failure, Input, useApp, useData } from './common';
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
      time_field: 'occurred_at',
    }),
  };
}

function activationPanels(events: string[]) {
  const [registered, , received] = events;
  const filters = [
    { field: 'source', op: 'eq', value: 'server' },
    { field: 'ctx.user_id', op: 'exists' },
  ];
  function accounts(title: string, event?: string) {
    const panel = report(title, 'unique_users', 'service', event);
    return { ...panel, query: { ...panel.query, filters } };
  }
  const funnel = (title: string, names: string[]) => ({
    title,
    metric: 'funnel',
    style: 'bar',
    width: 2,
    analysis: { steps: names.map((name) => ({ name })), filters, window_seconds: 86400 },
  });
  return [
    accounts('注册账号数', registered),
    accounts('发起请求账号数', received),
    funnel('注册后收到 API 请求', [registered!, received!]),
    funnel('注册后创建密钥再发起请求', events),
  ];
}

function templatePanels(mode: string, event: string, currency: string, technical: string[]) {
  if (mode === 'health')
    return technical.map((metric, i) => ({
      metric,
      style: 'line',
      width: i === technical.length - 1 && i % 2 === 0 ? 2 : 1,
    }));
  if (mode === 'trade') {
    return [
      report('金额总计', 'sum', 'service', event, 'prop.amount'),
      report('单次平均金额', 'avg', 'ctx.platform', event, 'prop.amount'),
      report('交易次数', 'count', 'release', event),
      report('交易去重标识数', 'unique_users', 'ctx.country', event),
    ].map((panel) => ({
      ...panel,
      title: panel.title + ' · ' + currency,
      description: '按交易完成事件计数，金额使用币种主单位，未扣除退款。',
      query: {
        ...panel.query,
        filters: [
          { field: 'prop.currency', op: 'eq', value: currency },
          { field: 'prop.amount', op: 'gte', value: 0 },
        ],
      },
    }));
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
  const { can, environment, service, range, project, session, request, scope, go } = useApp();
  const business = can('read:events');
  const [mode, pick] = useState(business ? 'usage' : 'health');
  const [event, choose] = useState('');
  const [currency, setCurrency] = useState('');
  const [confirmed, confirm] = useState(false);
  function select(v: string) {
    setCurrency(v);
    confirm(false);
  }
  const catalog = useData('analytics/catalog', { environment }, business);
  const labels = catalog.data?.event_labels ?? {};
  const events = catalog.data?.events ?? {};
  const trade = mode === 'trade',
    monitor = mode === 'health',
    activation = mode === 'activation';
  const { observed } = useObservedEvents(undefined, activation);
  const [overrides, edit] = useState<Record<number, string>>({});
  const selected = matchEvents(activationSteps, catalog.data ?? {}, observed.data?.items).map(
    (name, i) => overrides[i] ?? name,
  );
  const distinct = new Set(selected.filter(Boolean)).size;
  const hasNumbers = Object.values<Row>(events).some((fields) =>
    Object.values<Row>(fields).some((rule) => rule.type === 'number'),
  );
  const names = Object.keys(events).filter(
    (name) =>
      !trade ||
      (events[name].amount?.type === 'number' && events[name].currency?.type === 'string'),
  );
  const allowed: string[] | undefined = events[event]?.currency?.values;
  const currencies = allowed?.filter((v) => /^[A-Z]{3}$/.test(v));
  const validCurrency =
    /^[A-Z]{3}$/.test(currency) && (!currencies || currencies.includes(currency));
  const metricsAllowed = [
    ...(business ? ['event_count'] : []),
    ...(can('read:errors') ? ['error_count', 'affected_users'] : []),
    ...(can('read:traces') ? ['span_count', 'span_error_count', 'p95_ms'] : []),
  ];
  const templates = [
    {
      id: 'usage',
      name: '事件运营',
      note: '触发、去重标识、频次与来源',
      icon: ChartNoAxesCombined,
    },
    { id: 'activation', name: 'API 激活', note: '注册、创建密钥与请求转化', icon: Workflow },
    { id: 'trade', name: '交易分析', note: '金额、均值、次数与去重标识', icon: Wallet },
    { id: 'health', name: '服务健康', note: '自动匹配可读监控指标', icon: Activity },
  ].filter((t) => business || t.id === 'health');
  const active = templates.find((t) => t.id === mode)!;
  const ready = monitor
    ? metricsAllowed.length > 0
    : !catalog.isLoading &&
      !catalog.error &&
      (activation
        ? distinct === activationSteps.length
        : !trade || (names.includes(event) && validCurrency));
  const panels: Row[] = activation
    ? activationPanels(selected)
    : templatePanels(mode, event, currency, metricsAllowed);
  const body = {
    ...scope,
    ...range,
    kind: 'event',
    metric: 'sum',
    event_name: event,
    metric_property: 'prop.amount',
    time_field: 'occurred_at',
    filters: panels[0]?.query?.filters,
  };
  const preview = useQuery<Row>({
    queryKey: [session.id, project.id, 'analytics/query', body],
    enabled: trade && ready,
    queryFn: ({ signal }) => request('analytics/query', {}, 'POST', body, undefined, signal),
  });
  const sample = preview.data?.rows?.[0];
  const hasPreview =
    preview.isSuccess &&
    !preview.isFetching &&
    Array.isArray(preview.data.rows) &&
    (!sample ||
      sample.event_count === 0 ||
      (sample.event_count > 0 && Number.isFinite(sample.value)));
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
          {activation ? (
            <div className="stack activation-setup">
              <div className="trade-guide">
                对比注册后 1 天内发起请求的两条路径。请求接收量包含失败请求。
                {service && <b>当前只统计 {service}，跨服务分析请先切换到全部服务。</b>}
                {minutes < 1440 && <b>当前时段短于 1 天，只计入时段内的转化。</b>}
              </div>
              {activationSteps.map(({ title }, index) => (
                <div key={title}>
                  <small>{title}</small>
                  <EventPicker
                    name={title + '事件'}
                    catalog={catalog.data ?? {}}
                    value={selected[index]!}
                    change={(value) => edit({ ...overrides, [index]: value })}
                  />
                </div>
              ))}
              {distinct < activationSteps.length && (
                <small>请确认三个步骤分别对应不同的事件。</small>
              )}
            </div>
          ) : !trade ? (
            <div>
              分析事件
              <EventPicker
                name="模板事件"
                value={event}
                change={choose}
                catalog={catalog.data ?? {}}
                empty="全部事件"
              />
            </div>
          ) : (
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
                <option value="">{catalog.isLoading ? '读取事件中' : '请选择交易完成事件'}</option>
                {names.map((n) => (
                  <option key={n} value={n}>
                    {labels[n] ? labels[n] + ' · ' : ''}
                    {n}
                  </option>
                ))}
              </select>
            </label>
          )}
          {trade && !catalog.isLoading && !catalog.error && (
            <div className="trade-guide">
              <b>{names.length ? '按单一币种统计交易' : '尚未设置交易金额'}</b>
              {names.length ? (
                <p>
                  选择交易完成事件及币种，按 amount 汇总金额，按 currency
                  筛选币种。请确认金额以元等币种主单位上报。
                </p>
              ) : (
                <p>
                  {!hasNumbers && '没有包含数值属性的事件。'}
                  请在事件治理中为交易完成事件登记数字金额 amount（币种主单位）和文本币种 currency。
                </p>
              )}
              <small>每笔交易成功上报一次，仅统计非负金额，不扣除退款，不按订单号去重。</small>
              {(!names.length || currencies?.length === 0) && can('admin:control', 'platform') && (
                <Button
                  variant="outline"
                  onClick={() => {
                    close();
                    go('governance');
                  }}
                >
                  {session.config_source === 'database' ? '去登记交易事件' : '查看事件治理'}
                </Button>
              )}
            </div>
          )}
          {trade && event && (
            <label>
              交易币种
              {currencies ? (
                <select
                  aria-label="交易币种"
                  value={currency}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">请选择币种</option>
                  {currencies.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              ) : (
                <Input
                  aria-label="交易币种"
                  placeholder="三位大写代码，如 CNY"
                  maxLength={3}
                  value={currency}
                  onChange={(e) => select(e.target.value.toUpperCase())}
                />
              )}
              {currencies?.length === 0 && (
                <small>请在事件治理中为 currency 设置三位大写的币种代码。</small>
              )}
            </label>
          )}
        </>
      )}
      <small>
        {environment} · {service || '全部授权服务'} · {display(minutes)} 分钟
      </small>
      {trade && ready && (
        <div className="trade-guide">
          <b>
            {eventLabel(event, labels)} · {event} · 币种主单位
          </b>
          <Failure error={preview.error} />
          {preview.isFetching ? (
            <span role="status">正在读取交易预览…</span>
          ) : hasPreview ? (
            <>
              <span role="status">
                {sample?.event_count
                  ? `预览 · ${display(sample.event_count)} 笔 · 合计 ${display(sample.value)} ${currency}`
                  : `当前范围没有符合条件的 ${currency} 交易，无法核对金额。`}
              </span>
              <label className="row">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => confirm(e.target.checked)}
                />
                确认每笔成功交易只上报一次，amount 使用 {currency} 主单位
              </label>
            </>
          ) : (
            <Button variant="outline" onClick={() => void preview.refetch()}>
              重新读取预览
            </Button>
          )}
        </div>
      )}
      {(!(trade || activation) || ready) && (
        <div className="template-panels">
          {panels.map((p) => (
            <div key={p.title ?? p.metric}>
              <b>{p.title ?? title(p.metric)}</b>
              <small>
                {p.query
                  ? metrics[p.query.metric] + ' · 按' + dimensions[p.query.group_by[0]]
                  : p.metric === 'funnel'
                    ? '转化漏斗 · 1 天'
                    : '监控趋势'}
              </small>
            </div>
          ))}
        </div>
      )}
      <Button
        disabled={!ready || (trade && (!confirmed || !hasPreview))}
        onClick={() => {
          const name =
            active.name +
            (trade ? ' · ' + currency : '') +
            (!monitor && event ? ' · ' + eventLabel(event, labels) : '');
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
