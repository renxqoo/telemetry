import { useState } from 'react';
import { AlertTriangle, ShieldCheck, ArrowUpRight } from 'lucide-react';
import { DataTable, Button, Panel, useApp, Empty } from './common';
import { display, type Row } from './model';
import { PageCoverage } from './collection-quality';
import { GeographyQuality } from './geography';
import { eventLabel } from './bi-data';

const issues: Record<string, string> = {
  unknown_events: '未登记事件',
  unknown_properties: '未登记字段',
  type_errors: '字段类型异常',
  deprecated_events: '弃用或停用事件',
  silent_rules: '无触发规则',
  invalid_rules: '异常规则',
  rejected_events: '拒收事件',
  country_missing_rate: '国家或地区缺失率',
  page_url_missing_rate: '页面 URL 缺失率',
  missing_rate: '字段缺失率',
  drift_rate: '变化幅度',
};
export function QualityReport({
  data,
  labels = {},
}: {
  data: Row;
  labels?: Record<string, string>;
}) {
  const { go, can, focus, select, session } = useApp();
  const [unknownOnly, toggle] = useState(false);
  const [name, show] = useState('');
  const alertRows = data.alerts.map((a: Row) => ({
    ...a,
    event: a.event ? eventLabel(a.event, labels) : '全局',
    metric: issues[a.metric] ?? a.metric,
    value: display(a.value, a.metric),
    threshold: display(a.threshold, a.metric),
  }));
  const quality: Row[] = data.quality.map((r: Row) => ({
    ...r,
    business: eventLabel(r.name, labels),
    compliance_rate: r.count && r.conforming != null ? r.conforming / r.count : null,
    abnormal: r.conforming == null ? null : r.count - r.conforming,
  }));
  const active = quality.find((r) => r.name === name);
  const c = data.compliance;
  const live = quality.filter((r) => r.count > 0);
  const registered = live.filter((r) => r.registered === true);
  const inspected = live.reduce((n, r) => n + r.count, 0);
  const known = registered.reduce((n, r) => n + r.count, 0);
  const detailed =
    inspected > 0 &&
    inspected === c?.inspected &&
    live.every((r) => typeof r.registered === 'boolean' && r.conforming != null);
  return (
    <>
      <div className="health-row">
        <div className="quality-score">
          <ShieldCheck size={22} />
          <div>
            <small>埋点质量分</small>
            <strong>
              {display(c?.score)} <small>/ 100</small>
            </strong>
          </div>
        </div>
        <div>
          <small>合规记录 / 已检查</small>
          <strong>
            {display(c?.conforming)} / {display(c?.inspected)}
          </strong>
        </div>
        <div>
          <small>达到阈值</small>
          <strong>{display(data.alerts.length)}</strong>
        </div>
        <div>
          <small>拒收样本</small>
          <strong>
            {display(data.metrics.rejected_events)}
            {data.rejection_samples_limited ? ' +' : ''}
          </strong>
        </div>
      </div>
      <small>
        质量分按已采集业务事件的合规占比计算。检查未登记、弃用或停用、必填字段与可见属性类型，每条最多扣一次。拒收样本和地域覆盖率单独统计。
      </small>
      {data.collection?.releases?.length > 0 && (
        <section className="geo-quality" aria-label="版本采集完整性">
          <b>版本采集完整性</b>
          <small>
            窗口内按入库时间统计，含已标记自动化事件 {display(data.collection.automated)}{' '}
            条。日期范围外的离开或迟到记录可能造成缺口。仅检查点代表时长下界，未知时长不按零计算。
          </small>
          <DataTable
            rows={data.collection.releases}
            cols="service source release events automated max_lag_ms views complete lower_bound interrupted conflict missing"
            headers={{
              service: '服务',
              source: '来源',
              release: '版本',
              events: '事件',
              automated: '自动化',
              max_lag_ms: '最大入库延迟（毫秒）',
              views: '访问',
              complete: '完整',
              lower_bound: '仅检查点',
              interrupted: '中断',
              conflict: '冲突',
              missing: '未知时长',
            }}
          />
        </section>
      )}
      {data.pages && <PageCoverage data={data.pages} />}
      {data.geography && <GeographyQuality data={data.geography} />}
      {detailed && (
        <div className="row">
          <span>
            登记记录占比 {display(known / inspected, 'registration_rate')}（{display(known)} /{' '}
            {display(inspected)}）
          </span>
          <span>
            已登记种类 {registered.length} / {live.length}
          </span>
          <span>
            已登记记录合规率{' '}
            {display(
              known ? registered.reduce((n, r) => n + r.conforming, 0) / known : null,
              'compliance_rate',
            )}
          </span>
        </div>
      )}
      <div className="metric-shelf">
        {Object.entries(issues)
          .filter(([k]) => k in data.metrics)
          .map(([k, v]) => (
            <span key={k} data-warn={data.metrics[k] > 0}>
              {v}{' '}
              <b>
                {display(data.metrics[k])}{' '}
                {k.endsWith('_rules')
                  ? '条规则'
                  : k === 'unknown_properties' || k === 'type_errors'
                    ? '次'
                    : '条'}
              </b>
            </span>
          ))}
      </div>
      <div className="between">
        <h3>异常提醒 · {data.alerts.length}</h3>
        {can('manage:alerts', 'admin:control') && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => go('alerts', { kind: 'data_quality' })}
          >
            设置质量告警
            <ArrowUpRight />
          </Button>
        )}
      </div>
      <small>
        国家或地区缺失率和页面 URL 缺失率的默认阈值均为
        5%，项目可分别设置。其他指标需配置阈值才会提醒。
      </small>
      {alertRows.length ? (
        <>
          <p className="warn">
            <AlertTriangle size={16} /> 以下数据已达到告警阈值
          </p>
          <DataTable
            rows={alertRows}
            cols="event metric property value threshold"
            headers={{
              event: '事件',
              metric: '异常项',
              property: '字段',
              value: '本期',
              threshold: '告警阈值',
            }}
          />
        </>
      ) : (
        <small>本次没有命中的告警阈值。</small>
      )}
      <div className="between">
        <h3>事件变化与合规率</h3>
        {quality.some((r) => r.registered === false) && (
          <Button
            size="sm"
            variant="outline"
            aria-pressed={unknownOnly}
            onClick={() => {
              toggle(!unknownOnly);
              show('');
            }}
          >
            {unknownOnly ? '全部事件' : '只看未登记'}
          </Button>
        )}
      </div>
      <DataTable
        rows={unknownOnly ? quality.filter((r) => r.registered === false) : quality}
        cols="business count previous_count volume_change abnormal compliance_rate"
        headers={{
          business: '事件',
          count: '本期',
          previous_count: '上期',
          volume_change: '变化率',
          abnormal: '不合规',
          compliance_rate: '合规率',
        }}
        open={(r) => show(r.name)}
        format={(k, r) => (k === 'volume_change' ? display(r[k], 'change_rate') : undefined)}
        actions={(r) => (
          <>
            {r.registered === false &&
              can('admin:control', 'platform') &&
              session.config_source === 'database' && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => go('governance', { register: r.name })}
                >
                  登记事件
                </Button>
              )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                select(data.range.service ?? '');
                go('analytics', { event_name: r.name });
                focus({ from: data.range.from, to: data.range.to });
              }}
            >
              查看趋势
            </Button>
          </>
        )}
      />
      {active && (
        <Panel name={active.business + ' · 字段质量'}>
          {active.fields.length ? (
            <DataTable
              rows={active.fields}
              cols="key registered missing_rate type_errors drift"
              headers={{
                key: '字段',
                registered: '已登记',
                missing_rate: '缺失率',
                type_errors: '类型异常',
                drift: '偏移量',
              }}
              format={(k, r) => (k === 'drift' ? display(r[k], 'change_rate') : undefined)}
            />
          ) : (
            <Empty text="没有可见字段" />
          )}
        </Panel>
      )}
      {!!data.rejection_samples.length && (
        <details>
          <summary>拒收原因与样本</summary>
          <DataTable rows={data.rejection_samples} />
        </details>
      )}
      {!!data.rules.length && (
        <details>
          <summary>可视化规则健康度</summary>
          <DataTable rows={data.rules} />
        </details>
      )}
    </>
  );
}
