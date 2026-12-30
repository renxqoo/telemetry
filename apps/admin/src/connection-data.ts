import { type Row } from './model';
export type ConnectionKind = 'browser' | 'server' | 'query';
export const kinds: ConnectionKind[] = ['browser', 'server', 'query'];
export const kindNames = { browser: '浏览器', server: '服务端', query: 'API 查询' };
export const platforms = {
  browser: ['JavaScript', 'React', 'Next.js'],
  server: ['Node.js', 'Bun', 'Go', 'Python', 'HTTP API'],
  query: ['HTTP API'],
};
export function scopeName(d: Row, field: string, id: string) {
  const s = d[field + '_settings']?.find((r: Row) => r.id === id);
  return (s?.name && s.name !== id ? s.name + ' · ' : '') + id + (s?.disabled ? ' · 已停用' : '');
}
export const permissions: Record<string, string> = {
  'write:server': '上报事件和异常',
  'write:logs': '上报日志',
  'write:traces': '上报链路',
  'read:events': '读取事件',
  'read:errors': '读取异常',
  'read:logs': '读取日志',
  'read:traces': '读取链路',
  'read:journeys': '查看访客与会话明细',
  'read:replays': '读取回放',
  'delete:replays': '删除回放',
  'manage:issues': '处理错误',
  'manage:alerts': '管理告警',
  'manage:sourcemaps': '管理 SourceMap',
  'admin:control': '项目管理',
};

export function activity(kind: ConnectionKind, r: Row, usage?: Row, service?: string): Row[] {
  return ((kind === 'query' ? usage?.queries : usage?.receipts) ?? [])
    .filter(
      (v: Row) =>
        v.credential === (r.key ?? r.key_id) &&
        (kind === 'query' || (kind === v.source && (!service || v.service === service))),
    )
    .sort((a: Row, b: Row) => Date.parse(b.last_at) - Date.parse(a.last_at));
}
export const signalNames: Record<string, string> = {
  event: '事件',
  error: '异常',
  log: '日志',
  span: '链路',
};
