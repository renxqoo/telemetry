import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Panel, DataTable, Input, Empty, Result, useApp, useData, usePage } from './common';
import { useEditor, compact } from './editor';
import { Subscription } from './report-tools';
import { EventChoice, FieldSelect } from './behavior';
import { encode, type Row } from './model';
import { eventLabel } from './bi-data';

function MemberList({ selection }: { selection: Row }) {
  const { project, session, request, go, environment, range } = useApp();
  const [cursor, next] = useState<string[]>([]);
  const [open, show] = useState(false);
  const body = { environment, ...range, ...selection, limit: 50 };
  const query = { ...body, after_user_id: cursor.at(-1) };
  const members = useQuery<Row>({
    queryKey: [session.id, project.id, 'matching-users', query],
    queryFn: ({ signal }) => request('analytics/audience', {}, 'POST', query, undefined, signal),
  });
  return (
    <Panel name="匹配用户" note="按当前环境的全部服务计算，需要完整的服务读取权限。">
      <Result value={members}>
        {(d) => (
          <>
            <div className="between">
              <b>{d.total.toLocaleString()} 人</b>
              <div className="row">
                <Button variant="outline" onClick={() => go('analytics', { report: selection })}>
                  分析该人群
                </Button>
                {!selection.snapshot_id && (
                  <Button disabled={!d.total} onClick={() => show(true)}>
                    保存为分群
                  </Button>
                )}
              </div>
            </div>
            {open && (
              <Subscription task={{ endpoint: 'audience', body }} close={() => show(false)} />
            )}
            <DataTable
              rows={d.items}
              actions={(r) => (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => go('people', { user_id: r.user_id })}
                >
                  行为轨迹
                </Button>
              )}
            />
            <div className="row">
              <Button
                size="sm"
                variant="outline"
                disabled={!cursor.length}
                onClick={() => next(cursor.slice(0, -1))}
              >
                上页
              </Button>
              第 {cursor.length + 1} 页
              <Button
                size="sm"
                variant="outline"
                disabled={!d.next_after_user_id}
                onClick={() => next([...cursor, d.next_after_user_id])}
              >
                下页
              </Button>
            </div>
          </>
        )}
      </Result>
    </Panel>
  );
}

