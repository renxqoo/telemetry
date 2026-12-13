import { useState } from 'react';
import { ArrowRight, Globe, KeyRound, Server, Activity, Plus } from 'lucide-react';
import {
  useApp,
  Button,
  Panel,
  DataTable,
  Input,
  Drawer,
  Failure,
  useData,
  Result,
} from './common';
import { display, encode, type Row } from './model';
import { useEditor, type Edit } from './editor';
import { credentialEdit } from './credentials';
import { ScopeList } from './connection-scopes';
import { InstallGuide } from './install-guide';
import {
  activity,
  kindNames,
  kinds,
  permissions,
  signalNames,
  type ConnectionKind,
} from './connection-data';

const routes = [
  {
    icon: Globe,
    kind: 'browser',
    title: '浏览器接入',
    stack: 'JavaScript · React · Next.js',
    description: '采集页面浏览、点击、前端异常和会话回放。',
  },
  {
    icon: Server,
    kind: 'server',
    title: '服务端接入',
    stack: 'Node.js · Bun · Go · HTTP',
    description: '采集后端业务事件、异常、日志和性能链路。',
  },
  {
    icon: KeyRound,
    kind: 'query',
    title: 'API 查询接入',
    stack: 'BI 工具 · API · CLI',
    description: '为报表或自动化任务单独分配数据读取权限。',
  },
] as const;

