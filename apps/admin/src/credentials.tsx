import { Button, Input } from './common';
import { Fields } from './fields';
import { type Row } from './model';
import type { Edit } from './editor';
import { InstallGuide } from './install-guide';
import {
  type ConnectionKind,
  kindNames,
  platforms,
  scopeName,
  permissions,
} from './connection-data';
function createDraft(
  d: Row,
  kind: ConnectionKind,
  environment: string,
  service: string,
  old?: Row,
) {
  const opt = (field: string, preferred: string) => {
    const all: string[] = d[field + 's'];
    const on = (id: string) => !d[field + '_settings']?.some((r: Row) => r.id === id && r.disabled);
    if (all.includes(preferred)) return kind === 'query' || on(preferred) ? preferred : '';
    return all.find((id) => kind === 'query' || on(id)) ?? '';
  };
  const env = opt('environment', environment);
  const app = opt(
    'service',
    service ||
      (kind === 'browser'
        ? d.browser_keys[0]?.service
        : d.service_accounts.find((r: Row) => r.permissions.includes('write:server'))?.services[0]),
  );
  return {
    kind,
    platform: platforms[kind][0],
    display_name: old?.display_name ? old.display_name.slice(0, 74) + ' · 轮换' : '',
    ...(kind === 'browser'
      ? {
          key: '',
          environment: old?.environment ?? env,
          service: old?.service ?? app,
          origins: old?.origins ?? [''],
          allow_logs: old?.allow_logs ?? false,
          allow_replay: old?.allow_replay ?? false,
        }
      : {
          key_id: '',
          environments: old?.environments ?? (env ? [env] : []),
          services: old?.services ?? (app ? [app] : []),
          permissions: old?.permissions ?? [kind === 'server' ? 'write:server' : 'read:events'],
        }),
  };
}
function toggle(list: string[], item: string) {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}
function ScopeField({
  d,
  v,
  set,
  field,
}: {
  d: Row;
  v: Row;
  set: (v: Row) => void;
  field: 'environment' | 'service';
}) {
  const label = field === 'service' ? '应用与服务' : '环境',
    k = field + 's',
    extra = 'new_' + field;
  const multi = v.kind !== 'browser';
  const available = d[k].filter(
    (id: string) =>
      v.kind === 'query' || !d[field + '_settings']?.some((s: Row) => s.id === id && s.disabled),
  );
  return (
    <section className="scope-field">
      <div className="between">
        <b>{label}</b>
        {v.kind !== 'query' && (
          <Button
            size="sm"
            variant="ghost"
            type="button"
            onClick={() => set({ ...v, [extra]: v[extra] ? undefined : { id: '', name: '' } })}
          >
            {v[extra] ? '选择已有' : field === 'service' ? '+ 新建应用' : '+ 新建环境'}
          </Button>
        )}
      </div>
      {v[extra] ? (
        <ScopeInputs
          field={field}
          value={v[extra]}
          set={(value) => set({ ...v, [extra]: value })}
        />
      ) : !available.length ? (
        <p className="warn">暂无可用{label}，请新建或启用。</p>
      ) : multi ? (
        <div className="row">
          {available.map((item: string) => (
            <label key={item} className="checkline">
              <input
                type="checkbox"
                checked={v[k].includes(item)}
                onChange={() => set({ ...v, [k]: toggle(v[k], item) })}
              />
              {scopeName(d, field, item)}
            </label>
          ))}
        </div>
      ) : (
        <select
          aria-label={label}
          value={v[field]}
          onChange={(e) => set({ ...v, [field]: e.target.value })}
        >
          {!v[field] && (
            <option value="" disabled>
              请选择已启用的{label}
            </option>
          )}
          {available.map((item: string) => (
            <option key={item} value={item}>
              {scopeName(d, field, item)}
            </option>
          ))}
        </select>
      )}
    </section>
  );
}
export function ScopeInputs({
  field,
  value,
  set,
  edit = false,
}: {
  field: string;
  value: Row;
  set: (v: Row) => void;
  edit?: boolean;
}) {
  const env = field === 'environment',
    title = env ? '环境' : '应用';
  return (
    <div className="fieldgrid">
      <label>
        {title}名称
        <Input
          required
          maxLength={80}
          placeholder={env ? '例如 预发布' : '例如 订单服务'}
          value={value.name}
          onChange={(e) => set({ ...value, name: e.target.value })}
        />
      </label>
      <label>
        {env ? '环境标识' : '服务标识'}
        <Input
          required
          disabled={edit}
          maxLength={env ? 32 : 64}
          pattern="[A-Za-z0-9_\-][A-Za-z0-9_.\-]*"
          placeholder={env ? 'staging' : 'order-api'}
          value={value.id}
          onChange={(e) => set({ ...value, id: e.target.value })}
        />
      </label>
    </div>
  );
}
function CredentialForm({
  project: d,
  value: v,
  set,
  rotate,
}: {
  project: Row;
  value: Row;
  set: (v: Row) => void;
  rotate: boolean;
}) {
  const kind: ConnectionKind = v.kind;
  return (
    <div className="stack setup-form">
      {kind !== 'query' && (
        <div className="stack">
          <b>选择技术平台</b>
          <div className="row">
            {platforms[kind].map((p) => (
              <button
                key={p}
                className="setup-option"
                type="button"
                aria-pressed={p === v.platform}
                onClick={() => set({ ...v, platform: p })}
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      )}
      <label>
        凭证名称
        <Input
          maxLength={80}
          placeholder="选填，方便团队识别用途"
          value={v.display_name}
          onChange={(e) => set({ ...v, display_name: e.target.value })}
        />
      </label>
      {rotate ? (
        <ScopePreview v={v} />
      ) : (
        <>
          <div className="scope-pair">
            {(['environment', 'service'] as const).map((f) => (
              <ScopeField key={f} field={f} d={d} v={v} set={set} />
            ))}
          </div>
          {(v.new_environment || v.new_service) && (
            <p className="warn">
              新范围会随凭证一起创建。请联系平台管理员更新成员授权，否则无法查看新数据，项目管理员也可能失去管理权限。
            </p>
          )}
          {kind === 'browser' ? (
            <>
              <small>
                允许来源填写网站地址，包含协议和域名，不含路径。例如 https://shop.example.com
              </small>
              <Fields
                value={{
                  origins: v.origins,
                  allow_logs: v.allow_logs,
                  allow_replay: v.allow_replay,
                }}
                set={(patch) => set({ ...v, ...patch })}
              />
            </>
          ) : (
            <>
              <div className="between">
                <b>{kind === 'server' ? '采集能力' : '查询与管理权限'}</b>
                <div className="row">
                  {Object.entries(
                    kind === 'server'
                      ? { 服务端上报: ['write:server', 'write:logs', 'write:traces'] }
                      : {
                          只读事件: ['read:events'],
                          只读监控: ['read:events', 'read:errors', 'read:logs', 'read:traces'],
                        },
                  ).map(([k, p]) => (
                    <Button
                      key={k}
                      variant="outline"
                      type="button"
                      size="sm"
                      onClick={() => set({ ...v, permissions: p })}
                    >
                      {k}
                    </Button>
                  ))}
                </div>
              </div>
              <div className="fieldgrid">
                {Object.entries(permissions)
                  .filter(([p]) => p.startsWith('write:') === (kind === 'server'))
                  .map(([p, name]) => (
                    <label key={p} className="checkline">
                      <input
                        type="checkbox"
                        checked={v.permissions.includes(p)}
                        onChange={() => set({ ...v, permissions: toggle(v.permissions, p) })}
                      />
                      {name}
                    </label>
                  ))}
              </div>
            </>
          )}
          <details>
            <summary>自定义{kind === 'browser' ? '浏览器 Key' : '账号标识'} · 默认自动生成</summary>
            {kind === 'browser' ? (
              <label>
                浏览器 Key
                <Input
                  value={v.key}
                  maxLength={128}
                  onChange={(e) => set({ ...v, key: e.target.value })}
                />
              </label>
            ) : (
              <label>
                账号标识
                <Input
                  value={v.key_id}
                  maxLength={64}
                  pattern="[A-Za-z0-9_\-]+"
                  onChange={(e) => set({ ...v, key_id: e.target.value })}
                />
              </label>
            )}
          </details>
        </>
      )}
      <small>
        {kind === 'browser'
          ? '生成公开的浏览器 DSN。只用于已允许的网站。'
          : kind === 'query'
            ? '仅生成私密 Token。读取数据时使用独立的查询地址。'
            : '单个环境与服务生成私密 DSN 和 Token。多选时仅生成 Token。'}
      </small>
    </div>
  );
}
function browserPayload(v: Row) {
  if (!v.origins.length) throw new Error('请添加至少一个允许来源');
  const origins = v.origins.map((s: string) => {
    try {
      const url = new URL(s);
      if (
        !(
          url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        ) ||
        url.origin !== s.trim().replace(/\/$/, '')
      )
        throw new Error();
      return url.origin;
    } catch {
      throw new Error(
        '来源须为 HTTPS 网址且不含路径，例如 https://www.example.com。仅本机调试允许 HTTP。',
      );
    }
  });
  const { key, ...rest } = v;
  return { ...(key ? v : rest), origins: [...new Set(origins)] };
}

export function credentialPayload(v: Row, server: boolean) {
  if (!server) return browserPayload(v);
  if (!v.services.length || !v.environments.length || !v.permissions.length)
    throw new Error('请至少选择一个服务、环境和权限');
  const { key_id, ...rest } = v;
  return key_id ? v : rest;
}
export function scopeValues(data: Row, field: string): string[] {
  const next = data['new_' + field];
  return next ? [next.id] : (data[field + 's'] ?? [data[field]]);
}
function ScopePreview({ v }: { v: Row }) {
  return (
    <div className="scope-preview">
      <div>
        <small>环境</small>
        {scopeValues(v, 'environment').join('、')}
      </div>
      <div>
        <small>应用与服务</small>
        {scopeValues(v, 'service').join('、')}
      </div>
      {v.origins ? (
        <>
          <div>
            <small>允许来源</small>
            {v.origins.join('、')}
          </div>
          <div>
            <small>采集能力</small>事件与异常{v.allow_logs ? '、日志' : ''}
            {v.allow_replay ? '、回放' : ''}
          </div>
        </>
      ) : (
        <div>
          <small>权限</small>
          {v.permissions.map((p: string) => permissions[p]).join('、')}
        </div>
      )}
    </div>
  );
}
function payload(d: Row, v: Row) {
  const {
    kind,
    platform: _platform,
    new_environment: environment,
    new_service: service,
    display_name,
    ...rest
  } = v;
  const registration: Row = {};
  for (const [field, next] of [
    ['environment', environment],
    ['service', service],
  ] as const) {
    if (next) {
      if (d[field + 's'].includes(next.id)) throw new Error('标识已存在，请选择已有范围');
      if (!next.name.trim()) throw new Error('请填写名称');
      registration[field] = next;
      if (kind === 'browser') rest[field] = next.id;
      else rest[field + 's'] = [next.id];
    }
    if (
      scopeValues(v, field).some(
        (id) =>
          !id ||
          (kind !== 'query' && d[field + '_settings']?.some((s: Row) => s.id === id && s.disabled)),
      )
    )
      throw new Error('请选择已启用的环境和服务');
  }
  if (display_name.trim()) rest.display_name = display_name.trim();
  if (environment || service) rest.registration = registration;
  return credentialPayload(rest, kind !== 'browser');
}
export function credentialEdit(
  d: Row,
  base: string,
  kind: ConnectionKind,
  env: string,
  service: string,
  old?: Row,
): Edit {
  const browser = kind === 'browser',
    rotate = !!old;
  return {
    name: (rotate ? '轮换' : '创建') + (browser ? '浏览器 Key' : kindNames[kind] + '凭证'),
    path: base + (browser ? '/browser-keys' : '/service-accounts'),
    revision: d.revision,
    secret: !browser,
    note: rotate
      ? '先创建同范围的新凭证，确认业务切换成功后再撤销原凭证。'
      : '选择平台与范围，确认后获取接入代码并验证。',
    value: createDraft(d, kind, env, service, old),
    render: (v, set) => <CredentialForm project={d} value={v} set={set} rotate={rotate} />,
    transform: (v) => payload(d, v),
    preview: (v) => (
      <>
        <strong>
          {v.display_name || kindNames[kind]} · {v.platform}
        </strong>
        <ScopePreview v={v} />
        {rotate && (
          <p className="warn">原凭证 {old.key ?? old.key_id} 会继续有效，请完成切换后撤销。</p>
        )}
        {(v.new_service || v.new_environment) && (
          <p className="warn">
            同时创建 {[v.new_service?.name, v.new_environment?.name].filter(Boolean).join('、')}
            。请在成员授权中分配新范围。
          </p>
        )}
      </>
    ),
    result: (r, v) => (
      <InstallGuide
        kind={v.kind}
        catalog={d}
        initial={v.platform}
        credential={{ ...r, permissions: v.permissions, collector_origin: d.collector_origin }}
        fresh
      />
    ),
  };
}
