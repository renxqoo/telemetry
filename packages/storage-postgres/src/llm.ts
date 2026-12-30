import type { ProductAccess } from '../../storage-contract/src/index.js';
import type { LlmQuery, LlmReportKind } from '../../storage-contract/src/console.js';
import type { Execute } from './console.js';
import { estimateQuantileMs } from './product.js';
import { traceHistogramCounts } from './product-schema.js';

type Row = Record<string, any>;

function num(value: unknown): number {
  return Number(value ?? 0);
}

function finalizeMetrics(row: Row) {
  const reqs = num(row.request_count);
  const errs = num(row.error_count);
  const fallbacks = num(row.fallback_count);
  const outTokens = num(row.output_tokens);
  const genMs = num(row.generation_ms_sum);
  const ttftBuckets = Array.isArray(row.ttft_buckets) ? row.ttft_buckets.map(Number) : null;
  const durBuckets = Array.isArray(row.duration_buckets) ? row.duration_buckets.map(Number) : null;
  const ttftCount = num(row.ttft_count);
  const out: Row = {
    ...row,
    request_count: reqs,
    error_count: errs,
    fallback_count: fallbacks,
    success_rate: reqs > 0 ? (reqs - errs) / reqs : null,
    input_tokens: num(row.input_tokens),
    cached_input_tokens: num(row.cached_input_tokens),
    output_tokens: outTokens,
    reasoning_tokens: num(row.reasoning_tokens),
    total_tokens: num(row.total_tokens),
    cost_micro_usd: num(row.cost_micro_usd),
    task_count: num(row.task_count),
    successful_tasks: num(row.successful_tasks),
    task_success_rate: num(row.task_count) ? num(row.successful_tasks) / num(row.task_count) : null,
    task_attempts: num(row.task_attempts),
    priced_count: num(row.priced_count),
    generation_samples: num(row.generation_samples),
    avg_tps: genMs > 0 ? (num(row.generation_tokens) * 1000) / genMs : null,
  };
  delete out.ttft_buckets;
  delete out.duration_buckets;
  delete out.ttft_count;
  delete out.ttft_max_ms;
  delete out.duration_max_ms;
  delete out.generation_ms_sum;
  delete out.generation_tokens;
  if (ttftBuckets) {
    const maxTtft = num(row.ttft_max_ms);
    for (const p of [50, 95, 99])
      out['p' + p + '_ttft_ms'] =
        ttftCount > 0 ? estimateQuantileMs(ttftBuckets, p / 100, maxTtft) : null;
  }
  if (durBuckets) {
    const maxDur = num(row.duration_max_ms);
    for (const p of [50, 95, 99])
      out['p' + p + '_duration_ms'] =
        reqs > 0 ? estimateQuantileMs(durBuckets, p / 100, maxDur) : null;
  }
  return out;
}