function Summary({
  data,
  start,
  readOnly,
}: {
  data: Row;
  start: (k: ConnectionKind) => void;
  readOnly: boolean;
}) {
  const { project, service, go, environment, session, can } = useApp();
  const stats = useData('console/connections', { environment }, !!environment);
  return (
    <>
      <div className="connect-tiles">
        {routes.map(({ icon: Icon, kind, title, stack, description }) => (
          <button
            key={kind}
            className="connect-tile"
            onClick={() => (readOnly ? go('credentials', { kind }) : start(kind))}
          >
            <span className="connect-icon">
              <Icon size={22} />
            </span>
            <strong>{title}</strong>
            <small>{stack}</small>
            <span>{description}</span>
            <b>
              {readOnly ? '查看凭证' : '开始接入'}
              <ArrowRight size={15} />
            </b>
          </button>
        ))}
      </div>
      <Panel
        name="接入概况"
        note={'近 24 小时 · ' + (environment || '暂无授权环境') + ' · 仅统计有权读取的信号'}
        tools={
          <div className="row">
            {can('read:events') && (
              <Button size="sm" variant="outline" onClick={() => go('debug')}>
                <Activity />
                实时调试
              </Button>
            )}
            {can('read:events', 'read:errors', 'admin:control') && (
              <Button size="sm" variant="outline" onClick={() => go('diagnostics')}>
                接入诊断
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => go('credentials')}>
              管理凭证
            </Button>
          </div>
        }
      >
        {!environment ? (
          <small>请先在成员授权中分配环境和服务。</small>
        ) : (
          <Result value={stats}>
            {(usage) => {
              const rows = project.services
                .filter((id) => !service || service === id)
                .map((id) => {
                  const signals: Row[] = usage.services.filter((s: Row) => s.service === id);
                  const app = data.service_settings?.find((v: Row) => v.id === id);
                  const disabled =
                    app?.disabled ||
                    data.environment_settings?.some((s: Row) => s.id === environment && s.disabled);
                  const count = signals.reduce((n, r) => n + r.count, 0);
                  const last = signals
                    .map((r) => r.last_at)
                    .sort((a, b) => Date.parse(a) - Date.parse(b))
                    .at(-1);
                  return {
                    id,
                    name: app?.name ?? id,
                    count: usage.kinds.length ? count : null,
                    events: usage.kinds.includes('event')
                      ? (signals.find((r) => r.kind === 'event')?.count ?? 0)
                      : null,
                    last_received_at: last,
                    disabled,
                    signal: disabled
                      ? '已停用'
                      : !usage.kinds.length
                        ? '无读取权限'
                        : count
                          ? '已接收'
                          : '暂无上报',
                  };
                });
              const active = rows.filter((r) => r.count).length;
              const total = rows.reduce((s, r) => s + (r.count ?? 0), 0);
              return (
                <>
                  <div className="connect-figures">
                    <div>
                      <small>授权应用</small>
                      <strong>{rows.length}</strong>
                    </div>
                    <div>
                      <small>
                        应用上报覆盖率 · {active} / {rows.length}
                      </small>
                      <strong>
                        {usage.kinds.length && rows.length
                          ? ((active / rows.length) * 100).toFixed(1) + '%'
                          : '—'}
                      </strong>
                    </div>
                    <div>
                      <small>信号总量</small>
                      <strong>{usage.kinds.length ? display(total) : '—'}</strong>
                    </div>
                    <div>
                      <small>普通事件</small>
                      <strong>
                        {usage.kinds.includes('event')
                          ? display(rows.reduce((s, r) => s + (r.events ?? 0), 0))
                          : '—'}
                      </strong>
                    </div>
                  </div>
                  <DataTable
                    rows={rows}
                    cols="name count events last_received_at signal"
                    headers={{
                      name: '应用与服务',
                      count: '上报量及占比',
                      events: '事件数',
                      signal: '采集状态',
                    }}
                    format={(k, r) =>
                      k === 'count' ? (
                        <div className="connect-bar">
                          <i style={{ width: ((r.count ?? 0) / Math.max(total, 1)) * 100 + '%' }} />
                          {display(r.count)}{' '}
                          {total > 0 && <small> · {((100 * r.count) / total).toFixed(1)}%</small>}
                        </div>
                      ) : k === 'signal' ? (
                        <span className="connect-state" data-ok={!r.disabled && r.count > 0}>
                          {r.signal}
                        </span>
                      ) : k === 'name' ? (
                        <b>
                          {r.name}
                          {r.name !== r.id && <small> · {r.id}</small>}
                        </b>
                      ) : undefined
                    }
                    actions={(r) => (
                      <div className="row">
                        {can('read:events') && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => go('debug', { service: r.id })}
                          >
                            调试
                          </Button>
                        )}
                        {!readOnly && !r.disabled && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => go('credentials', { app: r.id })}
                          >
                            配置接入
                          </Button>
                        )}
                      </div>
                    )}
                  />
                </>
              );
            }}
          </Result>
        )}
        <div className="between">
          <small>信号总量包括事件、异常、日志与链路 Span。新范围需要分配成员权限。</small>
          {session.platform && (
            <Button size="sm" variant="ghost" onClick={() => go('members')}>
              成员授权
            </Button>
          )}
        </div>
      </Panel>
    </>
  );
}

