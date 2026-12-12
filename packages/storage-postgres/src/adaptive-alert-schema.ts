export const adaptiveAlertSchema = `
CREATE OR REPLACE FUNCTION telemetry.adaptive_alert_window(p_rule_id uuid) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH rule AS MATERIALIZED (
  SELECT r.*,statement_timestamp() AS upper_bound,
   statement_timestamp() - make_interval(secs=>window_seconds*(1+coalesce((baseline->>'windows')::integer,0))) AS lower_bound,
   (baseline->>'min_samples')::integer AS minimum,
   (baseline->>'factor')::numeric AS factor,
   (baseline->>'min_delta')::numeric AS delta,
   baseline->>'direction' AS direction,
   kind='behavior_anomaly' AS personal
  FROM telemetry.alert_rules r WHERE r.id=p_rule_id AND r.enabled
   AND (kind IN ('log_threshold','behavior_anomaly') OR (kind IN ('error_threshold','event_threshold') AND baseline IS NOT NULL))
 ), counts AS (
  SELECT CASE WHEN r.personal THEN COALESCE(a.account_id,e.ctx_user_id) ELSE '' END AS actor,
   ceil(extract(epoch FROM (r.upper_bound-e.received_at))/r.window_seconds)::int-1 AS slot,count(*) AS n
  FROM rule r JOIN telemetry.telemetry_events e ON e.project_id=r.project_id AND e.environment=r.environment
   AND e.received_at>=r.lower_bound AND e.received_at<r.upper_bound AND e.retain_until>r.upper_bound
   AND e.kind=CASE r.kind WHEN 'log_threshold' THEN 'log' WHEN 'error_threshold' THEN 'error' ELSE 'event' END
   AND (r.service IS NULL OR r.service=e.service) AND (r.source='all' OR r.source=e.source)
   AND (r.event_name IS NULL OR r.event_name=e.name)
   AND (r.log_level IS NULL OR e.level=r.log_level) AND (r.log_match IS NULL OR e.properties @> r.log_match)
   AND (NOT r.personal OR (e.source='server' AND NULLIF(e.ctx_user_id,'') IS NOT NULL))
  LEFT JOIN telemetry.account_aliases a ON r.personal AND a.project_id=r.project_id AND a.environment=r.environment
   AND a.namespace='user' AND a.external_id=e.ctx_user_id
  GROUP BY 1,2
 ), history AS (
  SELECT actor,coalesce(max(n) FILTER(WHERE slot=0),0) AS current_count,
   count(*) FILTER(WHERE slot>0) AS samples,sum(n) FILTER(WHERE slot>0) AS history_total
  FROM counts GROUP BY actor
 ), scaled AS (
  SELECT h.*,r.direction,
   CASE WHEN h.samples>=r.minimum THEN
    CASE WHEN r.direction='above' THEN greatest(h.history_total*r.factor,h.history_total+h.samples*r.delta)
         ELSE least(h.history_total,(h.history_total-h.samples*r.delta)*r.factor) END END AS numerator,
   CASE WHEN r.direction='below' THEN h.samples*r.factor ELSE h.samples END AS denominator
  FROM history h CROSS JOIN rule r
 ), compared AS (
  SELECT actor,current_count,samples,history_total/nullif(samples,0) AS mean,
   numerator/nullif(denominator,0) AS cutoff,
   CASE WHEN direction='above' THEN current_count*denominator>=numerator
        ELSE current_count*denominator<=numerator END AS abnormal
  FROM scaled
 ), result AS (
  SELECT r.*,
   CASE WHEN r.personal THEN (SELECT count(*) FROM compared WHERE abnormal)
    ELSE coalesce((SELECT current_count FROM compared WHERE actor=''),0) END AS observed,
   CASE WHEN r.personal THEN (SELECT count(*) FROM compared WHERE cutoff IS NOT NULL)
    ELSE coalesce((SELECT samples FROM compared WHERE actor=''),0) END AS samples,
   (SELECT mean FROM compared WHERE actor='') AS mean,
   CASE WHEN r.personal OR r.baseline IS NULL THEN r.threshold_value::numeric
    ELSE (SELECT cutoff FROM compared WHERE actor='') END AS cutoff
  FROM rule r
 )
 SELECT jsonb_strip_nulls(jsonb_build_object(
   'observed_value',observed,
   'sample_count',CASE WHEN baseline IS NOT NULL THEN samples END,
   'baseline_mean',CASE WHEN NOT personal THEN mean END,
   'effective_threshold',cutoff,
   'breached',coalesce(CASE WHEN NOT personal AND baseline IS NOT NULL THEN (SELECT abnormal FROM compared WHERE actor='') ELSE observed>=cutoff END,false)))
 FROM result
 $$;
REVOKE ALL ON FUNCTION telemetry.adaptive_alert_window(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.adaptive_alert_window(uuid) TO telemetry_worker;
`;
