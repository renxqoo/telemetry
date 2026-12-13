import { useState, useEffect } from 'react';
import { AlertForm, alertPayload } from './alert-form';
import {
  Panel,
  Button,
  Raw,
  Result,
  DataTable,
  Filters,
  Choice,
  Drawer,
  Failure,
  useApp,
  useData,
  usePage,
  Empty,
} from './common';
import { useEditor, Fields } from './editor';
import { encode, pick, period, interval, signals, display, title, type Row } from './model';
import { Trend } from './charts';

const kinds = [
  'new_issue',
  'issue_regression',
  'error_threshold',
  'trace_latency',
  'event_threshold',
  'event_drop',
  'behavior_anomaly',
  'log_threshold',
  'audience_change',
  'data_quality',
];
export function Alerts() {
  const { can, scope, environment, project, go, service } = useApp();
  const writable = can('manage:alerts', 'admin:control');
  const data = useData('alerts/rules', { environment });
  const { edit, editor } = useEditor();
  const [id, set] = useState('');
  const detail = useData('alerts/rules/' + id, { environment }, !!id);
  function rule(r?: Row) {
    const value = r
      ? {
          service: '',
          source: 'all',
          event_name: '',
          threshold_value: '',
          ...pick(
            r,
            'name enabled source service event_name threshold_value window_seconds cooldown_seconds log_level log_match baseline correlation',
          ),
        }
      : {
          name: '',
          kind: kinds[0],
          enabled: false,
          source: 'all',
          service: service || '',
          event_name: '',
          threshold_value: '',
          window_seconds: 300,
          cooldown_seconds: 300,
          channels: [{ type: 'webhook', url: '' }],
        };
    edit({
      name: r ? '编辑告警规则' : '新建告警规则',
      value,
      path: 'alerts/rules' + (r ? '/' + r.id : ''),
      method: r ? 'PATCH' : 'POST',
      query: r ? { environment } : undefined,
      render: (data, set) => (
        <AlertForm
          data={data}
          set={set}
          kind={r?.kind}
          choices={{
            kind: kinds,
            source: ['all', 'server', 'browser'],
            service: ['', ...project.services],
          }}
        />
      ),
      note: '编辑时保留现有通知通道。替换通道时请填写全部接收地址。',
      transform: (v) => alertPayload(v, r, scope.environment),
      preview: (v) => (
        <Raw
          label="将提交"
          expanded
          value={{
            ...alertPayload(v, r, scope.environment),
            ...(v.channels && {
              channels: v.channels.map((ch: Row) => ({
                type: ch.type,
                url: new URL(ch.url).origin,
                secret: ch.secret === null ? '移除' : ch.secret ? '已填写' : '未填写',
              })),
            }),
          }}
        />
      ),
    });
  }
  function action(r: Row, type: string) {
    const test = type === '测试投递',
      del = type === '删除';
    edit({
      name: type + ' · ' + r.name,
      path: 'alerts/rules/' + r.id + (test ? '/test' : ''),
      method: test ? 'POST' : del ? 'DELETE' : 'PATCH',
      danger: test || del,
      query: { environment },
      before: r,
      value: test || del ? undefined : { enabled: !r.enabled },
      confirm: test
        ? '将向已配置通道发送真实测试通知，禁用的规则也会投递。请确认接收方。'
        : undefined,
      after: test ? (response) => go('deliveries', { outbox_id: response.outbox_id }) : undefined,
    });
  }
  return (
    <>
      <Panel
        name="告警规则"
        note={'当前环境 · ' + environment}
        tools={writable && <Button onClick={() => rule()}>新建规则</Button>}
      >
        <Result value={data}>
          {(d) => (
            <DataTable
              rows={d.items}
              cols="name kind enabled service window_seconds"
              open={(r) => set(r.id)}
              actions={
                writable
                  ? (r) => (
                      <>
                        {[r.enabled ? '停用' : '启用', '测试投递', '删除'].map((v) => (
                          <Button key={v} variant="outline" size="sm" onClick={() => action(r, v)}>
                            {v}
                          </Button>
                        ))}
                      </>
                    )
                  : undefined
              }
            />
          )}
        </Result>
      </Panel>
      {id && (
        <Drawer name="规则详情" close={() => set('')}>
          <Result value={detail}>
            {(r) => (
              <>
                <h3>{r.name}</h3>
                <p>
                  {environment} · {r.service ?? '全部服务'} · {r.kind} · {r.window_seconds} 秒
                </p>
                <Raw value={r} label="规则与通道预览" expanded />
                <div className="row">
                  <Button variant="outline" onClick={() => go('deliveries', { rule_id: id })}>
                    投递历史
                  </Button>
                  {writable && (
                    <Button
                      onClick={() => {
                        set('');
                        rule(r);
                      }}
                    >
                      编辑规则
                    </Button>
                  )}
                </div>
              </>
            )}
          </Result>
        </Drawer>
      )}
      {editor}
    </>
  );
}
export function Deliveries() {
  const { scope, range, go, filters, zoom: focus } = useApp();
  const [item, set] = useState<Row>();
  const params = { ...scope, ...range, ...filters };
  const report = useData('monitoring/deliveries', { ...params, step: interval(range) });
  const list = usePage('alerts/deliveries', params);
  const { refetch } = list;
  const [timeout, stop] = useState(false);
  const { focus: move } = useApp();
  const tracking = filters.outbox_id;
  const waiting = !!tracking && !list.data?.items.length;
  useEffect(() => {
    if (!waiting || timeout) return;
    const timer = setTimeout(() => stop(true), 60000);
    let delay = 2000;
    function follow() {
      move(period(60));
      delay = Math.min(delay * 2, 12000);
      poll = setTimeout(follow, delay);
    }
    let poll = setTimeout(follow, delay);
    return () => {
      clearTimeout(poll);
      clearTimeout(timer);
    };
  }, [waiting, tracking, timeout, move]);
  return (
    <>
      <Filters
        fields="rule_id outbox_id channel_type status is_test"
        value={filters}
        apply={(v) => go('deliveries', v)}
        choices={{
          status: ['pending', 'sent', 'failed', 'suppressed'],
          is_test: ['true', 'false'],
          channel_type: ['webhook', 'feishu', 'dingtalk', 'slack'],
        }}
      />
      {waiting && (
        <div className="row">
          <p className="warn">
            {timeout ? '尚无投递结果，请稍后重新查询' : '等待投递结果，已入队不代表发送成功'}
          </p>
          <Button
            onClick={() => {
              move(period(60));
              void refetch();
            }}
          >
            查询
          </Button>
        </div>
      )}
      <Result value={report}>
        {(d) => (
          <Panel
            name="投递趋势"
            note={
              '成功率 ' +
              display(d.totals.success_rate, 'success_rate') +
              ' · 已发送 /（已发送 + 失败）'
            }
          >
            <div className="summary-strip">
              {['sent', 'failed', 'pending', 'suppressed'].map((k) => (
                <button
                  type="button"
                  key={k}
                  aria-pressed={filters.status === k}
                  onClick={() =>
                    go('deliveries', { ...filters, status: filters.status === k ? undefined : k })
                  }
                >
                  <small>{title(k)}</small>
                  <strong>{display(d.totals[k])}</strong>
                </button>
              ))}
            </div>
            <Trend
              keys="sent failed pending suppressed"
              style="bar"
              rows={d.series}
              choose={(r, status) => {
                focus({ from: r.from, to: r.to });
                go('deliveries', { ...filters, status });
              }}
            />
            <DataTable
              rows={d.channels}
              cols="channel_type sent failed pending suppressed success_rate"
              open={(r) => go('deliveries', { ...filters, channel_type: r.channel_type })}
            />
          </Panel>
        )}
      </Result>
      <Panel name="通道投递明细">
        <Result value={list}>
          {(d) => (
            <>
              <DataTable
                rows={d.items}
                cols="created_at status channel_type service is_test attempts last_error rule_id"
                open={set}
              />
              {list.pager}
            </>
          )}
        </Result>
      </Panel>
      {item && (
        <Drawer name="投递详情" close={() => set(undefined)}>
          <Raw value={item} expanded />
        </Drawer>
      )}
    </>
  );
}
export function People() {
  const { environment, range, scope, can, filters, go, request, project } = useApp();
  const { user_id: id } = filters;
  const profile = useData('users/' + encode(id) + '/profile', { environment }, !!id);
  const available = ['event', 'error', 'log', 'trace', 'replay'].filter((k) =>
    can('read:' + k + 's'),
  );
  const timeline = usePage(
    'users/' + encode(id) + '/timeline',
    { ...scope, ...range, signals: available.join(',') },
    !!id && can('read:events'),
  );
  const [data, show] = useState<Row>(),
    [error, fail] = useState<unknown>();
  const { edit, editor } = useEditor();
  const actions: Row = {
    resolve: { namespace: '', external_id: '' },
    history: { account_id: '' },
    profile: { user_id: id ?? '' },
    behavior: { account_id: '', ...range },
    organization: { organization_id: '' },
    erasure: { job_id: '' },
  };
  const writes: Row = {
    bind: {
      links: [{ namespace: '', external_id: '', account_id: null, expected_account_id: null }],
    },
    merge: { source: '', target: '' },
    undo: { change_id: '' },
    organization: { organization_id: '', expected_version: 0, members: [], properties: {} },
    forget: { account_id: '' },
  };
  const [query, set] = useState<Row>({ action: 'resolve', ...actions.resolve });
  return (
    <>
      <Filters value={filters} fields="user_id" apply={(v) => go('people', v)} />
      {id && (
        <>
          <Panel name="用户画像">
            <Result value={profile}>{(d) => <Raw value={d} expanded />}</Result>
          </Panel>
          {can('read:events') && (
            <Panel name="活动时间线">
              <Result value={timeline}>
                {(d) => (
                  <>
                    <DataTable rows={d.items} open={show} />
                    {timeline.pager}
                  </>
                )}
              </Result>
            </Panel>
          )}
        </>
      )}
      {can('read:events') && (
        <Panel name="账号、别名与组织" note="查询账号关系需要当前项目全部服务的权限。">
          <Choice
            translate
            value={query.action}
            label="查询类型"
            options={Object.keys(actions)}
            onChange={(action) => set({ action, ...actions[action] })}
          />
          <Fields value={query} set={set} locked={['action']} />
          <Button
            onClick={() => {
              fail(undefined);
              void request('accounts/query', {}, 'POST', { environment, query })
                .then(show)
                .catch(fail);
            }}
          >
            查询关系
          </Button>
          <Failure error={error} />
        </Panel>
      )}
      {can('admin:control') && (
        <Panel name="管理账号关系">
          <div className="row">
            {Object.entries(writes).map(([action, v], i) => (
              <Button
                variant="outline"
                key={action}
                onClick={() =>
                  edit({
                    name: action,
                    path: 'accounts/manage',
                    value: { ...v, action },
                    locked: ['action'],
                    transform: (change) => ({ change, environment, projects: [project.id] }),
                    danger: true,
                    after: show,
                  })
                }
              >
                {['绑定或解绑', '合并', '撤销', '组织关系', '遗忘'][i]}
              </Button>
            ))}
          </div>
        </Panel>
      )}
      {data && (
        <Drawer name="记录" close={() => show(undefined)}>
          <Raw value={data} expanded />
        </Drawer>
      )}
      {editor}
    </>
  );
}
export function Jobs() {
  const { filters, go, environment } = useApp();
  const { edit, editor } = useEditor();
  const list = usePage('analytics/jobs', { environment, ...pick(filters, 'state kind') });
  const { id } = filters;
  const path = 'analytics/jobs/' + encode(id);
  const job = useData(
    path,
    { environment, ...pick(filters, 'version after_user_id changes') },
    !!id,
  );
  return (
    <>
      <Filters fields="state kind" value={filters} apply={(v) => go('jobs', v)} />
      <Panel name="个人任务">
        <Result value={list}>
          {(d) => (
            <>
              <DataTable
                rows={d.items}
                cols="name kind state version attempts created_at next_run expires_at"
                open={(r) => go('jobs', { id: r.id })}
              />
              {list.pager}
            </>
          )}
        </Result>
      </Panel>
      {id && (
        <Panel name={'任务 · ' + id}>
          <Filters
            fields="version changes after_user_id"
            choices={{ changes: ['true', 'false'] }}
            value={filters}
            apply={(v) => go('jobs', { id, ...v })}
          />
          <div className="row">
            {['refresh', 'retry', 'cancel'].map((action, i) => (
              <Button
                variant="outline"
                key={action}
                onClick={() =>
                  edit({
                    name: ['立即刷新', '失败重试', '取消任务'][i],
                    path: path + '/' + action,
                    query: { environment },
                    danger: i === 2,
                  })
                }
              >
                {['立即刷新', '失败重试', '取消'][i]}
              </Button>
            ))}
          </div>
          <Result value={job}>
            {(d) => (
              <>
                {d.trend && (
                  <>
                    <Trend
                      rows={[...d.trend].reverse()}
                      keys="total joined departed"
                      x="version"
                      style="line"
                    />
                    <DataTable
                      rows={d.trend}
                      open={(v) => go('jobs', { id, version: v.version })}
                    />
                  </>
                )}
                {d.items && <DataTable rows={d.items} />}
                {d.next_after_user_id && (
                  <Button
                    onClick={() => go('jobs', { ...filters, after_user_id: d.next_after_user_id })}
                  >
                    下一页成员
                  </Button>
                )}
                <Raw expanded value={d} label="任务与执行结果" />
              </>
            )}
          </Result>
        </Panel>
      )}
      {editor}
    </>
  );
}
function BoardView({ board }: { board: Row }) {
  const { project, range, scope } = useApp();
  const d = board.definition;
  const minutes = (Date.parse(range.to) - Date.parse(range.from)) / 60000;
  const allowed = signals(project);
  const data = useData(
    'monitoring/overview',
    { ...scope, service: d.service, ...range, step: interval(range), signals: allowed },
    !!allowed && (!d.service || project.services.includes(d.service)),
  );
  if (!allowed || (d.service && !project.services.includes(d.service)))
    return <Empty text="无权查看此看板的信号或服务" />;
  return (
    <Result value={data}>
      {(r) => (
        <div className="duo">
          {d.panels.map((panel: Row, i: number) => (
            <Panel
              key={i}
              name={title(panel.metric)}
              className={panel.width === 2 ? 'wide' : ''}
              note={
                display(r.totals[panel.metric], panel.metric) +
                ' · ' +
                display(minutes) +
                ' 分钟 · ' +
                (d.service ?? '全部服务')
              }
            >
              {panel.metric in r.totals ? (
                <Trend keys={panel.metric} rows={r.series} style={panel.style} />
              ) : (
                <Empty text="缺少此信号的读取权限" />
              )}
            </Panel>
          ))}
        </div>
      )}
    </Result>
  );
}
export function Boards() {
  const { filters, session, go, service, project, range, zoom } = useApp();
  function boardWindow(minutes: number) {
    const target = period(minutes, Date.parse(range.to));
    if (target.from !== range.from) zoom(target);
  }
  const { editor, edit } = useEditor();
  const data = usePage('boards', {});
  const { id } = filters;
  const board = useData('boards/' + id, {}, !!id);
  function form(b?: Row) {
    const panel = { metric: 'event_count', style: 'line', width: 1 };
    edit({
      name: '看板布局',
      path: b ? 'boards/' + b.id : 'boards',
      method: b ? 'PATCH' : 'POST',
      revision: b?.version,
      before: b?.definition,
      ...(b && {
        closeOnSave: true,
        after: (_result: unknown, saved: Row) => boardWindow(saved.minutes),
      }),
      value: b?.definition ?? {
        name: '',
        service,
        visibility: 'private',
        minutes: Math.round((Date.parse(range.to) - Date.parse(range.from)) / 60000) || 1,
        panels: [panel],
      },
      render: (v, set) => {
        const { panels, ...info } = v;
        return (
          <>
            <Fields
              value={info}
              choices={{ service: ['', ...project.services], visibility: ['private', 'project'] }}
              set={(q) => set({ ...q, panels })}
            />
            {panels.map((p: Row, i: number) => (
              <div className="row" key={i}>
                <Choice
                  translate
                  label="指标"
                  options={[
                    'event_count',
                    'error_count',
                    'affected_users',
                    'error_rate',
                    'span_count',
                    'span_error_count',
                    'p50_ms',
                    'p95_ms',
                    'p99_ms',
                  ]}
                  value={p.metric}
                  onChange={(metric) =>
                    set({
                      ...v,
                      panels: panels.map((x: Row, j: number) => (i === j ? { ...p, metric } : x)),
                    })
                  }
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    set({
                      ...v,
                      panels: panels.map((x: Row, j: number) =>
                        i === j ? { ...p, style: p.style === 'bar' ? 'line' : 'bar' } : x,
                      ),
                    })
                  }
                >
                  {p.style === 'bar' ? '柱状' : '折线'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    set({
                      ...v,
                      panels: panels.map((x: Row, j: number) =>
                        i === j ? { ...p, width: 3 - p.width } : x,
                      ),
                    })
                  }
                >
                  {p.width === 2 ? '整行' : '半行'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() =>
                    set({ ...v, panels: panels.filter((_: Row, j: number) => i !== j) })
                  }
                >
                  移除
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              onClick={() => set({ ...v, panels: [...panels, panel] })}
            >
              添加面板
            </Button>
          </>
        );
      },
    });
  }
  return (
    <>
      <Panel name="已保存看板" tools={<Button onClick={() => form()}>新建看板</Button>}>
        <Result value={data}>
          {(d) => (
            <>
              <DataTable
                rows={d.items.map((b: Row) => ({ ...b, ...b.definition }))}
                cols="name visibility minutes version updated_at"
                open={(r) => {
                  go('boards', { id: r.id });
                  boardWindow(r.minutes);
                }}
              />
              {data.pager}
            </>
          )}
        </Result>
      </Panel>
      {id && (
        <Result value={board}>
          {(d) => (
            <>
              <div className="between">
                <h2>{d.definition.name}</h2>
                <div className="row">
                  <Button variant="outline" onClick={() => boardWindow(d.definition.minutes)}>
                    看板默认时长 · {d.definition.minutes} 分钟
                  </Button>
                  <Button variant="ghost" onClick={() => go('boards')}>
                    返回看板列表
                  </Button>
                </div>
              </div>
              {d.owner === 'member:' + session.id && (
                <div className="row">
                  <Button variant="outline" onClick={() => form(d)}>
                    编辑布局
                  </Button>
                  <Button
                    variant="destructive"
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
                    删除
                  </Button>
                </div>
              )}
              <BoardView board={d} />
            </>
          )}
        </Result>
      )}
      {editor}
    </>
  );
}