function CredentialList({
  d,
  path,
  edit,
  readOnly,
}: {
  d: Row;
  path: string;
  edit: (e: Edit) => void;
  readOnly: boolean;
}) {
  const { environment, filters, session, project, go } = useApp();
  const kind: ConnectionKind = filters.kind ?? 'browser';
  const [guide, show] = useState<Row>();
  const app = filters.app ?? '',
    env = filters.env ?? '';
  const usage = useData(
    'console/connections',
    { environment: env || environment },
    !!(env || environment) && project.environments.includes(env || environment),
  );
  const browser = kind === 'browser',
    query = kind === 'query';
  function byKind(k: ConnectionKind): Row[] {
    return k === 'browser'
      ? d.browser_keys
      : d.service_accounts.filter(
          (r: Row) =>
            r.permissions.some((p: string) => p.startsWith('write:')) === (k === 'server'),
        );
  }
  function modify(r: Row, operation: string) {
    const id = r.key ?? r.key_id;
    if (operation === '轮换')
      return edit(credentialEdit(d, path, kind, env || environment, app, r));
    const name = operation + kindNames[kind] + '凭证';
    const revoke = operation === '撤销',
      rename = operation === '修改名称';
    edit({
      path: path + (browser ? '/browser-keys/' : '/service-accounts/') + encode(id),
      method: revoke ? 'DELETE' : 'PATCH',
      revision: d.revision,
      name,
      danger: revoke || operation === '停用',
      closeOnSave: true,
      note: revoke ? '撤销后无法恢复。请先确认应用已切换凭证。' : '修改仅作用于选中的凭证。',
      value: revoke
        ? undefined
        : rename
          ? { display_name: r.display_name ?? '' }
          : { disabled: !r.disabled },
      render: (v, set) =>
        rename ? (
          <label>
            凭证名称
            <Input
              value={v.display_name}
              maxLength={80}
              required
              onChange={(e) => set({ display_name: e.target.value })}
            />
          </label>
        ) : (
          <strong>{id}</strong>
        ),
      preview: (v) => (
        <p>
          {operation} · {id} {v.display_name}
        </p>
      ),
      before: revoke ? { [browser ? 'key' : 'key_id']: id } : undefined,
    });
  }
  const entries = byKind(kind).filter(
    (r) =>
      (!app || (r.services ?? [r.service]).includes(app)) &&
      (!env || (r.environments ?? [r.environment]).includes(env)),
  );
  const rows = entries.map((r) => {
    const id = r.key ?? r.key_id;
    const matches = (r.environments ?? [r.environment]).includes(env || environment);
    const list = matches ? activity(kind, r, usage.data, app) : [];
    const reasons = query
      ? r.permissions.map((p: string) => permissions[p] ?? p)
      : browser
        ? ['事件与异常', ...(r.allow_logs ? ['日志'] : []), ...(r.allow_replay ? ['会话回放'] : [])]
        : r.permissions.map((p: string) => permissions[p]);
    const history =
      query && !(session.platform && session.can_audit)
        ? '需要审计权限'
        : !matches
          ? '其他环境'
          : !usage.data
            ? '—'
            : !query && !usage.data.kinds.length
              ? '无读取权限'
              : list.length
                ? display(list[0]!.last_at, 'received_at')
                : '无记录';
    return {
      ...r,
      identifier: id,
      label: r.display_name ?? id,
      env: (r.environments ?? [r.environment]).join('、'),
      apps: (r.services ?? [r.service]).join('、'),
      rights: reasons.join('、'),
      history,
    };
  });
  return (
    <>
      <div className="connect-tabs">
        {kinds.map((k) => (
          <button
            type="button"
            key={k}
            aria-pressed={k === kind}
            onClick={() => {
              go('credentials', { ...filters, kind: k });
              show(undefined);
            }}
          >
            {kindNames[k]}凭证 <small>{byKind(k).length}</small>
          </button>
        ))}
      </div>
      <Panel
        name={browser ? '浏览器 Key' : query ? 'API 查询凭证' : '服务端凭证'}
        note={
          browser
            ? '用于网站前端。每个 Key 绑定一个环境、一个应用及允许访问的网站。'
            : query
              ? '用于读取数据或管理项目。与应用上报账号分开授权。'
              : '用于后端 SDK，私密令牌仅在创建时提供。选择单个服务和环境可获得 DSN。'
        }
        tools={
          !readOnly && (
            <Button onClick={() => edit(credentialEdit(d, path, kind, env || environment, app))}>
              <Plus />
              {browser ? '创建浏览器 Key' : '创建' + kindNames[kind] + '凭证'}
            </Button>
          )
        }
      >
        <div className="row">
          <select
            aria-label="筛选环境"
            value={env}
            onChange={(e) => go('credentials', { ...filters, env: e.target.value })}
          >
            <option value="">全部环境</option>
            {d.environments.map((id: string) => (
              <option key={id}>{id}</option>
            ))}
          </select>
          <select
            aria-label="筛选应用"
            value={app}
            onChange={(e) => go('credentials', { ...filters, app: e.target.value })}
          >
            <option value="">全部应用</option>
            {d.services.map((id: string) => (
              <option key={id}>{id}</option>
            ))}
          </select>
          <small>
            近 24 小时{query ? '查询审计' : '上报回执'} · {env || environment || '无授权环境'}
          </small>
        </div>
        <Failure error={usage.error} />
        <DataTable
          rows={rows}
          cols={'label env apps rights ' + (browser ? 'origins ' : '') + 'history disabled'}
          headers={{
            label: '凭证名称 / 标识',
            env: '环境',
            apps: '应用',
            rights: '已授权',
            history: query ? '最近查询' : '最近上报',
            disabled: '凭证状态',
          }}
          format={(k, r) =>
            k === 'label' ? (
              <div>
                <b>{r.label}</b>
                {r.label !== r.identifier && (
                  <div>
                    <small>{r.identifier}</small>
                  </div>
                )}
              </div>
            ) : k === 'disabled' ? (
              <span className="connect-state" data-ok={!r.disabled}>
                {r.disabled ? '已停用' : '已启用'}
              </span>
            ) : undefined
          }
          actions={(r) => (
            <div className="row">
              <Button size="sm" variant="ghost" onClick={() => show(r)}>
                接入指南
              </Button>
              {!readOnly && (
                <Button size="sm" variant="outline" onClick={() => show({ ...r, manage: true })}>
                  管理
                </Button>
              )}
            </div>
          )}
        />
      </Panel>
      {guide && (
        <Drawer
          name={guide.manage ? '管理凭证' : '接入指南'}
          desc={guide.identifier + ' · ' + guide.env + ' / ' + guide.apps}
          close={() => show(undefined)}
        >
          {guide.manage ? (
            <>
              <div className="scope-preview">
                <b>{guide.label}</b>
                {guide.rights}
                <small>
                  {guide.history} · {env || environment} · 近 24 小时
                </small>
              </div>
              {activity(kind, guide, usage.data, app).length > 0 && (
                <>
                  <h3>近 24 小时使用记录</h3>
                  <DataTable
                    rows={activity(kind, guide, usage.data, app)}
                    cols={query ? 'count last_at' : 'service kind count last_at'}
                    headers={{
                      kind: '信号',
                      last_at: '最近使用',
                      count: query ? '查询次数' : '接收数量',
                    }}
                    format={(k, r) => (k === 'kind' ? signalNames[r.kind] : undefined)}
                  />
                </>
              )}
              {['修改名称', guide.disabled ? '启用' : '停用', '轮换', '撤销'].map((label) => (
                <Button
                  key={label}
                  variant={label === '撤销' ? 'destructive' : 'outline'}
                  onClick={() => {
                    show(undefined);
                    modify(guide, label);
                  }}
                >
                  {label}
                </Button>
              ))}
              <small>轮换会生成新的凭证。确认新凭证接入后再撤销原凭证。</small>
              {session.platform && session.can_audit && (
                <Button variant="ghost" onClick={() => go('audit')}>
                  操作审计
                </Button>
              )}
            </>
          ) : (
            <InstallGuide
              kind={kind}
              credential={{ ...guide, collector_origin: d.collector_origin }}
              catalog={d}
            />
          )}
        </Drawer>
      )}
    </>
  );
}

export function Connections() {
  const { project, page, session, environment, service } = useApp();
  const path = 'admin/projects/' + encode(project.id),
    data = useData(path);
  const { edit, editor } = useEditor();
  const readOnly = session.config_source !== 'database';
  return (
    <>
      {readOnly && <p className="warn">文件配置源 · 当前仅可查看，请在配置文件中修改。</p>}
      <Result value={data}>
        {(d) =>
          page === 'connect' ? (
            <Summary
              data={d}
              readOnly={readOnly}
              start={(kind) => edit(credentialEdit(d, path, kind, environment, service))}
            />
          ) : page === 'credentials' ? (
            <CredentialList d={d} path={path} edit={edit} readOnly={readOnly} />
          ) : (
            <ScopeList d={d} path={path} edit={edit} writable={!readOnly} />
          )
        }
      </Result>
      {editor}
    </>
  );
}
