import { Button, Input } from './common';
import { Fields } from './fields';
import { type Row } from './model';

const permissions = {
  'write:server': '上报事件和异常',
  'write:logs': '上报日志',
  'write:traces': '上报链路',
  'read:events': '读取事件',
  'read:errors': '读取异常',
  'read:logs': '读取日志',
  'read:traces': '读取链路',
  'read:replays': '读取回放',
  'delete:replays': '删除回放',
  'manage:issues': '处理错误',
  'manage:alerts': '管理告警',
  'manage:sourcemaps': '管理 SourceMap',
  'admin:control': '项目管理',
};
export function CredentialForm({
  project,
  value,
  set,
  server,
}: {
  project: Row;
  value: Row;
  set: (v: Row) => void;
  server: boolean;
}) {
  if (!server)
    return (
      <>
        <small>浏览器 Key 留空时自动生成。来源需要完整协议和域名，可包含端口，不含路径。</small>
        <Fields
          value={value}
          set={set}
          choices={{ service: project.services, environment: project.environments }}
        />
      </>
    );
  const writes = value.permissions.some((p: string) => p.startsWith('write:'));
  return (
    <>
      <label>
        账号标识
        <Input
          placeholder="留空自动生成"
          maxLength={64}
          pattern={'[A-Za-z0-9_\\-]+'}
          value={value.key_id}
          onChange={(e) => set({ ...value, key_id: e.target.value })}
        />
      </label>
      <div className="row">
        {Object.entries({
          服务端上报: ['write:server', 'write:logs', 'write:traces'],
          只读事件: ['read:events'],
          只读监控: ['read:events', 'read:logs', 'read:traces', 'read:errors'],
        }).map(([label, keys]) => (
          <Button
            variant="outline"
            size="sm"
            type="button"
            key={label}
            onClick={() => set({ ...value, permissions: keys })}
          >
            {label}
          </Button>
        ))}
      </div>
      {(['environments', 'services', 'permissions'] as const).map((k, i) => (
        <section className="formbox stack" key={k}>
          <h3>
            {['环境', '服务', '权限'][i]} · {value[k].length}
          </h3>
          <div className={k === 'permissions' ? 'fieldgrid' : 'row'}>
            {(k === 'permissions' ? Object.keys(permissions) : project[k]).map(
              (item: keyof typeof permissions) => {
                const selected = value[k].includes(item);
                return (
                  <label key={item} className="checkline">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() =>
                        set({
                          ...value,
                          [k]: selected
                            ? value[k].filter((x: string) => x !== item)
                            : [...value[k], item],
                        })
                      }
                    />
                    {k === 'permissions' ? (
                      <span>
                        {permissions[item]}
                        <br />
                        <small>{item}</small>
                      </span>
                    ) : (
                      item
                    )}
                  </label>
                );
              },
            )}
          </div>
        </section>
      ))}
      <p className="hint">
        {!writes
          ? '仅生成 Token。需要 SDK 上报时，请选择写入权限。'
          : value.environments.length === 1 && value.services.length === 1
            ? '将生成 Token 和单服务 DSN，请在创建后立即保存。'
            : '多环境或多服务仅生成 Token。选择单个环境和服务可获得 DSN。'}
      </p>
    </>
  );
}
export function credentialPayload(v: Row, server: boolean) {
  if (server) {
    if (!v.services.length || !v.environments.length || !v.permissions.length)
      throw new Error('请至少选择一个服务、环境和权限');
    const { key_id, ...rest } = v;
    return key_id ? v : rest;
  }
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
