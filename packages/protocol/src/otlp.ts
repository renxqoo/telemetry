import { redactProperties, redactText } from './redact.js';
import { uuidSchema } from './schema.js';
import type { LogLevel, Properties, TelemetryEvent } from './types.js';

export function mapOtlpSeverity(severityNumber: number): LogLevel {
  if (!Number.isInteger(severityNumber) || severityNumber < 1 || severityNumber > 24)
    throw new Error('Invalid OTLP severityNumber');
  if (severityNumber <= 4) return 'TRACE';
  if (severityNumber <= 8) return 'DEBUG';
  if (severityNumber <= 12) return 'INFO';
  if (severityNumber <= 16) return 'WARN';
  if (severityNumber <= 20) return 'ERROR';
  return 'FATAL';
}

function otlpAnyToPrimitive(value: any): string | number | boolean | null | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.boolValue === 'boolean') return value.boolValue;
  if (typeof value.intValue === 'string' && /^-?\d+$/.test(value.intValue)) {
    const n = Number(value.intValue);
    if (Number.isSafeInteger(n)) return n;
    return value.intValue;
  }
  if (typeof value.intValue === 'number' && Number.isSafeInteger(value.intValue))
    return value.intValue;
  if (typeof value.doubleValue === 'number' && Number.isFinite(value.doubleValue))
    return value.doubleValue;
  return undefined;
}

function readOtlpAttrMap(attrs: unknown): Map<string, string | number | boolean | null> {
  const out = new Map<string, string | number | boolean | null>();
  if (!Array.isArray(attrs)) return out;
  for (let i = 0; i < attrs.length; i += 1) {
    const entry = attrs[i] as { key?: unknown; value?: unknown };
    if (typeof entry?.key !== 'string' || !entry.key) continue;
    const prim = otlpAnyToPrimitive(entry.value);
    if (prim !== undefined) out.set(entry.key, prim);
  }
  return out;
}

function nanoToIso(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return fallbackIso;
  const text = String(raw);
  if (!/^\d{1,20}$/.test(text) || text === '0') return fallbackIso;
  const ms = Number(BigInt(text) / 1_000_000n);
  if (!Number.isFinite(ms) || ms <= 0) return fallbackIso;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : fallbackIso;
}

function hexId(raw: unknown, expectedLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.toLowerCase();
  if (lower.length !== expectedLen || !/^[0-9a-f]+$/.test(lower) || /^0+$/.test(lower))
    return undefined;
  return lower;
}

export interface DecodedOtlpLogGroup {
  service: string;
  environment: string;
  events: TelemetryEvent[];
}

export function decodeOtlpLogsJson(
  raw: unknown,
  defaultEnvironment: string,
  deterministicId: (seed: string) => string,
  nowIso: string,
): { groups: DecodedOtlpLogGroup[]; rejected: number } {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).resourceLogs))
    throw new Error('Invalid OTLP logs payload');
  const byService = new Map<string, DecodedOtlpLogGroup>();
  let rejected = 0;
  let globalIdx = 0;

  for (const rl of (raw as any).resourceLogs as any[]) {
    const resAttrs = readOtlpAttrMap(rl?.resource?.attributes);
    const service = String(resAttrs.get('service.name') ?? '');
    const env = String(resAttrs.get('deployment.environment.name') ?? defaultEnvironment);
    if (!service || env !== defaultEnvironment) {
      rejected += 1;
      continue;
    }
    const scopeLogs = Array.isArray(rl?.scopeLogs) ? rl.scopeLogs : [];
    for (const sl of scopeLogs) {
      const records = Array.isArray(sl?.logRecords) ? sl.logRecords : [];
      for (const rec of records) {
        globalIdx += 1;
        let level: LogLevel;
        try {
          level = mapOtlpSeverity(Number(rec?.severityNumber));
        } catch {
          rejected += 1;
          continue;
        }
        const attrs = readOtlpAttrMap(rec?.attributes);
        const bodyVal = otlpAnyToPrimitive(rec?.body);
        const rawName =
          typeof attrs.get('log.name') === 'string'
            ? String(attrs.get('log.name'))
            : typeof attrs.get('event.name') === 'string'
              ? String(attrs.get('event.name'))
              : 'otlp.log';
        const safeName = /^[a-z][a-z0-9_.-]{0,63}$/.test(rawName) ? rawName : 'otlp.log';
        const props: Properties = {};
        if (typeof bodyVal === 'string' && bodyVal.length > 0)
          props.message = redactText(bodyVal, 256).value;
        let propCount = Object.keys(props).length;
        for (const [k, v] of attrs.entries()) {
          if (propCount >= 32) break;
          if (k === 'event.id' || k === 'log.name' || k === 'event.name') continue;
          const normKey = k.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
          if (!/^[A-Za-z]/.test(normKey)) continue;
          props[normKey] = v;
          propCount += 1;
        }
        const cleanedProps = redactProperties(props).properties;
        const occurredAt = nanoToIso(rec?.timeUnixNano ?? rec?.observedTimeUnixNano, nowIso);
        const rawId = attrs.get('event.id');
        const id =
          typeof rawId === 'string' && uuidSchema.safeParse(rawId).success
            ? rawId
            : deterministicId(
                JSON.stringify([
                  env,
                  service,
                  safeName,
                  level,
                  occurredAt,
                  rec?.traceId ?? '',
                  rec?.spanId ?? '',
                  bodyVal ?? '',
                  globalIdx,
                ]),
              );
        const context: Record<string, string> = {};
        const tid = hexId(rec?.traceId, 32);
        const sid = hexId(rec?.spanId, 16);
        if (tid) context.trace_id = tid;
        if (sid) context.span_id = sid;

        const ev: TelemetryEvent = {
          id,
          name: safeName,
          kind: 'log',
          level,
          occurred_at: occurredAt,
          properties: cleanedProps,
          context,
        };
        let group = byService.get(service);
        if (!group) {
          group = { service, environment: env, events: [] };
          byService.set(service, group);
        }
        group.events.push(ev);
      }
    }
  }
  return { groups: [...byService.values()], rejected };
}

