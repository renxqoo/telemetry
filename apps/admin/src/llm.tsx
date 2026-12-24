import { Cpu, DollarSign, GitBranch, Layers, Timer } from 'lucide-react';
import { DataTable, Panel, Result, useApp, useData } from './common';
import { Trend } from './charts';
import { display, interval, title, type Row } from './model';

function LlmKpis({ totals }: { totals: Row }) {
  const items = [
    { key: 'request_count', Icon: Cpu },
    { key: 'success_rate', Icon: Layers },
    { key: 'total_tokens', Icon: Layers },
    { key: 'cost_micro_usd', Icon: DollarSign },
    { key: 'p95_ttft_ms', Icon: Timer },
    { key: 'fallback_count', Icon: GitBranch },
  ];
  return (
    <div className="kpis">
      {items.map(({ key, Icon }) => (
        <div className="kpi" key={key}>
          <div className="row">
            <span className="tile">
              <Icon size={16} />
            </span>
            {title(key)}
          </div>
          <div className="between">
            <strong>{display(totals[key], key)}</strong>
          </div>
          <small>
            {key === 'cost_micro_usd'
              ? '精确微美元聚合'
              : key === 'p95_ttft_ms'
                ? '首包延迟 · 估算'
                : key === 'total_tokens'
                  ? `输入 ${display(totals.input_tokens)} · 输出 ${display(totals.output_tokens)}`
                  : key === 'success_rate'
                    ? `错误 ${display(totals.error_count)} · 平均 TPS ${display(totals.avg_tps)}`
                    : '窗口累计'}
          </small>
        </div>
      ))}
    </div>
  );
}

export function LlmObservability() {
  const { scope, range, go } = useApp();
  const queryParams = { ...scope, ...range, step: interval(range) };
  const overview = useData('llm/overview', queryParams);
  const models = useData('llm/models', { ...queryParams, limit: 50 });
  const keys = useData('llm/keys', { ...queryParams, limit: 50 });
  const fallbacks = useData('llm/fallbacks', { ...queryParams, limit: 50 });

  return (
    <>
      <Result value={overview}>
        {(d) => (
          <>
            <LlmKpis totals={d.totals ?? {}} />
            <Panel name="AI 调用与费用趋势" note="按接收时间窗口与精确微美元整数口径汇总">
              <Trend rows={d.series ?? []} keys="request_count error_count fallback_count" />
            </Panel>
          </>
        )}
      </Result>
      <Panel name="模型维度明细" note="按供应商与实际响应模型汇总 Token、微美元费用与首包延迟">
        <Result value={models}>
          {(d) => (
            <DataTable
              rows={d.items ?? []}
              cols="provider model request_count success_rate input_tokens cached_input_tokens output_tokens reasoning_tokens total_tokens cost_micro_usd p50_ttft_ms p95_ttft_ms avg_tps"
            />
          )}
        </Result>
      </Panel>
      <div className="duo">
        <Panel name="API Key 费用归因" note="按 llm.api_key_id 精确汇总微美元费用与 Token 用量">
          <Result value={keys}>
            {(d) => (
              <DataTable
                rows={d.items ?? []}
                cols="api_key_id request_count success_rate total_tokens cost_micro_usd p95_ttft_ms"
              />
            )}
          </Result>
        </Panel>
        <Panel name="模型路由降级" note="记录主模型失败后切换至备模型的链路与接管成功率">
          <Result value={fallbacks}>
            {(d) => (
              <DataTable
                rows={d.items ?? []}
                cols="provider fallback_from model fallback_count error_count success_rate cost_micro_usd"
                open={(row) => {
                  if (row.sample_trace_id) go('traces');
                }}
              />
            )}
          </Result>
        </Panel>
      </div>
    </>
  );
}
