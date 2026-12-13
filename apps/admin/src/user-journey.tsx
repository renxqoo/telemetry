import { useState } from 'react';
import { type Row, display } from './model';
import { Button, DataTable, Empty, useApp } from './common';
import { eventLabel } from './bi-data';
const signals: Record<string, string> = {
  event: '事件',
  error: '异常',
  trace: '链路',
  replay: '回放',
  log: '日志',
};
export function Journey({
  items,
  open,
  labels,
}: {
  items: Row[];
  open: (r: Row) => void;
  labels: Record<string, string>;
}) {
  const [signal, choose] = useState('');
  const [table, mode] = useState(false);
  const { go } = useApp();
  const rows = items.filter((r) => !signal || r.signal === signal);
  return (
    <>
      <div className="between">
        <div className="metric-shelf">
          {['', ...Object.keys(signals)].map((k) => {
            const n = k ? items.filter((r) => r.signal === k).length : items.length;
            return (
              n > 0 && (
                <button key={k} aria-pressed={signal === k} onClick={() => choose(k)}>
                  {signals[k] ?? '本页全部'} · {n}
                </button>
              )
            );
          })}
        </div>
        <Button size="sm" variant="outline" onClick={() => mode(!table)}>
          {table ? '时间线' : '表格'}
        </Button>
      </div>
      {!rows.length ? (
        <Empty />
      ) : table ? (
        <DataTable rows={rows} open={open} />
      ) : (
        <ol className="journey">
          {rows.map((r, i) => (
            <li key={i} data-kind={r.signal}>
              <time>{display(r.received_at)}</time>
              <i />
              <div>
                <b>
                  {r.signal === 'event' ? eventLabel(r.name, labels) : r.name || signals[r.signal]}
                </b>
                <small>
                  {signals[r.signal]} · {r.service}
                  {r.duration_ms != null ? ' · ' + display(r.duration_ms) + ' ms' : ''}
                  {r.session_id ? ' · 会话 ' + r.session_id : ''}
                </small>
              </div>
              <div className="row">
                {r.signal === 'event' && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => go('analytics', { event_name: r.name })}
                  >
                    分析事件
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => open(r)}>
                  详情
                </Button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
