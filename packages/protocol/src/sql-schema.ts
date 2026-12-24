export interface SqlRelationDescriptor {
  table: string;
  scope: 'base' | 'error' | 'trace';
  columns: readonly { name: string; type: string }[];
}

export const sqlRelationCatalog: readonly SqlRelationDescriptor[] = [
  {
    table: 'telemetry_events',
    scope: 'base',
    columns: [
      { name: 'event_id', type: 'text' },
      { name: 'kind', type: 'text' },
      { name: 'service', type: 'text' },
      { name: 'source', type: 'text' },
      { name: 'name', type: 'text' },
      { name: 'level', type: 'text' },
      { name: 'received_at', type: 'timestamptz' },
      { name: 'occurred_at', type: 'timestamptz' },
      { name: 'properties', type: 'jsonb' },
      { name: 'ctx_user_id', type: 'text' },
      { name: 'ctx_session_id', type: 'text' },
      { name: 'ctx_trace_id', type: 'text' },
    ],
  },
  {
    table: 'event_rollups_hourly',
    scope: 'base',
    columns: [
      { name: 'bucket_hour', type: 'timestamptz' },
      { name: 'service', type: 'text' },
      { name: 'source', type: 'text' },
      { name: 'kind', type: 'text' },
      { name: 'name', type: 'text' },
      { name: 'event_count', type: 'bigint' },
    ],
  },
  {
    table: 'daily_active_users',
    scope: 'base',
    columns: [
      { name: 'day', type: 'date' },
      { name: 'service', type: 'text' },
      { name: 'event_name', type: 'text' },
      { name: 'user_hash', type: 'text' },
    ],
  },
  {
    table: 'hourly_active_users',
    scope: 'base',
    columns: [
      { name: 'bucket_hour', type: 'timestamptz' },
      { name: 'service', type: 'text' },
      { name: 'event_name', type: 'text' },
      { name: 'user_hash', type: 'text' },
    ],
  },
  {
    table: 'user_profiles',
    scope: 'base',
    columns: [
      { name: 'user_id', type: 'text' },
      { name: 'properties', type: 'jsonb' },
      { name: 'first_seen_at', type: 'timestamptz' },
      { name: 'last_seen_at', type: 'timestamptz' },
    ],
  },
  {
    table: 'identity_links',
    scope: 'base',
    columns: [
      { name: 'device_id', type: 'text' },
      { name: 'user_id', type: 'text' },
      { name: 'identity_epoch', type: 'bigint' },
      { name: 'first_linked_at', type: 'timestamptz' },
    ],
  },
  {
    table: 'error_issues',
    scope: 'error',
    columns: [
      { name: 'fingerprint', type: 'text' },
      { name: 'service', type: 'text' },
      { name: 'error_type', type: 'text' },
      { name: 'error_code', type: 'text' },
      { name: 'status', type: 'text' },
      { name: 'first_seen_at', type: 'timestamptz' },
      { name: 'last_seen_at', type: 'timestamptz' },
    ],
  },
  {
    table: 'issue_shards',
    scope: 'error',
    columns: [
      { name: 'fingerprint', type: 'text' },
      { name: 'service', type: 'text' },
      { name: 'shard_id', type: 'smallint' },
      { name: 'event_count', type: 'bigint' },
    ],
  },
  {
    table: 'trace_spans',
    scope: 'trace',
    columns: [
      { name: 'trace_id', type: 'text' },
      { name: 'span_id', type: 'text' },
      { name: 'parent_span_id', type: 'text' },
      { name: 'service', type: 'text' },
      { name: 'name', type: 'text' },
      { name: 'status_code', type: 'integer' },
      { name: 'duration_ns', type: 'numeric' },
      { name: 'received_at', type: 'timestamptz' },
      { name: 'safe_payload', type: 'jsonb' },
    ],
  },
  {
    table: 'trace_rollups_hourly',
    scope: 'trace',
    columns: [
      { name: 'bucket_hour', type: 'timestamptz' },
      { name: 'service', type: 'text' },
      { name: 'name', type: 'text' },
      { name: 'status_code', type: 'integer' },
      { name: 'span_count', type: 'bigint' },
      { name: 'error_count', type: 'bigint' },
      { name: 'duration_sum_ns', type: 'numeric' },
    ],
  },
  {
    table: 'llm_rollups_hourly',
    scope: 'trace',
    columns: [
      { name: 'bucket_hour', type: 'timestamptz' },
      { name: 'service', type: 'text' },
      { name: 'provider', type: 'text' },
      { name: 'model', type: 'text' },
      { name: 'api_key_id', type: 'text' },
      { name: 'request_count', type: 'bigint' },
      { name: 'error_count', type: 'bigint' },
      { name: 'fallback_count', type: 'bigint' },
      { name: 'input_tokens', type: 'bigint' },
      { name: 'cached_input_tokens', type: 'bigint' },
      { name: 'output_tokens', type: 'bigint' },
      { name: 'reasoning_tokens', type: 'bigint' },
      { name: 'total_tokens', type: 'bigint' },
      { name: 'cost_micro_usd', type: 'bigint' },
    ],
  },
];

export function allowedSqlRelations(scopes: {
  allowErrors: boolean;
  allowTraces: boolean;
}): SqlRelationDescriptor[] {
  return sqlRelationCatalog.filter(
    (entry) =>
      entry.scope === 'base' ||
      (entry.scope === 'error' && scopes.allowErrors) ||
      (entry.scope === 'trace' && scopes.allowTraces),
  );
}
