import { FlowReport } from './flow-report';
import { SavePanel } from './report-tools';
import { DefinitionEditor } from './definition-editor';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  client,
  DataTable,
  Drawer,
  Failure,
  Filters,
  Input,
  Panel,
  Result,
  Tabs,
  useApp,
} from './common';
import { display, pick, type Row } from './model';
import { downloadCsv } from './bi-data';
import {
  elapsed,
  rate,
  states,
  PageRows,
  anonymousEstimate,
  PageNumbers,
  GoalRows,
  JourneyRows,
} from './operating-report';
import './styles/operating.css';

function Publication({ reload }: { reload: () => Promise<unknown> }) {
  const { project, environment, request, go, scope, range, session } = useApp();
  const [version, inspect] = useState<number>();
  const path = 'admin/projects/' + project.id + '/definitions';
  const result = useQuery({
    queryKey: [session.id, project.id, path, environment],
    queryFn: async ({ signal }) => {
      const items: Row[] = [];
      let cursor: string | undefined;
      let revision: number;
      do {
        const data = await request(
          path,
          { limit: 100, cursor },
          'GET',
          undefined,
          undefined,
          signal,
        );
        items.push(...data.items.filter((item: Row) => item.environment === environment));
        revision = data.revision;
        cursor = data.next_cursor;
      } while (cursor);
      return { items, revision };
    },
  });
  const revision = result.data?.revision;
  const preview = useQuery<Row>({
    enabled: !!version && !!revision,
    queryKey: [session.id, project.id, 'definition-preview', scope, range, revision, version],
    queryFn: ({ signal }) =>
      request(
        'analytics/preview',
        {},
        'POST',
        { ...scope, ...range, version, expected_revision: revision },
        undefined,
        signal,
      ),
  });
  const [draft, edit] = useState<string>();
  const [busy, set] = useState(false);
  const [error, fail] = useState<unknown>();
  async function submit(revision: number, version?: number) {
    set(true);
    fail(undefined);
    try {
      const body = version ? {} : JSON.parse(draft!);
      await request(
        path + (version ? '/' + version + '/publish' : ''),
        {},
        'POST',
        {
          ...body,
          environment: version ? undefined : environment,
          expected_revision: revision,
        },
        revision,
      );
      edit(undefined);
      inspect(undefined);
      await reload();
      await result.refetch();
    } catch (e) {
      fail(e);
    } finally {
      set(false);
    }
  }
  function copy(r: Row) {
    edit(
      JSON.stringify(
        pick(
          r,
          'time_zone route_property pages actions goals timeout_seconds grace_seconds engaged_seconds min_coverage',
        ),
        null,
        2,
      ),
    );
  }
  return (
    <Result value={result}>
      {(d) => {
        const items = d.items;
        const active = items.find((r: Row) => r.published_at);
        return (
          <>
            <div className="row">
              <Button variant="outline" onClick={() => go('governance')}>
                配置浏览与离页事件
              </Button>
              <Button onClick={() => copy(active ?? { pages: [], actions: {}, goals: [] })}>
                新建草稿
              </Button>
            </div>
            <small>
              目录按环境发布。动态页面需添加公开内容标识和名称。未配置迟到宽限时不推断会话超时。
            </small>
            {draft !== undefined && (
              <>
                <DefinitionEditor value={draft} change={edit} />
                <Button disabled={busy} onClick={() => void submit(d.revision)}>
                  保存草稿
                </Button>
              </>
            )}
            {error != null && <Failure error={error} />}
            {items.map((r: Row) => (
              <details key={r.version}>
                <summary>
                  V{r.version} · {r.published_at ? '已发布' : '草稿'} · {r.pages.length} 个页面 ·{' '}
                  {r.goals.length} 项目标 · {display(r.published_at ?? r.created_at)}
                </summary>
                <pre>{JSON.stringify(r, null, 2)}</pre>
                <Button variant="outline" onClick={() => copy(r)}>
                  复制为草稿
                </Button>
                {!r.published_at && r.version > (active?.version ?? 0) && (
                  <>
                    <div className="row">
                      <Button variant="outline" onClick={() => inspect(r.version)}>
                        按当前范围试算
                      </Button>
                      <Button disabled={busy} onClick={() => void submit(d.revision, r.version)}>
                        发布 V{r.version}
                      </Button>
                    </div>
                    {version === r.version && (
                      <Result value={preview}>
                        {(data) => (
                          <>
                            <p>
                              当前版本引用 · 我的报告 {data.references.reports} 份，其中订阅{' '}
                              {data.references.subscriptions} 份 · 我的看板面板{' '}
                              {data.references.panels ?? '未知'} 个。已保存引用不会自动更新。
                            </p>
                            <DataTable
                              rows={[data.active, data.candidate].map((x) => ({
                                version: x.version,
                                views: x.totals.values.views,
                                coverage: rate(x.totals.quality.coverage),
                                goals: x.goals.length,
                                accounts: x.growth.registered_accounts ?? '未配置',
                              }))}
                              cols="version views coverage goals accounts"
                              headers={{
                                version: '口径版本',
                                views: '浏览',
                                coverage: '时长覆盖',
                                goals: '目标',
                                accounts: '注册',
                              }}
                            />
                            {[data.active, data.candidate].map((x) => (
                              <details key={x.version}>
                                <summary>V{x.version} · 目标、收入与队列明细</summary>
                                <GoalRows data={{ rows: x.goals, growth: x.growth }} />
                              </details>
                            ))}
                          </>
                        )}
                      </Result>
                    )}
                  </>
                )}
              </details>
            ))}
          </>
        );
      }}
    </Result>
  );
}

