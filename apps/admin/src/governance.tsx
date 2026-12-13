import { useState } from 'react';
import { CredentialForm, credentialPayload } from './credentials';
import { EventCatalog, useCatalogView } from './event-catalog';
import {
  useApp,
  usePage,
  useData,
  Panel,
  Result,
  Button,
  Raw,
  DataTable,
  Filters,
  Input,
  Choice,
  Empty,
} from './common';
import { Fields, useEditor } from './editor';
import { encode, asRows, pick, display, type Row } from './model';
import { Ranking } from './charts';
import { Services, useOverview } from './dashboard';

export function ProjectAdmin() {
  const { project, session, page, environment, go, service, filters, range, can } = useApp();
  const path = 'admin/projects/' + encode(project.id);
  const { edit, editor } = useEditor();
  const catalogView = useCatalogView();
  const writable = session.config_source === 'database';
  const admin =
    page === 'policies' ||
    page === 'settings' ||
    page === 'projects' ||
    page === 'credentials' ||
    page === 'governance';
  const base =
    page === 'projects' ? 'admin/projects' : page === 'settings' ? 'admin/settings' : path;
  const data = useData(base, {}, admin);
  const revision = data.data?.revision;
  const config = (key: string) => ({ path: key, revision });
  const [file, setFile] = useState('');
  const releases = page === 'releases';
  const maps = useData('sourcemaps', { service, ...filters }, releases);
  const versions = useData(
    'analytics/breakdown',
    { ...scopeData(), dimension: 'release', kind: 'error' },
    releases && can('read:errors'),
  );
  function scopeData() {
    return { environment, service, ...range };
  }
  const settings = page === 'settings';
  function form(d: Row, fields: string, name: string) {
    const value = pick(d, fields);
    if (fields.split(' ').includes('page_events')) value.page_events = d.page_events ?? null;
    return (
      writable && (
        <Button
          variant="outline"
          onClick={() =>
            edit({
              ...config(base),
              method: 'PATCH',
              name,
              before: value,
              value,
              choices: { policy_mode: ['standard', 'strict'] },
            })
          }
        >
          {name}
        </Button>
      )
    );
  }
  const manage = can('manage:sourcemaps', 'admin:control');
  return (
    <>
      {admin && !writable && (
        <p className="warn">文件配置源 · 当前仅可查看，请在配置文件中修改。</p>
      )}
      {admin && (
        <Result value={data}>
          {(d) =>
            page === 'projects' ? (
              <Panel
                name="项目列表"
                tools={
                  writable &&
                  session.platform && (
                    <Button
                      onClick={() =>
                        edit({
                          ...config(base),
                          name: '新建项目',
                          value: {
                            name: '',
                            services: ['web', 'api'],
                            environments: ['production'],
                            policy_mode: 'standard',
                          },
                          choices: { policy_mode: ['standard', 'strict'] },
                        })
                      }
                    >
                      新建项目
                    </Button>
                  )
                }
              >
                <DataTable
                  rows={d.items}
                  cols="name id services environments policy_mode browser_key_count service_account_count"
                />
                <small>在顶部切换当前项目。新项目需要在成员授权中分配数据访问权限。</small>
              </Panel>
            ) : page === 'credentials' ? (
              <>
                {['browser_keys', 'service_accounts'].map((key, i) => {
                  const endpoint = path + (i ? '/service-accounts' : '/browser-keys');
                  const name = i ? '服务账号' : '浏览器 Key';
                  const value = i
                    ? {
                        key_id: '',
                        services: [service || d.services[0]],
                        environments: [environment || d.environments[0]],
                        permissions: ['read:events'],
                      }
                    : {
                        key: '',
                        environment: environment || d.environments[0],
                        service: service || d.services[0],
                        origins: [''],
                        allow_logs: false,
                        allow_replay: false,
                      };
                  return (
                    <Panel
                      key={key}
                      name={name}
                      note={
                        i
                          ? '可信服务端使用。替换时先切换新凭据，验证上报后再撤销旧账号。'
                          : '绑定浏览器来源、环境与服务。仅限 SDK 使用。'
                      }
                      tools={
                        writable && (
                          <Button
                            onClick={() =>
                              edit({
                                ...config(endpoint),
                                name: '创建' + name,
                                value,
                                secret: !!i,
                                render: (v, set) => (
                                  <CredentialForm project={d} value={v} set={set} server={!!i} />
                                ),
                                transform: (v) => credentialPayload(v, !!i),
                              })
                            }
                          >
                            创建{name}
                          </Button>
                        )
                      }
                    >
                      <DataTable
                        rows={d[key]}
                        cols={
                          i
                            ? 'key_id environments services permissions'
                            : 'key environment service origins allow_logs allow_replay'
                        }
                        actions={
                          writable
                            ? (r) => (
                                <Button
                                  variant="destructive"
                                  size="sm"
                                  onClick={() =>
                                    edit({
                                      ...config(endpoint + '/' + encode(r.key_id ?? r.key)),
                                      name: '撤销' + name,
                                      before: r,
                                      method: 'DELETE',
                                      danger: true,
                                    })
                                  }
                                >
                                  撤销
                                </Button>
                              )
                            : undefined
                        }
                      />
                    </Panel>
                  );
                })}
              </>
            ) : page === 'governance' ? (
              <>
                <EventCatalog view={catalogView} project={d} path={path} writable={writable} />
                <Panel name="采集与人群" note="变更前可在事件分析的质量巡检中提交候选配置预演。">
                  <div className="row">
                    {form(
                      {
                        ...d,
                        event_mappings: d.event_mappings ?? [],
                        profile_rules: d.profile_rules ?? [],
                        page_events: d.page_events ?? null,
                      },
                      'event_mappings page_events profile_rules',
                      '事件映射与画像',
                    )}
                    {form(
                      { ...d, audiences: d.audiences ?? { tags: [], segments: [] } },
                      'audiences',
                      '标签与人群',
                    )}
                    {form(
                      { ...d, event_governance: d.event_governance ?? {} },
                      'event_governance',
                      '事件治理规则',
                    )}
                    {form(
                      { ...d, visual_rules: d.visual_rules ?? {} },
                      'visual_rules',
                      '可视化采集',
                    )}
                    {can('read:events') && (
                      <Button onClick={() => go('analytics', { tab: 'governance' })}>
                        质量巡检
                      </Button>
                    )}
                  </div>
                  <Raw
                    label="查看采集与人群配置"
                    value={pick(
                      d,
                      'audiences event_mappings profile_rules page_events event_governance visual_rules',
                    )}
                  />
                </Panel>
              </>
            ) : (
              <Panel
                name={settings ? '平台设置' : '项目策略 · ' + d.name}
                note={'当前配置版本 ' + revision}
              >
                <div className="row">
                  {settings ? (
                    form(d, 'endpoints trusted_proxies retention', '修改平台配置')
                  ) : (
                    <>
                      {form(
                        { name: '', policy_mode: 'strict', redact_keys: [], ...d },
                        'name policy_mode environments services redact_keys',
                        '基础设置',
                      )}
                      {form(
                        { ...d, logs: d.logs ?? {} },
                        'error_policy trace_policy logs',
                        '错误、日志与链路策略',
                      )}
                      {form(
                        { resource_quotas: {}, ...d },
                        'quota browser_ip_quota trace_quota query_quota log_quota resource_quotas',
                        '采集与查询配额',
                      )}
                      {session.platform && writable && (
                        <Button
                          variant="destructive"
                          onClick={() =>
                            edit({
                              ...config(path),
                              method: 'DELETE',
                              name: '删除项目',
                              before: pick(d, 'id name'),
                              danger: true,
                              confirm: '相关凭据会停止工作，请确认项目及接入方影响。',
                            })
                          }
                        >
                          删除项目
                        </Button>
                      )}
                    </>
                  )}
                </div>
                <Raw value={d} label="生效配置" expanded />
              </Panel>
            )
          }
        </Result>
      )}
      {releases && (
        <>
          <Filters fields="release build_id" value={filters} apply={(v) => go('releases', v)} />
          {can('read:errors') && (
            <Panel name="版本影响" note="按接收时间筛选">
              <Result value={versions}>
                {(d) => (
                  <DataTable
                    rows={d.items}
                    open={(r) => go('issues', { release: r.value ?? r.key })}
                  />
                )}
              </Result>
            </Panel>
          )}
          <Panel name="SourceMap" note="按服务、版本、构建和文件路径精确管理">
            {manage && (
              <div className="row">
                <Input
                  aria-label="选择 SourceMap"
                  type="file"
                  accept=".json,.map"
                  onChange={(e) => {
                    const item = e.target.files?.[0];
                    setFile('');
                    if (item && item.size <= 16777216) void item.text().then(setFile);
                  }}
                />
                <Button
                  disabled={!file}
                  onClick={() =>
                    edit({
                      name: '上传 SourceMap',
                      path: 'sourcemaps',
                      value: {
                        service: service || project.services[0],
                        release: filters.release ?? '',
                        build_id: filters.build_id ?? '',
                        file_path: '',
                      },
                      choices: { service: project.services },
                      transform: (v) => ({ ...v, map: file }),
                    })
                  }
                >
                  上传
                </Button>
              </div>
            )}
            <Result value={maps}>
              {(d) => (
                <DataTable
                  rows={d.items}
                  cols="release build_id service file_path created_at"
                  actions={
                    manage
                      ? (r) => (
                          <Button
                            variant="destructive"
                            onClick={() =>
                              edit({
                                name: '删除 SourceMap',
                                path: 'sourcemaps',
                                method: 'DELETE',
                                query: pick(r, 'service release build_id file_path'),
                                danger: true,
                                before: r,
                              })
                            }
                          >
                            删除
                          </Button>
                        )
                      : undefined
                  }
                />
              )}
            </Result>
          </Panel>
        </>
      )}
      {editor}
    </>
  );
}
function Grants({ row, set }: { row: Row; set: (r: Row) => void }) {
  const { session } = useApp();
  const projects = useData('admin/projects');
  const { grants, ...info } = row;
  function save(items: Row[]) {
    set({ ...info, grants: items });
  }
  return (
    <>
      <Fields value={info} set={(r) => set({ ...r, grants })} locked={['version']} />
      <h3>项目授权</h3>
      <Result value={projects}>
        {(d) => (
          <>
            {d.items.map((p: Row) => {
              const grant = grants.find((g: Row) => g.project_id === p.id);
              const others = grants.filter((g: Row) => g.project_id !== p.id);
              return (
                <div className="grant" key={p.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={!!grant}
                      onChange={() =>
                        save(
                          grant
                            ? others
                            : [
                                ...others,
                                {
                                  project_id: p.id,
                                  services: p.services,
                                  environments: p.environments,
                                  permissions: [],
                                },
                              ],
                        )
                      }
                    />
                    {p.name}
                  </label>
                  {grant && (
                    <div className="row">
                      {Object.entries({
                        查看者: ['read:events', 'read:errors', 'read:traces'],
                        值班人员: [
                          'read:events',
                          'read:errors',
                          'read:logs',
                          'read:traces',
                          'manage:alerts',
                          'manage:issues',
                        ],
                        数据分析: ['read:events'],
                        项目管理: ['admin:control'],
                      }).map(([name, permissions]) => (
                        <Button
                          key={name}
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => save([...others, { ...grant, permissions }])}
                        >
                          {name}
                        </Button>
                      ))}
                    </div>
                  )}
                  {grant &&
                    ['services', 'environments', 'permissions'].map((key) => (
                      <div className="row" key={key}>
                        {(key === 'permissions' ? session.permissions : p[key]).map((v: string) => (
                          <label key={v}>
                            <input
                              type="checkbox"
                              checked={grant[key].includes(v)}
                              onChange={() =>
                                save([
                                  ...others,
                                  {
                                    ...grant,
                                    [key]: grant[key].includes(v)
                                      ? grant[key].filter((x: string) => x !== v)
                                      : [...grant[key], v],
                                  },
                                ])
                              }
                            />
                            {v}
                          </label>
                        ))}
                      </div>
                    ))}
                </div>
              );
            })}
          </>
        )}
      </Result>
    </>
  );
}
export function Members() {
  const { session, page, range, go, filters } = useApp();
  const audit = page === 'audit';
  const endpoint = 'console/' + page;
  const data = usePage(endpoint, { ...(audit && range), ...filters });
  const { edit, editor } = useEditor();
  const form = (r?: Row) =>
    edit({
      name: r ? '编辑成员 · ' + r.login : '添加成员',
      path: endpoint + (r ? '/' + r.id : ''),
      method: r ? 'PATCH' : 'POST',
      value: r
        ? pick(r, 'display_name version platform can_audit disabled grants')
        : {
            login: '',
            display_name: '',
            platform: false,
            can_audit: false,
            disabled: false,
            grants: [],
          },
      secret: !r,
      render: (row, set) => <Grants row={row} set={set} />,
    });
  return (
    <>
      <Filters
        fields={audit ? 'source actor action project result' : 'query state'}
        value={filters}
        apply={(v) => go(page, v)}
        choices={
          audit
            ? { source: ['console', 'query', 'control', 'trace'] }
            : { state: ['active', 'disabled'] }
        }
      />
      <Panel
        name={audit ? '操作审计' : '平台成员'}
        tools={!audit && <Button onClick={() => form()}>添加成员</Button>}
      >
        <Result value={data}>
          {(d) => (
            <>
              <DataTable
                rows={d.items}
                cols={
                  audit
                    ? 'created_at source actor project_id action result'
                    : 'login display_name platform disabled version'
                }
                actions={
                  audit
                    ? undefined
                    : (r) => (
                        <>
                          <Button variant="outline" onClick={() => form(r)}>
                            授权
                          </Button>
                          {r.id !== session.id && (
                            <Button
                              variant="ghost"
                              onClick={() =>
                                edit({
                                  name: '重置登录 · ' + r.login,
                                  path: endpoint + '/' + r.id + '/reset-password',
                                  value: { version: r.version },
                                  secret: true,
                                  danger: true,
                                  locked: ['version'],
                                })
                              }
                            >
                              重置密码
                            </Button>
                          )}
                        </>
                      )
                }
              />
              {data.pager}
            </>
          )}
        </Result>
      </Panel>
      {editor}
    </>
  );
}
export function Diagnostics() {
  const { scope, range, filters, go, service } = useApp();
  const rejections = useData('diagnostics/rejections', { ...scope, ...range, ...filters });
  const data = useOverview();
  return (
    <>
      <Panel
        name="接入检查"
        note="核对 SDK 的服务、环境、事件登记和来源，确认服务最近接收时间。没有拒绝样本不能证明上报成功。"
      >
        <Result value={data}>{(d) => <Services data={{ ...d, service }} />}</Result>
      </Panel>
      <Filters fields="code" value={filters} apply={(v) => go('diagnostics', v)} />
      <Panel name="拒绝原因与样本">
        <Result value={rejections}>
          {(d) => (
            <>
              <Ranking rows={d.summary ?? d.top ?? []} label="code" metric="count" />
              <DataTable rows={d.items ?? d.samples ?? []} />
              <Raw value={d} />
            </>
          )}
        </Result>
      </Panel>
    </>
  );
}
export function Health() {
  const status = useData('console/health');
  const [selected, select] = useState('');
  return (
    <Result value={status}>
      {(d) => (
        <>
          <Panel name="运行实例" note={'检查时间 ' + display(d.checked_at) + ' · 即时指标'}>
            {d.instances.length ? (
              <>
                <div className="summary-strip">
                  <div>
                    <small>实例总数</small>
                    <strong>{d.instances.length}</strong>
                  </div>
                  <div>
                    <small>存活实例</small>
                    <strong>{d.instances.filter((r: Row) => r.live).length}</strong>
                  </div>
                  <div>
                    <small>已就绪</small>
                    <strong>
                      {d.instances.filter((r: Row) => r.ready).length} / {d.instances.length}
                    </strong>
                  </div>
                </div>
                <DataTable
                  rows={d.instances}
                  cols="name role live ready revision"
                  open={(r) => select(r.name)}
                />
              </>
            ) : (
              <Empty text="尚未配置实例探针" />
            )}
          </Panel>
          {new Set(d.instances.map((r: Row) => r.revision).filter(Boolean)).size > 1 && (
            <p className="warn">实例配置版本不一致，请核对配置同步进度。</p>
          )}
          {d.instances.length > 0 && (
            <Panel
              name="实例指标"
              tools={
                <Choice
                  options={d.instances.map((r: Row) => r.name)}
                  label="实例"
                  value={selected || d.instances[0].name}
                  onChange={select}
                />
              }
            >
              <DataTable
                rows={asRows(
                  (d.instances.find((r: Row) => r.name === selected) ?? d.instances[0]).metrics,
                )}
              />
            </Panel>
          )}
        </>
      )}
    </Result>
  );
}