export type OtlpMetricKind = 'sum' | 'gauge' | 'histogram';

export interface DecodedMetricPoint {
  point_id: string;
  service: string;
  metric_name: string;
  metric_kind: OtlpMetricKind;
  unit: string;
  time_ns: string;
  value_double: number;
  count: number;
  sum_value: number;
  bucket_counts: number[];
  explicit_bounds: number[];
  attributes: Properties;
}

export function decodeOtlpMetricsJson(
  raw: unknown,
  defaultEnvironment: string,
  deterministicId: (seed: string) => string,
): { points: DecodedMetricPoint[]; rejected: number } {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).resourceMetrics))
    throw new Error('Invalid OTLP metrics payload');
  const points: DecodedMetricPoint[] = [];
  let rejected = 0;

  for (const rm of (raw as any).resourceMetrics as any[]) {
    const resAttrs = readOtlpAttrMap(rm?.resource?.attributes);
    const service = String(resAttrs.get('service.name') ?? '');
    const env = String(resAttrs.get('deployment.environment.name') ?? defaultEnvironment);
    if (!service || env !== defaultEnvironment) {
      rejected += 1;
      continue;
    }
    const scopeMetrics = Array.isArray(rm?.scopeMetrics) ? rm.scopeMetrics : [];
    for (const sm of scopeMetrics) {
      const metrics = Array.isArray(sm?.metrics) ? sm.metrics : [];
      for (const metric of metrics) {
        const name = typeof metric?.name === 'string' ? metric.name.trim() : '';
        if (!name || name.length > 128) {
          rejected += 1;
          continue;
        }
        const unit = typeof metric?.unit === 'string' ? metric.unit.slice(0, 32) : '';
        const pushNumberPoints = (kind: 'sum' | 'gauge', dataPoints: any[]) => {
          for (const dp of dataPoints) {
            const timeNs = String(dp?.timeUnixNano ?? '0');
            if (!/^\d{1,20}$/.test(timeNs) || timeNs === '0') {
              rejected += 1;
              continue;
            }
            const rawVal = dp?.asDouble ?? (dp?.asInt !== undefined ? Number(dp.asInt) : undefined);
            if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
              rejected += 1;
              continue;
            }
            const attrMap = readOtlpAttrMap(dp?.attributes);
            const props: Properties = {};
            for (const [k, v] of attrMap.entries()) props[k] = v;
            const cleaned = redactProperties(props).properties;
            const explicitId = attrMap.get('metric.point_id');
            const pointId =
              typeof explicitId === 'string' && explicitId.length > 0
                ? explicitId.slice(0, 128)
                : deterministicId(
                    JSON.stringify([env, service, name, kind, timeNs, rawVal, cleaned]),
                  );
            points.push({
              point_id: pointId,
              service,
              metric_name: name,
              metric_kind: kind,
              unit,
              time_ns: timeNs,
              value_double: rawVal,
              count: 1,
              sum_value: rawVal,
              bucket_counts: [],
              explicit_bounds: [],
              attributes: cleaned,
            });
          }
        };

        if (metric?.sum && Array.isArray(metric.sum.dataPoints)) {
          pushNumberPoints('sum', metric.sum.dataPoints);
        } else if (metric?.gauge && Array.isArray(metric.gauge.dataPoints)) {
          pushNumberPoints('gauge', metric.gauge.dataPoints);
        } else if (metric?.histogram && Array.isArray(metric.histogram.dataPoints)) {
          for (const dp of metric.histogram.dataPoints) {
            const timeNs = String(dp?.timeUnixNano ?? '0');
            const cnt = Number(dp?.count ?? 0);
            const sumVal = Number(dp?.sum ?? 0);
            if (
              !/^\d{1,20}$/.test(timeNs) ||
              timeNs === '0' ||
              !Number.isSafeInteger(cnt) ||
              cnt < 0 ||
              !Number.isFinite(sumVal)
            ) {
              rejected += 1;
              continue;
            }
            const bucketCounts = Array.isArray(dp?.bucketCounts) ? dp.bucketCounts.map(Number) : [];
            const explicitBounds = Array.isArray(dp?.explicitBounds)
              ? dp.explicitBounds.map(Number)
              : [];
            const attrMap = readOtlpAttrMap(dp?.attributes);
            const props: Properties = {};
            for (const [k, v] of attrMap.entries()) props[k] = v;
            const cleaned = redactProperties(props).properties;
            const pointId = deterministicId(
              JSON.stringify([
                env,
                service,
                name,
                'histogram',
                timeNs,
                cnt,
                sumVal,
                bucketCounts,
                cleaned,
              ]),
            );
            points.push({
              point_id: pointId,
              service,
              metric_name: name,
              metric_kind: 'histogram',
              unit,
              time_ns: timeNs,
              value_double: cnt > 0 ? sumVal / cnt : 0,
              count: cnt,
              sum_value: sumVal,
              bucket_counts: bucketCounts,
              explicit_bounds: explicitBounds,
              attributes: cleaned,
            });
          }
        } else {
          rejected += 1;
        }
      }
    }
  }
  return { points, rejected };
}
