import { useAnalysisDraft, useRememberAnalysis } from './analysis-draft';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Panel, Result, DataTable, Empty, useApp, useData } from './common';
import { EventChoice, FieldSelect, groupFields } from './behavior';
import {
  metrics,
  dimensions,
  metricValue,
  maxRows,
  groupLabel,
  missingGroup,
  downloadCsv,
  basic,
} from './bi-data';
import { type Row, display } from './model';
import { compact } from './editor';
import { SavePanel } from './report-tools';
import { ArrowLeftRight, Download } from 'lucide-react';

function useGrouped(def: Row) {
  const { request, session, project, scope, range } = useApp();
  const body = { ...def, ...scope, ...range, limit: maxRows, include_identities: true };
  return useQuery<Row>({
    queryKey: [session.id, project.id, 'analytics/query', body],
    queryFn: ({ signal }) => request('analytics/query', {}, 'POST', body, undefined, signal),
  });
}
export function UserDirectory() {
  const { go } = useApp();
  const users = useGrouped({
    kind: 'event',
    metric: 'count',
    group_by: ['account_id'],
    time_field: 'occurred_at',
  });
  return (
    <Panel
      name="活跃用户"
      note="按发生时间合并账号别名和已绑定设备，排除已标记的非业务流量。仅列出有账号标识的事件，最多显示 200 组。"
    >
      <Result value={users}>
        {(data) => (
          <DataTable
            rows={data.rows.map((r: Row) => ({
              user_id: r.group.account_id,
              event_count: r.event_count,
            }))}
            actions={(r) => (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => go('people', { user_id: r.user_id })}
              >
                查看画像
              </Button>
            )}
          />
        )}
      </Result>
    </Panel>
  );
}
export function Pivot() {
  const { environment, can, go, filters } = useApp();
  const catalog = useData('analytics/catalog', { environment });
  const draft = useAnalysisDraft('pivot');
  const initial = draft.saved.def ?? filters.report;
  const [event, pick] = useState(initial?.event_name ?? '');
  const [metric, choose] = useState<string>(initial?.metric ?? 'count');
  const [axes, swap] = useState<string[]>(initial?.group_by ?? ['service', 'ctx.platform']);
  const [time, clock] = useState(initial?.time_field ?? 'occurred_at');
  const [conditions, changeConditions] = useState<Row[]>(initial?.filters ?? []);
  const [a, b] = axes;
  const fields = groupFields(catalog.data ?? {}, event);
  fields.page_url = dimensions.page_url;
  fields.account_id = dimensions.account_id;
  const def = compact({
    kind: 'event',
    metric,
    event_name: event,
    group_by: axes,
    filters: conditions.length ? conditions : undefined,
    time_field: time,
  });
  useRememberAnalysis(draft, { def });
  const result = useGrouped(def);
  const labels = { ...catalog.data?.event_labels, ...catalog.data?.page_labels };
  for (const row of result.data?.rows ?? [])
    if (row.page_title) labels['page_url:' + row.group.page_url] = row.page_title;
  const axis = (k: string, x: string) => groupLabel(k, x, labels);
  function dimension(i: number) {
    return (
      <FieldSelect
        name={i ? '列维度' : '行维度'}
        value={axes[i]}
        options={Object.fromEntries(Object.entries(fields).filter(([k]) => k !== axes[1 - i]))}
        set={(x) => swap(i ? [a, x] : [x, b])}
      />
    );
  }
  return (
    <>
      <Panel
        name="交叉分析"
        note="选择两个维度查看交叉分布。点击单元格，带入两个筛选条件继续分析。"
        tools={
          <SavePanel
            panel={{
              metric: 'pivot',
              title: metrics[metric] + ' · ' + fields[a] + ' × ' + fields[b],
              query: def,
            }}
          />
        }
      >
        {!!conditions.length && (
          <div className="row">
            {conditions.map((f, i) => (
              <Button
                key={i}
                variant="outline"
                size="sm"
                onClick={() => changeConditions(conditions.filter((_, j) => j !== i))}
              >
                {fields[f.field] ?? f.field} · {f.op === 'eq' ? '等于' : f.op} {String(f.value)} ×
              </Button>
            ))}
          </div>
        )}
        <Result value={catalog}>
          {(d) => (
            <div className="studio-grid">
              <EventChoice
                name="分析事件"
                catalog={d}
                value={event}
                all
                set={(x) => {
                  pick(x);
                  if (axes.some((k) => k.startsWith('prop.'))) swap(['service', 'ctx.platform']);
                }}
              />
              <FieldSelect
                name="统计指标"
                value={metric}
                options={Object.fromEntries(basic.map((k) => [k, metrics[k]]))}
                set={choose}
              />
              {dimension(0)}
              {dimension(1)}
              <FieldSelect
                name="统计时间"
                value={time}
                options={{ received_at: '接收时间', occurred_at: '发生时间' }}
                set={clock}
              />
              <Button variant="outline" onClick={() => swap([b, a])}>
                <ArrowLeftRight />
                交换行列
              </Button>
            </div>
          )}
        </Result>
      </Panel>
      <Panel
        name={metrics[metric] + ' · ' + fields[a] + ' × ' + fields[b]}
        tools={
          can('export:csv') && (
            <Button
              variant="outline"
              disabled={
                !result.data?.rows?.length ||
                result.data?.partial ||
                result.data?.rows?.length >= maxRows
              }
              onClick={() =>
                downloadCsv(
                  '多维分析',
                  result.data!.rows.map((r: Row) => ({
                    行字段: fields[a],
                    行值: r.group[a],
                    列字段: fields[b],
                    列值: r.group[b],
                    指标: metrics[metric],
                    结果: metricValue(r, metric),
                  })),
                )
              }
            >
              <Download />
              导出明细
            </Button>
          )
        }
      >
        <Result value={result}>
          {(d) => (
            <PivotTable
              data={d}
              definition={def}
              label={axis}
              drill={(filters) =>
                go('analytics', {
                  report: { ...def, filters: [...conditions, ...filters], group_by: ['name'] },
                })
              }
            />
          )}
        </Result>
      </Panel>
    </>
  );
}

