import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Pause, Play, Eraser } from 'lucide-react';
import { Button, DataTable, Drawer, Empty, Failure, Input, Panel, Raw, useApp } from './common';
import { display, type Row } from './model';

function Detail({ row: r, close }: { row: Row; close: () => void }) {
  const { environment } = useApp();
  const d = r;
  return (
    <Drawer
      name={r.name}
      desc={display(r.at) + ' · ' + environment + ' / ' + r.service}
      close={close}
    >
      {r.rejected ? (
        <>
          <p className="warn">
            {r.code} · {r.reason}
          </p>
          <p>核对 SDK 事件名、属性类型、允许值和必填项，再对照项目的事件治理规则重新发送。</p>
          {r.sample && <Raw value={r.sample} label="拒绝样本" expanded />}
        </>
      ) : (
        <>
          <span className="connect-state" data-ok>
            已接收 · {r.source === 'browser' ? '浏览器' : '服务端'}
          </span>
          <h3>事件属性</h3>
          <DataTable
            cols="attribute type value"
            headers={{ attribute: '属性', type: '类型', value: '属性值' }}
            rows={Object.entries(d.properties ?? {}).map(([attribute, value]) => ({
              attribute,
              type: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
              value,
            }))}
          />
          <Raw value={d.context ?? {}} expanded label="用户与设备上下文" />
          <Raw value={d} label="已存储记录" />
        </>
      )}
    </Drawer>
  );
}
export function LiveDebug() {
  const { scope, session, project, request, go, can } = useApp();
  const [paused, pause] = useState(false),
    [since, clear] = useState(0),
    [term, search] = useState(''),
    [state, select] = useState('全部'),
    [detail, open] = useState<Row>();
  const enabled = !paused && !detail;
  const stream = useQuery({
    queryKey: [session.id, project.id, 'incoming-events', scope, since],
    enabled,
    refetchInterval: enabled ? 5000 : false,
    refetchOnWindowFocus: enabled,
    queryFn: async ({ signal }) => {
      const end = Date.now();
      const range = {
        ...scope,
        from: new Date(Math.min(end - 1, Math.max(since, end - 900000))).toISOString(),
        to: new Date(end).toISOString(),
        limit: 80,
      };
      const [received, rejected] = await Promise.all([
        request('events', { ...range, kind: 'event' }, 'GET', undefined, undefined, signal),
        request('diagnostics/rejections', range, 'GET', undefined, undefined, signal),
      ]);
      const rows: Row[] = [
        ...received.items.map((r: Row) => ({ ...r, at: r.received_at })),
        ...rejected.items.map((r: Row) => ({
          ...r,
          rejected: true,
          name: r.event_name ?? r.code,
          at: r.occurred_at,
        })),
      ];
      return rows
        .filter((r) => Date.parse(r.at) >= since)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    },
  });
  const rows = stream.data ?? [];
  const visible = rows.filter(
    (r) =>
      (state === '全部' || (r.rejected ? '已拒绝' : '已接收') === state) &&
      [r.name, r.service, r.reason, r.id].some((s) =>
        s?.toLowerCase().includes(term.trim().toLowerCase()),
      ),
  );
  return (
    <Panel
      name={
        <span className="status-line">
          事件流{' '}
          <span className="connect-state" data-ok={enabled && !stream.error}>
            {stream.error ? '读取失败' : enabled ? '监听中' : '已暂停'}
          </span>
        </span>
      }
      note="每 5 秒更新，最多展示最近 80 条事件和 80 条拒绝样本。查看详情时暂停刷新。"
      tools={
        <div className="row">
          <Button variant="outline" onClick={() => pause(!paused)}>
            {paused ? <Play /> : <Pause />}
            {paused ? '继续监听' : '暂停监听'}
          </Button>
          <Button title="仅清空当前调试视图" variant="ghost" onClick={() => clear(Date.now())}>
            <Eraser />
            清空视图
          </Button>
        </div>
      }
    >
      <div className="between">
        <div className="connect-tabs">
          {['全部', '已接收', '已拒绝'].map((s) => (
            <button type="button" key={s} aria-pressed={s === state} onClick={() => select(s)}>
              {s}{' '}
              {rows.filter((r) => s === '全部' || (r.rejected ? '已拒绝' : '已接收') === s).length}
            </button>
          ))}
        </div>
        <Input
          aria-label="搜索调试记录"
          placeholder="搜索事件、服务、原因或 ID"
          value={term}
          onChange={(e) => search(e.target.value)}
        />
      </div>
      <Failure error={stream.error} />
      <div className="debug-stream">
        {!visible.length && !stream.error && (
          <Empty
            text={
              stream.isLoading
                ? '正在读取最近的上报…'
                : paused
                  ? '监听已暂停'
                  : term
                    ? '没有匹配的事件'
                    : '暂未收到符合筛选条件的记录'
            }
          />
        )}
        {visible.map((r) => (
          <button
            type="button"
            key={JSON.stringify([r.rejected, r.service, r.source, r.id])}
            onClick={() => open(r)}
          >
            <time>{new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
            <span className="connect-state" data-ok={!r.rejected}>
              {r.rejected ? '已拒绝' : '已接收'}
            </span>
            <b>{r.name}</b>
            <span>{r.service}</span>
            <small>
              {r.source === 'browser' ? '浏览器' : '服务端'} · {r.reason ?? r.release ?? '—'}
            </small>
          </button>
        ))}
      </div>
      <div className="row">
        <Button variant="outline" size="sm" onClick={() => go('diagnostics')}>
          接入诊断
        </Button>
        {can('admin:control', 'platform') && (
          <Button variant="outline" size="sm" onClick={() => go('governance')}>
            事件治理
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => go('analytics', { tab: 'governance' })}>
          质量巡检
        </Button>
      </div>
      {detail && <Detail row={detail} close={() => open(undefined)} />}
    </Panel>
  );
}
