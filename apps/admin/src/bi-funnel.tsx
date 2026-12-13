import { ArrowUp, Plus, X } from 'lucide-react';
import { Button, DataTable, useApp } from './common';
import { Fields } from './editor';
import { eventLabel } from './bi-data';
import { type Row, display } from './model';

export function FunnelSteps({
  catalog,
  steps,
  set,
}: {
  catalog: Row;
  steps: Row[];
  set: (rows: Row[]) => void;
}) {
  const { project } = useApp();
  const names = Object.keys(catalog.events ?? {});
  return (
    <div className="stack bi-steps">
      {steps.map((step, index) => {
        const { name, service, ...rules } = step;
        const update = (value: Row) => set(steps.map((s, i) => (i === index ? value : s)));
        const title = '步骤 ' + (index + 1);
        return (
          <div key={index} className="formbox">
            <div className="row">
              <b>{title}</b>
              <select
                aria-label={title + ' 事件'}
                value={name}
                onChange={(e) => update({ ...step, name: e.target.value })}
              >
                <option value="">请选择事件</option>
                {name && !names.includes(name) && <option value={name}>{name}</option>}
                {names.map((n) => (
                  <option key={n} value={n}>
                    {eventLabel(n, catalog.event_labels ?? {})}
                    {catalog.event_labels?.[n] ? ' · ' + n : ''}
                  </option>
                ))}
              </select>
              <select
                aria-label={title + ' 服务'}
                value={service ?? ''}
                onChange={(e) => update({ ...step, service: e.target.value || undefined })}
              >
                <option value="">跟随全局服务</option>
                {project.services.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
              <Button
                variant="ghost"
                size="icon"
                disabled={!index}
                aria-label={'上移' + title}
                onClick={() => {
                  const items = steps.slice();
                  items.splice(index, 1);
                  items.splice(index - 1, 0, step);
                  set(items);
                }}
              >
                <ArrowUp />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                disabled={steps.length <= 2}
                aria-label={'删除' + title}
                onClick={() => set(steps.filter((_, i) => i !== index))}
              >
                <X />
              </Button>
            </div>
            <Fields
              value={rules}
              parent="steps"
              set={(next) => update({ name, service, ...next })}
            />
          </div>
        );
      })}
      <Button
        size="sm"
        variant="outline"
        disabled={steps.length >= 8}
        onClick={() => set([...steps, { name: '' }])}
      >
        <Plus />
        添加步骤
      </Button>
    </div>
  );
}

export function FunnelChart({
  data,
  labels,
  drill,
}: {
  data: Row;
  labels: Record<string, string>;
  drill?: (patch: Row) => void;
}) {
  const steps: Row[] = data.steps;
  const rate = (value: number, base: number) => (base ? display(value, 'conversion_rate') : '—');
  return (
    <div className="stack">
      <div className="between">
        <h3>整体转化率　{rate(steps[steps.length - 1].conversion_from_start, steps[0].users)}</h3>
        <small>
          {drill ? '按首步人数绘制，名单仅包含可识别账号' : '历史报告只读，按首步人数绘制'}
        </small>
      </div>
      <ol className="bi-funnel">
        {steps.map((row, i) => {
          const next = steps[i + 1];
          const lost = next ? row.users - next.users : 0;
          return (
            <li key={row.step}>
              <div>
                <small>第 {row.step} 步</small>
                <b>{eventLabel(row.name, labels)}</b>
                {labels[row.name] && <small>{row.name}</small>}
              </div>
              <button
                className="bi-stage"
                disabled={!drill}
                onClick={() => drill?.({ drilldown: { step: row.step, status: 'converted' } })}
                title={drill ? '查看到达名单' : undefined}
              >
                <span>{display(row.users)} 人</span>
                <i style={{ width: 100 * row.conversion_from_start + '%' }} />
              </button>
              <div>
                <small>累计 {rate(row.conversion_from_start, steps[0].users)}</small>
                {i > 0 && (
                  <b>上一步转化 {rate(row.conversion_from_previous, steps[i - 1].users)}</b>
                )}
              </div>
              {next && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!drill}
                  onClick={() => drill?.({ drilldown: { step: row.step, status: 'dropped' } })}
                >
                  流失 {display(lost)} 人
                </Button>
              )}
            </li>
          );
        })}
      </ol>
      {!!data.groups?.length && (
        <>
          <h3>分组转化</h3>
          <DataTable
            rows={data.groups.map((group: Row) => ({
              分组: group.value === 'unknown' ? '未知' : group.value,
              进入人数: group.steps[0].users,
              完成人数: group.steps.at(-1).users,
              转化率: group.steps[0].users ? group.steps.at(-1).conversion_from_start : null,
            }))}
            format={(key, row) =>
              key === '转化率' ? display(row[key], 'conversion_rate') : undefined
            }
          />
          {data.groups.length >= 50 && <small>仅显示按首步人数排名的前 50 组</small>}
        </>
      )}
    </div>
  );
}
