import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { Button, Empty, Panel, Result, useApp } from './common';
import { display, type Row } from './model';
import { getLocale } from './i18n';
import { maxRows } from './bi-data';

const levels = ['国家或地区', '省州', '城市'];
const fields = ['ctx.country', 'ctx.region', 'ctx.city'];
const browser = { field: 'source', op: 'eq', value: 'browser' };

function location(parts: (string | undefined)[]) {
  const [country, ...rest] = parts;
  const label =
    country && /^[A-Z]{2}$/.test(country)
      ? new Intl.DisplayNames(getLocale(), { type: 'region' }).of(country)
      : country;
  return [label, ...rest].filter((v) => v && v !== 'unknown').join(' / ') || '地域未知';
}

export function VisitGeography({ data }: { data: Row }) {
  if (!data.first && !data.latest) return <small>所选时段内没有浏览器访问记录</small>;
  return (
    <section className="event-summary" aria-label="所选时段内的浏览器访问地域">
      {['first', 'latest'].map((key) => {
        const visit = data[key];
        return (
          <div key={key}>
            <small>{key === 'first' ? '首次访问' : '最近访问'} · 所选时段内</small>
            <b>{location([visit?.country, visit?.region, visit?.city])}</b>
            <small>{display(visit?.occurred_at)}</small>
          </div>
        );
      })}
    </section>
  );
}

export function Geography({ refreshKey, timeField }: { refreshKey: number; timeField: string }) {
  const { session, project, scope, range, request, go } = useApp();
  const [level, select] = useState(0);
  const [showSources, toggleSources] = useState(false);
  const group_by = fields.slice(0, level + 1);
  const body = {
    ...scope,
    ...range,
    time_field: timeField,
    kind: 'event',
    metric: 'unique_users',
    filters: [browser],
    group_by,
    limit: maxRows,
  };
  const query = useQuery<Row>({
    queryKey: [session.id, project.id, 'analytics/query', body, refreshKey],
    queryFn: ({ signal }) => request('analytics/query', {}, 'POST', body, undefined, signal),
  });
  return (
    <Panel
      name="用户地域分布"
      note="浏览器业务事件在各地区内按标识去重。同一标识可出现在多个地区，请勿直接相加。"
      tools={
        <div className="bi-switch" role="group" aria-label="地域层级">
          {levels.map((name, i) => (
            <button type="button" key={name} aria-pressed={level === i} onClick={() => select(i)}>
              {name}
            </button>
          ))}
        </div>
      }
    >
      <Result value={query}>
        {(data) => {
          const rows: Row[] = data.rows;
          if (!rows.length) return <Empty text="当前范围没有浏览器事件" />;
          const field = fields[level]!;
          const known: Row[] = [];
          let missing = 0;
          for (const row of rows) {
            if (row.group[field] && row.group[field] !== 'unknown') known.push(row);
            else missing += row.event_count;
          }
          const top = known.filter((r) => r.unique_users > 0).slice(0, 10);
          const limited = rows.length >= maxRows;
          const total = rows.reduce((n, row) => n + row.event_count, 0);
          return (
            <>
              {top.length ? (
                <div className="geo-rank">
                  {top.map(({ group, unique_users }, index) => {
                    const values = group_by.map((field) => group[field]);
                    const label = location(values);
                    return (
                      <button
                        type="button"
                        key={JSON.stringify(values)}
                        aria-label={'分析地域 ' + label}
                        onClick={() =>
                          go('analytics', {
                            tab: 'query',
                            metric: body.metric,
                            report: { time_field: timeField },
                            conditions: [
                              browser,
                              ...group_by.map((field, i) => ({
                                field,
                                op: 'eq',
                                value: values[i] === 'unknown' ? null : values[i],
                              })),
                            ],
                          })
                        }
                      >
                        <small>{index + 1}</small>
                        <span>{label}</span>
                        <span className="geo-track">
                          <i style={{ width: (100 * unique_users) / top[0]!.unique_users + '%' }} />
                        </span>
                        <b>{display(unique_users)} 个标识</b>
                        <ArrowUpRight size={15} />
                      </button>
                    );
                  })}
                </div>
              ) : (
                <Empty
                  text={
                    known.length
                      ? '已记录地域，缺少可识别的用户信息'
                      : '暂无可排名的' + levels[level] + '数据'
                  }
                />
              )}
              <div className="between">
                <small>
                  {limited
                    ? '仅统计返回的前 ' + maxRows + ' 组 · '
                    : total
                      ? levels[level] +
                        '覆盖率 ' +
                        display((total - missing) / total, 'coverage_rate') +
                        ' · '
                      : ''}
                  缺少{levels[level]}的事件 {display(missing)} 条
                </small>
                <Button
                  size="sm"
                  variant="outline"
                  aria-expanded={showSources}
                  onClick={() => toggleSources(!showSources)}
                >
                  {showSources ? '收起解析来源' : '查看解析来源'}
                </Button>
              </div>
              {(showSources || missing > 0) && (
                <GeographySources
                  expanded={showSources}
                  refreshKey={refreshKey}
                  timeField={timeField}
                />
              )}
              {missing > 0 && (
                <Button size="sm" variant="ghost" onClick={() => go('inspection')}>
                  排查地域缺失 <ArrowUpRight />
                </Button>
              )}
            </>
          );
        }}
      </Result>
    </Panel>
  );
}