export function PivotTable({
  data,
  definition,
  label,
  drill,
}: {
  data: Row;
  definition: Row;
  label: (field: string, value: string) => string;
  drill: (filters: Row[]) => void;
}) {
  const [a, b] = definition.group_by,
    rows: Row[] = data.rows;
  if (!rows.length) return <Empty />;
  const values = (k: string) => Array.from(new Set(rows.map((r) => String(r.group[k]))));
  const columns = values(b);
  const cells = new Map(
    rows.map((r) => [JSON.stringify([r.group[a], r.group[b]]), metricValue(r, definition.metric)]),
  );
  const max = Math.max(1, ...Array.from(cells.values(), (v) => Number(v)));
  return (
    <div className="stack">
      {rows.length >= maxRows && (
        <p className="warn">结果达到 200 组上限，请缩小范围。缺失组合不代表零。</p>
      )}
      <small>颜色越深数值越高。横线表示未返回该组合。去重标识数不可跨组相加。</small>
      <div className="gridscroll cohort">
        <table>
          <thead>
            <tr>
              <th>行 / 列</th>
              {columns.map((c) => (
                <th key={c}>{label(b, c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {values(a).map((r) => (
              <tr key={r}>
                <th>{label(a, r)}</th>
                {columns.map((c) => {
                  const v = cells.get(JSON.stringify([r, c]));
                  return (
                    <td
                      key={c}
                      style={{
                        background:
                          v == null
                            ? undefined
                            : 'rgb(39 112 240 / ' + (0.05 + (0.35 * v) / max) + ')',
                      }}
                    >
                      {v == null ? (
                        '—'
                      ) : (
                        <button
                          disabled={
                            (definition.filters?.length ?? 0) > 14 ||
                            [r, c].some((x, i) => missingGroup(i ? b : a, x) || x.length > 256)
                          }
                          onClick={() =>
                            drill([a, b].map((field, i) => ({ field, op: 'eq', value: i ? c : r })))
                          }
                        >
                          {display(v)}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
