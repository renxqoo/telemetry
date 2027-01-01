import { UrlGaps } from './collection-quality';
import { Geography } from './geography';
import { ChangeReview } from './change-review';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Info,
  ChartColumn,
  ChartSpline,
  Download,
  MousePointerClick,
  Users,
  Layers,
  Repeat2,
  ChevronRight,
} from 'lucide-react';
import { Button, Panel, DataTable, Empty, Result, useApp } from './common';
import { Trend, Spark } from './charts';
import { display, percent, type Row } from './model';
import {
  basic,
  comparisons,
  dimensions,
  downloadCsv,
  eventLabel,
  grains,
  groupLabel,
  missingGroup,
  groupComparison,
  maxRows,
  metrics,
  metricValue,
  timeline,
  useReport,
} from './bi-data';

const colors = ['#306ae8', '#0ba58b', '#9665de', '#f2a136', '#ed6681', '#7291bc'];
const dimTitle = (name: string) => dimensions[name] ?? name.replace(/^prop\./, '属性 · ');
function Difference({ now, prior }: { now: number | null; prior: number | null }) {
  if (prior == null || now == null || prior === 0) return <span className="no-base">—</span>;
  return (
    <span className="change" data-direction={now > prior ? 'up' : now < prior ? 'down' : 'same'}>
      {percent(now, prior)}
    </span>
  );
}
function shareText(percentValue: number) {
  return percentValue > 0 && percentValue < 0.1
    ? display(percentValue / 100, 'share_rate')
    : percentValue.toFixed(1) + '%';
}
function Split({
  rows,
  dimension,
  choose,
}: {
  rows: Row[];
  dimension: string;
  choose: (value: string) => void;
}) {
  const [hover, set] = useState<number>();
  const total = rows.reduce((n, r) => n + r.event_count, 0);
  if (!total) return <Empty text="这个时段没有事件" />;
  const parts = rows.slice(0, 5).map((r) => ({
    label: groupLabel(dimension, r.group[dimension], {}),
    raw: r.group[dimension],
    count: r.event_count,
  }));
  if (rows.length > 5)
    parts.push({
      label: '其他',
      raw: '',
      count: rows.slice(5).reduce((n, r) => n + r.event_count, 0),
    });
  let start = 0;
  const stops = parts.map(({ count }, i) => {
    const from = start;
    start += (count * 100) / total;
    return `${colors[i]} ${from}% ${start}%`;
  });
  const selected = hover === undefined ? undefined : parts[hover];
  return (
    <>
      {rows.length >= maxRows && <small>仅展示返回的前 {maxRows} 组，比例按这些组计算</small>}
      <div className="bi-split">
        <div
          className="bi-ring"
          aria-hidden="true"
          style={{ background: `conic-gradient(${stops.join(',')})` }}
        >
          <div>
            <small>{selected?.label ?? '触发次数'}</small>
            <b>{display(selected?.count ?? total)}</b>
          </div>
        </div>
        <div className="bi-legend">
          {parts.map(({ label, raw, count }, i) => (
            <button
              key={i}
              title={label}
              disabled={!raw || missingGroup(dimension, raw)}
              onMouseEnter={() => set(i)}
              onMouseLeave={() => set(undefined)}
              onFocus={() => set(i)}
              onBlur={() => set(undefined)}
              onClick={() => choose(raw)}
            >
              <i style={{ background: colors[i] }} />
              <span>{label}</span>
              <b>{display(count)}</b>
              <small>{shareText((count / total) * 100)}</small>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}
function GroupTrends({
  query,
  groups,
  dims,
  labels,
}: {
  query: Row;
  groups: Row[];
  dims: string[];
  labels: Record<string, string>;
}) {
  const { request, session, project, range } = useApp();
  const order = ['minute', 'hour', 'day'];
  const hours = (Date.parse(range.to) - Date.parse(range.from)) / 3600000;
  const capacity = (unit: string) =>
    Math.floor(
      (maxRows - 1) /
        (Math.ceil(unit === 'minute' ? hours * 60 : unit === 'hour' ? hours : hours / 24) + 1),
    );
  const filters = query.filters ?? [];
  const subset =
    dims.length === 1 &&
    filters.length < 16 &&
    groups
      .slice(0, 5)
      .every((r) => !missingGroup(dims[0], r.group[dims[0]]) && r.group[dims[0]].length <= 256);
  const grain =
    order
      .slice(order.indexOf(query.granularity))
      .find((g) => capacity(g) >= (subset ? 2 : groups.length)) ?? 'day';
  const top = groups.slice(0, subset ? Math.min(5, Math.max(2, capacity(grain))) : 5);
  const args = {
    ...query,
    group_by: dims,
    compare: undefined,
    granularity: grain,
    filters:
      subset && top.length < groups.length
        ? [...filters, { field: dims[0], op: 'in', value: top.map((r) => r.group[dims[0]]) }]
        : filters,
  };
  const data = useQuery<Row>({
    queryKey: [session.id, project.id, 'analytics/query/groups', args],
    queryFn: ({ signal }) => request('analytics/query', {}, 'POST', args, undefined, signal),
  });
  return (
    <Result value={data}>
      {(d) => {
        if (d.rows.length >= maxRows)
          return <p className="warn">分组结果已达上限，请减少分组或缩小时间范围后再对比。</p>;
        if (!d.rows.length) return <Empty />;
        const names: Record<string, string> = {};
        const points: Row[] = [];
        top.forEach((group, index) => {
          const key = 'series' + index;
          names[key] =
            String(index + 1) +
            ' · ' +
            dims.map((k) => groupLabel(k, group.group[k], labels, group.page_title)).join(' / ');
          const rows = d.rows.filter((r: Row) => dims.every((k) => r.group[k] === group.group[k]));
          timeline({ range: d.range, rows, partial: d.partial }, grain, query.metric).forEach(
            (r, i) => {
              points[i] ??= { from: r.from, to: r.to };
              points[i][key] = r[metrics[query.metric]];
            },
          );
        });
        return (
          <>
            <small>
              本期{metrics[query.metric]}前 {Object.keys(names).length} 组 · 按{grains[grain]}统计
            </small>
            <Trend
              rows={points}
              keys={Object.keys(names).join(' ')}
              seriesLabels={names}
              style="line"
            />
          </>
        );
      }}
    </Result>
  );
}
function Groups({
  query,
  data,
  dims,
  labels,
  metric,
  open,
  compare,
  home,
}: {
  data: Row;
  dims: string[];
  labels: Record<string, string>;
  metric: string;
  query: Row;
  open: (row: Row) => void;
  compare: string;
  home: boolean;
}) {
  const { can, go } = useApp();
  const accountField = dims.includes('account_id') ? 'account_id' : 'ctx.user_id';
  const [limit, setLimit] = useState(dims.includes('page_url') ? maxRows : 10);
  const [trends, plot] = useState(false);
  const [expanded, expand] = useState(false);
  const key = (row: Row) => JSON.stringify(dims.map((k) => row.group[k]));
  const { zero } = groupComparison(data, metric);
  const previous = new Map<string, Row>(
    (data.previous_period?.rows ?? []).map((r: Row) => [key(r), r]),
  );
  const rows: Row[] = data.rows.map((r: Row) => {
    const prev = previous.get(key(r));
    const now = metricValue(r, metric),
      prior = !prev && zero ? 0 : metricValue(prev, metric);
    return {
      ...r,
      groupText: dims.map((k) => groupLabel(k, r.group[k], labels, r.page_title)).join(' / '),
      measured: now,
      added: !prev && zero && now != null && now > 0,
      prior,
      delta: prior && now != null ? now / prior - 1 : null,
      average: metricValue(r, 'avg_per_user'),
    };
  });
  const peak = Math.max(...rows.map((r) => Math.abs(r.measured ?? 0)), 0) || 1;
  const columns = [
    'groupText',
    'measured',
    ...(compare ? ['prior', 'delta'] : []),
    ...basic.filter((k) => k !== metric),
  ];
  const headers: Record<string, string> = {
    groupText: dims.map(dimTitle).join(' / '),
    measured: metrics[metric],
    prior: comparisons[compare],
    delta: '变化率',
    ...metrics,
  };
  const tableRows: Row[] = rows.map((r) => ({
    ...r,
    count: r.event_count,
    avg_per_user: r.average,
  }));
  const clipped = rows.length >= maxRows || data.previous_period?.rows.length >= maxRows;
  return (
    <Panel
      className={expanded ? 'bi-ranking' : 'bi-ranking compact-ranking'}
      name={home ? '事件排行' : '分组明细'}
      note={
        clipped
          ? '每期最多返回 200 组，结果可能不完整'
          : '按' + metrics[metric] + '从高到低排列' + (compare ? ' · 无可比数据时显示 —' : '')
      }
      tools={
        <div className="row">
          <Button
            className="ranking-toggle"
            size="sm"
            variant="outline"
            aria-expanded={expanded}
            onClick={() => expand(!expanded)}
          >
            {expanded ? '收起次要列' : '显示全部列'}
          </Button>
          {rows.length > 1 && (
            <Button
              variant={trends ? 'default' : 'outline'}
              aria-pressed={trends}
              size="sm"
              onClick={() => plot(!trends)}
            >
              <ChartSpline />
              分组对比
            </Button>
          )}
          <select
            aria-label="展示数量"
            value={limit}
            onChange={(e) => setLimit(Number(e.target.value))}
          >
            <option value={10}>前 10 项</option>
            <option value={20}>前 20 项</option>
            <option value={maxRows}>全部结果</option>
          </select>
          {can('export:csv') && (
            <Button
              size="sm"
              variant="outline"
              disabled={!rows.length}
              onClick={() =>
                downloadCsv(
                  '分组明细',
                  tableRows.map((r) =>
                    Object.fromEntries([
                      ...dims.map((k) => [k, r.group[k]]),
                      ...columns.map((k) => [
                        headers[k],
                        k === 'delta' && r.added
                          ? '新增'
                          : k === 'delta' && r.delta != null
                            ? percent(r.measured, r.prior)
                            : r[k],
                      ]),
                    ]),
                  ),
                )
              }
            >
              <Download />
              导出分组
            </Button>
          )}
        </div>
      }
    >
      {trends && rows.length > 1 && (
        <GroupTrends groups={rows} query={query} dims={dims} labels={labels} />
      )}
      <DataTable
        rows={tableRows.slice(0, limit)}
        cols={columns.join(' ')}
        headers={headers}
        open={open}
        format={(k, r) => {
          if (k === 'groupText') return <span className="bi-groupname">{r.groupText}</span>;
          if (k === 'delta' && r.added)
            return (
              <span className="change" data-direction="up">
                新增
              </span>
            );
          if (k === 'delta') return <Difference now={r.measured} prior={r.prior} />;
          if (k === 'measured')
            return (
              <span className="bi-bar">
                <span>{display(r.measured)}</span>
                <i style={{ width: (Math.abs(r.measured ?? 0) * 100) / peak + '%' }} />
              </span>
            );
        }}
        actions={
          home
            ? (r) => (
                <>
                  <Button size="sm" variant="ghost" onClick={() => open(r)}>
                    分析
                    <ArrowUpRight />
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => go('events', { name: r.group.name })}
                  >
                    明细
                  </Button>
                </>
              )
            : dims.includes(accountField) && can('read:events')
              ? (r) =>
                  r.group[accountField] &&
                  !missingGroup(accountField, r.group[accountField]) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => go('people', { user_id: r.group[accountField] })}
                    >
                      行为轨迹
                    </Button>
                  )
              : undefined
        }
      />
    </Panel>
  );
}
function Series({
  data,
  metric,
  grain,
  comparison,
  changeGrain,
  available,
}: {
  data: Row;
  metric: string;
  grain: string;
  comparison: string;
  changeGrain: (s: string) => void;
  available: string[];
}) {
  const [bars, bar] = useState(false);
  const { can } = useApp();
  const current = timeline(
    { rows: data.rows, range: data.range, partial: data.partial },
    grain,
    metric,
  );
  const previous = data.previous_period ? timeline(data.previous_period, grain, metric) : undefined;
  const label = metrics[metric];
  return (
    <Panel
      className="bi-trend"
      name={label + '趋势'}
      tools={
        <div className="row">
          <div className="bi-switch">
            {available.map((k) => (
              <button key={k} aria-pressed={grain === k} onClick={() => changeGrain(k)}>
                按{grains[k]}
              </button>
            ))}
          </div>
          <div className="bi-switch">
            <button
              aria-pressed={!bars}
              aria-label="折线图"
              title="折线图"
              onClick={() => bar(false)}
            >
              <ChartSpline size={16} />
            </button>
            <button
              aria-pressed={bars}
              aria-label="柱状图"
              title="柱状图"
              onClick={() => bar(true)}
            >
              <ChartColumn size={16} />
            </button>
          </div>
          {can('export:csv') && (
            <Button
              variant="outline"
              size="sm"
              title="导出趋势 CSV"
              aria-label="导出趋势 CSV"
              disabled={!data.rows.length && !data.previous_period?.rows.length}
              onClick={() =>
                downloadCsv(
                  label + '趋势',
                  Array.from(
                    { length: Math.max(current.length, previous?.length ?? 0) },
                    (_, i) => ({
                      开始时间: current[i]?.from,
                      结束时间: current[i]?.to,
                      [label]: current[i]?.[label],
                      ...(previous && {
                        对比开始时间: previous[i]?.from,
                        对比结束时间: previous[i]?.to,
                        ['对比' + label]: previous[i]?.[label],
                      }),
                    }),
                  ),
                )
              }
            >
              <Download />
            </Button>
          )}
        </div>
      }
    >
      {(data.rows.length >= maxRows || data.previous_period?.rows.length >= maxRows) && (
        <p className="warn">趋势达到 200 个时间点，请切换到更大的时间粒度查看完整变化。</p>
      )}
      {data.rows.length || data.previous_period?.rows.length ? (
        <Trend
          key={comparison}
          rows={current}
          keys={label}
          previous={previous}
          comparisonLabel={comparisons[comparison]}
          style={bars ? 'bar' : 'area'}
          height={239}
        />
      ) : (
        <Empty text="此时段没有匹配数据，请扩大时间范围或调整筛选" />
      )}
      {data.previous_period && (
        <small className="bi-period">
          {comparisons[comparison]}　{display(data.previous_period.range.from)} –{' '}
          {display(data.previous_period.range.to)}
        </small>
      )}
    </Panel>
  );
}
function EventCoverage({
  rows,
  registered,
  labels,
  total,
  partial,
  open,
}: {
  rows: Row[];
  registered: Row;
  labels: Record<string, string>;
  total: number;
  partial: boolean;
  open: (row: Row) => void;
}) {
  const { go } = useApp();
  const [name, focus] = useState('');
  const selected = rows.find((r) => r.group.name === name) ?? rows[0];
  if (!selected) return null;
  const sum = rows.reduce((n, r) => n + r.event_count, 0);
  const unknown = rows.filter((r) => !Object.hasOwn(registered, r.group.name));
  const missing = unknown.reduce((n, r) => n + r.event_count, 0);
  const complete = !partial && rows.length < maxRows && total > 0 && sum === total;
  const ratio = complete ? ((total - missing) * 100) / total : 0;
  return (
    <section className="event-summary">
      <div>
        <div className="between">
          <b>重点事件</b>
          <select
            aria-label="选择重点事件"
            value={selected.group.name}
            onChange={(e) => focus(e.target.value)}
          >
            {rows.map(({ group }) => (
              <option value={group.name} key={group.name}>
                {eventLabel(group.name, labels)}
                {Object.hasOwn(labels, group.name) ? ' · ' + group.name : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="between">
          <span>
            <strong>{display(selected.event_count)}</strong> 次　{display(selected.unique_users)}{' '}
            个标识
          </span>
          <Button variant="ghost" size="sm" onClick={() => open(selected)}>
            查看趋势 <ArrowUpRight />
          </Button>
        </div>
      </div>
      <div>
        <div className="between">
          <b>事件登记</b>
          <Button variant="ghost" size="sm" onClick={() => go('inspection')}>
            查看质量巡检 <ArrowUpRight />
          </Button>
        </div>
        {complete ? (
          <div>
            <div className="between">
              <span>已登记 {shareText(ratio)}</span>
              <span>
                未登记 {display(missing)} 次 · {unknown.length} 种
              </span>
            </div>
            <div className="registration-bar">
              <div style={{ width: ratio + '%' }} />
            </div>
          </div>
        ) : (
          <small>登记占比未知 · 当前分组未覆盖完整时段或全部事件</small>
        )}
      </div>
    </section>
  );
}
function IdentityBreakdown({ totals, partial }: { totals: Row; partial: boolean }) {
  const { accounts, anonymous_devices, sessions, unidentified_events } = totals.identities;
  const groups = [
    ['账号标识', accounts],
    ['匿名设备', anonymous_devices],
    ['仅会话', sessions],
  ] as const;
  return (
    <section className="bi-identities" aria-label="去重标识构成">
      <div>
        <b>去重标识构成</b>
        <div className="bi-stack" aria-hidden="true">
          {groups.map(([label, n]) => (
            <i key={label} style={{ flex: n }} />
          ))}
        </div>
      </div>
      <dl>
        {[...groups, ['无身份事件', unidentified_events]].map(([label, n]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{display(n)}</dd>
          </div>
        ))}
      </dl>
      <small>
        {partial && '仅含保留期内的数据。'}
        已排除标记为自动化、测试或内部的流量。按账号、设备、会话依次识别，同一账号跨设备只计一次。无身份事件不计入去重和平均值。未绑定设备可能重复，无法推断真人数。
      </small>
    </section>
  );
}
export function BiReport({
  value,
  labels,
  home = false,
  registered,
  grainOptions,
  onGrain,
  onMetric,
  onGroup,
  refreshKey,
}: {
  value: Row;
  labels: Record<string, string>;
  home?: boolean;
  registered?: Row;
  grainOptions: string[];
  onGrain: (v: string) => void;
  onMetric: (v: string) => void;
  onGroup: (row: Row, dims: string[]) => void;
  refreshKey: number;
}) {
  const { go } = useApp();
  const [split, setSplit] = useState('service');
  const { report, breakdown, grain, dims, detail } = useReport(
    value,
    home ? split : undefined,
    refreshKey,
  );
  const metric = value.metric;
  return (
    <Result value={report}>
      {({ totals, prior, series, groups, partial, previousPartial }) => {
        const compare = partial || previousPartial ? '' : value.compare;
        const trend =
          !compare && series.previous_period ? { ...series, previous_period: undefined } : series;
        const cards = basic.map((id, i) => ({
          id,
          Icon: [MousePointerClick, Users, Repeat2][i],
          label: metrics[id],
          amount: metricValue(totals, id),
          last: metricValue(prior, id),
        }));
        if (!basic.includes(metric))
          cards.unshift({
            id: metric,
            Icon: Layers,
            label: metrics[metric],
            amount: metricValue(totals, metric),
            last: metricValue(prior, metric),
          });
        return (
          <>
            {previousPartial && (
              <p className="bi-notice">
                <Info size={15} aria-hidden="true" />
                对比期超出数据保留范围，已隐藏跨期对比。
              </p>
            )}
            {!home && (
              <div className="bi-result">
                <h2>查询结果</h2>
                <small>
                  {value.event_name
                    ? eventLabel(value.event_name, labels)
                    : value.kind === 'event'
                      ? '全部事件'
                      : '全部异常'}{' '}
                  · {report.isFetching ? '正在查询' : '条件已自动应用'} ·{' '}
                  {value.time_field === 'occurred_at' ? '发生时间' : '接收时间'}
                </small>
              </div>
            )}
            <div className="bi-metrics">
              {cards.map(({ id, label, Icon, amount, last }, i) => (
                <button
                  className="bi-kpi"
                  key={id}
                  aria-pressed={metric === id}
                  onClick={() => onMetric(id)}
                  title={'查看' + label + '趋势'}
                >
                  <span>
                    <Icon size={16} style={{ color: colors[i] }} />
                    {label}
                  </span>
                  <strong>{display(amount)}</strong>
                  <Spark
                    metric={id}
                    rows={timeline(series, grain, id).map((r) => ({ [id]: r[label] }))}
                  />
                  <small>
                    {compare ? (
                      <>
                        {comparisons[compare]} <Difference now={amount} prior={last} />
                      </>
                    ) : (
                      ([
                        '排除已标记的自动化、测试和内部流量',
                        '整个时段内去重',
                        '有身份事件数 / 去重标识数',
                      ][basic.indexOf(id)] ?? '按所选属性计算')
                    )}
                  </small>
                </button>
              ))}
              {home && (
                <button className="bi-kpi" onClick={() => go('analytics')}>
                  <span>
                    <Layers style={{ color: colors[3] }} size={16} />
                    活跃事件种类
                  </span>
                  <strong>
                    {groups.rows.length}
                    {groups.rows.length >= maxRows && '+'}
                  </strong>
                  <small>
                    进入事件分析 <ChevronRight size={14} />
                  </small>
                </button>
              )}
            </div>
            {totals?.identities && <IdentityBreakdown totals={totals} partial={partial} />}
            {dims.includes('page_url') && <UrlGaps data={groups} />}
            <ChangeReview
              data={groups}
              dims={dims}
              labels={labels}
              metric={metric}
              compare={compare}
              current={metricValue(totals, metric)}
              previous={metricValue(prior, metric)}
              open={(row) => onGroup(row, dims)}
            />
            <div className={home ? 'bi-pair' : 'bi-single'}>
              <Series
                data={trend}
                metric={metric}
                grain={grain}
                comparison={compare}
                changeGrain={onGrain}
                available={grainOptions}
              />
              {home && (
                <Panel
                  name="事件构成"
                  className="bi-share"
                  tools={
                    <select
                      aria-label="构成维度"
                      value={split}
                      onChange={(e) => setSplit(e.target.value)}
                    >
                      {[
                        'service',
                        'release',
                        'source',
                        'ctx.platform',
                        'ctx.browser',
                        'ctx.country',
                        'ctx.utm_source',
                      ].map((k) => (
                        <option key={k} value={k}>
                          按{dimensions[k]}
                        </option>
                      ))}
                    </select>
                  }
                >
                  <Result value={breakdown}>
                    {(d) => (
                      <Split
                        rows={d.rows}
                        dimension={split}
                        choose={(raw) =>
                          go('analytics', {
                            tab: 'query',
                            conditions: [{ field: split, op: 'eq', value: raw }],
                            compare,
                            report: { time_field: value.time_field },
                          })
                        }
                      />
                    )}
                  </Result>
                </Panel>
              )}
            </div>
            {home && registered && (
              <EventCoverage
                rows={groups.rows}
                registered={registered}
                labels={labels}
                total={totals?.event_count}
                partial={partial}
                open={(row) => onGroup(row, dims)}
              />
            )}
            {home && <Geography refreshKey={refreshKey} timeField={value.time_field} />}
            <Groups
              key={dims.join('|')}
              query={detail}
              data={groups}
              home={home}
              metric={metric}
              dims={dims}
              labels={labels}
              compare={compare}
              open={(row) => onGroup(row, dims)}
            />
          </>
        );
      }}
    </Result>
  );
}
