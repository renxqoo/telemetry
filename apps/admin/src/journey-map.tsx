import { Button, useApp } from './common';
import { display, type Row } from './model';
import { useState } from 'react';

export function stage(r: Row) {
  if (r.segment_reason === 'login') return '登录成功';
  if (r.segment_reason === 'logout') return '退出后';
  if (r.segment_reason === 'switch') return '切换账号';
  if (r.segment_reason === 'session_rotate') return '新会话';
  if (r.navigation_type === 'reload') return '刷新';
  if (r.navigation_type === 'new_tab') return '新标签页';
  if (r.navigation_type === 'document') return '整页跳转';
  if (r.navigation_type === 'history') return '历史导航';
  return r.continuation ? '技术续段' : (r.arrival?.label ?? (r.entry ? '进入' : '浏览'));
}
export function identityLabel(r: Row) {
  return r.identity === 'linked'
    ? '匿名访问 · 已关联'
    : r.identity === 'account'
      ? '账号访问'
      : '匿名访问';
}
export function JourneyMap({
  data,
  tab,
  choose,
}: {
  data: Row;
  tab?: number;
  choose: (n?: number) => void;
}) {
  const f = data.overview;
  const rows: Row[] = data.rows;
  const lanes = Array.from(new Set(rows.map((r) => r.tab_number)));
  const ending = f.missing
    ? '有提交超过观察窗，未收到结果'
    : f.pending
      ? '仍有提交在等待结果'
      : f.ended_without_goal
        ? '会话已结束，未观测到目标提交，可能在「' + f.recent_page + '」前后流失'
        : null;
  return (
    <section className="journey-map">
      <div className="between">
        <b>操作路线</b>
        <small>
          {display(f.first_at)} 至 {display(f.recent_at)} · 按页面进入时间
        </small>
      </div>
      <div className="row">
        <strong>
          {f.session_count} 个会话 · {f.tabs} 个标签页
        </strong>
        <span>已关联匿名浏览 {f.linked_views} 次</span>
        {f.returning_sessions > 0 && <span>后续独立会话 {f.returning_sessions} 次</span>}
        {f.repeated_submissions > 0 && (
          <span className="flow-alert">同业务键重复提交 {f.repeated_submissions} 次</span>
        )}
        {ending && <span className="flow-alert">{ending}</span>}
      </div>
      {lanes.length > 1 && (
        <div className="row">
          <Button variant="outline" size="sm" onClick={() => choose()}>
            全部标签页
          </Button>
          <small>选择标签页筛选本页明细，摘要仍按整个查询范围统计</small>
        </div>
      )}
      {lanes.map((n) => (
        <div key={n ?? 'unknown'} className="journey-lane">
          <button
            disabled={!n}
            aria-pressed={tab === n && !!n}
            onClick={() => choose(tab === n ? undefined : n)}
          >
            标签 {n ?? '未知'}
          </button>
          <div>
            {rows
              .filter((r) => r.tab_number === n)
              .map((r) => (
                <button
                  key={r.step}
                  className="journey-node"
                  data-won={r.outcomes.some((o: Row) => o.status === 'success')}
                  onClick={() => {
                    choose();
                    requestAnimationFrame(() =>
                      document
                        .getElementById('journey-' + r.step)
                        ?.scrollIntoView({ block: 'center' }),
                    );
                  }}
                >
                  <small>
                    #{r.step}　
                    {r.parent_tab && r.parent_tab !== n ? '从标签 ' + r.parent_tab + ' ↗ ' : ''}
                    {stage(r)}
                  </small>
                  <b>{r.label}</b>
                  <small>
                    {identityLabel(r)}
                    {r.outcomes.some((o: Row) => o.status === 'success') ? ' · 目标达成' : ''}
                  </small>
                </button>
              ))}
          </div>
        </div>
      ))}
      {data.total > rows.length && (
        <small>
          当前页显示 {rows.length} / {data.total} 段，步骤编号在翻页时连续。
        </small>
      )}
    </section>
  );
}

export function RequestChains({ actions }: { actions: Row[] }) {
  const starts = actions.filter(
    (a) => a.source === 'browser' && a.name === 'request_started' && a.request_ref,
  );
  if (!starts.length) return null;
  const results = new Map<string, Row[]>();
  for (const a of actions) {
    if (a.source !== 'server' || !a.request_ref) continue;
    const list = results.get(a.request_ref) ?? [];
    list.push(a);
    results.set(a.request_ref, list);
  }
  return (
    <>
      {starts.map((a, i) => {
        const matches = results.get(a.request_ref) ?? [];
        return (
          <div key={i} className="journey-request">
            <b>{a.trigger_label ? '点击「' + a.trigger_label + '」 → ' : ''}发起请求</b> →{' '}
            {matches.length
              ? matches.map((m) => m.service + ' · ' + m.label).join(' → ')
              : '本段暂无匹配的服务端记录'}
            <small>
              请求 {a.request_ref.slice(0, 8)} · {display(a.at)}
            </small>
          </div>
        );
      })}
    </>
  );
}

export function ReplayAction({ action }: { action: Row }) {
  const { request, environment, go, select, notify } = useApp();
  const [busy, set] = useState(false);
  async function open() {
    set(true);
    try {
      const match = await request(
        'replays/locate',
        { environment, service: action.service, event_id: action.replay_event_id },
        'GET',
      );
      if (match.status !== 'matched') {
        notify(
          match.reason === 'ambiguous'
            ? '有多段录制覆盖此操作，无法唯一定位'
            : '此操作没有可定位的录制',
        );
        return;
      }
      select(action.service);
      go('replays', { id: match.replay_id, offset: match.offset_ms });
    } catch (e) {
      notify(String(e));
    } finally {
      set(false);
    }
  }
  return (
    <Button disabled={busy} size="sm" variant="ghost" onClick={open}>
      回放此刻
    </Button>
  );
}
