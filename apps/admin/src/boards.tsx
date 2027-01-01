import { behaviorTitles } from './behavior';
import { PivotTable } from './pivot';
import { Visual } from './analytics';
import { useEffect, useState } from 'react';
import { boardCaption, BoardTotal, BoardExport, useBoardReports } from './board-results';
import { BoardTemplates } from './board-templates';
import {
  Presentation,
  Minimize2,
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
import { PageRows, GoalRows, PageNumbers } from './operating-report';
import {
  dimensions,
  metrics,
  timeline,
  comparisons,
  groupLabel,
  missingGroup,
  metricValue,
} from './bi-data';
import { homePreference, display, interval, period, signals, title, type Row } from './model';

const requirements: Record<string, string[]> = {
  event_count: ['event'],
  error_count: ['error'],
  affected_users: ['error'],
  error_rate: ['event', 'error'],
  span_count: ['span'],
  span_error_count: ['span'],
  p50_ms: ['span'],
  p95_ms: ['span'],
  p99_ms: ['span'],
};
function monitor(p: Row) {
  return Object.hasOwn(requirements, p.metric);
}
function availableMetrics(allowed: string[]) {
  return Object.keys(requirements).filter((k) =>
    requirements[k].every((signal) => allowed.includes(signal)),
  );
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
  const monitorMetrics = availableMetrics(signals(project).split(','));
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
              {monitor(p)
                ? title(p.metric)
                : p.metric === 'formula'
                  ? '组合指标'
                  : p.operating
                    ? p.metric === 'pages'
                      ? '页面分析'
                      : '经营目标'
                    : (behaviorTitles[p.metric] ?? '事件分析')}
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
            {!p.operating && !p.analysis && p.metric !== 'pivot' && p.metric !== 'formula' && (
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
          {!p.operating && !p.analysis && p.metric !== 'pivot' && p.metric !== 'formula' && (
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
function filterable(p: Row) {
  const definition = p.query ?? (['path', 'funnel'].includes(p.metric) ? p.analysis : undefined);
  return !!definition && (definition.filters?.length ?? 0) < 16;
}
function LinkedFilter({
  count,
  total,
  condition,
  apply,
}: {
  count: number;
  total: number;
  condition?: Row;
  apply: (v?: Row) => void;
}) {
  const [field, choose] = useState('release');
  const [value, write] = useState('');
  return (
    <form
      className="linked-filter"
      onSubmit={(e) => {
        e.preventDefault();
        if (value.trim()) apply({ field, op: 'eq', value: value.trim() });
      }}
    >
      <b>联动筛选</b>
      <select aria-label="联动维度" value={field} onChange={(e) => choose(e.target.value)}>
        {[
          'release',
          'ctx.platform',
          'ctx.browser',
          'ctx.device_type',
          'ctx.country',
          'ctx.utm_source',
        ].map((k) => (
          <option key={k} value={k}>
            {dimensions[k]}
          </option>
        ))}
      </select>
      <Input
        aria-label="联动值"
        placeholder="输入精确值"
        value={value}
        onChange={(e) => write(e.target.value)}
        maxLength={256}
      />
      <Button type="submit" size="sm" disabled={!value.trim()}>
        应用筛选
      </Button>
      {condition && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            write('');
            apply();
          }}
        >
          清除联动
        </Button>
      )}
      <small>
        {condition ? dimensions[condition.field] + ' = ' + condition.value + ' · ' : ''}联动 {count}{' '}
        / {total} 个面板 · 保留原条件，仅本次查看有效
      </small>
    </form>
  );
}
function PanelMigration({ board, index }: { board: Row; index: number }) {
  const { range, request, environment, session, project, notify } = useApp();
  const [busy, wait] = useState(false);
  const [plan, show] = useState<Row>();
  const [error, fail] = useState<unknown>();
  async function run(apply: boolean) {
    wait(true);
    fail(undefined);
    try {
      const next = await request('analytics/panel-preview', {}, 'POST', {
        ...range,
        environment,
        id: board.id,
        version: board.version,
        index,
      });
      if (!apply || !next.ready || next.digest !== plan?.digest) {
        show(next);
        if (apply) notify('结果已变化，请重新核对');
        return;
      }
      const panels = board.definition.panels.map((panel: Row, i: number) => {
        if (i !== index) return panel;
        const { query: _query, ...view } = panel;
        return {
          ...view,
          metric: next.kind,
          operating: { ...panel.operating, definition_version: next.definition_version },
        };
      });
      await request(
        'boards/' + board.id,
        {},
        'PATCH',
        { ...board.definition, panels },
        board.version,
      );
      await Promise.all(
        ['boards', 'boards/' + board.id].map((k) =>
          client.invalidateQueries({ queryKey: [session.id, project.id, k] }),
        ),
      );
      show(undefined);
      notify('已更新看板口径');
    } catch (e) {
      fail(e);
    } finally {
      wait(false);
    }
  }
  return (
    <details>
      <summary>迁移报告口径</summary>
      <div className="row">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(false)}>
          按当前范围对账
        </Button>
        {plan?.ready ? (
          <>
            <small>
              原浏览 {plan.before} 次 · V{plan.definition_version} 复算 {plan.after} 次 ·
              按发生时间统计。将替换当前面板。
            </small>
            <Button size="sm" disabled={busy} onClick={() => void run(true)}>
              确认替换
            </Button>
          </>
        ) : (
          plan && <small>没有可等价迁移的版本或结果不一致，保留当前面板。</small>
        )}
      </div>
      {error != null && <Failure error={error} />}
    </details>
  );
}
export function BoardPlots({ board }: { board: Row }) {
  const { range, scope, project, select, go, can, session } = useApp();
  const d = board.definition;
  const original: Row[] = d.panels;
  const [condition, apply] = useState<Row>();
  const count = original.filter(filterable).length;
  const panels = original.map((p) => {
    if (!condition || !filterable(p)) return p;
    const key = p.query ? 'query' : 'analysis';
    return { ...p, [key]: { ...p[key], filters: [...(p[key].filters ?? []), condition] } };
  });
  const linked = (i: number) =>
    condition &&
    (original[i] === panels[i] ? '未联动' : dimensions[condition.field] + ' = ' + condition.value);
  const source = { environment: scope.environment, service: d.service };
  const readable = availableMetrics(signals(project).split(','));
  const allowed = Array.from(
    new Set(panels.flatMap((p) => (readable.includes(p.metric) ? requirements[p.metric] : []))),
  ).join(',');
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
  const reports = useBoardReports(panels, source, valid && can('read:events'));
  const [presenting, present] = useState(false);
  useEffect(() => {
    if (!presenting) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role=dialog]'))
        present(false);
    };
    window.addEventListener('keydown', escape);
    window.scrollTo(0, 0);
    return () => window.removeEventListener('keydown', escape);
  }, [presenting]);
  if (!valid) return <Empty text="请切换到看板绑定的环境和服务" />;
  const labels = { ...catalog.data?.event_labels, ...catalog.data?.page_labels };
  function open(p: Row, drill?: Row) {
    select(d.service ?? '');
    if (p.operating)
      return go(p.metric, {
        ...p.operating,
        board: board.id,
        revision: board.version,
        index: panels.indexOf(p),
      });
    go(
      p.analysis ? p.metric : p.formula ? 'metric' : p.metric === 'pivot' ? 'pivot' : 'analytics',
      {
        analysis: p.analysis,
        drill,
        formula: p.formula,
        report: p.query,
        unit: p.unit,
        title: p.title,
        description: p.description,
        board: condition ? undefined : board.id,
        index: panels.indexOf(p),
        revision: board.version,
      },
    );
  }
  const results = panels.map((p, i) =>
    monitor(p)
      ? monitorRange && allowed
        ? data
        : undefined
      : can('read:events')
        ? reports[i]
        : undefined,
  );
  const loading = results.filter((q) => q?.isFetching).length;
  const unavailable = results.filter(
    (q, i) =>
      !q ||
      q.error ||
      q.data?.partial ||
      (q.data && monitor(panels[i]) && !Object.hasOwn(q.data.totals, panels[i].metric)),
  ).length;
  return (
    <section className="board-workspace" data-present={presenting}>
      <div className="between board-actions">
        <div>
          {presenting ? (
            <>
              <h2>{d.name}</h2>
              <small>
                {project.name} · {scope.environment} · {d.service ?? '全部授权服务'}
              </small>
            </>
          ) : (
            <small>
              {scope.environment} · {d.service ?? '全部授权服务'} ·
              时间范围联动全部面板，点击数据继续分析
            </small>
          )}
          {loading > 0 ? (
            <small role="status">　正在更新 {loading} 个面板</small>
          ) : (
            unavailable > 0 && <small role="status">　{unavailable} 个面板数据不完整</small>
          )}
        </div>
        <div className="row">
          <BoardExport
            board={{ ...board, definition: { ...d, panels } }}
            results={results}
            linked={linked}
          />
          <Button
            size="sm"
            variant="outline"
            aria-pressed={presenting}
            onClick={() => present(!presenting)}
          >
            {presenting ? (
              <>
                <Minimize2 />
                退出演示
              </>
            ) : (
              <>
                <Presentation />
                演示模式
              </>
            )}
          </Button>
        </div>
      </div>
      {count > 0 && can('read:events') && (
        <LinkedFilter count={count} total={panels.length} condition={condition} apply={apply} />
      )}
      <div className="board-grid">
        {panels.map((p, i) => (
          <Panel
            key={i}
            className={p.width === 2 ? 'wide' : ''}
            name={panelName(p)}
            note={[linked(i), boardCaption(p, labels)].filter(Boolean).join(' · ')}
            tools={
              !monitor(p) &&
              can('read:events') &&
              !presenting && (
                <Button variant="outline" size="sm" onClick={() => open(p)}>
                  继续分析
                  <ArrowUpRight />
                </Button>
              )
            }
          >
            {!presenting &&
              !condition &&
              can('read:events') &&
              board.owner === 'member:' + session.id &&
              (p.operating || (p.metric === 'analysis' && p.query.metric === 'count')) && (
                <PanelMigration
                  key={JSON.stringify([board.id, board.version, range, i])}
                  board={board}
                  index={i}
                />
              )}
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
            ) : !can('read:events') ? (
              <Empty text="缺少事件读取权限" />
            ) : (
              <Result value={reports[i]!}>
                {(result) => {
                  if (p.operating)
                    return (
                      <>
                        <PageNumbers data={result} />
                        {p.metric === 'pages' ? (
                          <PageRows data={result} />
                        ) : (
                          <GoalRows data={result} />
                        )}
                        {result.next_cursor && <small>仅显示前 200 项，继续分析可翻页查看。</small>}
                      </>
                    );
                  if (p.analysis)
                    return (
                      <Visual
                        tab={p.metric}
                        config={p.analysis}
                        labels={labels}
                        data={result}
                        drill={(v) => open(p, v)}
                      />
                    );
                  if (p.metric === 'pivot')
                    return (
                      <PivotTable
                        data={result}
                        definition={p.query}
                        label={(k, v) => groupLabel(k, v, labels)}
                        drill={(filters) => {
                          select(d.service ?? '');
                          go('analytics', {
                            report: {
                              ...p.query,
                              filters: [...(p.query.filters ?? []), ...filters],
                              group_by: ['name'],
                            },
                          });
                        }}
                      />
                    );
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
                      <BoardTotal panel={p} result={result} />
                      <Trend
                        keys={metrics[metric]}
                        rows={rows}
                        height={p.height}
                        style={p.style}
                        previous={
                          series.previous_period && !result.partial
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
                              dims.some((k: string) => missingGroup(k, r.group[k])) ||
                              (p.query.filters?.length ?? 0) + dims.length > 16
                            }
                          >
                            <span>
                              {dims
                                .map((k: string) => groupLabel(k, r.group[k], labels, r.page_title))
                                .join(' / ')}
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
    </section>
  );
}
export function Boards() {
  const { filters, session, go, service, project, range, zoom, request, notify, environment, can } =
    useApp();
  const { editor, edit } = useEditor();
  const key = homePreference(session.id, project.id, environment);
  const [home, pin] = useState(() => localStorage.getItem(key));
  const [mode, switchMode] = useState('');
  const [search, find] = useState('');
  const [q, submit] = useState('');
  const { id } = filters;
  const list = usePage(
    'boards',
    {
      q: q || undefined,
      visibility: mode && mode !== 'favorite' ? mode : undefined,
      favorite: mode === 'favorite' ? 'true' : undefined,
    },
    !id,
  );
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
  function form(b?: Row, copy = false, template?: Row) {
    const editing = b && !copy;
    const v = template ??
      b?.definition ?? {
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
      ...(template && {
        closeOnSave: true,
        after: (saved: Row) => {
          go('boards', { id: saved.id });
          boardWindow(saved.definition.minutes);
        },
      }),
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
            <div className="row">
              <BoardTemplates create={(draft) => form(undefined, false, draft)} />
              <Button onClick={() => form()}>
                <Plus />
                新建看板
              </Button>
            </div>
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
                    选择模板创建看板，或将事件分析、组合指标的结果保存到看板。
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
              <div className="between board-heading">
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
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => boardWindow(d.definition.minutes)}
                  >
                    看板默认时长 · {duration(d.definition.minutes)}
                  </Button>
                  {can('read:events') &&
                    (!d.definition.environment || d.definition.environment === environment) && (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-pressed={home === id}
                        onClick={() => {
                          if (home === id) {
                            localStorage.removeItem(key);
                            pin(null);
                            notify('已恢复事件总览');
                          } else {
                            localStorage.setItem(key, id);
                            pin(id);
                            notify('已设为本机当前项目和环境的业务首页');
                          }
                        }}
                      >
                        {home === id ? '取消业务首页' : '设为业务首页'}
                      </Button>
                    )}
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
              <BoardPlots key={d.id + d.version} board={d} />
            </>
          )}
        </Result>
      )}
      {editor}
    </>
  );
}
