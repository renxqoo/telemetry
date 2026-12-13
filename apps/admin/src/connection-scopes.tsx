import { Plus } from 'lucide-react';
import { Button, Panel, DataTable, useApp } from './common';
import { ScopeInputs } from './credentials';
import { type Edit } from './editor';
import { type Row } from './model';

export function ScopeList({
  d,
  path,
  edit,
  writable,
}: {
  d: Row;
  path: string;
  edit: (e: Edit) => void;
  writable: boolean;
}) {
  const { page, project, go, session } = useApp();
  const env = page === 'environments',
    field = env ? 'environment' : 'service',
    key = env ? 'environments' : 'services',
    meta = field + '_settings',
    name = env ? '环境' : '应用';
  const ids: string[] = d[key],
    settings: Row[] = d[meta] ?? [];
  const rows = ids.map((id, i) => {
    const refs = [
      ...d.browser_keys.filter((c: Row) => c[field] === id),
      ...d.service_accounts.filter((c: Row) => c[key].includes(id)),
    ];
    const info = settings.find((s) => s.id === id);
    return {
      id,
      name: info?.name ?? id,
      disabled: !!info?.disabled,
      credentials: refs.length,
      access: project[key].includes(id) ? '已授权' : '待授权',
      primary: env && i === 0,
    };
  });
  function action(method: '添加' | '编辑' | '停用' | '启用' | '删除' | '设为默认', r?: Row) {
    const add = !r,
      remove = method === '删除',
      primary = method === '设为默认',
      form = method === '编辑' || add;
    const title = method + name;
    const note = add
      ? '新范围不会自动分配给成员。请在成员授权中更新访问范围，项目管理权限要求覆盖所有环境和服务。'
      : remove
        ? '仅可移除未使用的标识。请先核对凭证、授权、看板和已存数据。已有数据时请使用停用。'
        : primary
          ? '新会话优先选择该环境，成员仍只看到授权范围。'
          : form
            ? '显示名称可修改，应用代码使用的标识保持不变。'
            : method === '停用'
              ? '停止该范围内的 SDK 采集，保留历史数据查询权限。'
              : '恢复该范围的采集，单独停用的凭证仍然停用。';
    edit({
      path,
      method: 'PATCH',
      name: title,
      note,
      revision: d.revision,
      danger: remove || method === '停用',
      closeOnSave: true,
      value: { name: r?.name ?? '', id: r?.id ?? '' },
      render: (v, set) =>
        form ? (
          <ScopeInputs field={field} value={v} edit={!add} set={set} />
        ) : (
          <strong>
            {r?.name} · {r?.id}
          </strong>
        ),
      preview: (v) => (
        <div className="scope-preview">
          {title} · {v.name}（{v.id}）<small>{note}</small>
        </div>
      ),
      transform: (v) => {
        if (add && ids.includes(v.id)) throw new Error('该标识已存在');
        if (!v.name.trim()) throw new Error('请填写名称');
        const rest = ids.filter((id) => id !== v.id);
        if (primary) return { [key]: [v.id, ...rest] };
        const other = settings.filter((s) => s.id !== v.id);
        if (remove) return { [key]: rest, [meta]: other };
        return {
          [key]: add ? [...ids, v.id] : ids,
          [meta]: [
            ...other,
            { id: v.id, name: v.name.trim(), disabled: form ? !!r?.disabled : method === '停用' },
          ],
        };
      },
    });
  }
  return (
    <Panel
      name={env ? '项目环境' : '应用与服务列表'}
      note={
        env
          ? '每个环境分别统计。默认环境用于首次进入项目，可在顶部切换。'
          : '应用是数据的来源，例如一个网站、API 或后台任务。不同环境可以复用同一服务标识。'
      }
      tools={
        writable && (
          <Button onClick={() => action('添加')}>
            <Plus />
            新建{name}
          </Button>
        )
      }
    >
      <DataTable
        rows={rows}
        cols="name id credentials access disabled"
        headers={{
          id: env ? '环境标识' : '服务标识',
          credentials: '关联凭证',
          access: '我的数据范围',
          disabled: '采集状态',
        }}
        format={(k, r) =>
          k === 'name' ? (
            <b>
              {r.name} {r.primary && <span className="scope-default">默认</span>}
            </b>
          ) : k === 'disabled' ? (
            <span className="connect-state" data-ok={!r.disabled}>
              {r.disabled ? '已停用' : '已启用'}
            </span>
          ) : undefined
        }
        actions={
          writable
            ? (r) => (
                <div className="row">
                  <Button variant="ghost" size="sm" onClick={() => action('编辑', r)}>
                    编辑
                  </Button>
                  {env && !r.primary && !r.disabled && (
                    <Button variant="ghost" size="sm" onClick={() => action('设为默认', r)}>
                      设为默认
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => action(r.disabled ? '启用' : '停用', r)}
                  >
                    {r.disabled ? '启用' : '停用'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={ids.length === 1 || r.credentials > 0}
                    title={
                      r.credentials
                        ? '请先移除关联凭证'
                        : ids.length === 1
                          ? '至少保留一项'
                          : '删除未使用的标识'
                    }
                    onClick={() => action('删除', r)}
                  >
                    删除
                  </Button>
                </div>
              )
            : undefined
        }
      />
      <div className="between">
        <small>新范围需要单独授权。删除会检查关联凭证、成员授权与历史数据。</small>
        {session.platform && (
          <Button size="sm" variant="outline" onClick={() => go('members')}>
            成员授权
          </Button>
        )}
      </div>
    </Panel>
  );
}
