import { useState } from 'react';
import { EventPicker } from './event-picker';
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
  const templates: Record<string, string[]> = {
    注册: ['开始注册', '注册成功'],
    激活: ['注册成功', '首次有效使用'],
    购买: ['查看商品', '开始结账', '支付成功'],
  };
  const [scenario, select] = useState('');
  const hints = templates[scenario];

  return (
    <div className="stack bi-steps">
      <div className="row">
        <span>漏斗模板</span>
        {Object.entries(templates).map(([key, stepsInTemplate]) => (
          <Button
            key={key}
            size="sm"
            variant="outline"
            aria-pressed={scenario === key}
            disabled={steps.some((step) => Object.values(step).some(Boolean))}
            onClick={() => {
              select(key);
              set(stepsInTemplate.map(() => ({ name: '' })));
            }}
          >
            {key}
          </Button>
        ))}
        <small>
          {hints
            ? hints.join(' → ') + ' · 请为各步骤选择实际事件'
            : '空白漏斗可选择场景，或直接选择事件'}
        </small>
      </div>
      {steps.map((step, index) => {
        const { name, service, ...rules } = step;
        const update = (value: Row) => set(steps.map((s, i) => (i === index ? value : s)));
        const title = '步骤 ' + (index + 1);
        return (
          <div key={index} className="formbox">
            <div className="row">
              <b>
                {title}
                {hints?.[index] && <small> · {hints[index]}</small>}
              </b>
              <EventPicker
                name={title + ' 事件'}
                value={name}
                catalog={catalog}
                service={service}
                change={(next) => update({ ...step, name: next })}
              />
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
                  select('');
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
                onClick={() => {
                  select('');
                  set(steps.filter((_, i) => i !== index));
                }}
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
        onClick={() => {
          select('');
          set([...steps, { name: '' }]);
        }}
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
  if (!steps.length) return <p>没有可展示的漏斗步骤</p>;
  const windowMs = data.window_seconds * 1000;
  const short = data.range && Date.parse(data.range.to) - Date.parse(data.range.from) < windowMs;
  const rate = (value: number, base: number) => (base ? display(value, 'conversion_rate') : '—');
  return (
    <div className="stack">
      <div className="between">
        <h3>
          整体转化率　{rate(steps[steps.length - 1].conversion_from_start, steps[0].users)} ·{' '}
          {display(steps.at(-1)!.users)} / {display(steps[0].users)} 人
          {steps[0].users === 1 && <small className="warn"> · 样本仅 1 人</small>}
        </h3>
        <small>
          {drill ? '按账号、设备或会话去重，名单仅显示可识别账号' : '历史报告只读，按首步人数绘制'}
        </small>
      </div>
      <div className="funnel-note">
        {short && <b>观察时间不足，查询范围短于转化窗口。</b>}
        各步限所选接收时段，按发生时间匹配。暂未转化表示截至查询结束尚未匹配下一步。可关联人数按身份去重，设置关联字段时仅计入有值的身份。到达人数还需匹配顺序、关联值和时间窗口。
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
                {row.event_count != null && (
                  <small>
                    {display(row.event_count)} 次 · 可关联 {display(row.identifiable_users)} 人
                  </small>
                )}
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
                  暂未转化 {display(lost)} 人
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
