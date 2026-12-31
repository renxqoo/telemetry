import { Button, DataTable, Raw, useApp } from './common';
import { display, type Row } from './model';
import { useState } from 'react';

function percent(value: number | null) {
  return value == null ? '—' : Number((value * 100).toFixed(1)) + '%';
}
const actionNames: Record<string, string> = {
  account_logout: '退出登录',
  element_click: '点击',
  element_expose: '曝光',
  scroll_depth: '滚动',
  api_timing: '接口耗时',
  request_started: '发起请求',
  resource_failure: '资源加载失败',
  page_load_failure: '页面加载失败',
  navigation_failed: '跳转失败',
  ui_stall: '主线程长任务',
  dead_click: '疑似无响应',
  rage_click: '连续点击',
  journey_limit: '采集达到上限',
  web_vital: '页面性能',
};
const evidence: Record<string, string> = {
  confirmed: '确认到达',
  inferred: '推测到达',
  failed: '跳转失败',
  observing: '等待到达',
  unobserved: '未观测到到达',
};
const navigation: Record<string, string> = {
  document: '整页跳转',
  new_tab: '新标签页',
  reload: '刷新',
  history: '历史导航',
  link: '异步链接',
  click: '直接点击',
};
export function FlowSummary({ flow: f }: { flow: Row }) {
  const { go, can } = useApp();
  const warnings = [
    ['加载失败', f.load_errors],
    ['接口错误', f.api_errors],
    ['长任务', f.stalls],
    ['异常点击', f.friction],
    ['跳转失败', f.failed],
    ['未观测到到达', f.unobserved],
    ['等待到达', f.observing],
    ['到达缺少匹配点击', f.unmatched],
    ['缺控件标识', f.missing_controls],
    ['未匹配实收点击', f.missing_clicks],
    ['SDK 丢弃或过滤', f.sdk_drops],
    ['超限未采集', f.skipped],
  ];
  return (
    <section className="flow-overview">
      <div className="between">
        <b>行为摘要</b>
        <div className="row">
          {can('read:events') && (
            <Button size="sm" variant="ghost" onClick={() => go('inventory')}>
              检查采集覆盖
            </Button>
          )}
          {can('read:events') && can('read:errors') && can('admin:control') && (
            <Button size="sm" variant="ghost" onClick={() => go('diagnostics')}>
              查看拒收
            </Button>
          )}
        </div>
      </div>
      {f.first_page && (
        <div>
          本次查询从 <b>{f.first_page}</b> 到 <b>{f.recent_page}</b>，记录了 {f.clicks} 次点击、
          {f.arrived} 次直接跳转。
          {f.goals_available && (
            <>
              有 {f.successes} 次浏览达成目标，{f.failures} 次浏览有失败结果。
            </>
          )}
        </div>
      )}
      <div className="flow-stages">
        {['控件曝光', '点击', '确认到达', '推测到达'].map((label, i) => (
          <div key={label}>
            <small>{label}</small>
            <strong>{[f.exposures, f.clicks, f.arrived, f.inferred][i]}</strong>
          </div>
        ))}
      </div>
      <small>
        点击核对覆盖 {f.checked ?? 0}{' '}
        个浏览片段。按记录次数统计，点击包含未触发导航的操作。推测到达单列，未观测到到达可能由采样、延迟或离站引起。
      </small>
      <div className="row">
        {warnings.map(
          ([label, n]) =>
            n > 0 && (
              <span key={label} className="flow-alert">
                {label} · {n}
              </span>
            ),
        )}
      </div>
    </section>
  );
}
const headers = {
  label: '控件',
  region: '区域',
  position: '推荐 / 搜索位次',
  source: '来源页面',
  exposures: '曝光',
  clicks: '点击',
  confirmed: '确认到达',
  inferred: '推测到达',
  converted: '落地页达成',
  assisted: '含后续页面达成',
  conversion_rate: '到达后转化率',
  failed: '失败',
  unobserved: '未观测到到达',
  observing: '待观察',
};
export function FlowReport({ flow: f }: { flow: Row }) {
  const [tab, set] = useState('出口与位置');
  if (!f) return null;
  const entry = tab === '入口转化';
  return (
    <div className="stack">
      <FlowSummary flow={f} />
      <div className="metric-shelf">
        {['出口与位置', '入口转化', '流失与体验', '人群路径'].map((t) => (
          <button key={t} aria-pressed={t === tab} onClick={() => set(t)}>
            {t}
          </button>
        ))}
      </div>
      {entry || tab === '出口与位置' ? (
        <>
          <small>
            {entry ? '按到达次数' : '按点击、曝光次数'}取前 30
            项。目标达成按确认到达后在该页提交并由服务端确认的浏览计算，后续页面仅沿直接点击链追溯，包含落地页。缺少可用目标时显示
            —。
          </small>
          <DataTable
            key={tab}
            rows={entry ? f.entries : f.exits}
            cols={
              'source label region position ' +
              (entry ? '' : 'exposures clicks failed unobserved observing ') +
              'confirmed inferred converted assisted conversion_rate'
            }
            headers={headers}
            format={(k, r) =>
              k === 'conversion_rate' ? (
                percent(r[k])
              ) : k === 'label' ? (
                <div className="op-title">
                  {r.label}
                  {r.label !== r.element_id && <small>{r.element_id}</small>}
                </div>
              ) : undefined
            }
          />
        </>
      ) : tab === '人群路径' ? (
        <>
          <small>按访问时的账号与匿名设备比较同标签页的下一步，显示访问最多的 50 条路径。</small>
          <DataTable
            rows={f.paths}
            cols="group from to count share"
            headers={{
              group: '人群',
              from: '当前页',
              to: '下一步',
              count: '浏览',
              share: '组内该页占比',
            }}
            format={(k, r) => (k === 'share' ? percent(r.share) : undefined)}
          />
        </>
      ) : (
        <>
          <h3>滚动深度</h3>
          <small>
            有滚动记录 {f.depth_count} 次浏览 · 平均最深位置{' '}
            {f.depth_avg == null ? '—' : Math.round(f.depth_avg) + '%'} · 达到 75% 的浏览 {f.deep}{' '}
            次
          </small>
          <h3>体验与末页占比</h3>
          <small>分母为可判定末页的浏览次数。各组可能重叠，关联不能证明流失原因。</small>
          <DataTable
            rows={f.experiences}
            cols="label views eligible last rate"
            headers={{
              label: '体验信号',
              views: '浏览',
              eligible: '可判定',
              last: '末页',
              rate: '末页占比',
            }}
            format={(k, r) => (k === 'rate' ? percent(r.rate) : undefined)}
          />
          <h3>会话结束前的最后三次操作</h3>
          <DataTable
            rows={f.tails}
            cols="sequence count"
            headers={{ sequence: '操作顺序', count: '会话数' }}
          />
        </>
      )}
    </div>
  );
}
export function Arrival({ row: r }: { row: Row }) {
  const a = r.arrival;
  const s = r.signals;
  return (
    <>
      {a ? (
        <div className="flow-link" data-status={a.status}>
          {a.source} → {a.label} → {a.target}
          <small>
            {navigation[a.type]} · {evidence[a.status]} · {a.duration_ms} ms
          </small>
        </div>
      ) : r.unmatched ? (
        <small className="warn">未匹配来源点击</small>
      ) : Object.hasOwn(navigation, r.navigation_type) ? (
        <small>{navigation[r.navigation_type]}</small>
      ) : null}
      {s && (
        <div className="row">
          {s.depth != null && <small>滚动至 {s.depth}%</small>}
          {s.api_count > 0 && (
            <small>
              接口 {s.api_count} 次 · 最慢 {s.slowest_ms} ms
            </small>
          )}
          {s.stalls > 0 && (
            <span className="flow-alert">
              长任务 {s.stalls} 次 · {s.blocked_ms} ms
            </span>
          )}
          {s.friction > 0 && <span className="flow-alert">异常点击 {s.friction} 次</span>}
          {s.load_errors + s.api_errors > 0 && (
            <span className="flow-alert">
              加载失败 {s.load_errors} · 接口错误 {s.api_errors}
            </span>
          )}
        </div>
      )}
    </>
  );
}
export function ActionDetail({ action: a }: { action: Row }) {
  const [expanded, show] = useState(false);
  const p = a.properties ?? {};
  const d = a.destination;
  const kind = Object.hasOwn(actionNames, a.name) ? actionNames[a.name] : undefined;
  const label = kind && a.label === a.name ? (p.element_id ?? '') : a.label;
  return (
    <details className="op-action" onToggle={(e) => show(e.currentTarget.open)}>
      <summary>
        <small>{display(a.at)}</small>{' '}
        <b>
          {kind} {label}
        </b>
        {p.position != null && ' · 第 ' + p.position + ' 位'}
        {a.request_ref && ' · 请求 ' + a.request_ref.slice(0, 8)}
        {p.operation && ' · ' + p.operation}
        {a.name === 'api_timing' &&
          p.after_element_id &&
          ' · 点击 ' + p.after_element_id + ' 后 1 秒内发起'}
        {p.duration_ms != null && ' · ' + p.duration_ms + ' ms'}
        {p.status_code && ' · HTTP ' + p.status_code}
        {d && (
          <span className="flow-link" data-status={d.status}>
            {d.target ? ' → ' + d.target + ' · ' : ''}
            {evidence[d.status]}
            {d.duration_ms != null ? ' · ' + d.duration_ms + ' ms' : ''}
          </span>
        )}
      </summary>
      <small>
        接收 {display(a.received_at)} · {a.service} · {a.source} · {a.name}
      </small>
      {expanded && Object.keys(p).length > 0 && <Raw label="事件属性" value={p} expanded />}
    </details>
  );
}
