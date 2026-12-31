import { useState } from 'react';
import { Button, Input, useApp } from './common';
import { type Row } from './model';

const goalFields = {
  key: '目标标识',
  label: '目标名称',
  owner: '负责人',
  entry: '提交事件',
  success: '成功事件',
  failure: '失败事件',
  join_property: '业务键属性',
  window_seconds: '观察窗（秒）',
  registration: '注册事件',
  ltv_days: '注册队列 LTV（天）',
  amount_property: '金额属性（整数最小单位）',
  currency_property: '币种属性',
  refund: '退款事件',
  refund_key: '退款键属性',
};
const pageFields = {
  key: '页面标识',
  label: '页面名称',
  route: '路由模板',
  url_template: '公开 URL（动态路径用 {content_id}）',
};
const roles = {
  action: '主动操作',
  activation: '确认激活',
  registration: '确认注册',
  logout: '明确登出',
  diagnostic: '自动曝光或诊断',
};
const general = {
  time_zone: '活跃统计时区（默认 UTC）',
  route_property: '历史路径属性',
  timeout_seconds: '超时（秒）',
  grace_seconds: '迟到宽限（秒）',
  engaged_seconds: '有效停留阈值（秒）',
  min_coverage: '最低覆盖率（0 到 1）',
};
function fields(data: Row, labels: Record<string, string>, update: (patch: Row) => void) {
  return (
    <div className="op-fields">
      {Object.entries(labels).map(([key, label]) => {
        const numeric = key === 'ltv_days' || key.endsWith('_seconds') || key === 'min_coverage';
        return (
          <label key={key}>
            {label}
            <Input
              type={numeric ? 'number' : 'text'}
              step={key === 'min_coverage' ? 0.01 : undefined}
              value={data[key] ?? ''}
              onChange={(e) => {
                const v = e.target.value;
                update({ [key]: !v ? undefined : numeric ? Number(v) : v });
              }}
            />
          </label>
        );
      })}
    </div>
  );
}
function Pairs({
  data,
  update,
  actions = false,
}: {
  data: Record<string, string>;
  update: (next: Row) => void;
  actions?: boolean;
}) {
  const [name, type] = useState('');
  const [value, choose] = useState(actions ? 'action' : '');
  const labels: Row = roles;
  const exists = Object.hasOwn(data, name);
  return (
    <div className="stack">
      {Object.entries(data).map(([key, v]) => (
        <div key={key} className="between">
          <span>
            {key} · {actions ? labels[v] : v}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const next = { ...data };
              delete next[key];
              update(next);
            }}
          >
            移除
          </Button>
        </div>
      ))}
      <div className="op-fields">
        <label>
          {actions ? '事件名' : '内容标识'}
          <Input value={name} onChange={(e) => type(e.target.value.trim())} />
        </label>
        {actions ? (
          <label>
            行为角色
            <select value={value} onChange={(e) => choose(e.target.value)}>
              {Object.entries(roles).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            内容名称
            <Input value={value} onChange={(e) => choose(e.target.value)} />
          </label>
        )}
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={!name || !value.trim() || Object.hasOwn(Object.prototype, name)}
        onClick={() => {
          update({ ...data, [name]: value.trim() });
          type('');
          if (!actions) choose('');
        }}
      >
        {exists ? '更新' : '添加'}
        {actions ? '行为' : '内容'}
      </Button>
    </div>
  );
}
export function DefinitionEditor({
  value,
  change,
}: {
  value: string;
  change: (text: string) => void;
}) {
  const { project } = useApp();
  const [raw, toggle] = useState(false);
  let data: Row | undefined;
  try {
    const doc = JSON.parse(value);
    if (
      Array.isArray(doc?.pages) &&
      Array.isArray(doc.goals) &&
      doc.actions &&
      [...doc.pages, ...doc.goals].every(
        (v) =>
          v &&
          typeof v === 'object' &&
          Object.entries(v).every(([key, val]) =>
            key === 'contents'
              ? !!val &&
                typeof val === 'object' &&
                Object.values(val).every((n) => typeof n === 'string')
              : typeof val !== 'object',
          ),
      )
    )
      data = doc;
  } catch {
    data = undefined;
  }
  function save(patch: Row) {
    change(JSON.stringify({ ...data, ...patch }, null, 2));
  }
  function collection(key: 'pages' | 'goals', items: Row[]) {
    const pages = key === 'pages';
    return (
      <>
        {items.map((item, i) => {
          function update(patch: Row) {
            save({ [key]: items.map((row, index) => (index === i ? { ...row, ...patch } : row)) });
          }
          return (
            <section key={i} className="op-goal">
              <div className="between">
                <b>
                  {pages ? '页面' : '经营目标'} {i + 1}
                </b>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => save({ [key]: items.filter((_, index) => i !== index) })}
                >
                  移除{pages ? '页面' : '目标'}
                </Button>
              </div>
              {fields(item, pages ? pageFields : goalFields, update)}
              {pages ? (
                <>
                  <label>
                    <input
                      type="checkbox"
                      disabled={
                        !!item.dynamic &&
                        (!!item.content_property || Object.keys(item.contents ?? {}).length > 0)
                      }
                      checked={!!item.dynamic}
                      onChange={(e) => update({ dynamic: e.target.checked })}
                    />{' '}
                    动态内容
                  </label>
                  {item.dynamic && (
                    <>
                      {fields(item, { content_property: '历史内容属性' }, update)}
                      <Pairs
                        data={item.contents ?? {}}
                        update={(contents) => update({ contents })}
                      />
                    </>
                  )}
                </>
              ) : (
                <label>
                  权威服务
                  <select
                    value={item.service ?? ''}
                    onChange={(e) => update({ service: e.target.value })}
                  >
                    <option value="">请选择服务</option>
                    {project.services.map((s) => (
                      <option key={s}>{s}</option>
                    ))}
                  </select>
                </label>
              )}
            </section>
          );
        })}
        <Button variant="outline" onClick={() => save({ [key]: [...items, {}] })}>
          {pages ? '添加页面' : '添加目标'}
        </Button>
      </>
    );
  }
  return (
    <div className="stack">
      <div className="between">
        <h3>定义草稿</h3>
        <Button variant="outline" size="sm" onClick={() => toggle(!raw)}>
          {raw ? '表单编辑' : '编辑 JSON'}
        </Button>
      </div>
      {raw || !data ? (
        <textarea
          className="op-editor"
          aria-label="口径定义"
          value={value}
          onChange={(e) => change(e.target.value)}
        />
      ) : (
        <>
          {collection('pages', data.pages)}
          <h3>行为分类</h3>
          <Pairs actions data={data.actions} update={(actions) => save({ actions })} />
          {collection('goals', data.goals)}
          {fields(data, general, save)}
        </>
      )}
    </div>
  );
}
