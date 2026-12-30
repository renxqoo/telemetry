import {
  StoreError,
  type CanonicalMetricBatch,
  type MetricAppendResult,
  type MetricQueryInput,
  type MetricQueryResult,
  type MetricsStore,
  type OperationOptions,
  type ProductAccess,
} from '../../storage-contract/src/index.js';
import { setScopeSql, type ProductStoreRuntime } from './product.js';

export function createMetricsStore(runtime: ProductStoreRuntime): MetricsStore {
  return {
    async appendMetrics(
      batch: CanonicalMetricBatch,
      operation: OperationOptions,
    ): Promise<MetricAppendResult> {
      if (runtime.role !== 'collector') throw new StoreError('forbidden');
      if (!batch.points.length) return { stored: 0, duplicates: 0, conflicts: 0 };
      return runtime.transaction(operation, null, async (connection, value) => {
        await runtime.query(
          connection,
          `SELECT set_config('telemetry.project_id',$1,true), set_config('telemetry.environment',$2,true), set_config('telemetry.services',$3::text,true)`,
          [batch.projectId, batch.environment, batch.allowedServices],
          value,
        );
        const now = new Date();
        const retainUntil = new Date(
          now.getTime() + batch.retentionDays * 86_400_000,
        ).toISOString();
        const tombstoneUntil = new Date(
          now.getTime() + (batch.retentionDays + batch.receiptDays) * 86_400_000,
        ).toISOString();
        const nowIso = now.toISOString();
        let stored = 0;
        let duplicates = 0;
        let conflicts = 0;

        for (const p of batch.points) {
          const rec = await runtime.query(
            connection,
            `INSERT INTO telemetry.metric_receipts
              (project_id,environment,service,point_id,payload_digest,first_received_at,retain_until,tombstone_until)
             VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8::timestamptz)
             ON CONFLICT (project_id,environment,service,point_id) DO NOTHING
             RETURNING point_id`,
            [
              batch.projectId,
              batch.environment,
              p.service,
              p.point_id,
              p.digest,
              nowIso,
              retainUntil,
              tombstoneUntil,
            ],
            value,
          );
          if (rec.rows.length === 1) {
            await runtime.query(
              connection,
              `INSERT INTO telemetry.metric_points
                (project_id,environment,service,point_id,received_at,retain_until,metric_name,metric_kind,unit,time_ns,value_double,sample_count,sum_value,bucket_counts,explicit_bounds,attributes)
               VALUES ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7,$8,$9,$10::numeric,$11,$12,$13,$14::bigint[],$15::double precision[],$16::jsonb)`,
              [
                batch.projectId,
                batch.environment,
                p.service,
                p.point_id,
                nowIso,
                retainUntil,
                p.metric_name,
                p.metric_kind,
                p.unit,
                p.time_ns,
                p.value_double,
                p.count,
                p.sum_value,
                p.bucket_counts,
                p.explicit_bounds,
                JSON.stringify(p.attributes),
              ],
              value,
            );
            stored += 1;
          } else {
            const existing = await runtime.query(
              connection,
              `SELECT payload_digest FROM telemetry.metric_receipts WHERE project_id=$1 AND environment=$2 AND service=$3 AND point_id=$4`,
              [batch.projectId, batch.environment, p.service, p.point_id],
              value,
            );
            if (existing.rows[0]?.payload_digest === p.digest) duplicates += 1;
            else conflicts += 1;
          }
        }
        return { verified: true, result: { stored, duplicates, conflicts } };
      });
    },

    async queryMetrics(
      input: MetricQueryInput,
      access: ProductAccess,
      operation: OperationOptions,
    ): Promise<MetricQueryResult> {
      if (runtime.role !== 'query') throw new StoreError('forbidden');
      return runtime.transaction(operation, null, async (connection, value) => {
        const scope = setScopeSql(access, [...(access.allowedKinds ?? [])]);
        await runtime.query(connection, scope.sql, scope.params, value);
        const params: unknown[] = [
          access.projectId,
          access.environment,
          access.allowedServices,
          input.from,
          input.to,
        ];
        const add = (v: unknown) => {
          params.push(v);
          return '$' + params.length;
        };
        const where = [
          'project_id=$1',
          'environment=$2',
          'service=ANY($3::text[])',
          'received_at>=$4::timestamptz',
          'received_at<$5::timestamptz',
          'retain_until>transaction_timestamp()',
        ];
        if (input.service) where.push('service=' + add(input.service));
        if (input.metric_name) where.push('metric_name=' + add(input.metric_name));
        if (input.metric_kind) where.push('metric_kind=' + add(input.metric_kind));
        const whereSql = where.join(' AND ');

        const agg = (
          await runtime.query(
            connection,
            `SELECT
               count(*)::bigint AS point_count,
               COALESCE(sum(sample_count), 0)::bigint AS sample_count,
               COALESCE(sum(sum_value), 0)::double precision AS sum,
               count(DISTINCT (metric_name,metric_kind,unit))>1 AS mixed,
               bool_or(metric_kind='histogram') AS histogram,
               min(value_double)::double precision AS min,
               max(value_double)::double precision AS max
             FROM telemetry.metric_points
             WHERE ${whereSql}`,
            params,
            value,
          )
        ).rows[0]!;

        const limitParam = add(input.limit);
        const rows = (
          await runtime.query(
            connection,
            `SELECT point_id, service, metric_name, metric_kind, unit, time_ns::text AS time_ns,
                    received_at, value_double, sample_count, sum_value, attributes
             FROM telemetry.metric_points
             WHERE ${whereSql}
             ORDER BY received_at DESC, point_id DESC
             LIMIT ${limitParam}`,
            params,
            value,
          )
        ).rows;

        const pointCount = Number(agg.point_count ?? 0);
        const sampleCount = Number(agg.sample_count ?? 0);
        const sum = agg.mixed ? null : Number(agg.sum ?? 0);
        const extrema = pointCount > 0 && !agg.mixed && !agg.histogram;
        return {
          verified: true,
          result: {
            totals: {
              point_count: pointCount,
              sample_count: sampleCount,
              sum,
              mixed: agg.mixed,
              min: extrema && agg.min !== null ? Number(agg.min) : null,
              max: extrema && agg.max !== null ? Number(agg.max) : null,
              avg: sum !== null && sampleCount > 0 ? sum / sampleCount : null,
            },
            items: rows.map((r) => ({
              point_id: r.point_id,
              service: r.service,
              metric_name: r.metric_name,
              metric_kind: r.metric_kind,
              unit: r.unit,
              time_ns: r.time_ns,
              received_at: new Date(r.received_at).toISOString(),
              value_double: Number(r.value_double),
              count: Number(r.sample_count),
              sum_value: Number(r.sum_value),
              attributes: r.attributes ?? {},
            })),
          },
        };
      });
    },
  };
}
