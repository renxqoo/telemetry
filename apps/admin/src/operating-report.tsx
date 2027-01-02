import { useState } from 'react';
import { JourneyMap, ReplayAction, RequestChains, identityLabel, stage } from './journey-map';
import { FlowSummary, ActionDetail, Arrival } from './flow-report';
import { downloadCsv } from './bi-data';
import { Button, DataTable, Empty, useApp } from './common';
import { display, type Row } from './model';

export function elapsed(ms: number | null) {
  if (ms == null) return '未知';
  const minutes = Math.floor(ms / 60000);
  return (minutes ? minutes + ' 分 ' : '') + Number(((ms % 60000) / 1000).toFixed(3)) + ' 秒';
}
export function rate(value: number | null) {
  return display(value, 'coverage_rate').replace(/\.00%$/, '%');
}
export const states: Record<string, string> = {
  success: '成功',
  failure: '失败',
  missing_key: '缺业务键',
  unobserved: '结果缺失',
  pending: '待观察',
  conflict: '证据冲突',
  complete: '完整',
  interrupted: '跨边界分段',
  lower_bound: '仅下界',
  unknown: '未知',
  inferred_timeout: '推定超时',
  logout: '已登出',
  observing: '观察中',
  route_change: '跳转',
  unmount: '页面卸载',
  pagehide: '页面离开',
  session_rotate: '会话轮换',
  identity_change: '身份变更',
};
function fingerprintCoverage(quality: Row) {
  const { fingerprinted_views, anonymous_views } = quality;
  if (fingerprinted_views == null || !anonymous_views) return null;
  return '指纹覆盖 ' + display(fingerprinted_views) + ' / ' + display(anonymous_views) + ' 次浏览';
}
export function anonymousEstimate(row: Row) {
  const coverage = fingerprintCoverage(row);
  return (
    <span className="op-title">
      {display(row.anonymous_visitor_estimate)}
      {coverage && <small>{coverage}</small>}
    </span>
  );
}
export function PageNumbers({ data }: { data: Row }) {
  const { values: v, quality: q } = data.totals;
  const stats = [
    [
      '浏览次数',
      v.views,
      '续段 ' + q.segments + ' · 采样浏览 ' + q.sampled + ' · 缺少身份 ' + q.unidentified,
    ],
    [
      '访客数',
      v.visitors,
      '账号 ' +
        v.accounts +
        ' · 匿名设备 ' +
        v.anonymous +
        ' · 仅会话 ' +
        (v.visitors - v.accounts - v.anonymous),
    ],
    ['匿名访客估算', display(v.anonymous_visitor_estimate), fingerprintCoverage(q)],
    ['可见时长 P50', elapsed(v.visible_p50_ms), 'P95 ' + elapsed(v.visible_p95_ms)],
    ['时长覆盖率', rate(q.coverage), q.complete + ' / ' + v.views + ' 条完整'],
    ['运营跳出率', rate(v.bounce_rate), v.bounced + ' / ' + v.bounce_denominator + ' 个合格会话'],
    [
      '异常会话占比',
      rate(v.error_rate),
      data.errors_available ? v.error_sessions + ' / ' + v.sessions + ' 个会话' : '无异常查看权限',
    ],
  ];
  return (
    <>
      <div className="op-stats">
        {stats.map(([label, value, note]) => (
          <div key={label}>
            <small>{label}</small>
            <strong>{value}</strong>
            {note && <small>{note}</small>}
          </div>
        ))}
      </div>
      {data.alerts?.length > 0 && (
        <p className="warn">
          时长覆盖率低于 {rate(data.alerts[0].threshold)}，请检查离页上报和配对键。
        </p>
      )}
    </>
  );
}
export function PageRows({ data, inspect }: { data: Row; inspect?: (item: Row) => void }) {
  const rows = data.rows.map((r: Row) => ({ ...r, ...r.values, ...r.quality }));
  return (
    <DataTable
      rows={rows}
      open={inspect}
      cols="label views visitors anonymous_visitor_estimate visible_p50_ms visible_p95_ms coverage entries last successor"
      headers={{
        label: '页面 / 内容',
        views: '浏览',
        visitors: '访客数',
        anonymous_visitor_estimate: '匿名访客估算',
        visible_p50_ms: '可见 P50',
        visible_p95_ms: '可见 P95',
        coverage: '完整样本',
        entries: '入口',
        last: '末页',
        successor: '主要去向',
      }}
      format={(key, r) => {
        if (key === 'label')
          return (
            <span className="op-title">
              {r.label}
              <small>{r.page_url ?? r.route ?? '请检查页面目录'}</small>
            </span>
          );
        if (key === 'anonymous_visitor_estimate') return anonymousEstimate(r);
        if (key.startsWith('visible')) return elapsed(r[key]);
        if (key === 'coverage')
          return (
            <span className="op-title">
              {r.complete} / {r.views} · {rate(r.coverage)}
              {r.coverage != null && (
                <meter aria-label="完整样本占比" min={0} max={1} value={r.coverage} />
              )}
            </span>
          );
        if (key === 'successor')
          return r.successors[0]
            ? r.successors[0].label + ' · ' + rate(r.successors[0].share)
            : '—';
      }}
    />
  );
}
function Growth({ data }: { data: Row }) {
  return (
    <>
      <h3>账号活动与服务端确认</h3>
      <div className="op-stats">
        <div>
          <small>活跃账号</small>
          <strong>{display(data.active_accounts)}</strong>
        </div>
        <div>
          <small>服务端注册</small>
          <strong>
            {data.registered_accounts == null ? '未配置' : display(data.registered_accounts)}
          </strong>
          {!!data.unidentified_registrations && (
            <small className="warn">
              排除缺账号的注册记录 {data.unidentified_registrations} 条
            </small>
          )}
        </div>
        <div>
          <small>服务端激活</small>
          <strong>
            {data.activated_accounts == null ? '未配置' : display(data.activated_accounts)}
          </strong>
          {!!data.unidentified_activations && (
            <small className="warn">排除缺账号的激活记录 {data.unidentified_activations} 条</small>
          )}
        </div>
      </div>
      {(data.registered_accounts == null || data.activated_accounts == null) && (
        <small>请管理员在「口径管理」核对当前服务和环境的确认注册、确认激活事件。</small>
      )}
      <DataTable
        rows={[data.periods]}
        cols="day time_zone daily week_to_date month_to_date rolling_7 rolling_30 stickiness"
        headers={{
          day: '截至日期',
          time_zone: '统计时区',
          daily: '日活',
          week_to_date: '本周累计',
          month_to_date: '本月累计',
          rolling_7: '近 7 日',
          rolling_30: '近 30 日',
          stickiness: '日活 / 30 日活跃',
        }}
        format={(k, r) => (k === 'stickiness' ? rate(r.stickiness) : undefined)}
      />
      {data.revenue?.map((r: Row) => (
        <section key={r.key} className="op-goal">
          <h3>{r.label} · 期间收支</h3>
          <small>
            按服务端确认日入账 · 金额为最小货币单位 · 退款未匹配同期订单 {r.unmatched_refunds} 笔 ·
            无效 {r.invalid} 笔 · 退款冲突 {r.refund_conflicts} 笔 · 重复 {r.duplicates} 条
          </small>
          {r.sampled && <p className="warn">存在采样，仅显示已收到的金额。</p>}
          <DataTable
            rows={r.by_currency}
            cols="currency orders gross_minor refund_minor net_minor average_order_minor arpu_minor arppu_minor repeat_rate"
            headers={{
              currency: '币种',
              orders: '订单',
              gross_minor: '成交',
              refund_minor: '退款',
              net_minor: '净额',
              average_order_minor: '客单价',
              arpu_minor: '活跃账号平均成交',
              arppu_minor: '付费活跃账号平均成交',
              repeat_rate: '复购率',
            }}
            format={(k, b) => (k === 'repeat_rate' ? rate(b.repeat_rate) : undefined)}
          />
        </section>
      ))}
      {data.lifetime?.map((r: Row) => (
        <section key={r.key} className="op-goal">
          <h3>
            {r.label} · 注册后 {r.days} 天生命周期价值（LTV）
          </h3>
          <p>
            初始注册 {r.cohort} 个账号 · 待观察 {r.pending} 个账号 · 重复 {r.duplicates} 条 ·
            无效成交 {r.invalid} 条 · 退款冲突 {r.refund_conflicts} 条
          </p>
          <small>
            {
              (
                {
                  pending: '观察窗口尚未结束',
                  sampled: '存在采样',
                  incomplete: '金额或业务键不完整',
                  empty: '无符合条件的账号',
                  observed: '窗口已结束，按实收记录计算',
                } as Row
              )[r.status]
            }{' '}
            · 按每个币种的累计净额除以全部初始注册账号，金额以最小单位表示。
          </small>
          <DataTable
            rows={r.by_currency}
            cols="currency orders paying_accounts gross_minor refund_minor net_minor ltv_minor"
            headers={{
              currency: '币种',
              orders: '订单',
              paying_accounts: '付费账号',
              gross_minor: '成交',
              refund_minor: '退款',
              net_minor: '净额',
              ltv_minor: '人均 LTV',
            }}
          />
        </section>
      ))}
      {data.activation.length > 0 && (
        <>
          <h3>注册后的请求与业务成功</h3>
          <small>
            按成熟账号计算。缺少业务键、请求或应有的结果时，首次成功率待补齐。未配置失败事件时不判断请求是否缺结果。
          </small>
          <DataTable
            rows={data.activation}
            cols="label registered mature arrivals arrival_rate succeeded success_rate pending missing_key unmatched_results unmatched_requests"
            headers={{
              label: '目标',
              registered: '注册',
              mature: '成熟账号',
              arrivals: '收到请求',
              arrival_rate: '到达率',
              succeeded: '业务成功',
              success_rate: '首次成功率',
              pending: '待观察',
              missing_key: '缺业务键',
              unmatched_results: '结果缺请求',
              unmatched_requests: '请求缺结果',
            }}
            format={(k, r) => {
              if (k.endsWith('_rate')) return r[k] == null && r.mature ? '待补齐' : rate(r[k]);
            }}
          />
        </>
      )}
    </>
  );
}
function RevenueExport({ report }: { report: Row }) {
  const { can, environment, project } = useApp();
  const { growth, range } = report;
  if (!range || !can('export:csv') || (!growth.revenue?.length && !growth.lifetime?.length))
    return null;
  function entries(basis: string, goals: Row[]) {
    return goals.flatMap((g) =>
      (g.by_currency.length ? g.by_currency : [{}]).map((b: Row) => ({
        project: project.id,
        environment,
        ...range,
        as_of: report.as_of,
        watermark: report.watermark,
        definition_version: report.definition_version,
        goal: g.key,
        label: g.label,
        basis,
        days: g.days,
        cohort: g.cohort,
        pending: g.pending,
        status: g.status,
        sampled: g.sampled,
        duplicates: g.duplicates,
        invalid: g.invalid,
        refund_conflicts: g.refund_conflicts,
        unmatched_refunds: g.unmatched_refunds,
        currency: b.currency,
        orders: b.orders,
        gross_minor: b.gross_minor,
        refund_minor: b.refund_minor,
        net_minor: b.net_minor,
        ltv_minor: b.ltv_minor,
        active_accounts: b.active_accounts,
        paying_accounts: b.paying_accounts,
        arpu_minor: b.arpu_minor,
        arppu_minor: b.arppu_minor,
        average_order_minor: b.average_order_minor,
        repeat_rate: b.repeat_rate,
      })),
    );
  }
  return (
    <Button
      variant="outline"
      onClick={() =>
        downloadCsv('revenue', [
          ...entries('period', growth.revenue),
          ...entries('registration', growth.lifetime),
        ])
      }
    >
      导出期间收支与生命周期价值
    </Button>
  );
}
export function GoalRows({ data, drill }: { data: Row; drill?: (filters: Row) => void }) {
  return (
    <div className="stack">
      {data.growth && (
        <>
          <RevenueExport report={data} />
          <Growth data={data.growth} />
        </>
      )}
      {data.rows.length ? (
        <h3>页面辅助转化</h3>
      ) : (
        <Empty text="当前版本没有可用目标。请在口径管理中登记提交事件、动作键和权威服务。" />
      )}
      {data.rows.map((r: Row) => (
        <section className="op-goal" key={r.key}>
          <div className="between">
            <h3>
              {r.label} · {r.owner}
            </h3>
            <small>观察窗 {elapsed(r.window_seconds * 1000)}</small>
          </div>
          {!r.available ? (
            <p>当前范围缺少权威服务，请核对权限或选择全部服务。</p>
          ) : (
            <>
              <div className="row">
                <b>业务成功率 {rate(r.success_rate)}</b>
                <b>
                  会话转化率 {rate(r.overall_rate)} · 成熟 {r.mature_sessions}
                </b>
                <span>
                  提交 {r.attempts} 次 · 业务键 {r.unique_keys} 个 · 重复结果 {r.duplicates} 条
                </span>
              </div>
              <div className="metric-shelf">
                {Object.entries({
                  success: r.succeeded,
                  failure: r.failed,
                  pending: r.pending,
                  unobserved: r.missing,
                  conflict: r.conflicts,
                  missing_key: r.missing_key,
                }).map(([outcome, n]) => (
                  <button
                    key={outcome}
                    disabled={!drill || !n}
                    onClick={() => drill?.({ goal: r.key, outcome })}
                  >
                    {states[outcome]} · {n}
                  </button>
                ))}
              </div>
              <small>
                平均成功耗时 {elapsed(r.mean_success_ms)} · 成功会话 {r.successful_sessions} /
                提交会话 {r.submitted_sessions} · 缺业务键 {r.missing_key} 次 ·
                待观察和冲突不计入业务成功率
              </small>
              {r.money && (
                <>
                  <DataTable
                    rows={r.money.by_currency}
                    cols="currency orders gross_minor refund_minor net_minor average_order_minor active_accounts paying_accounts arpu_minor arppu_minor repeat_rate"
                    format={(key, r) => (key === 'repeat_rate' ? rate(r.repeat_rate) : undefined)}
                    headers={{
                      currency: '币种',
                      orders: '订单',
                      average_order_minor: '客单价',
                      active_accounts: '提交账号',
                      paying_accounts: '付费账号',
                      arpu_minor: '提交账号 ARPU',
                      arppu_minor: 'ARPPU',
                      repeat_rate: '复购率',
                      gross_minor: '成交（最小单位）',
                      refund_minor: '退款（最小单位）',
                      net_minor: '净额（最小单位）',
                    }}
                  />
                  <small>
                    退款冲突 {r.money.refund_conflicts} 笔 · 金额或币种无效 {r.money.invalid} 笔 ·
                    均价按币种最小单位显示。账号均值基于已提交账号的有效成交额，未扣退款。复购按同币种至少两笔正额成交的付费账号计算。
                  </small>
                </>
              )}
            </>
          )}
        </section>
      ))}
    </div>
  );
}
export function JourneyRows({ data }: { data: Row }) {
  const { go, select, can, filters } = useApp();
  const [tab, choose] = useState<number>();
  const history = filters?.history_window ? { history_window: filters.history_window } : {};
  const version = { definition_version: data.definition_version };
  if (!data.rows.length && !data.unassigned?.length) return <Empty text="当前范围没有匹配的浏览" />;
  return (
    <>
      <div className="row">
        范围合计 · 浏览 {data.summary.values.views} 次 · 完整可见{' '}
        {elapsed(data.summary.values.visible_sum_ms)} · 时长覆盖{' '}
        {rate(data.summary.quality.coverage)}
      </div>
      {data.overview?.first_at && <JourneyMap data={data} tab={tab} choose={choose} />}
      {data.overview && <FlowSummary flow={data.overview} />}
      <ol className="op-timeline">
        {data.rows
          .filter((r: Row) => !tab || tab === r.tab_number)
          .map((r: Row, i: number) => (
            <li key={r.view_ref ?? i} id={'journey-' + r.step}>
              <time>
                {r.step && (
                  <b>
                    #{r.step} · {stage(r)}
                  </b>
                )}
                {display(r.entered_at)}
                <small>
                  {r.service} · 会话 {r.session_number ?? '未知'} · 标签 {r.tab_number ?? '未知'}
                </small>
              </time>
              <div className="stack">
                <div className="between">
                  <b>
                    {r.label}
                    {r.identity && ' · ' + identityLabel(r)}
                  </b>
                  <strong>
                    {r.status === 'lower_bound' ? '至少 ' : ''}
                    {elapsed(r.duration_ms)} · {states[r.status]}
                  </strong>
                </div>
                <small>
                  {r.previous && r.previous + ' → '}
                  {r.page_url ?? r.route}　{r.entry ? '入口 ' : ''}
                  {r.last ? '末页 ' : ''}
                  {r.ended_at
                    ? (states[r.leave_reason] ?? '离页') + ' ' + display(r.ended_at)
                    : '离页时间未知'}
                  {r.next ? ' → ' + r.next : ''}
                </small>
                {r.parent_step && (
                  <small>
                    承接步骤 #{r.parent_step}
                    {r.parent_tab !== r.tab_number ? ' · 来自标签 ' + r.parent_tab : ''}
                  </small>
                )}
                <Arrival row={r} />
                <RequestChains actions={r.actions} />
                <details>
                  <summary>
                    自然经过 {elapsed(r.elapsed_ms)} · 来源 {r.channel ?? '未知'} · 数据时间
                  </summary>
                  <small>
                    进入接收 {display(r.received_at)} · 离页接收{' '}
                    {r.leave_received_at ? display(r.leave_received_at) : '未知'} · 版本{' '}
                    {r.release ?? '未知'}
                  </small>
                </details>
                {r.actions.map((a: Row, k: number) => (
                  <div key={k} className="row">
                    <ActionDetail action={a} />
                    {a.replay_event_id && can('read:replays') && <ReplayAction action={a} />}
                    {a.fingerprint && can('read:errors') && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          select(a.service);
                          go('errors', { fingerprint: a.fingerprint });
                        }}
                      >
                        同类错误
                      </Button>
                    )}
                    {a.error_id && a.source === 'browser' && can('read:replays') && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          select(a.service);
                          go('replays', { error_id: a.error_id });
                        }}
                      >
                        查找回放
                      </Button>
                    )}
                    {a.trace_id && can('read:traces') && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => go('traces', { trace_id: a.trace_id })}
                      >
                        链路
                      </Button>
                    )}
                    {a.trace_id && can('read:logs') && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => go('logs', { trace_id: a.trace_id })}
                      >
                        日志
                      </Button>
                    )}
                  </div>
                ))}
                {r.outcomes.map((o: Row, k: number) => (
                  <b key={k}>
                    {o.goal} · {states[o.status]}{' '}
                    {o.confirmation && (
                      <small>
                        {display(o.confirmation.at)} · {o.confirmation.service} ·{' '}
                        {o.confirmation.event} · 提交后 {elapsed(o.confirmation.duration_ms)}
                      </small>
                    )}
                  </b>
                ))}
                <div className="row">
                  {r.replay_session_id && can('read:replays') && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        select(r.service);
                        go('replays', { session_id: r.replay_session_id });
                      }}
                    >
                      本次会话回放
                    </Button>
                  )}
                  {r.session_ref && (
                    <button
                      className="link"
                      onClick={() =>
                        go('visitors', {
                          ...version,
                          view: 'journey',
                          ...history,
                          subject_ref: r.subject_ref ?? undefined,
                          session_ref: r.session_ref,
                        })
                      }
                    >
                      会话 {r.session_ref.slice(0, 8)}
                    </button>
                  )}
                  {r.subject_ref && (
                    <button
                      className="link"
                      onClick={() =>
                        go('visitors', {
                          ...version,
                          view: 'journey',
                          ...history,
                          subject_ref: r.subject_ref,
                        })
                      }
                    >
                      访客 {r.subject_ref.slice(0, 8)}
                    </button>
                  )}
                  {r.page_key && (
                    <button
                      className="link"
                      onClick={() =>
                        go('pages', {
                          ...version,
                          page_key: r.page_key,
                          content_id: r.content_id,
                          page_url: r.page_url ?? undefined,
                          mapping: r.mapping,
                          group_by: 'content',
                        })
                      }
                    >
                      查看页面
                    </button>
                  )}
                </div>
                {r.session_status && (
                  <small>
                    {states[r.session_status]} · 最后活动 {display(r.last_activity)}
                    {r.logout_at ? ' · 登出 ' + display(r.logout_at) : ' · 实际退出时间未知'}
                  </small>
                )}
              </div>
            </li>
          ))}
      </ol>
      {!!data.unassigned?.length && (
        <>
          <h3>
            未归属到页面的记录 · 显示 {data.unassigned.length} / {data.unassigned_total}
          </h3>
          <DataTable rows={data.unassigned} cols="at service label" />
        </>
      )}
    </>
  );
}
