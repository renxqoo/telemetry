import { useState } from 'react';
import { CirclePlus, CopyPlus, Search, Trash2, X } from 'lucide-react';
import { Button, Drawer, Empty, Input, Panel, useApp } from './common';
import { useEditor } from './editor';
import { eventDraft, eventPatch, stateLabels, types, type FieldDraft } from './catalog-model';
import type { Row } from './model';

function Values({
  values,
  change,
  type,
}: {
  values: (string | number | boolean)[];
  change: (v: (string | number | boolean)[]) => void;
  type: FieldDraft['type'];
}) {
  return (
    <div className="row">
      {values.map((v, i) => {
        const set = (next: string | number | boolean) =>
          change(values.map((x, j) => (i === j ? next : x)));
        return (
          <div className="valuepair" key={i}>
            {type === 'boolean' ? (
              <select
                aria-label="枚举值"
                value={String(v)}
                onChange={(e) => set(e.target.value === 'true')}
              >
                <option value="true">是</option>
                <option value="false">否</option>
              </select>
            ) : (
              <Input
                aria-label="枚举值"
                type={type === 'number' ? 'number' : 'text'}
                step="any"
                required={type === 'number'}
                value={String(v)}
                onChange={(e) =>
                  set(
                    type === 'number' && e.target.value !== ''
                      ? e.target.valueAsNumber
                      : e.target.value,
                  )
                }
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="移除枚举值"
              onClick={() => change(values.filter((_, j) => j !== i))}
            >
              <X />
            </Button>
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => change([...values, type === 'boolean' ? !values.includes(true) : ''])}
      >
        添加枚举值
      </Button>
    </div>
  );
}

function PropertyForm({
  fields,
  set,
}: {
  fields: FieldDraft[];
  set: (fields: FieldDraft[]) => void;
}) {
  return (
    <section className="stack">
      <div className="between">
        <h3>事件属性 · {fields.length}</h3>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => set([...fields, { name: '', type: 'string', nullable: false }])}
        >
          <CirclePlus />
          添加属性
        </Button>
      </div>
      {!fields.length && <small>无属性的事件也可以直接保存。</small>}
      {fields.map((f, i) => {
        const save = (next: FieldDraft) => set(fields.map((x, j) => (j === i ? next : x)));
        return (
          <div className="formbox stack" key={i}>
            <div className="propertyhead">
              <label>
                属性名称
                <Input
                  required
                  placeholder="例如 amount"
                  value={f.name}
                  onChange={(e) => save({ ...f, name: e.target.value })}
                />
              </label>
              <label>
                属性类型
                <select
                  aria-label="属性类型"
                  value={f.type}
                  onChange={(e) =>
                    save({
                      name: f.name,
                      required: f.required,
                      nullable: f.nullable,
                      type: e.target.value as FieldDraft['type'],
                    })
                  }
                >
                  {Object.entries(types).map(([k, t]) => (
                    <option key={k} value={k}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                aria-label="删除属性"
                onClick={() => set(fields.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </Button>
            </div>
            <div className="row">
              <label>
                <input
                  type="checkbox"
                  checked={!!f.required}
                  onChange={(e) => save({ ...f, required: e.target.checked })}
                />
                必填
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={f.nullable}
                  onChange={(e) => save({ ...f, nullable: e.target.checked })}
                />
                允许空值
              </label>
            </div>
            {f.type === 'number' && (
              <div className="fieldgrid">
                {(['min', 'max'] as const).map((k) => (
                  <label key={k}>
                    {k === 'min' ? '最小值' : '最大值'}
                    <Input
                      type="number"
                      step="any"
                      placeholder="不限"
                      value={f[k] ?? ''}
                      onChange={(e) =>
                        save({
                          ...f,
                          [k]: e.target.value === '' ? undefined : e.target.valueAsNumber,
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
            <Values
              values={f.values ?? []}
              type={f.type}
              change={(v) => save({ ...f, values: v.length ? v : undefined })}
            />
          </div>
        );
      })}
    </section>
  );
}

function EventForm({
  draft,
  set,
  existing,
}: {
  draft: Row;
  set: (v: Row) => void;
  existing: boolean;
}) {
  const patch = (v: Row) => set({ ...draft, ...v });
  return (
    <>
      <div className="fieldgrid">
        <label>
          事件标识
          <Input
            required
            readOnly={existing}
            maxLength={64}
            value={draft.name}
            placeholder="例如 order_completed"
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label>
          显示名称
          <Input
            required
            maxLength={128}
            value={draft.display_name}
            placeholder="例如 订单已完成"
            onChange={(e) => patch({ display_name: e.target.value })}
          />
        </label>
        <label>
          负责人
          <Input
            maxLength={128}
            value={draft.owner}
            placeholder="可选"
            onChange={(e) => patch({ owner: e.target.value })}
          />
        </label>
        <label>
          采集状态
          <select
            aria-label="采集状态"
            value={draft.state}
            onChange={(e) => patch({ state: e.target.value })}
          >
            {Object.entries(stateLabels).map(([k, s]) => (
              <option key={k} value={k}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="wide">
          触发条件
          <Input
            maxLength={512}
            value={draft.trigger}
            placeholder="例如 服务端确认订单创建成功"
            onChange={(e) => patch({ trigger: e.target.value })}
          />
        </label>
      </div>
      {draft.state !== 'active' && (
        <p className="warn">
          {draft.state === 'retired'
            ? '停用后，采集端会拒绝该事件。'
            : '弃用仍允许上报，质量巡检会统计其调用。'}
        </p>
      )}
      <PropertyForm fields={draft.fields} set={(fields) => patch({ fields })} />
      <details open={draft.compatible_versions.length > 0 || undefined}>
        <summary>版本管理{draft.version ? ' · v' + draft.version : ''}</summary>
        <div className="stack formbox">
          <label>
            事件版本
            <Input
              type="number"
              min="1"
              step="1"
              value={draft.version}
              onChange={(e) => patch({ version: e.target.value })}
            />
          </label>
          <small>限制兼容版本后，每次上报必须包含列表内的数字属性 event_version。</small>
          <div className="row">
            {draft.compatible_versions.map((v: number, i: number) => (
              <div key={i} className="valuepair">
                <Input
                  required
                  type="number"
                  aria-label="兼容版本"
                  min="1"
                  value={v}
                  onChange={(e) =>
                    patch({
                      compatible_versions: draft.compatible_versions.map((n: number, j: number) =>
                        i === j ? e.target.valueAsNumber : n,
                      ),
                    })
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="移除版本"
                  onClick={() =>
                    patch({
                      compatible_versions: draft.compatible_versions.filter(
                        (_: number, j: number) => i !== j,
                      ),
                    })
                  }
                >
                  <X />
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() =>
                patch({
                  compatible_versions: [...draft.compatible_versions, Number(draft.version) || 1],
                })
              }
            >
              添加兼容版本
            </Button>
          </div>
        </div>
      </details>
    </>
  );
}

function Summary({ item }: { item: Row }) {
  return (
    <div className="stack">
      <div className="between">
        <h3>{item.display_name}</h3>
        <span className="badge">{stateLabels[item.state as keyof typeof stateLabels]}</span>
      </div>
      <dl className="record">
        <dt>事件标识</dt>
        <dd>{item.name}</dd>
        <dt>负责人</dt>
        <dd>{item.owner || '未指定'}</dd>
        <dt>触发条件</dt>
        <dd>{item.trigger || '未填写'}</dd>
        <dt>事件版本</dt>
        <dd>{item.version || '—'}</dd>
        <dt>兼容版本</dt>
        <dd>{item.compatible_versions.join('、') || '不限'}</dd>
      </dl>
      <h3>事件属性 · {item.fields.length}</h3>
      {item.fields.map((f: FieldDraft) => (
        <div key={f.name} className="formbox">
          <div className="between">
            <strong>{f.name}</strong>
            <small>
              {types[f.type]} · {f.required ? '必填' : '选填'} ·{' '}
              {f.nullable ? '允许空值' : '不可为空'}
            </small>
          </div>
          {(f.min != null || f.max != null) && (
            <p>
              范围 {f.min ?? '不限'} 至 {f.max ?? '不限'}
            </p>
          )}
          {f.values && <p>枚举值 {f.values.join('、')}</p>}
        </div>
      ))}
    </div>
  );
}

export function useCatalogView() {
  const [keyword, search] = useState(''),
    [status, filter] = useState(''),
    [page, turn] = useState(0);
  return { keyword, search, status, filter, page, turn };
}
export function EventCatalog({
  view,
  project,
  path,
  writable,
}: {
  view: ReturnType<typeof useCatalogView>;
  project: Row;
  path: string;
  writable: boolean;
}) {
  const { can, go, filters } = useApp();
  const candidate =
    writable &&
    typeof filters.register === 'string' &&
    !Object.hasOwn(project.events, filters.register)
      ? filters.register
      : '';
  const { edit, editor } = useEditor();
  const [selected, select] = useState('');
  const { keyword, search, status, filter, page, turn } = view;
  const rows = Object.keys(project.events).map((k) => eventDraft(project, k));
  const active = rows.find((r) => r.name === selected);
  const shown = rows.filter(
    (r) =>
      (!status || r.state === status) &&
      [r.name, r.display_name, r.owner, ...r.fields.map((f) => f.name)].some((k) =>
        k.toLowerCase().includes(keyword.trim().toLowerCase()),
      ),
  );
  const last = Math.max(0, Math.ceil(shown.length / 10) - 1);
  const cursor = Math.min(page, last);
  function change(action: '新建' | '编辑' | '复制' | '删除', name = '') {
    select('');
    const draft = action === '新建' ? { ...eventDraft(project), name } : eventDraft(project, name);
    const remove = action === '删除',
      existing = action === '编辑';
    const initial =
      action === '复制'
        ? { ...draft, name: '', display_name: draft.display_name + '副本', state: 'active' }
        : draft;
    edit({
      name: action + '事件',
      path,
      revision: project.revision,
      method: 'PATCH',
      value: initial,
      danger: remove,
      closeOnSave: true,
      note: remove
        ? '删除目录定义及元数据，保留历史数据。标准模式仍可接收同名事件。要阻止上报，请改为已停用。'
        : '仅修改本条定义。登记后请通过 SDK 或采集规则上报。',
      confirm: remove ? '确认删除该事件定义？如有关联采集规则，请先调整规则。' : undefined,
      render: (data, set) =>
        remove ? (
          <Summary item={draft} />
        ) : (
          <EventForm draft={data} set={set} existing={existing} />
        ),
      preview: (data) => <Summary item={data} />,
      transform: (data) => eventPatch(project, data, existing ? name : undefined, remove),
      after: (result, saved) => {
        if (!existing && !remove) {
          search('');
          filter('');
          turn(Math.max(0, Math.floor(Object.keys(result.events).indexOf(saved.name) / 10)));
        }
      },
    });
  }
  return (
    <>
      <Panel
        name="事件目录"
        note={
          '共 ' +
          rows.length +
          ' 个事件 · ' +
          rows.reduce((n, r) => n + r.fields.length, 0) +
          ' 个属性 · ' +
          (project.policy_mode === 'standard' ? '标准模式' : '严格模式')
        }
        tools={
          writable && (
            <div className="row">
              {candidate && (
                <Button onClick={() => change('新建', candidate)}>登记 {candidate}</Button>
              )}
              <Button variant={candidate ? 'outline' : 'default'} onClick={() => change('新建')}>
                <CirclePlus />
                新建事件
              </Button>
            </div>
          )
        }
      >
        <div className="between">
          <div className="tabs">
            {[['', '全部'], ...Object.entries(stateLabels)].map(([key, text]) => (
              <button
                key={key}
                aria-pressed={status === key}
                onClick={() => {
                  filter(key);
                  turn(0);
                }}
              >
                {text} {key ? rows.filter((r) => r.state === key).length : rows.length}
              </button>
            ))}
          </div>
          <div className="eventsearch">
            <Search size={16} />
            <Input
              type="search"
              aria-label="搜索事件"
              placeholder="搜索标识、名称、负责人或属性"
              value={keyword}
              onChange={(e) => {
                search(e.target.value);
                turn(0);
              }}
            />
          </div>
        </div>
        <div className="gridscroll">
          <table className="catalog">
            <thead>
              <tr>
                {['事件标识', '显示名称', '属性', '负责人', '版本', '状态', '操作'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.slice(cursor * 10, cursor * 10 + 10).map((r) => (
                <tr key={r.name} className="clickable" onClick={() => select(r.name)}>
                  <td>
                    <button className="link">{r.name}</button>
                  </td>
                  <td>{r.display_name === r.name ? '—' : r.display_name}</td>
                  <td>
                    {r.fields.slice(0, 2).map((f) => (
                      <span className="chip" key={f.name}>
                        {f.name}
                      </span>
                    ))}
                    {r.fields.length > 2
                      ? ' +' + (r.fields.length - 2)
                      : r.fields.length
                        ? ''
                        : '—'}
                  </td>
                  <td>{r.owner || '—'}</td>
                  <td>{r.version ? 'v' + r.version : '—'}</td>
                  <td>
                    <span className={'badge ' + r.state}>
                      {stateLabels[r.state as keyof typeof stateLabels]}
                    </span>
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className="row">
                      <Button variant="ghost" size="sm" onClick={() => select(r.name)}>
                        详情
                      </Button>
                      {writable && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => change('编辑', r.name)}
                          >
                            编辑
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => change('复制', r.name)}>
                            <CopyPlus />
                            复制
                          </Button>
                          <Button
                            variant="ghost"
                            className="remove"
                            size="sm"
                            onClick={() => change('删除', r.name)}
                          >
                            删除
                          </Button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!shown.length && <Empty text={rows.length ? '没有匹配的事件' : '还没有登记事件'} />}
        {last > 0 && (
          <div className="pager">
            <Button variant="outline" disabled={!cursor} onClick={() => turn(cursor - 1)}>
              上页
            </Button>
            {cursor + 1} / {last + 1}
            <Button variant="outline" disabled={cursor === last} onClick={() => turn(cursor + 1)}>
              下页
            </Button>
          </div>
        )}
      </Panel>
      {active && (
        <Drawer name="事件详情" close={() => select('')} desc={active.name}>
          <Summary item={active} />
          <div className="row">
            {writable && <Button onClick={() => change('编辑', active.name)}>编辑事件</Button>}
            {writable && (
              <>
                <Button variant="outline" onClick={() => change('复制', active.name)}>
                  复制事件
                </Button>
                <Button variant="destructive" onClick={() => change('删除', active.name)}>
                  删除事件
                </Button>
              </>
            )}
            {can('read:events') && (
              <Button
                variant="outline"
                onClick={() => go('analytics', { tab: 'query', event_name: active.name })}
              >
                分析此事件
              </Button>
            )}
            {can('read:events') && (
              <Button variant="outline" onClick={() => go('events', { name: active.name })}>
                查看上报记录
              </Button>
            )}
          </div>
        </Drawer>
      )}
      {editor}
    </>
  );
}