export async function llmReport(
  exec: Execute,
  type: LlmReportKind,
  q: LlmQuery,
  access: ProductAccess,
): Promise<Record<string, unknown>> {
  const from = Date.parse(q.from);
  const to = Date.parse(q.to);
  const width = { '1m': 60000, '5m': 300000, '1h': 3600000 }[q.step];
  const params: unknown[] = [
    access.projectId,
    access.environment,
    access.allowedServices,
    q.from,
    q.to,
  ];
  function param(value: unknown) {
    params.push(value);
    return '$' + params.length;
  }
  const baseWhere = `s.project_id=$1 AND s.environment=$2 AND s.service=ANY($3::text[]) AND s.received_at>=$4::timestamptz AND s.received_at<$5::timestamptz AND s.retain_until>transaction_timestamp()`;
  const serviceFilter = q.service ? ` AND s.service=${param(q.service)}` : '';
  const providerFilter = q.provider ? ` AND provider=${param(q.provider)}` : '';
  const modelFilter = q.model ? ` AND model=${param(q.model)}` : '';
  const keyFilter = q.api_key_id ? ` AND api_key_id=${param(q.api_key_id)}` : '';
  const limitSql = ` LIMIT ${q.limit + 1} OFFSET ${q.offset}`;

  const extractedCte = `WITH extracted AS (
    SELECT s.service, s.received_at, s.status_code, s.duration_ns, s.trace_id, s.span_id,
      (SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.task_id' LIMIT 1) AS task_id,
      COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.provider' LIMIT 1), '') AS provider,
      COALESCE(
        (SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.response_model' LIMIT 1),
        (SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.model' LIMIT 1),
        (SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.request_model' LIMIT 1),
        ''
      ) AS model,
      COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.api_key_id' LIMIT 1), '') AS api_key_id,
      COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.fallback_from' LIMIT 1), '') AS fallback_from,
      COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.input_tokens' LIMIT 1), 0) AS input_tokens,
      COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.cached_input_tokens' LIMIT 1), 0) AS cached_input_tokens,
      COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.output_tokens' LIMIT 1), 0) AS output_tokens,
      COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.reasoning_tokens' LIMIT 1), 0) AS reasoning_tokens,
      COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.total_tokens' LIMIT 1), 0) AS total_tokens,
      (SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.cost_micro_usd' LIMIT 1) AS cost_micro_usd,
      COALESCE(
        (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='llm.ttft_ms' LIMIT 1),
        (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(s.safe_payload->'attributes') a WHERE a->>'key'='stream.first_chunk_ms' LIMIT 1)
      ) AS ttft_ms
    FROM telemetry.trace_spans s
    WHERE ${baseWhere}${serviceFilter}
  ), scoped AS (
    SELECT *, (duration_ns::double precision / 1000000.0) AS duration_ms
    FROM extracted
    WHERE provider <> ''${providerFilter}${modelFilter}${keyFilter}
  )`;

  const generated = 'ttft_ms >= 0 AND duration_ms > ttft_ms AND output_tokens > 0';
  const aggCols = `
    count(*)::bigint AS request_count,
    count(cost_micro_usd) AS priced_count,
    count(task_id) AS task_attempts,
    count(DISTINCT (service,task_id)) FILTER (WHERE task_id IS NOT NULL) AS task_count,
    count(DISTINCT (service,task_id)) FILTER (WHERE task_id IS NOT NULL AND status_code=1) AS successful_tasks,
    count(*) FILTER (WHERE status_code = 2)::bigint AS error_count,
    count(*) FILTER (WHERE fallback_from <> '')::bigint AS fallback_count,
    COALESCE(sum(input_tokens), 0)::bigint AS input_tokens,
    COALESCE(sum(cached_input_tokens), 0)::bigint AS cached_input_tokens,
    COALESCE(sum(output_tokens), 0)::bigint AS output_tokens,
    COALESCE(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens,
    COALESCE(sum(total_tokens), 0)::bigint AS total_tokens,
    COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd,
    count(*) FILTER (WHERE ttft_ms IS NOT NULL)::bigint AS ttft_count,
    ARRAY[${traceHistogramCounts('(ttft_ms * 1000000.0)')}] AS ttft_buckets,
    COALESCE(max(ttft_ms), 0)::double precision AS ttft_max_ms,
    ARRAY[${traceHistogramCounts('duration_ns')}] AS duration_buckets,
    COALESCE(max(duration_ns)::double precision / 1000000.0, 0) AS duration_max_ms,
    count(*) FILTER (WHERE ${generated}) AS generation_samples,
    sum(output_tokens) FILTER (WHERE ${generated}) AS generation_tokens,
    sum(duration_ms - ttft_ms) FILTER (WHERE ${generated}) AS generation_ms_sum`;

  if (type === 'overview') {
    const totalsRows = await exec(
      `${extractedCte} SELECT ${aggCols},max(received_at) AS last_received_at FROM scoped`,
      params,
    );
    const binSql = `floor(extract(epoch FROM (received_at - $4::timestamptz)) * 1000 / ${width})::integer AS slot`;
    const seriesRows = await exec(
      `${extractedCte} SELECT ${binSql}, ${aggCols} FROM scoped GROUP BY slot ORDER BY slot`,
      params,
    );
    const bySlot = new Map(seriesRows.map((row) => [Number(row.slot), finalizeMetrics(row)]));
    const buckets = Math.ceil((to - from) / width);
    const series = Array.from({ length: buckets }, (_, slot) => {
      const existing = bySlot.get(slot);
      return (
        existing ?? {
          slot,
          at: new Date(from + slot * width).toISOString(),
          request_count: 0,
          error_count: 0,
          fallback_count: 0,
          success_rate: null,
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 0,
          cost_micro_usd: 0,
          avg_tps: null,
          generation_samples: 0,
          task_attempts: 0,
          task_count: 0,
          successful_tasks: 0,
          task_success_rate: null,
          priced_count: 0,
          p50_ttft_ms: null,
          p95_ttft_ms: null,
          p99_ttft_ms: null,
          p50_duration_ms: null,
          p95_duration_ms: null,
          p99_duration_ms: null,
        }
      );
    }).map((item, slot) => ({ ...item, at: new Date(from + slot * width).toISOString() }));
    return {
      totals: finalizeMetrics(totalsRows[0] ?? {}),
      series,
    };
  }

  if (type === 'models') {
    const rows = await exec(
      `${extractedCte} SELECT provider, model, ${aggCols} FROM scoped GROUP BY provider, model ORDER BY cost_micro_usd DESC, request_count DESC, provider, model ${limitSql}`,
      params,
    );
    return { items: rows.map(finalizeMetrics) };
  }

  if (type === 'keys') {
    const rows = await exec(
      `${extractedCte} SELECT api_key_id, ${aggCols} FROM scoped GROUP BY api_key_id ORDER BY cost_micro_usd DESC, request_count DESC, api_key_id ${limitSql}`,
      params,
    );
    return { items: rows.map(finalizeMetrics) };
  }

  const rows = await exec(
    `${extractedCte} SELECT provider, fallback_from, model,
       count(*)::bigint AS fallback_count,
       count(*) FILTER (WHERE status_code = 2)::bigint AS error_count,
       COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd,
       min(trace_id) AS sample_trace_id
     FROM scoped
     WHERE fallback_from <> ''
     GROUP BY provider, fallback_from, model
     ORDER BY fallback_count DESC, provider, fallback_from, model ${limitSql}`,
    params,
  );
  return {
    items: rows.map((row) => {
      const count = num(row.fallback_count);
      const errs = num(row.error_count);
      return {
        provider: row.provider,
        fallback_from: row.fallback_from,
        model: row.model,
        fallback_count: count,
        error_count: errs,
        success_rate: count > 0 ? (count - errs) / count : null,
        cost_micro_usd: num(row.cost_micro_usd),
        sample_trace_id: row.sample_trace_id,
      };
    }),
  };
}
