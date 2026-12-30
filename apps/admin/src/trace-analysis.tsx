import { useState } from 'react';
import { Button, Empty, Filters, Panel, useApp } from './common';
import { display, type Row } from './model';

function millis(raw: string | number | undefined) {
  if (raw == null) return undefined;
  const ns = String(raw).padStart(7, '0');
  return (ns.slice(0, -6) + '.' + ns.slice(-6)).replace(/\.?0+$/, '');
}
function nanos(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0')).toString();
}
function validate(values: Row) {
  const { trace_id, min_span_ms: lower, max_span_ms: upper } = values;
  if (trace_id && Object.keys(values).length > 1)
    return '按 Trace ID 查看完整链路时，请清除其他操作筛选';
  for (const v of [lower, upper]) {
    if (v && (!/^\d{1,14}(\.\d{1,6})?$/.test(v) || BigInt(nanos(v)) > 18446744073709551615n))
      return '耗时请输入有效的非负毫秒数，最多 6 位小数';
  }
  if (lower && upper && BigInt(nanos(lower)) > BigInt(nanos(upper)))
    return '最短耗时不能大于最长耗时';
}
export function TraceFilters() {
  const { page, filters, go } = useApp();
  const { min_duration_ns, max_duration_ns, ...rest } = filters;
  return (
    <Filters
      fields={
        filters.trace_id ? 'trace_id' : 'trace_id name status_code min_span_ms max_span_ms sort'
      }
      value={{
        ...rest,
        min_span_ms: millis(min_duration_ns),
        max_span_ms: millis(max_duration_ns),
      }}
      choices={{ status_code: ['0', '1', '2'], sort: ['count', 'p95_ms', 'error_count'] }}
      validate={validate}
      apply={({ min_span_ms, max_span_ms, ...next }) =>
        go(page, {
          ...next,
          ...(min_span_ms && { min_duration_ns: nanos(min_span_ms) }),
          ...(max_span_ms && { max_duration_ns: nanos(max_span_ms) }),
        })
      }
    />
  );
}
export function DurationDistribution({ data }: { data: Row }) {
  const { filters, page, go } = useApp();
  const [all, toggle] = useState(false);
  const bounds: number[] = data.bounds_ms;
  const buckets: number[] = data.totals.buckets;
  const total = data.totals.span_count;
  const { min_duration_ns, max_duration_ns, ...rest } = filters;
  return (
    <Panel
      name="耗时分布"
      note="点击区间仅筛选 Span 明细。每档包含上限，首档从 0 开始。"
      tools={
        total > 0 &&
        buckets.includes(0) && (
          <Button variant="ghost" size="sm" onClick={() => toggle(!all)}>
            {all ? '仅看有数据' : '全部区间'}
          </Button>
        )
      }
    >
      {!total ? (
        <Empty text="没有匹配的 Span，可调整操作名称或状态。" />
      ) : (
        <div className="latency-bins">
          {buckets.map((count, i) => {
            const low = bounds[i - 1],
              high = bounds[i];
            const lower = low == null ? '0' : String(low * 1e6 + 1);
            const upper = high == null ? undefined : String(high * 1e6);
            const active =
              String(min_duration_ns) === lower && String(max_duration_ns) === String(upper);
            if (!count && !all && !active) return null;
            const label = low == null ? '≤ ' + high : high == null ? '> ' + low : low + '–' + high;
            const hint =
              low == null
                ? '至多 ' + high + ' ms'
                : '大于 ' + low + ' ms' + (high == null ? '' : '，至多 ' + high + ' ms');
            return (
              <button
                key={i}
                type="button"
                aria-pressed={active}
                aria-label={hint + ' · ' + count + ' 个 Span'}
                disabled={!count && !active}
                onClick={() =>
                  go(
                    page,
                    active
                      ? rest
                      : {
                          ...rest,
                          min_duration_ns: lower,
                          ...(upper && { max_duration_ns: upper }),
                        },
                  )
                }
              >
                <span>{label} ms</span>
                <span className="meter">
                  <i style={{ width: (100 * count) / total + '%' }} />
                </span>
                <b>{display(count)}</b>
                <small>{display(count / total, 'bucket_rate')}</small>
              </button>
            );
          })}
        </div>
      )}
      {(min_duration_ns != null || max_duration_ns != null) && (
        <div className="between">
          <small>
            明细范围　{millis(min_duration_ns) ?? '0'} – {millis(max_duration_ns) ?? '不限'} ms
          </small>
          <Button variant="ghost" size="sm" onClick={() => go(page, rest)}>
            清除耗时
          </Button>
        </div>
      )}
    </Panel>
  );
}