function Rules({ v, set, catalog }: { v: Row; set: (v: Row) => void; catalog: Row }) {
  const patch = (i: number, p: Row) =>
    set({
      ...v,
      conditions: v.conditions.map((r: Row, j: number) => (j === i ? { ...r, ...p } : r)),
    });
  return (
    <div className="stack">
      <label>
        分群标识
        <Input
          maxLength={58}
          placeholder="如 cart_waiting"
          value={v.name}
          onChange={(e) => set({ ...v, name: e.target.value })}
        />
      </label>
      <FieldSelect
        value={v.match}
        name="匹配方式"
        set={(match) => set({ ...v, match })}
        options={{ all: '同时满足全部条件', any: '满足任意条件' }}
      />
      {v.conditions.map((r: Row, i: number) => (
        <div key={i} className="formbox stack">
          <div className="between">
            <b>行为条件 {i + 1}</b>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              disabled={v.conditions.length === 1}
              onClick={() =>
                set({ ...v, conditions: v.conditions.filter((_: Row, j: number) => i !== j) })
              }
            >
              移除
            </Button>
          </div>
          <div className="studio-grid">
            <EventChoice
              name={'事件 ' + (i + 1)}
              value={r.event}
              set={(event) => patch(i, { event })}
              catalog={catalog}
            />
            <FieldSelect
              name="触发次数"
              value={r.op}
              set={(op) => patch(i, { op })}
              options={{ min: '至少', max: '至多', eq: '等于', none: '从未发生' }}
            />
            {r.op !== 'none' && (
              <label>
                次数
                <Input
                  type="number"
                  min={1}
                  value={r.count}
                  onChange={(e) => patch(i, { count: e.target.value })}
                />
              </label>
            )}
          </div>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        disabled={v.conditions.length >= 32}
        onClick={() =>
          set({ ...v, conditions: [...v.conditions, { op: 'min', event: '', count: 1 }] })
        }
      >
        + 添加行为条件
      </Button>
    </div>
  );
}
export function Segments() {
  const { project, environment, range, session, can, go, filters } = useApp();
  const catalog = useData('analytics/catalog', { environment });
  const path = 'admin/projects/' + encode(project.id);
  const writable =
    project.can_analyze_audiences && can('admin:control') && session.config_source === 'database';
  const data = useData(path, {}, writable);
  const { edit, editor } = useEditor();
  const snapshots = usePage('analytics/jobs', { environment, snapshots: 'true' });
  const [selector, select] = useState<Row | undefined>(filters.selection);
  const choices = (names: string[]) => Object.fromEntries((names ?? []).map((n) => [n, n]));
  function create() {
    const audiences = data.data?.audiences ?? { tags: [], segments: [] };
    edit({
      name: '新建行为分群',
      path,
      method: 'PATCH',
      revision: data.data!.revision,
      closeOnSave: true,
      note: '项目规则随查询时段重新计算，所有环境共用规则。每条条件生成一个项目标签，可在事件治理中维护。',
      value: { name: '', match: 'all', conditions: [{ op: 'min', event: '', count: 1 }] },
      render: (v, set) => <Rules v={v} set={set} catalog={catalog.data ?? {}} />,
      transform: (v) => {
        const name = v.name.trim();
        if (!/^[a-z][a-z0-9_.-]{0,57}$/.test(name))
          throw Error('用小写字母开头，限 58 位字母、数字、点、短横线和下划线');
        if (audiences.segments.some((s: Row) => s.name === name)) throw Error('分群标识已存在');
        const tags = v.conditions.map((c: Row, i: number) => {
          const count = Number(c.count);
          if (!c.event || (c.op !== 'none' && (!Number.isSafeInteger(count) || count < 1)))
            throw Error('请选择事件并输入正整数次数');
          const key = name + '.c' + (i + 1);
          if (audiences.tags.some((t: Row) => t.name === key))
            throw Error('标签已占用，请更换分群标识');
          return compact({
            kind: 'event',
            name: key,
            event_name: c.event,
            min: ['eq', 'min'].includes(c.op) ? count : undefined,
            max: c.op === 'none' ? 0 : ['eq', 'max'].includes(c.op) ? count : undefined,
          });
        });
        if (audiences.tags.length + tags.length > 32 || audiences.segments.length >= 32)
          throw Error('项目最多允许 32 个标签和 32 个分群');
        return {
          audiences: {
            tags: [...audiences.tags, ...tags],
            segments: [...audiences.segments, { name, [v.match]: tags.map((t: Row) => t.name) }],
          },
        };
      },
      preview: (r) => {
        return (
          <div className="stack">
            <b>
              创建 {r.name} · {r.match === 'all' ? '同时满足' : '任意满足'}
            </b>
            {r.conditions.map((c: Row, i: number) => (
              <span key={i}>
                {eventLabel(c.event, catalog.data?.event_labels ?? {})} ·{' '}
                {c.op === 'none'
                  ? '从未发生'
                  : c.op === 'eq'
                    ? '等于 ' + c.count + ' 次'
                    : c.op === 'min'
                      ? '至少 ' + c.count + ' 次'
                      : '至多 ' + c.count + ' 次'}
              </span>
            ))}
          </div>
        );
      },
      after: (_, v) => select({ segment: v.name.trim() }),
    });
  }
  return (
    <>
      <Panel
        name="项目分群与标签"
        note="动态计算当前时间范围内的用户。可选分群与标签，同时选择时两项都需满足。"
        tools={
          writable && (
            <Button disabled={!catalog.data || !data.data} onClick={create}>
              新建行为分群
            </Button>
          )
        }
      >
        <Result value={catalog}>
          {(d) =>
            !project.can_analyze_audiences ? (
              <Empty text="使用分群需要全部服务的事件权限，以及项目标签涉及的错误和链路权限。可联系项目管理员调整授权。" />
            ) : (
              <form
                className="studio-grid"
                onSubmit={(e) => {
                  e.preventDefault();
                  const values = new FormData(e.currentTarget);
                  select(compact({ segment: values.get('segment'), tag: values.get('tag') }));
                }}
              >
                {(['segment', 'tag'] as const).map((k) => (
                  <label key={k}>
                    {k === 'segment' ? '用户分群' : '用户标签'}
                    <select name={k} key={selector?.[k] ?? ''} defaultValue={selector?.[k] ?? ''}>
                      <option value="">全部</option>
                      {Object.keys(choices(d[k + 's'])).map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                ))}
                <Button>查询用户</Button>
              </form>
            )
          }
        </Result>
        {data.error && <p className="warn">无法载入项目规则，请刷新后重试。</p>}
      </Panel>
      {project.can_analyze_audiences && selector && (
        <MemberList key={JSON.stringify([range, selector])} selection={selector} />
      )}
      <Panel
        name="我的分群快照"
        note="从漏斗、留存、路径和分群查询保存。按版本分析，到期后自动失效。"
      >
        <Result value={snapshots}>
          {(d) => (
            <>
              {d.items.length ? (
                <DataTable
                  rows={d.items}
                  cols="name kind version created_at expires_at"
                  actions={(r) => (
                    <div className="row">
                      <Button variant="ghost" size="sm" onClick={() => go('jobs', { id: r.id })}>
                        查看名单
                      </Button>
                      {project.can_analyze_audiences && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            go('analytics', {
                              report: { snapshot_id: r.id, snapshot_version: r.version },
                            })
                          }
                        >
                          分析该人群
                        </Button>
                      )}
                    </div>
                  )}
                />
              ) : (
                <Empty text="暂未保存个人分群。打开漏斗的未转化名单即可保存。" />
              )}
              {snapshots.pager}
            </>
          )}
        </Result>
      </Panel>
      {editor}
    </>
  );
}
