import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Star,
  GripVertical,
  MoveUp,
  MoveDown,
  Plus,
  Trash2,
  ArrowUpRight,
  Copy,
} from 'lucide-react';
import {
  Choice,
  Button,
  Input,
  Result,
  Failure,
  Empty,
  Panel,
  DataTable,
  client,
  useApp,
  usePage,
  useData,
} from './common';
import { useEditor, Fields, compact } from './editor';
import { Trend } from './charts';
import { FormulaResult } from './report-formula';
import { ShareBoard } from './report-tools';
import { reportQueries, metrics, timeline, comparisons, groupLabel, metricValue } from './bi-data';
import { display, interval, period, signals, title, type Row } from './model';

const monitorMetrics = [
  'event_count',
  'error_count',
  'affected_users',
  'error_rate',
  'span_count',
  'span_error_count',
  'p50_ms',
  'p95_ms',
  'p99_ms',
];
function monitor(p: Row) {
  return monitorMetrics.includes(p.metric);
}
function panelName(p: Row) {
  return p.title || title(p.metric);
}
function duration(minutes: number) {
  return minutes % 1440 === 0
    ? minutes / 1440 + ' 天'
    : minutes % 60 === 0
      ? minutes / 60 + ' 小时'
      : minutes + ' 分钟';
}
function checkBoard(v: Row) {
  const business = v.panels.filter((p: Row) => !monitor(p));
  if (!v.name?.trim()) throw new Error('请输入看板名称');
  if (!v.panels.length || v.panels.length > 24) throw new Error('看板需要 1 至 24 个面板');
  const max = v.panels.some(monitor) ? 10080 : 43200;
  if (!Number.isInteger(v.minutes) || v.minutes < 1 || v.minutes > max)
    throw new Error('时间范围应为 1 至 ' + max + ' 分钟');
  return compact({
    ...v,
    name: v.name.trim(),
    environment: business.length ? v.environment : undefined,
    panels: v.panels.map((p: Row) => compact({ ...p, title: p.title?.trim() })),
  });
}

