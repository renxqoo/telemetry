import { useState, type ReactNode } from 'react';
import { DataTable, Empty } from './common';
import { display, type Row } from './model';
import './styles/collection-evidence.css';

const sections = {
  流量构成: {
    included: '保留',
    automated: '自动化',
    test: '测试',
    internal: '内部',
    device_missing: '设备类型缺失',
    device_unknown: '设备类型未知',
    sampled: '采样',
    truncated: '截断',
  },
  入库时差: {
    before_window: '窗口前发生',
    late_60s: '超过 60 秒',
    late_1h: '超过 1 小时',
    clock_ahead_60s: '超前逾 60 秒',
    time_missing: '时间缺失',
    lag_samples: '非负样本',
    p50_lag_ms: '中位数',
    p95_lag_ms: 'P95',
    max_lag_ms: '最大时差',
  },
  身份字段: { account: '有账号', device: '无账号有设备', session: '仅会话', no_identity: '无标识' },
  时长证据: {
    views: '访问',
    complete: '完整',
    lower_bound: '仅检查点',
    interrupted: '中断',
    conflict: '冲突',
    missing: '未知时长',
    orphan_leaves: '未关联离开',
  },
};
function delay(ms: number | null) {
  if (ms == null) return '—';
  if (ms >= 86400000) return display(ms / 86400000) + ' 天';
  if (ms >= 3600000) return display(ms / 3600000) + ' 小时';
  if (ms >= 60000) return display(ms / 60000) + ' 分';
  if (ms >= 1000) return display(ms / 1000) + ' 秒';
  return display(ms) + ' 毫秒';
}

function Breakdown({
  title,
  stat,
  parts,
  children,
}: {
  title: string;
  stat: string;
  parts: [string, number][];
  children: ReactNode;
}) {
  const total = parts.reduce((n, [, count]) => n + count, 0);
  return (
    <section aria-label={title}>
      <div className="between">
        <b>{title}</b>
        <strong>{stat}</strong>
      </div>
      {total > 0 ? (
        <>
          <div className="evidence-meter" aria-hidden="true">
            {parts.map(([label, count]) => (
              <i key={label} style={{ flexGrow: count }} />
            ))}
          </div>
          <ul>
            {parts.map(([label, count]) => (
              <li key={label}>
                <span>{label}</span>
                <b>{display(count)}</b>
                <small>{display(count / total, 'share_rate')}</small>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <small>无可用样本</small>
      )}
      <small>{children}</small>
    </section>
  );
}
function EvidenceSummary({ data: d }: { data: Row }) {
  const releases: Row[] = d.releases;
  const sum = (key: string) => releases.reduce((total, r) => total + r[key], 0);
  const excluded = d.events - d.included;
  const views = sum('views');
  return (
    <>
      <div className="between">
        <h3>采集概览 · {display(d.events)} 条原始事件</h3>
        <small>按入库时间统计 · 含业务统计排除的流量</small>
      </div>
      {(d.sampled > 0 || d.truncated > 0) && (
        <p className="warn">
          采样 {display(d.sampled)} 条，截断 {display(d.truncated)}{' '}
          条。样本或字段可能不完整，不推算缺失量。
        </p>
      )}
      <div className="evidence-grid">
        <Breakdown
          title="流量构成"
          stat={'排除 ' + display(excluded / d.events, 'excluded_rate')}
          parts={[
            ['保留', d.included],
            ['自动化', d.automated],
            ['测试', d.test],
            ['内部', d.internal],
          ]}
        >
          {d.browser_events ? (
            <>
              浏览器事件 {display(d.browser_events)} 条，缺设备类型 {display(d.device_missing)} 条（
              {display(d.device_missing / d.browser_events, 'missing_rate')}），类型未知{' '}
              {display(d.device_unknown)} 条。未标记流量仍可能含自动化。
            </>
          ) : (
            '没有浏览器事件，无法判断设备类型覆盖。'
          )}
        </Breakdown>
        <Breakdown
          title="入库时差"
          stat={'P95 ' + delay(d.p95_lag_ms)}
          parts={[
            ['相差不超过 60 秒', d.events - d.late_60s - d.clock_ahead_60s - d.time_missing],
            ['延迟超过1分至1小时', d.late_60s - d.late_1h],
            ['延迟超 1 小时', d.late_1h],
            ['超前逾 60 秒', d.clock_ahead_60s],
            ['时间缺失', d.time_missing],
          ]}
        >
          在此窗口前发生 {display(d.before_window)} 条。中位数 {delay(d.p50_lag_ms)}，最大{' '}
          {delay(d.max_lag_ms)}。分位数仅取非负时差 {display(d.lag_samples)}{' '}
          条，包含传输耗时和时钟差异。
        </Breakdown>
        <Breakdown
          title="身份字段"
          stat={'有账号 ' + display(d.account / d.events, 'account_rate')}
          parts={[
            ['有账号', d.account],
            ['无账号有设备', d.device],
            ['仅会话', d.session],
            ['无标识', d.no_identity],
          ]}
        >
          身份字段按事件计数，每条只取首个可用标识。账号、设备和会话均可能重复出现，不能用来推算真人数。
        </Breakdown>
        <Breakdown
          title="页面时长"
          stat={views ? '完整 ' + display(sum('complete') / views, 'complete_rate') : '无访问'}
          parts={[
            ['完整', sum('complete')],
            ['仅检查点', sum('lower_bound')],
            ['中断', sum('interrupted')],
            ['冲突', sum('conflict')],
            ['未知时长', sum('missing')],
          ]}
        >
          按服务和版本匹配 {display(views)} 次访问。另有 {display(sum('orphan_leaves'))}{' '}
          条带时长的离开未关联。检查点仅为下界，缺失时长不按零计算。
        </Breakdown>
      </div>
    </>
  );
}

export function CollectionEvidence({ data }: { data: Row }) {
  const [section, select] = useState<keyof typeof sections>('流量构成');
  if (!data.releases.length) return <Empty text="此窗口没有普通事件，请调整时间或服务范围" />;
  const fields = sections[section];
  const releases: Row[] = data.releases;
  const rows = section === '时长证据' ? releases.filter((r) => r.source === 'browser') : releases;
  return (
    <section className="collection-evidence" aria-label="版本采集完整性">
      {data.events > 0 && <EvidenceSummary data={data} />}
      <div className="between">
        <h3>版本采集完整性</h3>
        <div className="bi-tabs" role="group" aria-label="版本明细">
          {(Object.keys(sections) as (keyof typeof sections)[]).map((tab) => (
            <button
              type="button"
              aria-pressed={section === tab}
              key={tab}
              onClick={() => select(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>
      <small className="evidence-swipe">左右滑动查看全部字段</small>
      <DataTable
        key={section}
        rows={rows}
        cols={'service source release events ' + Object.keys(fields).join(' ')}
        headers={{
          service: '服务',
          source: '来源',
          release: '版本',
          events: '普通事件',
          ...fields,
        }}
        format={(key, r) => {
          if (key === 'source') return r.source === 'browser' ? '浏览器' : '服务端';
          if (key.endsWith('_lag_ms')) return delay(r[key]);
          if (key.startsWith('device_') && r.source !== 'browser') return '—';
        }}
      />
    </section>
  );
}