const headings: Record<string, string> = {
  pages: '页面表现',
  indicators: '经营目标',
  visitors: '访问用户',
  visits: '逐次浏览',
  journey: '行为旅程',
  inventory: '数据盘点',
};
const inventorySheets: Record<string, string> = {
  events: '事件清单',
  metrics: '指标清单',
  differences: '差异清单',
};
function InventoryReport({ data }: { data: Row }) {
  const { go, can } = useApp();
  const [selected, choose] = useState<Row>();
  const title = inventorySheets[data.sheet]!;
  return (
    <>
      <div className="between">
        <Tabs
          values={Object.values(inventorySheets)}
          current={title}
          change={(label) =>
            go('inventory', {
              sheet: Object.keys(inventorySheets).find((key) => inventorySheets[key] === label),
            })
          }
        />
        {can('export:csv') && (
          <Button
            variant="outline"
            disabled={!data.rows.length}
            onClick={() =>
              downloadCsv(
                title,
                data.rows.map((row: Row) => ({
                  ...data.range,
                  as_of: data.as_of,
                  definition_version: data.definition_version,
                  time_field: data.time_field,
                  services: data.services,
                  signals: data.signals,
                  ...row,
                })),
              )
            }
          >
            导出本页
          </Button>
        )}
      </div>
      <small>
        V{data.definition_version} · {data.time_field === 'occurred_at' ? '发生时间' : '接收时间'} ·
        快照 {display(data.as_of)} · 授权服务 {data.services.join('、')} · 信号{' '}
        {data.signals.join('、')} · 实收 {data.observed} 条 · 本清单 {data.total} 项
      </small>
      {data.sheet === 'metrics' ? (
        <>
          <p>输入数按实收记录计算。去重、配对和观察窗口后的结果请在对应报告查看。</p>
          <DataTable
            rows={data.rows}
            cols="label key formula source service inputs owner report"
            headers={{
              label: '指标',
              key: '标识',
              formula: '计算规则',
              source: '来源事件',
              service: '权威服务',
              inputs: '输入记录',
              owner: '负责人',
              report: '使用位置',
            }}
          />
        </>
      ) : data.sheet === 'differences' ? (
        <>
          <p>同一条记录可有多项差异。缺负责人和未收到按定义计数，其余按记录计数。</p>
          <DataTable
            rows={data.rows}
            cols="name service source release issue affected owner verify"
            headers={{ issue: '差异', affected: '涉及数量', owner: '负责人', verify: '复核方式' }}
          />
        </>
      ) : (
        <>
          <p>含未触发的登记事件。选择事件查看字段完整性。</p>
          <DataTable
            rows={data.rows}
            cols="label name kind service source release count registered page_role with_view with_session sampled"
            headers={{
              label: '名称',
              registered: '已登记',
              page_role: '页面角色',
              with_view: '含浏览标识',
              with_session: '含会话',
              sampled: '采样记录',
            }}
            open={choose}
          />{' '}
        </>
      )}
      {selected && (
        <Drawer name={selected.label} close={() => choose(undefined)}>
          <small>
            {selected.service} · {selected.owner ?? '未知负责人'} ·{' '}
            {display(selected.first_received_at)} 至 {display(selected.last_received_at)}
          </small>
          <p>
            账号 {selected.with_account} · 设备 {selected.with_device} · 标签 {selected.with_tab} ·
            路径 {selected.with_route} · 页面键 {selected.with_page} · 内容标识{' '}
            {selected.with_content} · 匹配目录 {selected.resolved_pages} · 匹配具体内容{' '}
            {selected.resolved_content} · 时长 {selected.with_duration} · 收发相差超过 60 秒{' '}
            {selected.late_60s}
          </p>
          <DataTable
            rows={selected.fields}
            cols="name present missing types"
            headers={{ name: '属性', present: '有值', missing: '缺失', types: '类型' }}
          />
          {selected.kind !== 'log' && (
            <Button
              onClick={() =>
                go('analytics', {
                  event_name: selected.name,
                  report: { kind: selected.kind, time_field: data.time_field },
                  conditions: ['service', 'source', 'release']
                    .filter((field) => selected[field])
                    .map((field) => ({ field, op: 'eq', value: selected[field] })),
                })
              }
            >
              查看业务趋势
            </Button>
          )}
        </Drawer>
      )}
    </>
  );
}
function PageName({ row, revision, close }: { row: Row; revision: number; close: () => void }) {
  const { project, environment, request, session, notify, can } = useApp();
  const [name, change] = useState<string>(row.custom_name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<unknown>();
  async function save(label: string | null) {
    setBusy(true);
    fail(undefined);
    try {
      await request(
        'admin/projects/' + project.id + '/page-names',
        {},
        'POST',
        { environment, page_url: row.page_url, label, expected_revision: revision },
        revision,
      );
      await client.invalidateQueries({ queryKey: [session.id, project.id, 'analytics/pages'] });
      close();
      notify(label ? '显示名称已保存' : '已恢复自动名称');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p>
        采集标题 · {row.observed_title ?? '未采集'}
        {row.custom_name && '　运营名称 · ' + row.custom_name}
      </p>
      {can('admin:control') && (
        <>
          <div className="row">
            <Input
              aria-label="页面显示名称"
              placeholder="页面显示名称"
              maxLength={128}
              value={name}
              onChange={(e) => change(e.target.value)}
            />
            <Button
              disabled={busy || !name.trim() || name.trim() === row.custom_name}
              onClick={() => void save(name.trim())}
            >
              保存名称
            </Button>
            {row.custom_name && (
              <Button variant="outline" disabled={busy} onClick={() => void save(null)}>
                恢复自动名称
              </Button>
            )}
          </div>
          <small>名称仅用于当前项目和环境中的这个 URL，原始标题保持不变。</small>
        </>
      )}
      {error != null && <Failure error={error} />}
    </>
  );
}
function Results({ data, report, body }: { data: Row; report: string; body: Row }) {
  const { can, go, request, notify } = useApp();
  const [selected, choose] = useState<Row>();
  const [interval, change] = useState('');
  const [busy, set] = useState(false);
  const detail = can('read:journeys');
  const aggregate = report === 'pages' || report === 'indicators';
  const version = { definition_version: data.definition_version };
  const { page_key, content_id, page_url, mapping, channel } = body;
  const filter = { page_key, content_id, page_url, mapping, channel, ...version };
  const selection = selected && {
    ...filter,
    page_key: selected.page_key,
    mapping: selected.mapping ?? mapping,
    ...(body.group_by === 'content' && {
      content_id: selected.content_id,
      page_url: selected.page_url ?? page_url,
    }),
  };
  async function save() {
    set(true);
    try {
      const job = await request(
        'analytics/' + report,
        { async: true, interval_seconds: interval },
        'POST',
        { ...body, ...version },
      );
      go('jobs', { id: job.id });
    } catch (e) {
      notify(String(e));
    } finally {
      set(false);
    }
  }
  if (report === 'inventory') return <InventoryReport data={data} />;
  return (
    <>
      <div className="between">
        <small>
          发生时间 · V{data.definition_version} · 快照 {display(data.as_of)} · 共 {data.total} 项
        </small>
        {aggregate && (
          <div className="row">
            {(report === 'pages' || !!data.definition_version) && (
              <SavePanel
                panel={{
                  metric: report,
                  title: headings[report],
                  operating: { ...filter, group_by: body.group_by, goal: body.goal },
                }}
              />
            )}
            <select aria-label="报告周期" value={interval} onChange={(e) => change(e.target.value)}>
              <option value="">单次</option>
              <option value="3600">每小时</option>
              <option value="86400">每天</option>
              <option value="604800">每周</option>
            </select>
            <Button variant="outline" disabled={busy} onClick={() => void save()}>
              {interval ? '订阅报告' : '保存报告'}
            </Button>
            {can('export:csv') && (
              <Button
                variant="outline"
                disabled={!data.rows.length}
                onClick={() =>
                  downloadCsv(
                    report,
                    data.rows.map((r: Row) => ({
                      ...version,
                      ...data.range,
                      ...r,
                      ...r.values,
                      ...r.quality,
                    })),
                  )
                }
              >
                导出本页
              </Button>
            )}
          </div>
        )}
      </div>
      {aggregate && <PageNumbers data={data} />}
      {aggregate && data.watermark === null && (
        <small>未设迟到宽限，超时与依赖超时的指标暂不可判定。</small>
      )}
      {report === 'pages' && (
        <>
          <small>
            浏览事件 {data.rules.view.join('、')} · 离页事件 {data.rules.leave.join('、')} ·
            跨窗进入会话 {data.totals.quality.carry_in} · 身份或会话切换{' '}
            {data.totals.quality.interrupted}
          </small>
          <p>按浏览器上报的页面地址和标题自动发现。点击具体页面可查看采集标题与停留明细。</p>
          {data.totals.flow && (
            <details className="flow-panel">
              <summary>所选范围的控件排行、流失与人群路径</summary>
              <FlowReport flow={data.totals.flow} />
            </details>
          )}
          <PageRows data={data} inspect={choose} />
          <small>
            完整样本才计入时长分布。下界 {data.totals.quality.lower_bound} · 未知{' '}
            {data.totals.quality.unknown} · 冲突 {data.totals.quality.conflict} · 未定位内容或页面{' '}
            {data.totals.quality.unresolved}
          </small>
          <small>
            同范围未配对离页有效样本 {data.orphan_leaves.count} · 离页样本 P50{' '}
            {elapsed(data.orphan_leaves.visible_p50_ms)} · 不计入访问时长
            {!!(data.orphan_leaves.unkeyed || data.orphan_leaves.conflicting) && (
              <>
                {' '}
                · 另有配对键缺失 {data.orphan_leaves.unkeyed} 条、同键冲突{' '}
                {data.orphan_leaves.conflicting} 条，均已排除
              </>
            )}
          </small>
          {!!data.orphan_leaves.count && (
            <details>
              <summary>按页面查看未配对样本</summary>
              <DataTable
                rows={data.orphan_leaves.pages}
                cols="label count visible_avg_ms visible_p50_ms visible_p95_ms"
                headers={{
                  label: '离页页面',
                  count: '样本',
                  visible_avg_ms: '平均',
                  visible_p50_ms: 'P50',
                  visible_p95_ms: 'P95',
                }}
                format={(k, r) => (k.endsWith('_ms') ? elapsed(r[k]) : undefined)}
              />
            </details>
          )}
          {selected && (
            <Drawer
              name={selected.label}
              desc={selected.page_url ?? selected.route ?? '未采集具体地址'}
              close={() => choose(undefined)}
            >
              {body.group_by === 'content' && selected.page_url && data.revision && (
                <PageName
                  key={selected.page_url}
                  row={selected}
                  revision={data.revision}
                  close={() => choose(undefined)}
                />
              )}
              <PageNumbers data={{ ...data, totals: selected }} />
              <div className="row">
                {body.group_by !== 'content' && (
                  <Button
                    onClick={() =>
                      go('pages', {
                        ...selection,
                        group_by: 'content',
                      })
                    }
                  >
                    查看具体内容
                  </Button>
                )}
                <Button
                  variant="outline"
                  onClick={() =>
                    go('indicators', {
                      ...selection,
                    })
                  }
                >
                  查看转化
                </Button>
                {detail && (
                  <Button
                    variant="outline"
                    onClick={() =>
                      go('visitors', {
                        ...selection,
                      })
                    }
                  >
                    访问用户
                  </Button>
                )}
              </div>
              <h3>按时长证据查看浏览</h3>
              <div className="metric-shelf">
                {['complete', 'interrupted', 'lower_bound', 'unknown', 'conflict'].map((status) => (
                  <button
                    key={status}
                    disabled={!detail || !selected.quality[status]}
                    onClick={() =>
                      go('visitors', {
                        ...selection,
                        view: 'visits',
                        status,
                      })
                    }
                  >
                    {states[status]} · {selected.quality[status]}
                  </button>
                ))}
              </div>
              {!detail && <small>查看逐次浏览需开通用户旅程权限。</small>}
              <p>
                可见合计 {elapsed(selected.values.visible_sum_ms)} · 平均{' '}
                {elapsed(selected.values.visible_avg_ms)} · 末页占比{' '}
                {rate(selected.values.last_share)}
              </p>
              <p>
                控件曝光后点击率 {rate(selected.values.element_ctr)} · {selected.values.clicked} /{' '}
                {selected.values.exposed} 个浏览与控件组合 · 无曝光点击 {selected.values.unexposed}{' '}
                次 · 存在连点或无响应信号 {selected.values.friction} 次浏览
              </p>
              <FlowReport flow={selected.flow} />
              {!!selected.vitals.length && (
                <>
                  <h3>页面性能 · 每次浏览取最后上报值</h3>
                  <DataTable
                    rows={selected.vitals}
                    cols="metric samples coverage p75"
                    headers={{
                      metric: '指标',
                      samples: '样本浏览',
                      coverage: '覆盖率',
                      p75: 'P75',
                    }}
                    format={(k, r) =>
                      k === 'coverage'
                        ? rate(r.coverage)
                        : k === 'p75'
                          ? Number(r.p75.toFixed(4)) + (r.unit === 'ms' ? ' ms' : '')
                          : undefined
                    }
                  />
                </>
              )}
              {['predecessors', 'successors'].map((k) => (
                <section key={k}>
                  <h3>同标签页{k === 'successors' ? '去向' : '来源'}</h3>
                  <DataTable
                    rows={selected[k]}
                    cols="label count share coverage"
                    headers={{
                      label: k === 'successors' ? '后继页面' : '前序页面',
                      count: '次数',
                      share: '已知中占比',
                      coverage: '全部中占比',
                    }}
                    format={(key, r) =>
                      ['share', 'coverage'].includes(key) ? rate(r[key]) : undefined
                    }
                  />
                </section>
              ))}
            </Drawer>
          )}
        </>
      )}
      {report === 'indicators' && (
        <>
          <GoalRows
            data={data}
            drill={detail ? (f) => go('visitors', { ...filter, ...f, view: 'visits' }) : undefined}
          />
          <h3>浏览来源</h3>
          <DataTable
            rows={data.channels}
            cols="channel views visitors anonymous_visitor_estimate sessions"
            headers={{
              channel: 'UTM 来源',
              views: '浏览',
              visitors: '访客数',
              anonymous_visitor_estimate: '匿名访客估算',
              sessions: '会话',
            }}
            format={(key, row) =>
              key === 'anonymous_visitor_estimate' ? anonymousEstimate(row) : undefined
            }
            open={(r) => r.channel && go('indicators', { ...filter, channel: r.channel })}
          />
        </>
      )}
      {report === 'visitors' && (
        <DataTable
          rows={data.rows.map((r: Row) => ({ ...r, ...r.values }))}
          cols="subject_ref identity sessions views last_page last_at last_activity channel last_result visible_sum_ms"
          headers={{
            subject_ref: '访客代号',
            identity: '识别方式',
            sessions: '会话',
            views: '浏览',
            last_page: '最近页面',
            last_at: '最近进入',
            last_activity: '最近活动',
            channel: '来源',
            last_result: '最近结果',
            visible_sum_ms: '完整可见合计',
          }}
          format={(key, r) =>
            key === 'last_result' && r.last_result
              ? r.last_result.goal + ' · ' + states[r.last_result.status]
              : key === 'subject_ref'
                ? r.subject_ref.slice(0, 12)
                : key === 'identity'
                  ? ({ u: '账号', d: '匿名设备', s: '会话' } as Row)[r.identity]
                  : key === 'visible_sum_ms'
                    ? elapsed(r.visible_sum_ms)
                    : undefined
          }
          open={(r) => go('visitors', { ...version, view: 'journey', subject_ref: r.subject_ref })}
        />
      )}
      {report === 'journey' && (body.user_id || body.subject_ref) && (
        <div className="row">
          <small>
            旅程范围　{display(data.range.from)} 至 {display(data.range.to)}
          </small>
          <Button
            variant="outline"
            size="sm"
            disabled={body.history_window >= 122}
            onClick={() =>
              go('visitors', {
                view: 'journey',
                ...version,
                user_id: body.user_id,
                subject_ref: body.subject_ref,
                history_window: (body.history_window ?? 0) + 1,
              })
            }
          >
            查看此前 30 天
          </Button>
          {body.history_window && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                go('visitors', {
                  view: 'journey',
                  ...version,
                  user_id: body.user_id,
                  subject_ref: body.subject_ref,
                  history_window: body.history_window > 1 ? body.history_window - 1 : undefined,
                })
              }
            >
              返回较新时段
            </Button>
          )}
        </div>
      )}
      {['journey', 'visits'].includes(report) && <JourneyRows data={data} />}
    </>
  );
}
export default function Operating() {
  const { page, scope, range, filters, session, project, can, go, request, pause } = useApp();
  const [publishing, show] = useState(false);
  const [trail, set] = useState<{ id: string; items: string[] }>({ id: '', items: [] });
  const report =
    page === 'visitors' && ['visits', 'journey'].includes(filters.view) ? filters.view : page;
  const { view: _view, board: _board, revision: _revision, index: _index, ...selected } = filters;
  const body = {
    ...scope,
    ...range,
    ...(page === 'pages' && { group_by: 'content' }),
    ...selected,
  };
  const path = 'analytics/' + report;
  const id = JSON.stringify([project.id, session.id, path, body]);
  const items = id === trail.id ? trail.items : [];
  const cursor = items.at(-1);
  const result = useQuery<Row>({
    queryKey: [session.id, project.id, path, body, cursor],
    queryFn: ({ signal }) => request(path, {}, 'POST', { ...body, cursor }, undefined, signal),
  });
  return (
    <Panel
      name={headings[report]}
      tools={
        <div className="row">
          {Object.keys(filters).length > 0 && (
            <Button variant="outline" onClick={() => go(page)}>
              清除条件
            </Button>
          )}
          {page !== 'pages' && (
            <Button variant="outline" onClick={() => go('pages')}>
              页面分析
            </Button>
          )}
          {can('admin:control') && (
            <Button variant="outline" onClick={() => show(true)}>
              口径管理
            </Button>
          )}
        </div>
      }
    >
      {publishing && (
        <Drawer name="页面目录与经营目标" close={() => show(false)}>
          <Publication reload={result.refetch} />
        </Drawer>
      )}
      {page === 'pages' && (
        <Tabs
          values={['页面模板', '具体内容']}
          current={body.group_by === 'content' ? '具体内容' : '页面模板'}
          change={(v) =>
            go(page, { ...selected, group_by: v === '具体内容' ? 'content' : 'template' })
          }
        />
      )}
      {page === 'visitors' && (
        <Filters
          fields={
            can('read:errors') ? 'user_id action release has_error' : 'user_id action release'
          }
          choices={{ has_error: ['true', 'false'] }}
          value={{ ...filters, has_error: filters.has_error?.toString() }}
          apply={(f) => {
            const {
              user_id: _id,
              action: _event,
              release: _ver,
              has_error: _flag,
              ...keep
            } = filters;
            const context = f.user_id
              ? { view: 'journey', definition_version: filters.definition_version }
              : filters.user_id
                ? {}
                : keep;
            go('visitors', {
              ...context,
              ...f,
              has_error: f.has_error ? f.has_error === 'true' : undefined,
            });
          }}
        />
      )}
      {page === 'indicators' && (
        <div className="row">
          {['funnel', 'retention', 'path', 'inspection'].map((k, i) => (
            <Button key={k} size="sm" variant="outline" onClick={() => go(k)}>
              {['漏斗分析', '留存分析', '路径分析', '质量巡检'][i]}
            </Button>
          ))}
        </div>
      )}
      <Result value={result}>
        {(data) => <Results key={id + cursor} data={data} report={report} body={body} />}
      </Result>
      {(items.length > 0 || result.data?.next_cursor) && (
        <div className="pager">
          <Button disabled={!items.length} onClick={() => set({ id, items: items.slice(0, -1) })}>
            上一页
          </Button>{' '}
          第 {items.length + 1} 页{' '}
          <Button
            disabled={!result.data?.next_cursor}
            onClick={() => {
              pause();
              set({ id, items: [...items, result.data!.next_cursor] });
            }}
          >
            下一页
          </Button>
        </div>
      )}
    </Panel>
  );
}