const reasons: Record<string, string> = {
  conflict: '地域信息冲突',
  missing_ip: '缺少客户端地址',
  not_configured: '未配置解析库',
  no_match: '地址未命中',
  resolver_error: '解析异常',
};
function GeographySources({
  refreshKey,
  expanded,
  timeField,
}: {
  refreshKey: number;
  expanded: boolean;
  timeField: string;
}) {
  const { session, project, scope, range, request } = useApp();
  const field = 'ctx.geo_resolution';
  const body = {
    ...scope,
    ...range,
    time_field: timeField,
    kind: 'event',
    filters: [browser],
    metric: 'count',
    group_by: [field],
    limit: maxRows,
  };
  const query = useQuery<Row>({
    queryKey: [session.id, project.id, 'analytics/query', body, refreshKey],
    queryFn: ({ signal }) => request('analytics/query', {}, 'POST', body, undefined, signal),
  });
  return (
    <Result value={query}>
      {({ rows }) => {
        const sources: Record<string, number> = {};
        let attempted = 0;
        for (const row of rows) {
          const value = row.group[field];
          const code =
            value === 'mmdb' ||
            value === 'proxy' ||
            value === 'reported' ||
            Object.hasOwn(reasons, value)
              ? value
              : 'unmarked';
          sources[code] = (sources[code] ?? 0) + row.event_count;
          if (code !== 'reported' && code !== 'unmarked') attempted += row.event_count;
        }
        if (!expanded)
          return (
            <small>
              {[
                ...Object.entries(reasons).map(([key, label]) =>
                  sources[key] ? label + ' ' + display(sources[key]) + ' 条' : null,
                ),
                sources.unmarked ? '历史或未标记 ' + display(sources.unmarked) + ' 条' : null,
              ]
                .filter(Boolean)
                .join(' · ') || '部分记录仅有上级地域信息'}
            </small>
          );
        const resolved = (sources.proxy ?? 0) + (sources.mmdb ?? 0);
        return (
          <section className="geo-quality" aria-label="地域解析来源">
            <b>
              地域自动解析成功率　{display(attempted ? resolved / attempted : null, 'success_rate')}
            </b>
            <small>
              {attempted
                ? display(resolved) + ' / ' + display(attempted) + ' 条自动解析事件'
                : '暂无需要自动解析且有结果标记的记录'}
              {' · '}按当前时间和服务范围内的浏览器业务事件统计
            </small>
            <SourceDetails sources={sources} />
          </section>
        );
      }}
    </Result>
  );
}

export function GeographyQuality({ data }: { data: Row }) {
  if (!data.browser_events) return <small>样本中没有浏览器事件，暂无地域解析结果</small>;
  const { sources } = data;
  return (
    <section className="geo-quality" aria-label="地域解析">
      <div className="between">
        <b>地域自动解析成功率　{display(data.success_rate, 'success_rate')}</b>
        <small>
          {data.attempted
            ? display(data.resolved) + ' / ' + display(data.attempted) + ' 条自动解析事件'
            : '暂无需要自动解析且有结果标记的记录'}
        </small>
      </div>
      <div className="row">
        <span>浏览器事件 {display(data.browser_events)} 条</span>
        {['country', 'region', 'city'].map((key, i) => (
          <span key={key}>
            {levels[i]}覆盖率 {display(data[key] / data.browser_events, 'coverage_rate')}
          </span>
        ))}
      </div>
      <SourceDetails sources={sources} />
    </section>
  );
}

function SourceDetails({ sources }: { sources: Record<string, number> }) {
  return (
    <>
      <div className="metric-shelf">
        {Object.entries({
          proxy: '可信代理',
          mmdb: '本地解析',
          reported: '业务自报',
          unmarked: '未标记',
          ...reasons,
        }).map(
          ([key, name]) =>
            sources[key] > 0 && (
              <span key={key} data-warn={key in reasons}>
                {name} {display(sources[key])} 条
              </span>
            ),
        )}
      </div>
      <small>以获得国家或地区代码为成功。业务自报和未标记记录不计入自动解析率。</small>
      {sources.unmarked > 0 && (
        <small>未标记记录无法判断解析来源，请检查新事件的 geo_resolution 和采集器版本。</small>
      )}
      {sources.conflict > 0 && (
        <small>请核对业务上报、代理和本地解析中的省州及城市是否一致。</small>
      )}
      {sources.missing_ip > 0 && <small>检查可信代理配置和客户端地址转发链。</small>}
      {sources.not_configured > 0 && (
        <small>请核对采集器的 TELEMETRY_GEOIP_DB_PATH 和 City 库挂载，或由可信代理提供地域。</small>
      )}
      {(sources.no_match > 0 || sources.resolver_error > 0) && (
        <small>检查出口是否为公网地址，并核对 GeoIP 数据库版本与可读性。</small>
      )}
    </>
  );
}
