import { Client } from 'pg';

export interface TruthChecks {
  event_rollup_mismatches: number;
  trace_rollup_mismatches: number;
  issue_shard_mismatches: number;
  replay_integrity_mismatches: number;
  receipt_mismatches: number;
  span_duration_mismatches: number;
  llm_rollup_mismatches: number;
  usage_ledger_mismatches: number;
}

export interface TruthTotals {
  events: number;
  errors: number;
  logs: number;
  spans: number;
  replays: number;
  issues: number;
}

export interface TruthReport {
  consistent: boolean;
  total_mismatches: number;
  checks: TruthChecks;
  totals: TruthTotals;
}

function toCount(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

export async function verifyDatabaseTruth(
  databaseUrl: string,
  options: { projectId?: string } = {},
): Promise<TruthReport> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const filter = options.projectId ? 'AND project_id = $1' : '';
    const params = options.projectId ? [options.projectId] : [];

    const totalsRow = (
      await client.query(
        `SELECT
          (SELECT count(*)::bigint FROM telemetry.telemetry_events WHERE kind='event' AND retain_until > transaction_timestamp() ${filter}) AS events,
          (SELECT count(*)::bigint FROM telemetry.telemetry_events WHERE kind='error' AND retain_until > transaction_timestamp() ${filter}) AS errors,
          (SELECT count(*)::bigint FROM telemetry.telemetry_events WHERE kind='log' AND retain_until > transaction_timestamp() ${filter}) AS logs,
          (SELECT count(*)::bigint FROM telemetry.trace_spans WHERE retain_until > transaction_timestamp() ${filter}) AS spans,
          (SELECT count(*)::bigint FROM telemetry.replay_recordings WHERE session_id IS NOT NULL AND expires_at > transaction_timestamp() ${filter}) AS replays,
          (SELECT count(*)::bigint FROM telemetry.error_issues WHERE true ${filter}) AS issues`,
        params,
      )
    ).rows[0]!;

    const eventRollupMismatches = toCount(
      (
        await client.query(
          `WITH raw AS (
            SELECT project_id, environment, date_trunc('hour', received_at, 'UTC') AS bucket_hour,
                   service, source, kind, name, count(*)::bigint AS cnt
            FROM telemetry.telemetry_events
            WHERE kind IN ('event','error') AND retain_until > transaction_timestamp() ${filter}
            GROUP BY 1,2,3,4,5,6,7
          ), rolled AS (
            SELECT project_id, environment, bucket_hour, service, source, kind, name,
                   sum(event_count)::bigint AS cnt
            FROM telemetry.event_rollups_hourly
            WHERE retain_until > transaction_timestamp() ${filter}
            GROUP BY 1,2,3,4,5,6,7
          )
          SELECT count(*)::bigint AS mismatches
          FROM raw FULL OUTER JOIN rolled
            USING (project_id, environment, bucket_hour, service, source, kind, name)
          WHERE COALESCE(raw.cnt, 0) <> COALESCE(rolled.cnt, 0)`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    const traceRollupMismatches = toCount(
      (
        await client.query(
          `WITH raw AS (
            SELECT project_id, environment, date_trunc('hour', received_at, 'UTC') AS bucket_hour,
                   service, name, status_code,
                   count(*)::bigint AS span_count,
                   count(*) FILTER (WHERE status_code = 2)::bigint AS error_count,
                   COALESCE(sum(duration_ns), 0)::numeric(30,0) AS duration_sum_ns,
                   COALESCE(max(duration_ns), 0)::numeric(20,0) AS duration_max_ns
            FROM telemetry.trace_spans
            WHERE retain_until > transaction_timestamp() ${filter}
            GROUP BY 1,2,3,4,5,6
          ), rolled AS (
            SELECT project_id, environment, bucket_hour, service, name, status_code,
                   sum(span_count)::bigint AS span_count,
                   sum(error_count)::bigint AS error_count,
                   COALESCE(sum(duration_sum_ns), 0)::numeric(30,0) AS duration_sum_ns,
                   COALESCE(max(duration_max_ns), 0)::numeric(20,0) AS duration_max_ns,
                   COALESCE(sum((SELECT sum(v) FROM unnest(hist_buckets) AS v)), 0)::bigint AS hist_total
            FROM telemetry.trace_rollups_hourly
            WHERE retain_until > transaction_timestamp() ${filter}
            GROUP BY 1,2,3,4,5,6
          )
          SELECT count(*)::bigint AS mismatches
          FROM raw FULL OUTER JOIN rolled
            USING (project_id, environment, bucket_hour, service, name, status_code)
          WHERE COALESCE(raw.span_count, 0) <> COALESCE(rolled.span_count, 0)
             OR COALESCE(raw.error_count, 0) <> COALESCE(rolled.error_count, 0)
             OR COALESCE(raw.duration_sum_ns, 0) <> COALESCE(rolled.duration_sum_ns, 0)
             OR COALESCE(raw.duration_max_ns, 0) <> COALESCE(rolled.duration_max_ns, 0)
             OR COALESCE(rolled.hist_total, 0) <> COALESCE(rolled.span_count, 0)`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    const issueShardMismatches = toCount(
      (
        await client.query(
          `WITH raw AS (
            SELECT project_id, environment, fingerprint, count(*)::bigint AS cnt
            FROM telemetry.telemetry_events
            WHERE kind = 'error' AND fingerprint IS NOT NULL AND retain_until > transaction_timestamp() ${filter}
            GROUP BY 1,2,3
          ), shards AS (
            SELECT project_id, environment, fingerprint, sum(event_count)::bigint AS cnt
            FROM telemetry.issue_shards
            WHERE true ${filter}
            GROUP BY 1,2,3
          ), count_diff AS (
            SELECT count(*)::bigint AS mismatches
            FROM raw FULL OUTER JOIN shards USING (project_id, environment, fingerprint)
            WHERE COALESCE(raw.cnt, 0) <> COALESCE(shards.cnt, 0)
          ), orphan_shards AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.issue_shards s
            LEFT JOIN telemetry.error_issues i USING (project_id, environment, fingerprint)
            WHERE i.fingerprint IS NULL ${options.projectId ? 'AND s.project_id = $1' : ''}
          ), bad_times AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.error_issues
            WHERE first_seen_at > last_seen_at ${filter}
          )
          SELECT (SELECT mismatches FROM count_diff)
               + (SELECT mismatches FROM orphan_shards)
               + (SELECT mismatches FROM bad_times) AS mismatches`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    const replayIntegrityMismatches = toCount(
      (
        await client.query(
          `WITH agg AS (
            SELECT project_id, environment, service, replay_id,
                   count(*)::bigint AS actual_chunks,
                   COALESCE(sum(jsonb_array_length(frames)), 0)::bigint AS actual_frames,
                   min(seq) AS min_seq,
                   max(seq) AS max_seq
            FROM telemetry.replay_chunks
            WHERE true ${filter}
            GROUP BY 1,2,3,4
          ), rec_diff AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.replay_recordings r
            LEFT JOIN agg a USING (project_id, environment, service, replay_id)
            WHERE r.session_id IS NOT NULL ${options.projectId ? 'AND r.project_id = $1' : ''}
              AND (
                r.chunk_count <> COALESCE(a.actual_chunks, 0)
                OR r.frame_count <> COALESCE(a.actual_frames, 0)
                OR (r.chunk_count > 0 AND (a.min_seq <> 0 OR a.max_seq <> r.chunk_count - 1))
              )
          ), orphan_chunks AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.replay_chunks c
            LEFT JOIN telemetry.replay_recordings r USING (project_id, environment, service, replay_id)
            WHERE (r.replay_id IS NULL OR r.session_id IS NULL) ${options.projectId ? 'AND c.project_id = $1' : ''}
          )
          SELECT (SELECT mismatches FROM rec_diff) + (SELECT mismatches FROM orphan_chunks) AS mismatches`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    const receiptMismatches = toCount(
      (
        await client.query(
          `WITH missing_event_receipts AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.telemetry_events e
            LEFT JOIN telemetry.ingest_receipts r
              USING (project_id, environment, service, source, event_id)
            WHERE e.retain_until > transaction_timestamp() ${options.projectId ? 'AND e.project_id = $1' : ''}
              AND r.event_id IS NULL
          ), missing_span_receipts AS (
            SELECT count(*)::bigint AS mismatches
            FROM telemetry.trace_spans s
            LEFT JOIN telemetry.span_receipts r
              USING (project_id, environment, trace_id, span_id)
            WHERE s.retain_until > transaction_timestamp() ${options.projectId ? 'AND s.project_id = $1' : ''}
              AND r.span_id IS NULL
          )
          SELECT (SELECT mismatches FROM missing_event_receipts)
               + (SELECT mismatches FROM missing_span_receipts) AS mismatches`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    const spanDurationMismatches = toCount(
      (
        await client.query(
          `SELECT count(*)::bigint AS mismatches
           FROM telemetry.trace_spans
           WHERE (duration_ns <> end_ns - start_ns OR duration_ns < 0) ${filter}`,
          params,
        )
      ).rows[0]!.mismatches,
    );

    let llmRollupMismatches = 0;
    const hasLlmRollups = Boolean(
      (await client.query(`SELECT to_regclass('telemetry.llm_rollups_hourly') AS rel`)).rows[0]!
        .rel,
    );
    if (hasLlmRollups) {
      llmRollupMismatches = toCount(
        (
          await client.query(
            `WITH parsed AS (
              SELECT project_id, environment, date_trunc('hour', received_at, 'UTC') AS bucket_hour,
                     service, status_code,
                     COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.provider' LIMIT 1), '') AS provider,
                     COALESCE(
                       (SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.response_model' LIMIT 1),
                       (SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.model' LIMIT 1),
                       (SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.request_model' LIMIT 1),
                       ''
                     ) AS model,
                     COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.api_key_id' LIMIT 1), '') AS api_key_id,
                     COALESCE((SELECT a->'value'->>'value' FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.fallback_from' LIMIT 1), '') AS fallback_from,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.input_tokens' LIMIT 1), 0) AS input_tokens,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.cached_input_tokens' LIMIT 1), 0) AS cached_input_tokens,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.output_tokens' LIMIT 1), 0) AS output_tokens,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.reasoning_tokens' LIMIT 1), 0) AS reasoning_tokens,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.total_tokens' LIMIT 1), 0) AS total_tokens,
                     COALESCE((SELECT (a->'value'->>'value')::bigint FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.cost_micro_usd' LIMIT 1), 0) AS cost_micro_usd,
                     COALESCE(
                       (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='llm.ttft_ms' LIMIT 1),
                       (SELECT (a->'value'->>'value')::double precision FROM jsonb_array_elements(safe_payload->'attributes') a WHERE a->>'key'='stream.first_chunk_ms' LIMIT 1)
                     ) AS ttft_ms
              FROM telemetry.trace_spans
              WHERE retain_until > transaction_timestamp() ${filter}
            ), raw AS (
              SELECT project_id, environment, bucket_hour, service, provider, model, api_key_id,
                     count(*)::bigint AS request_count,
                     count(*) FILTER (WHERE status_code = 2)::bigint AS error_count,
                     count(*) FILTER (WHERE fallback_from <> '')::bigint AS fallback_count,
                     sum(input_tokens)::bigint AS input_tokens,
                     sum(cached_input_tokens)::bigint AS cached_input_tokens,
                     sum(output_tokens)::bigint AS output_tokens,
                     sum(reasoning_tokens)::bigint AS reasoning_tokens,
                     sum(total_tokens)::bigint AS total_tokens,
                     sum(cost_micro_usd)::bigint AS cost_micro_usd,
                     count(*) FILTER (WHERE ttft_ms IS NOT NULL)::bigint AS ttft_count
              FROM parsed
              WHERE provider <> ''
              GROUP BY 1,2,3,4,5,6,7
            ), rolled AS (
              SELECT project_id, environment, bucket_hour, service, provider, model, api_key_id,
                     sum(request_count)::bigint AS request_count,
                     sum(error_count)::bigint AS error_count,
                     sum(fallback_count)::bigint AS fallback_count,
                     sum(input_tokens)::bigint AS input_tokens,
                     sum(cached_input_tokens)::bigint AS cached_input_tokens,
                     sum(output_tokens)::bigint AS output_tokens,
                     sum(reasoning_tokens)::bigint AS reasoning_tokens,
                     sum(total_tokens)::bigint AS total_tokens,
                     sum(cost_micro_usd)::bigint AS cost_micro_usd,
                     sum(ttft_count)::bigint AS ttft_count,
                     COALESCE(sum((SELECT sum(v) FROM unnest(ttft_buckets) AS v)), 0)::bigint AS ttft_hist_total,
                     COALESCE(sum((SELECT sum(v) FROM unnest(duration_buckets) AS v)), 0)::bigint AS dur_hist_total
              FROM telemetry.llm_rollups_hourly
              WHERE retain_until > transaction_timestamp() ${filter}
              GROUP BY 1,2,3,4,5,6,7
            )
            SELECT count(*)::bigint AS mismatches
            FROM raw FULL OUTER JOIN rolled
              USING (project_id, environment, bucket_hour, service, provider, model, api_key_id)
            WHERE COALESCE(raw.request_count, 0) <> COALESCE(rolled.request_count, 0)
               OR COALESCE(raw.error_count, 0) <> COALESCE(rolled.error_count, 0)
               OR COALESCE(raw.fallback_count, 0) <> COALESCE(rolled.fallback_count, 0)
               OR COALESCE(raw.input_tokens, 0) <> COALESCE(rolled.input_tokens, 0)
               OR COALESCE(raw.cached_input_tokens, 0) <> COALESCE(rolled.cached_input_tokens, 0)
               OR COALESCE(raw.output_tokens, 0) <> COALESCE(rolled.output_tokens, 0)
               OR COALESCE(raw.reasoning_tokens, 0) <> COALESCE(rolled.reasoning_tokens, 0)
               OR COALESCE(raw.total_tokens, 0) <> COALESCE(rolled.total_tokens, 0)
               OR COALESCE(raw.cost_micro_usd, 0) <> COALESCE(rolled.cost_micro_usd, 0)
               OR COALESCE(raw.ttft_count, 0) <> COALESCE(rolled.ttft_count, 0)
               OR COALESCE(rolled.ttft_hist_total, 0) <> COALESCE(rolled.ttft_count, 0)
               OR COALESCE(rolled.dur_hist_total, 0) <> COALESCE(rolled.request_count, 0)`,
            params,
          )
        ).rows[0]!.mismatches,
      );
    }

    let usageLedgerMismatches = 0;
    const hasUsageLedger = Boolean(
      (await client.query(`SELECT to_regclass('telemetry.usage_ledger_hourly') AS rel`)).rows[0]!
        .rel,
    );
    if (hasUsageLedger) {
      usageLedgerMismatches = toCount(
        (
          await client.query(
            `WITH raw_units AS (
              SELECT project_id, date_trunc('hour', first_received_at, 'UTC') AS bucket_hour,
                     CASE kind WHEN 'event' THEN 'event_accepted' WHEN 'error' THEN 'error_accepted' ELSE 'log_accepted' END AS unit,
                     count(*)::bigint AS cnt
              FROM telemetry.ingest_receipts
              WHERE retain_until > transaction_timestamp() ${filter}
              GROUP BY 1,2,3
              UNION ALL
              SELECT project_id, date_trunc('hour', first_received_at, 'UTC') AS bucket_hour,
                     'span_accepted' AS unit,
                     count(*)::bigint AS cnt
              FROM telemetry.span_receipts
              WHERE retain_until > transaction_timestamp() ${filter}
              GROUP BY 1,2,3
            ), ledger AS (
              SELECT project_id, bucket_hour, unit, sum(unit_count)::bigint AS cnt
              FROM telemetry.usage_ledger_hourly
              WHERE unit IN ('event_accepted','error_accepted','log_accepted','span_accepted') ${filter}
              GROUP BY 1,2,3
            )
            SELECT count(*)::bigint AS mismatches
            FROM raw_units FULL OUTER JOIN ledger USING (project_id, bucket_hour, unit)
            WHERE COALESCE(raw_units.cnt, 0) <> COALESCE(ledger.cnt, 0)`,
            params,
          )
        ).rows[0]!.mismatches,
      );
    }

    await client.query('COMMIT');

    const checks: TruthChecks = {
      event_rollup_mismatches: eventRollupMismatches,
      trace_rollup_mismatches: traceRollupMismatches,
      issue_shard_mismatches: issueShardMismatches,
      replay_integrity_mismatches: replayIntegrityMismatches,
      receipt_mismatches: receiptMismatches,
      span_duration_mismatches: spanDurationMismatches,
      llm_rollup_mismatches: llmRollupMismatches,
      usage_ledger_mismatches: usageLedgerMismatches,
    };
    const totalMismatches = Object.values(checks).reduce((acc, value) => acc + value, 0);
    return {
      consistent: totalMismatches === 0,
      total_mismatches: totalMismatches,
      checks,
      totals: {
        events: toCount(totalsRow.events),
        errors: toCount(totalsRow.errors),
        logs: toCount(totalsRow.logs),
        spans: toCount(totalsRow.spans),
        replays: toCount(totalsRow.replays),
        issues: toCount(totalsRow.issues),
      },
    };
  } finally {
    await client.end();
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  let databaseUrl = process.env.DATABASE_URL ?? '';
  let projectId: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error('invalid_arguments');
    if (flag === '--database-url') databaseUrl = value;
    else if (flag === '--project-id') projectId = value;
    else throw new Error('invalid_arguments');
  }
  if (!databaseUrl) throw new Error('missing_database_url');
  const report = await verifyDatabaseTruth(databaseUrl, { projectId });
  console.log(JSON.stringify(report));
  if (!report.consistent) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await runCli();
  } catch (error) {
    console.error(
      JSON.stringify({
        consistent: false,
        error: error instanceof Error ? error.message : 'verify_truth_failed',
      }),
    );
    process.exitCode = 2;
  }
}
