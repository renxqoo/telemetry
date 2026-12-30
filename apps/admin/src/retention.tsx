import { useState } from 'react';
import { type Row, display } from './model';
import { Empty } from './common';

const periods: Record<string, string> = { day: '日', week: '周', month: '月' };
function calendar(instant: string, zone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: zone,
  }).formatToParts(new Date(instant));
  const value = (key: string) => Number(parts.find((p) => p.type === key)!.value);
  return Date.UTC(value('year'), value('month') - 1, value('day'));
}
function shift(day: string, unit: string, index: number) {
  const d = new Date(day + 'T00:00:00Z');
  if (unit === 'month') d.setUTCMonth(d.getUTCMonth() + index);
  else d.setUTCDate(d.getUTCDate() + index * (unit === 'week' ? 7 : 1));
  return d.getTime();
}
function periodStart(time: number, unit: string) {
  const d = new Date(time);
  if (unit === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (unit === 'month') d.setUTCDate(1);
  return d.toISOString().slice(0, 10);
}
export function RetentionWindow({ config }: { config: Row }) {
  const { from, to } = config.range ?? config;
  if (!from || !to) return null;
  const unit = config.granularity ?? 'day';
  const zone = config.time_zone || 'UTC';
  try {
    const first = periodStart(calendar(from, zone), unit);
    const last = periodStart(calendar(new Date(Date.parse(to) - 1).toISOString(), zone), unit);
    const end = (n: number) => new Date(shift(last, unit, n + 1) - 1).toISOString().slice(0, 10);
    const stop = end(0);
    return (
      <small>
        建组日期 {first}
        {first !== stop ? ' 至 ' + stop : ''} · 按自然{periods[unit]}对齐 · {zone} · 最晚观察至{' '}
        {end(config.periods ?? 7)}
      </small>
    );
  } catch {
    return <small className="warn">请检查统计时区与时间范围</small>;
  }
}
export function retentionCells(data: Row, config: Row) {
  const unit = config.granularity ?? 'day',
    zone = config.time_zone ?? 'UTC';
  const today = data.observed_at ? calendar(data.observed_at, zone) : undefined;
  const cutoff = data.available_from
    ? calendar(new Date(Date.parse(data.available_from) - 1).toISOString(), zone)
    : undefined;
  return (data.cohorts as Row[]).map((row) => ({
    day: row.cohort_day as string,
    size: row.cohort_size as number,
    cells: (row.rates as number[]).map((rate, i) => {
      const start = shift(row.cohort_day, unit, i);
      const state =
        today === undefined || cutoff === undefined
          ? '待核对'
          : start > today
            ? '—'
            : shift(row.cohort_day, unit, 0) <= cutoff
              ? '不完整'
              : shift(row.cohort_day, unit, i + 1) > today
                ? '观察中'
                : '';
      return { rate, state, count: row.retained[i] as number };
    }),
  }));
}
export function RetentionMatrix({
  data,
  config,
  drill,
}: {
  data: Row;
  config: Row;
  drill?: (v: Row) => void;
}) {
  const rows = retentionCells(data, config);
  const [lost, change] = useState(false);
  const unit = periods[config.granularity ?? 'day'];
  const summary = <RetentionWindow config={config} />;
  if (!rows.length)
    return (
      <>
        {summary}
        <Empty text="未找到建组用户，尝试扩大日期范围或更换起始事件" />
      </>
    );
  return (
    <div className="stack cohort">
      {summary}
      <div className="between">
        <small>
          按自然{unit} · {config.time_zone ?? 'UTC'} ·{' '}
          {config.time_field === 'occurred_at' ? '发生时间' : '接收时间'}
        </small>
        <div className="bi-tabs">
          {['留存用户', '流失用户'].map((name, i) => (
            <button key={name} aria-pressed={lost === !!i} onClick={() => change(!!i)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className="gridscroll">
        <table>
          <thead>
            <tr>
              <th>建组日期</th>
              <th>人数</th>
              {rows[0].cells.map((_, i) => (
                <th key={i}>{i ? '第 ' + i + ' ' + unit : '当' + unit}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.day}>
                <td>{row.day}</td>
                <td>{display(row.size)}</td>
                {row.cells.map(({ rate, count, state }, i) => {
                  const value = lost ? 1 - rate : rate,
                    users = lost ? row.size - count : count;
                  return (
                    <td
                      key={i}
                      className={state ? 'pending' : ''}
                      style={
                        state
                          ? undefined
                          : {
                              background:
                                'rgb(' +
                                (lost ? '234 116 43' : '49 115 244') +
                                ' / ' +
                                (0.04 + 0.36 * value) +
                                ')',
                            }
                      }
                    >
                      {state ||
                        (!drill ? (
                          <span title={users + ' / ' + row.size + ' 人'}>
                            {display(value, 'retained_rate')}
                          </span>
                        ) : (
                          <button
                            title={users + ' / ' + row.size + ' 人 · 查看可识别账号'}
                            onClick={() =>
                              drill({
                                drilldown: {
                                  cohort_day: row.day,
                                  period: i,
                                  status: lost ? 'dropped' : 'retained',
                                },
                              })
                            }
                          >
                            {display(value, 'retained_rate')}
                          </button>
                        ))}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <small>
        深色表示较高的{lost ? '流失' : '留存'}
        率。观察中表示本周期还未结束，横线表示尚未开始。不完整表示建组期超出数据保留范围。
        {drill ? '点击比率查看名单。' : '历史报告只读，按本期执行时间展示。'}
      </small>
    </div>
  );
}