function Layout({ value: v, set, initial }: { value: Row; set: (v: Row) => void; initial: Row }) {
  const { project } = useApp();
  const { panels, environment, ...info } = v;
  const [drag, hold] = useState<number>();
  function patch(i: number, fields: Row) {
    set({ ...v, panels: panels.map((p: Row, j: number) => (j === i ? { ...p, ...fields } : p)) });
  }
  function move(index: number, target: number) {
    if (
      index < 0 ||
      target < 0 ||
      index >= panels.length ||
      target >= panels.length ||
      index === target
    )
      return;
    const next = [...panels];
    next.splice(target, 0, ...next.splice(index, 1));
    set({ ...v, panels: next });
  }
  return (
    <>
      <Fields
        value={{ ...info, service: info.service ?? '' }}
        choices={{ service: ['', ...project.services], visibility: ['private', 'project'] }}
        set={(q) => set({ ...q, environment, panels })}
      />
      {info.visibility === 'project' && (
        <p className="warn">项目同事可见指标说明和筛选值。请确认可共享，勿填写个人信息。</p>
      )}
      {environment && <small>业务报告环境 · {environment}</small>}
      <div className="between">
        <b>面板布局 · {panels.length} / 24</b>
        <small>拖动卡片排序，或使用上下移动按钮</small>
      </div>
      <div className="board-grid layout-preview">
        {panels.map((p: Row, i: number) => (
          <div
            key={i}
            draggable
            onDragStart={(e) => {
              hold(i);
              e.dataTransfer.setData('text/plain', String(i));
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragEnd={() => hold(undefined)}
            onDragOver={(e) => {
              if (drag !== undefined) e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag !== undefined) move(drag, i);
              hold(undefined);
            }}
            className={p.width === 2 ? 'wide' : ''}
            style={{ minHeight: Math.round((p.height ?? 244) / 4) }}
          >
            <GripVertical size={15} />
            {i + 1}. {panelName(p)}
          </div>
        ))}
      </div>
      {panels.map((p: Row, i: number) => (
        <div key={i} className="stack formbox">
          <div className="between">
            <b>
              {i + 1}.{' '}
              {monitor(p) ? title(p.metric) : p.metric === 'formula' ? '组合指标' : '事件分析'}
            </b>
            <div className="row">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={'上移面板 ' + (i + 1)}
                disabled={!i}
                onClick={() => move(i, i - 1)}
              >
                <MoveUp />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={'下移面板 ' + (i + 1)}
                disabled={i === panels.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <MoveDown />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={'删除面板 ' + (i + 1)}
                disabled={panels.length === 1}
                onClick={() => set({ ...v, panels: panels.filter((_: Row, j: number) => i !== j) })}
              >
                <Trash2 />
              </Button>
            </div>
          </div>
          <Input
            aria-label={'面板标题 ' + (i + 1)}
            value={p.title ?? ''}
            placeholder={panelName(p)}
            maxLength={80}
            onChange={(e) => patch(i, { title: e.target.value })}
          />
          <div className="row">
            {monitor(p) && (
              <Choice
                translate
                label={'指标 ' + (i + 1)}
                options={monitorMetrics}
                value={p.metric}
                onChange={(metric) => patch(i, { metric })}
              />
            )}
            {p.metric !== 'formula' && (
              <select
                aria-label={'图形 ' + (i + 1)}
                value={p.style}
                onChange={(e) => patch(i, { style: e.target.value })}
              >
                <option value="line">折线图</option>
                <option value="bar">柱状图</option>
              </select>
            )}
            <select
              aria-label={'面板宽度 ' + (i + 1)}
              value={p.width}
              onChange={(e) => patch(i, { width: Number(e.target.value) })}
            >
              <option value="1">半行</option>
              <option value="2">整行</option>
            </select>
          </div>
          {p.metric !== 'formula' && (
            <label>
              图表高度 · {p.height ?? 244} px
              <input
                aria-label={'面板高度 ' + (i + 1)}
                type="range"
                min={160}
                max={540}
                value={p.height ?? 244}
                onChange={(e) => patch(i, { height: Number(e.target.value) })}
              />
            </label>
          )}
          {!monitor(p) && (
            <label>
              指标口径
              <textarea
                value={p.description ?? ''}
                maxLength={400}
                rows={2}
                onChange={(e) => patch(i, { description: e.target.value })}
              />
            </label>
          )}
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        disabled={panels.length >= 24}
        onClick={() => set({ ...v, panels: [...panels, initial] })}
      >
        <Plus />
        添加面板
      </Button>
    </>
  );
}
function BoardPlots({ board }: { board: Row }) {
  const { range, scope, session, project, request, select, go, can } = useApp();
  const d = board.definition;
  const panels: Row[] = d.panels;
  const source = { environment: scope.environment, service: d.service };
  const allowed = signals(project);
  const monitorRange = Date.parse(range.to) - Date.parse(range.from) <= 604800000;
  const valid =
    (!d.environment || d.environment === scope.environment) &&
    (!d.service || project.services.includes(d.service));
  const data = useData(
    'monitoring/overview',
    { ...source, ...range, step: interval(range), signals: allowed },
    valid && monitorRange && !!allowed && panels.some(monitor),
  );
  const catalog = useData(
    'analytics/catalog',
    { environment: scope.environment },
    valid && can('read:events') && panels.some((p) => !monitor(p)),
  );
  const reports = useQuery<Row>({
    queryKey: [session.id, project.id, 'board-reports', board.id, board.version, source, range],
    enabled: valid && can('read:events') && panels.some((p) => !monitor(p)),
    queryFn: async ({ signal }) => {
      const results: Row = {};
      for (const [i, p] of panels.entries()) {
        if (monitor(p)) continue;
        if (signal.aborted) throw signal.reason;
        try {
          if (p.formula)
            results[i] = await request(
              'analytics/model',
              {},
              'POST',
              { ...p.formula, ...source, ...range, model: 'metric' },
              undefined,
              signal,
            );
          else {
            const { detail, grouped, grain, dims } = reportQueries(p.query, range, source);
            const series = await request('analytics/query', {}, 'POST', detail, undefined, signal);
            const groups = await request('analytics/query', {}, 'POST', grouped, undefined, signal);
            results[i] = { series, grain, dims, groups };
          }
        } catch (err) {
          if (signal.aborted) throw err;
          results[i] = { error: err };
        }
      }
      return results;
    },
  });
  if (!valid) return <Empty text="请切换到看板绑定的环境和服务" />;
  const labels = catalog.data?.event_labels ?? {};
  function open(p: Row) {
    select(d.service ?? '');
    go('analytics', {
      tab: p.formula ? 'metric' : 'query',
      formula: p.formula,
      report: p.query,
      unit: p.unit,
      title: p.title,
      description: p.description,
      board: board.id,
      index: panels.indexOf(p),
      revision: board.version,
    });
  }
  return (
    <div className="board-grid">
      {panels.map((p, i) => (
        <Panel
          key={i}
          className={p.width === 2 ? 'wide' : ''}
          name={panelName(p)}
          note={
            p.description ||
            (monitor(p) ? '监控指标' : p.query ? metrics[p.query.metric] : '组合指标')
          }
          tools={
            !monitor(p) && (
              <Button variant="outline" size="sm" onClick={() => open(p)}>
                继续分析
                <ArrowUpRight />
              </Button>
            )
          }
        >
          {monitor(p) ? (
            !monitorRange ? (
              <Empty text="监控指标最长 7 天，请缩短时间范围" />
            ) : !allowed ? (
              <Empty text="无权查看此信号" />
            ) : (
              <Result value={data}>
                {(r) =>
                  Object.hasOwn(r.totals, p.metric) ? (
                    <>
                      <strong className="plot-total">
                        {display(r.totals[p.metric], p.metric)}
                      </strong>
                      <Trend keys={p.metric} rows={r.series} style={p.style} height={p.height} />
                    </>
                  ) : (
                    <Empty text="缺少此信号的读取权限" />
                  )
                }
              </Result>
            )
          ) : (
            <Result value={reports}>
              {(values) => {
                const result = values[i];
                if (result.error) return <Failure error={result.error} />;
                if (p.formula)
                  return (
                    <FormulaResult
                      result={result}
                      formula={p.formula}
                      unit={p.unit}
                      labels={labels}
                    />
                  );
                const { series, grain, groups, dims } = result;
                const metric = p.query.metric;
                const rows = timeline(series, grain, metric);
                return (
                  <>
                    <Trend
                      keys={metrics[metric]}
                      rows={rows}
                      height={p.height}
                      style={p.style}
                      previous={
                        series.previous_period
                          ? timeline(series.previous_period, grain, metric)
                          : undefined
                      }
                      comparisonLabel={comparisons[p.query.compare]}
                    />
                    <div className="board-groups">
                      {groups.rows.slice(0, 5).map((r: Row, j: number) => (
                        <button
                          key={j}
                          onClick={() => {
                            const conditions = dims.map((k: string) => ({
                              field: k,
                              op: 'eq',
                              value: r.group[k],
                            }));
                            const filters = [...(p.query.filters ?? []), ...conditions];
                            select(d.service ?? '');
                            go('analytics', {
                              tab: 'query',
                              report: { ...p.query, filters, group_by: ['name'] },
                            });
                          }}
                          disabled={
                            dims.some((k: string) => r.group[k] === 'unknown') ||
                            (p.query.filters?.length ?? 0) + dims.length > 16
                          }
                        >
                          <span>
                            {dims.map((k: string) => groupLabel(k, r.group[k], labels)).join(' / ')}
                          </span>
                          <b>{display(metricValue(r, metric))}</b>
                        </button>
                      ))}
                    </div>
                    {groups.rows.length > 5 && (
                      <small>仅列前 5 组，点击「继续分析」查看详细排名</small>
                    )}
                    {!groups.rows.length && <small>当前时段没有匹配的事件</small>}
                  </>
                );
              }}
            </Result>
          )}
        </Panel>
      ))}
    </div>
  );
}
export function Boards() {
  const { filters, session, go, service, project, range, zoom, request, notify, environment, can } =
    useApp();
  const { editor, edit } = useEditor();
  const [mode, switchMode] = useState('');
  const [search, find] = useState('');
  const [q, submit] = useState('');
  const list = usePage('boards', {
    q: q || undefined,
    visibility: mode && mode !== 'favorite' ? mode : undefined,
    favorite: mode === 'favorite' ? 'true' : undefined,
  });
  const { id } = filters;
  const board = useData('boards/' + id, {}, !!id);
  const [pending, busy] = useState('');
  const [error, fail] = useState<unknown>();
  function boardWindow(minutes: number) {
    const target = period(minutes, Date.parse(range.to));
    if (target.from !== range.from) zoom(target);
  }
  const initial = {
    metric: can('read:events') ? 'event_count' : can('read:errors') ? 'error_count' : 'span_count',
    style: 'line',
    width: 1,
  };
  function form(b?: Row, copy = false) {
    const editing = b && !copy;
    const v = b?.definition ?? {
      name: '',
      service,
      visibility: 'private',
      minutes: Math.min(
        10080,
        Math.max(1, Math.round((Date.parse(range.to) - Date.parse(range.from)) / 60000)),
      ),
      panels: [initial],
    };
    edit({
      name: copy ? '复制看板' : '看板布局',
      path: editing ? 'boards/' + b.id : 'boards',
      method: editing ? 'PATCH' : 'POST',
      revision: editing ? b.version : undefined,
      before: editing ? b.definition : undefined,
      value: copy ? { ...v, name: (v.name + ' 副本').slice(0, 100), visibility: 'private' } : v,
      ...(editing && {
        closeOnSave: true,
        after: (_: unknown, saved: Row) => boardWindow(saved.minutes),
      }),
      render: (value, set) => <Layout value={value} set={set} initial={initial} />,
      transform: checkBoard,
    });
  }
  async function favorite(row: Row) {
    if (pending) return;
    busy(row.id);
    fail(undefined);
    try {
      await request('boards/' + row.id + '/favorite', {}, 'POST', { favorite: !row.favorite });
      await Promise.all(
        ['boards', 'boards/' + row.id].map((key) =>
          client.invalidateQueries({ queryKey: [session.id, project.id, key] }),
        ),
      );
      notify(row.favorite ? '已取消收藏' : '已收藏到我的看板');
    } catch (err) {
      fail(err);
    } finally {
      busy('');
    }
  }
  const star = (r: Row) => (
    <Button
      variant="ghost"
      size="sm"
      disabled={!!pending}
      aria-pressed={r.favorite}
      onClick={() => void favorite(r)}
    >
      <Star size={16} fill={r.favorite ? '#f7b73d' : 'none'} />
      {r.favorite ? '已收藏' : '收藏'}
    </Button>
  );
  return (
    <>
      <Failure error={error} />
      {!id ? (
        <Panel
          name="已保存看板"
          tools={
            <Button onClick={() => form()}>
              <Plus />
              新建看板
            </Button>
          }
        >
          <div className="between">
            <div className="bi-switch">
              {[
                ['', '全部'],
                ['favorite', '我的收藏'],
                ['private', '私有'],
                ['project', '项目共享'],
              ].map(([k, label]) => (
                <button key={k} aria-pressed={mode === k} onClick={() => switchMode(k)}>
                  {label}
                </button>
              ))}
            </div>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                submit(search.trim());
              }}
            >
              <Input
                aria-label="看板名称搜索"
                placeholder="搜索看板"
                value={search}
                maxLength={100}
                onChange={(e) => {
                  find(e.target.value);
                  if (!e.target.value) submit('');
                }}
              />
              <Button variant="outline">搜索</Button>
            </form>
          </div>
          <Result value={list}>
            {(d) => (
              <>
                <DataTable
                  rows={d.items.map((b: Row) => ({
                    ...b,
                    ...b.definition,
                    panels: b.definition.panels.length,
                    minutes: duration(b.definition.minutes),
                    visibility: b.definition.visibility === 'project' ? '项目共享' : '私有',
                  }))}
                  cols="name visibility environment panels minutes version updated_at"
                  headers={{ panels: '面板', minutes: '默认时长', visibility: '可见范围' }}
                  open={(r) => {
                    go('boards', { id: r.id });
                    boardWindow(r.definition.minutes);
                  }}
                  actions={star}
                />
                {list.pager}
                {!d.items.length && can('read:events') && (
                  <div className="report-tip">
                    在事件分析或组合指标中保存报告，随后可在这里排版与分享。
                    <Button variant="outline" size="sm" onClick={() => go('analytics')}>
                      去分析
                    </Button>
                  </div>
                )}
              </>
            )}
          </Result>
        </Panel>
      ) : (
        <Result value={board}>
          {(d) => (
            <>
              <div className="between">
                <div>
                  <h2>{d.definition.name}</h2>
                  <small>
                    {d.definition.environment ?? environment} ·{' '}
                    {d.definition.service ?? '全部授权服务'} ·{' '}
                    {d.definition.visibility === 'project' ? '项目共享' : '私有'} · 版本 {d.version}
                  </small>
                </div>
                <div className="row">
                  <Button variant="ghost" onClick={() => go('boards')}>
                    返回看板列表
                  </Button>
                  {star(d)}
                  {d.definition.visibility === 'project' &&
                    (!d.definition.environment || d.definition.environment === environment) && (
                      <ShareBoard id={id} />
                    )}
                  <Button variant="outline" onClick={() => form(d, true)}>
                    <Copy />
                    复制看板
                  </Button>
                  {d.owner === 'member:' + session.id && (
                    <>
                      <Button onClick={() => form(d)}>编辑布局</Button>
                      <Button
                        variant="ghost"
                        aria-label="删除看板"
                        onClick={() =>
                          edit({
                            name: '删除看板',
                            path: 'boards/' + id,
                            method: 'DELETE',
                            revision: d.version,
                            danger: true,
                            after: () => go('boards'),
                          })
                        }
                      >
                        <Trash2 />
                      </Button>
                    </>
                  )}
                </div>
              </div>
              <div className="between">
                <small>点击或框选图表时间段，所有面板联动。点击分组可继续筛选。</small>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => boardWindow(d.definition.minutes)}
                >
                  看板默认时长 · {duration(d.definition.minutes)}
                </Button>
              </div>
              <BoardPlots board={d} />
            </>
          )}
        </Result>
      )}
      {editor}
    </>
  );
}
