import { Button, Input } from './common';
import { Fields, type Options } from './fields';
import { compact } from './editor';
import { type Row } from './model';

function defaults(kind: string) {
  if (kind === 'behavior_anomaly')
    return {
      source: 'server',
      baseline: { windows: 6, min_samples: 3, direction: 'above', factor: 2, min_delta: 1 },
    };
  return { source: 'all' };
}
export function AlertForm({
  data,
  set,
  choices,
  kind,
}: {
  data: Row;
  set: (v: Row) => void;
  choices: Options;
  kind?: string;
}) {
  const { channels, ...info } = data;
  const type = kind ?? data.kind;
  const analysis = ['audience_change', 'data_quality'].includes(type);
  const simple = ['new_issue', 'issue_regression'].includes(type);
  const threshold = !analysis && !simple;
  const active = Object.fromEntries(
    Object.entries(info).filter(([k, v]) => {
      if (v == null) return false;
      if (k === 'threshold_value')
        return threshold && (!info.baseline || type === 'behavior_anomaly');
      if (k === 'event_name') return !analysis && !simple && type !== 'trace_latency';
      if (['service', 'source'].includes(k)) return !analysis;
      return true;
    }),
  );
  function save(next: Row) {
    if (!kind && next.kind !== type) {
      set({
        kind: next.kind,
        name: next.name,
        enabled: next.enabled,
        service: next.service ?? '',
        event_name: '',
        threshold_value: '',
        window_seconds: next.window_seconds,
        cooldown_seconds: next.cooldown_seconds,
        channels,
        ...defaults(next.kind),
      });
      return;
    }
    set({ ...data, ...next });
  }
  const add: Row = {};
  if (type === 'log_threshold') {
    add.log_level = 'ERROR';
    add.log_match = {};
  }
  if (['log_threshold', 'event_threshold', 'error_threshold'].includes(type))
    add.baseline = { windows: 6, min_samples: 3, direction: 'above', factor: 2, min_delta: 1 };
  if (threshold) add.correlation = { group: '', seconds: 300 };
  return (
    <>
      <Fields
        value={active}
        set={save}
        choices={{
          ...choices,
          log_level: ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'],
          ...(type === 'behavior_anomaly'
            ? { source: ['server'] }
            : type === 'trace_latency'
              ? { source: ['all', 'server'] }
              : {}),
        }}
      />
      <div className="row">
        {Object.entries(add).map(([k, v], i) => (
          <Button
            variant="outline"
            size="sm"
            type="button"
            key={k}
            onClick={() => set({ ...data, [k]: data[k] ? null : v })}
          >
            {data[k] ? '取消' : '添加'}
            {(
              {
                log_level: '日志级别',
                log_match: '日志条件',
                baseline: '历史基线',
                correlation: '通知分组',
              } as Row
            )[k] ?? i}
          </Button>
        ))}
      </div>
      {kind && (
        <label className="checkline">
          <input
            type="checkbox"
            checked={!!channels}
            onChange={(e) =>
              set({
                ...info,
                ...(e.target.checked && { channels: [{ type: 'webhook', url: '' }] }),
              })
            }
          />
          替换全部通知通道
        </label>
      )}
      {channels && (
        <section className="stack">
          <div className="between">
            <h3>通知通道 · {channels.length}</h3>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={channels.length >= 10}
              onClick={() =>
                set({ ...data, channels: [...channels, { type: 'webhook', url: '' }] })
              }
            >
              添加通道
            </Button>
          </div>
          {channels.map((ch: Row, i: number) => {
            const patch = (v: Row) =>
              set({
                ...data,
                channels: channels.map((x: Row, j: number) => (i === j ? { ...ch, ...v } : x)),
              });
            return (
              <div className="formbox stack" key={i}>
                <div className="between">
                  <select
                    aria-label={'通道类型 ' + (i + 1)}
                    value={ch.type}
                    onChange={(e) => patch({ type: e.target.value })}
                  >
                    <option value="webhook">Webhook</option>
                    <option value="feishu">飞书</option>
                    <option value="slack">Slack</option>
                    <option value="dingtalk">钉钉</option>
                    <option value="email">邮件 (SMTP)</option>
                  </select>
                  {channels.length > 1 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        set({ ...data, channels: channels.filter((_: Row, j: number) => j !== i) })
                      }
                    >
                      移除通道
                    </Button>
                  )}
                </div>
                <label>
                  通道地址 {i + 1}
                  <Input
                    type="url"
                    required
                    maxLength={2048}
                    value={ch.url}
                    placeholder="https://"
                    onChange={(e) => patch({ url: e.target.value })}
                  />
                </label>
                <label>
                  签名密钥
                  <Input
                    type="password"
                    autoComplete="new-password"
                    maxLength={256}
                    placeholder={kind ? '留空时同类型同地址沿用原密钥' : '可选'}
                    disabled={ch.secret === null}
                    value={ch.secret ?? ''}
                    onChange={(e) => patch({ secret: e.target.value || undefined })}
                  />
                </label>
                {kind && (
                  <label className="checkline">
                    <input
                      type="checkbox"
                      checked={ch.secret === null}
                      onChange={(e) => patch({ secret: e.target.checked ? null : undefined })}
                    />
                    移除已有签名密钥
                  </label>
                )}
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}
export function alertPayload(v: Row, existing: Row | undefined, environment: string) {
  const kind = existing?.kind ?? v.kind;
  const data = compact(v);
  if (!existing) data.environment = environment;
  for (const key of [
    'service',
    'event_name',
    'threshold_value',
    'baseline',
    'correlation',
    'log_level',
    'log_match',
  ]) {
    if (
      v[key] == null ||
      v[key] === '' ||
      (key === 'threshold_value' && v.baseline && kind !== 'behavior_anomaly')
    ) {
      if (existing?.[key] != null) data[key] = null;
      else delete data[key];
    }
  }
  if (['data_quality', 'audience_change'].includes(kind)) {
    delete data.service;
    delete data.event_name;
    delete data.threshold_value;
  }
  if (data.threshold_value != null) {
    data.threshold_value = Number(data.threshold_value);
    if (!Number.isFinite(data.threshold_value) || data.threshold_value <= 0)
      throw new Error('请填写大于零的阈值');
  }
  return data;
}
