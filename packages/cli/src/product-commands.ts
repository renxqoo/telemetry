import { open, readdir, unlink } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { runReplayCommand } from './replay-commands.js';
import { projectIdSchema, uuidSchema } from '../../protocol/src/index.js';

export interface ProductCliAuth {
  token: string;
  endpoints: string[];
  activeIndex: number;
}

export interface ProductCliHelpers {
  ensure(options: Record<string, string>, keys: string[]): void;
  fail(message: string, status?: number): never;
  request(
    path: string,
    auth: ProductCliAuth,
    opts?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
  ): Promise<unknown>;
  requestText(
    path: string,
    auth: ProductCliAuth,
    opts?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
  ): Promise<string>;
  writeJson(value: unknown): Promise<void>;
  writeRaw(text: string): Promise<void>;
}

const safeReadFlags =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

const projectJsonFields = [
  'resource_quotas',
  'events',
  'page_events',
  'event_metadata',
  'event_mappings',
  'event_governance',
  'visual_rules',
  'profile_rules',
  'audiences',
];
const projectJsonOptions = projectJsonFields.flatMap((field) => [field, field + '_file']);

const replayOptions = ['environment', 'service', 'credentials'];
const taskOptions = ['async', 'save_as', 'interval_seconds'];
export const productCommandOptions: Record<string, string[]> = {
  'replays list': [...replayOptions, 'account_id', 'session_id', 'user_id', 'after', 'limit'],
  'replays get': [...replayOptions, 'id', 'after_seq'],
  'replays locate': [...replayOptions, 'error_id'],
  'replays play': [...replayOptions, 'error_id', 'id', 'out'],
  'replays delete': [...replayOptions, 'id'],
  'issues list': [
    'environment',
    'service',
    'status',
    'release',
    'code',
    'from',
    'to',
    'sort',
    'limit',
    'cursor',
    'credentials',
  ],
  'issues get': ['environment', 'fingerprint', 'symbolicate', 'credentials'],
  'issues resolve': ['environment', 'fingerprint', 'release', 'credentials'],
  'issues ignore': ['environment', 'fingerprint', 'credentials'],
  'issues reopen': ['environment', 'fingerprint', 'credentials'],
  'alerts list': ['environment', 'credentials'],
  'alerts create': [
    'environment',
    'name',
    'kind',
    'source',
    'service',
    'event_name',
    'threshold',
    'log_level',
    'log_match',
    'baseline',
    'correlation',
    'window',
    'cooldown',
    'channel-type',
    'channel-url',
    'channel-secret',
    'credentials',
  ],
  'alerts update': ['environment', 'id', 'patch', 'credentials'],
  'alerts delete': ['environment', 'id', 'credentials'],
  'alerts test': ['environment', 'id', 'credentials'],
  'alerts deliveries': ['environment', 'rule_id', 'limit', 'credentials'],
  'analytics job': [
    'environment',
    'id',
    'action',
    'version',
    'limit',
    'changes',
    'after_user_id',
    'credentials',
  ],
  'analytics pages': [...taskOptions, 'spec', 'environment', 'credentials'],
  'analytics indicators': [...taskOptions, 'spec', 'environment', 'credentials'],
  'analytics visits': ['spec', 'environment', 'credentials'],
  'analytics visitors': ['spec', 'environment', 'credentials'],
  'analytics journey': ['spec', 'environment', 'credentials'],
  'analytics preview': ['spec', 'environment', 'credentials'],
  'analytics migration': ['spec', 'environment', 'credentials'],
  'analytics inventory': ['spec', 'environment', 'credentials'],
  'analytics model': [...taskOptions, 'spec', 'environment', 'credentials'],
  'analytics heatmap': [
    'environment',
    'service',
    'page_id',
    'columns',
    'rows',
    'from',
    'to',
    'credentials',
  ],
  'analytics timeseries': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'granularity',
    'from',
    'to',
    'service',
    'event_name',
    'credentials',
  ],
  'analytics top': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'kind',
    'from',
    'to',
    'service',
    'limit',
    'credentials',
  ],
  'analytics funnel': [
    ...taskOptions,
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'drilldown',
    'environment',
    'steps',
    'window',
    'from',
    'to',
    'join_property',
    'filters',
    'group_by',
    'credentials',
  ],
  'analytics governance': [
    ...taskOptions,
    'environment',
    'service',
    'from',
    'to',
    'include_events',
    'candidate',
    'credentials',
  ],
  'analytics query': [
    ...taskOptions,
    'include_identities',
    'compare_from',
    'compare_to',
    'event_names',
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'time_field',
    'time_zone',
    'compare',
    'environment',
    'metric',
    'metric_property',
    'event_name',
    'kind',
    'service',
    'filters',
    'group_by',
    'granularity',
    'from',
    'to',
    'limit',
    'credentials',
  ],
  'analytics retention': [
    ...taskOptions,
    'drilldown',
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'cohort_mode',
    'granularity',
    'time_field',
    'time_zone',
    'environment',
    'cohort_event',
    'return_event',
    'periods',
    'from',
    'to',
    'service',
    'credentials',
  ],
  'analytics breakdown': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'dimension',
    'from',
    'to',
    'service',
    'source',
    'kind',
    'event_name',
    'limit',
    'credentials',
  ],
  'analytics sql': ['environment', 'sql', 'limit', 'format', 'out', 'credentials'],
  'analytics path': [
    ...taskOptions,
    'drilldown',
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'direction',
    'mode',
    'anchor_event',
    'anchor_route',
    'max_steps',
    'session_gap_seconds',
    'service',
    'filters',
    'from',
    'to',
    'limit',
    'credentials',
  ],
  'analytics sessions': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'service',
    'source',
    'group_by',
    'from',
    'to',
    'limit',
    'credentials',
  ],
  'analytics distribution': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'event_name',
    'mode',
    'property',
    'buckets',
    'service',
    'kind',
    'filters',
    'from',
    'to',
    'credentials',
  ],
  'analytics interval': [
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'environment',
    'start_event',
    'end_event',
    'join_property',
    'window',
    'service',
    'start_filters',
    'end_filters',
    'buckets_ms',
    'from',
    'to',
    'credentials',
  ],
  'sourcemaps upload': ['service', 'release', 'build_id', 'file_path', 'map', 'credentials'],
  'sourcemaps upload-dir': [
    'service',
    'release',
    'build_id',
    'dir',
    'url_prefix',
    'delete_after_upload',
    'credentials',
  ],
  'sourcemaps list': ['service', 'release', 'build_id', 'limit', 'credentials'],
  'sourcemaps delete': ['service', 'release', 'build_id', 'file_path', 'credentials'],
  'projects list': ['credentials'],
  'projects create': [
    'name',
    ...projectJsonOptions,
    'policy_mode',
    'environments',
    'services',
    'browser_ip_quota',
    'credentials',
  ],
  'projects get': ['id', 'credentials'],
  'projects update': [
    'id',
    'name',
    'policy_mode',
    'environments',
    'services',
    'redact_keys',
    'browser_ip_quota',
    ...projectJsonOptions,
    'error_policy',
    'credentials',
  ],
  'projects delete': ['id', 'credentials'],
  'keys create-browser': [
    'project',
    'environment',
    'service',
    'origins',
    'key',
    'allow_replay',
    'allow_visual_replay',
    'credentials',
  ],
  'keys revoke-browser': ['project', 'key', 'credentials'],
  'keys create-account': [
    'project',
    'environments',
    'services',
    'permissions',
    'key_id',
    'credentials',
  ],
  'keys revoke-account': ['project', 'key_id', 'credentials'],
  'analytics audience': [
    ...taskOptions,
    'time_field',
    'time_zone',
    'environment',
    'user_id',
    'tag',
    'segment',
    'snapshot_id',
    'snapshot_version',
    'after_user_id',
    'from',
    'to',
    'limit',
    'credentials',
  ],
  'accounts manage': ['environment', 'projects', 'spec', 'spec_file', 'credentials'],
  'accounts query': ['environment', 'spec', 'spec_file', 'credentials'],
  'users profile': ['environment', 'id', 'credentials'],
  'users timeline': [
    'signals',
    'cursor',
    'environment',
    'id',
    'from',
    'to',
    'service',
    'limit',
    'order',
    'credentials',
  ],
  'diagnostics rejections': [
    'environment',
    'service',
    'code',
    'from',
    'to',
    'limit',
    'credentials',
  ],
};

async function jsonOptions(
  options: Record<string, string>,
  helpers: ProductCliHelpers,
  fields: string[],
): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  for (const key of fields) {
    const fileKey = key + '_file';
    const file = options[fileKey];
    let raw = options[key];
    if (file && raw) helpers.fail(`Use either --${key} or --${fileKey}, not both.`, 2);
    if (file) {
      const handle = await open(file, safeReadFlags);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 1024 * 1024) helpers.fail(`Invalid --${fileKey}.`, 2);
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    }
    if (raw === undefined) continue;
    try {
      patch[key] = JSON.parse(raw);
    } catch {
      helpers.fail(`Invalid --${file ? fileKey : key} JSON.`, 2);
    }
  }
  return patch;
}

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildParams(options: Record<string, string>, keys: string[]): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of keys) {
    if (options[key]) params.set(key, options[key]!);
  }
  return params;
}

export async function runProductCommand(
  command: string,
  options: Record<string, string>,
  auth: ProductCliAuth,
  helpers: ProductCliHelpers,
): Promise<number> {
  if (command.startsWith('replays ')) return runReplayCommand(command, options, auth, helpers);
  if (command === 'issues list') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, [
      'environment',
      'service',
      'status',
      'release',
      'code',
      'from',
      'to',
      'sort',
      'limit',
      'cursor',
    ]);
    await helpers.writeJson(await helpers.request(`/v1/issues?${params}`, auth));
    return 0;
  }

  if (command === 'issues get') {
    helpers.ensure(options, ['environment', 'fingerprint']);
    const params = buildParams(options, ['environment', 'symbolicate']);
    await helpers.writeJson(
      await helpers.request(
        `/v1/issues/${encodeURIComponent(options.fingerprint!)}?${params}`,
        auth,
      ),
    );
    return 0;
  }

  if (command === 'issues resolve' || command === 'issues ignore' || command === 'issues reopen') {
    helpers.ensure(options, ['environment', 'fingerprint']);
    const status =
      command === 'issues resolve' ? 'resolved' : command === 'issues ignore' ? 'ignored' : 'open';
    const params = buildParams(options, ['environment']);
    const body = {
      status,
      ...(options.release ? { resolved_in_release: options.release } : {}),
    };
    await helpers.writeJson(
      await helpers.request(
        `/v1/issues/${encodeURIComponent(options.fingerprint!)}?${params}`,
        auth,
        { method: 'PATCH', body },
      ),
    );
    return 0;
  }

  if (command === 'alerts list') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, ['environment']);
    await helpers.writeJson(await helpers.request(`/v1/alerts/rules?${params}`, auth));
    return 0;
  }

  if (command === 'alerts create') {
    helpers.ensure(options, ['environment', 'name', 'kind', 'channel-type', 'channel-url']);
    const body: Record<string, unknown> = {
      environment: options.environment,
      name: options.name,
      enabled: true,
      kind: options.kind,
      channels: [
        {
          type: options['channel-type'],
          url: options['channel-url'],
          ...(options['channel-secret'] ? { secret: options['channel-secret'] } : {}),
        },
      ],
    };
    if (options.service) body.service = options.service;
    if (options.source) body.source = options.source;
    if (options.event_name) body.event_name = options.event_name;
    if (options.threshold) body.threshold_value = Number(options.threshold);
    if (options.log_level) body.log_level = options.log_level;
    for (const key of ['log_match', 'baseline', 'correlation']) {
      const raw = options[key];
      if (raw !== undefined)
        try {
          body[key] = JSON.parse(raw);
        } catch {
          helpers.fail('Invalid JSON in --' + key + '.', 2);
        }
    }
    if (options.window) body.window_seconds = Number(options.window);
    if (options.cooldown) body.cooldown_seconds = Number(options.cooldown);
    await helpers.writeJson(
      await helpers.request('/v1/alerts/rules', auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'alerts update') {
    helpers.ensure(options, ['environment', 'id', 'patch']);
    if (!uuidSchema.safeParse(options.id).success) helpers.fail('Invalid alert rule ID.', 2);
    let body: unknown;
    try {
      body = JSON.parse(options.patch!);
    } catch {
      helpers.fail('Invalid JSON in --patch.', 2);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0)
      helpers.fail('Expected a non-empty JSON object for --patch.', 2);
    const params = buildParams(options, ['environment']);
    await helpers.writeJson(
      await helpers.request(`/v1/alerts/rules/${options.id}?${params}`, auth, {
        method: 'PATCH',
        body,
      }),
    );
    return 0;
  }
  if (command === 'alerts delete' || command === 'alerts test') {
    helpers.ensure(options, ['environment', 'id']);
    if (!uuidSchema.safeParse(options.id).success) helpers.fail('Invalid alert rule ID.', 2);
    const params = buildParams(options, ['environment']);
    if (command === 'alerts delete') {
      await helpers.writeJson(
        await helpers.request(`/v1/alerts/rules/${options.id}?${params}`, auth, {
          method: 'DELETE',
        }),
      );
    } else {
      await helpers.writeJson(
        await helpers.request(`/v1/alerts/rules/${options.id}/test?${params}`, auth, {
          method: 'POST',
          body: {},
        }),
      );
    }
    return 0;
  }

  if (command === 'alerts deliveries') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, ['environment', 'rule_id', 'limit']);
    await helpers.writeJson(await helpers.request(`/v1/alerts/deliveries?${params}`, auth));
    return 0;
  }

  if (command === 'accounts manage' || command === 'accounts query') {
    const manage = command === 'accounts manage';
    helpers.ensure(options, manage ? ['environment', 'projects'] : ['environment']);
    const { spec } = await jsonOptions(options, helpers, ['spec']);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec))
      helpers.fail('Expected --spec or --spec_file JSON object.', 2);
    const body = {
      environment: options.environment,
      ...(manage ? { projects: splitCsv(options.projects!), change: spec } : { query: spec }),
    };
    await helpers.writeJson(
      await helpers.request(manage ? '/v1/accounts/manage' : '/v1/accounts/query', auth, {
        method: 'POST',
        body,
      }),
    );
    return 0;
  }
  if (command === 'analytics job') {
    helpers.ensure(options, ['environment', 'id']);
    const action = options.action;
    if (
      action &&
      (!['retry', 'refresh', 'cancel'].includes(action) ||
        options.after_user_id ||
        options.changes ||
        options.version ||
        options.limit)
    )
      helpers.fail('Invalid job action or pagination options.', 2);
    const params = buildParams(options, [
      'environment',
      'version',
      'limit',
      'changes',
      'after_user_id',
    ]);
    const url = `/v1/analytics/jobs/${encodeURIComponent(options.id!)}${action ? '/' + action : ''}?${params}`;
    await helpers.writeJson(
      await helpers.request(url, auth, action ? { method: 'POST', body: {} } : undefined),
    );
    return 0;
  }
  function taskPath(path: string) {
    const params = buildParams(options, taskOptions);
    return params.size ? path + '?' + params.toString() : path;
  }
  if (
    [
      'analytics model',
      'analytics preview',
      'analytics migration',
      'analytics inventory',
      'analytics pages',
      'analytics visits',
      'analytics visitors',
      'analytics journey',
      'analytics indicators',
    ].includes(command)
  ) {
    helpers.ensure(options, ['environment', 'spec']);
    let spec: unknown;
    try {
      spec = JSON.parse(options.spec!);
    } catch {
      helpers.fail('Invalid --spec JSON.', 2);
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec))
      helpers.fail('Expected --spec JSON object.', 2);
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/' + command.split(' ')[1]), auth, {
        method: 'POST',
        body: { ...spec, environment: options.environment },
      }),
    );
    return 0;
  }

  if (command === 'analytics heatmap') {
    helpers.ensure(options, ['environment', 'service', 'page_id']);
    const params = buildParams(options, [
      'environment',
      'service',
      'page_id',
      'columns',
      'rows',
      'from',
      'to',
    ]);
    await helpers.writeJson(await helpers.request('/v1/analytics/heatmap?' + params, auth));
    return 0;
  }
  if (command === 'analytics timeseries') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, [
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
      'environment',
      'granularity',
      'from',
      'to',
      'service',
      'event_name',
    ]);
    await helpers.writeJson(await helpers.request(`/v1/analytics/timeseries?${params}`, auth));
    return 0;
  }

  if (command === 'analytics top') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, [
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
      'environment',
      'kind',
      'from',
      'to',
      'service',
      'limit',
    ]);
    await helpers.writeJson(await helpers.request(`/v1/analytics/top?${params}`, auth));
    return 0;
  }

  if (command === 'analytics funnel') {
    helpers.ensure(options, ['environment', 'steps']);
    const steps = splitCsv(options.steps!).map((name) => ({ name }));
    if (steps.length < 2) helpers.fail('Funnel requires at least two steps.', 2);
    const body: Record<string, unknown> = {
      environment: options.environment,
      steps,
    };
    if (options.tag) body.tag = options.tag;
    if (options.segment) body.segment = options.segment;
    if (options.snapshot_id) body.snapshot_id = options.snapshot_id;
    if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
    if (options.from) body.from = options.from;
    if (options.to) body.to = options.to;
    if (options.drilldown) {
      try {
        body.drilldown = JSON.parse(options.drilldown);
      } catch {
        helpers.fail('Invalid --drilldown JSON.', 2);
      }
    }
    if (options.window) body.window_seconds = Number(options.window);
    if (options.join_property) body.join_property = options.join_property;
    if (options.group_by) body.group_by = options.group_by;
    if (options.filters) {
      try {
        body.filters = JSON.parse(options.filters);
      } catch {
        helpers.fail('Invalid --filters JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/funnel'), auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'analytics governance') {
    helpers.ensure(options, ['environment', 'from', 'to']);
    if (options.include_events !== undefined && !['true', 'false'].includes(options.include_events))
      helpers.fail('Invalid --include_events.', 2);
    const body: Record<string, unknown> = {
      environment: options.environment,
      from: options.from,
      to: options.to,
      service: options.service,
      include_events: options.include_events === 'true',
    };
    if (options.candidate !== undefined) {
      try {
        body.candidate = JSON.parse(options.candidate);
      } catch {
        helpers.fail('Invalid --candidate JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/governance'), auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'analytics query') {
    helpers.ensure(options, ['environment']);
    const body: Record<string, unknown> = {
      environment: options.environment,
      metric: options.metric ?? 'count',
    };
    if (options.include_identities !== undefined) {
      if (!['true', 'false'].includes(options.include_identities))
        helpers.fail('Invalid --include_identities.', 2);
      body.include_identities = options.include_identities === 'true';
    }
    if (options.metric_property) body.metric_property = options.metric_property;
    if (options.time_field) body.time_field = options.time_field;
    if (options.time_zone) body.time_zone = options.time_zone;
    if (options.compare_from) body.compare_from = options.compare_from;
    if (options.compare_to) body.compare_to = options.compare_to;
    if (options.event_names) body.event_names = splitCsv(options.event_names);
    if (options.compare) body.compare = options.compare;
    if (options.tag) body.tag = options.tag;
    if (options.segment) body.segment = options.segment;
    if (options.snapshot_id) body.snapshot_id = options.snapshot_id;
    if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
    if (options.event_name) body.event_name = options.event_name;
    if (options.kind) body.kind = options.kind;
    if (options.service) body.service = options.service;
    if (options.granularity) body.granularity = options.granularity;
    if (options.from) body.from = options.from;
    if (options.to) body.to = options.to;
    if (options.limit) body.limit = Number(options.limit);
    if (options.group_by) body.group_by = splitCsv(options.group_by);
    if (options.filters) {
      try {
        body.filters = JSON.parse(options.filters);
      } catch {
        helpers.fail('Invalid --filters JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/query'), auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'analytics audience') {
    helpers.ensure(options, ['environment']);
    const body: Record<string, unknown> = { environment: options.environment };
    for (const key of [
      'from',
      'to',
      'time_field',
      'time_zone',
      'user_id',
      'after_user_id',
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
    ]) {
      if (options[key]) body[key] = options[key];
    }
    if (options.limit) body.limit = Number(options.limit);
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/audience'), auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'users profile') {
    helpers.ensure(options, ['environment', 'id']);
    const params = buildParams(options, ['environment']);
    await helpers.writeJson(
      await helpers.request(`/v1/users/${encodeURIComponent(options.id!)}/profile?${params}`, auth),
    );
    return 0;
  }

  if (command === 'users timeline') {
    helpers.ensure(options, ['environment', 'id']);
    const params = buildParams(options, [
      'signals',
      'cursor',
      'environment',
      'from',
      'to',
      'service',
      'limit',
      'order',
    ]);
    await helpers.writeJson(
      await helpers.request(
        `/v1/users/${encodeURIComponent(options.id!)}/timeline?${params}`,
        auth,
      ),
    );
    return 0;
  }

  if (command === 'diagnostics rejections') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, ['environment', 'service', 'code', 'from', 'to', 'limit']);
    await helpers.writeJson(await helpers.request(`/v1/diagnostics/rejections?${params}`, auth));
    return 0;
  }

  if (command === 'analytics retention') {
    helpers.ensure(options, ['environment', 'cohort_event']);
    const params = buildParams(options, [
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
      'cohort_mode',
      'granularity',
      'time_field',
      'time_zone',
      'environment',
      'cohort_event',
      'return_event',
      'periods',
      'from',
      'to',
      'service',
    ]);
    if (options.drilldown) {
      const body: Record<string, unknown> = Object.fromEntries(params);
      if (options.periods) body.periods = Number(options.periods);
      if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
      try {
        body.drilldown = JSON.parse(options.drilldown);
      } catch {
        helpers.fail('Invalid --drilldown JSON.', 2);
      }
      await helpers.writeJson(
        await helpers.request(taskPath('/v1/analytics/retention'), auth, { method: 'POST', body }),
      );
      return 0;
    }
    if (taskOptions.some((key) => options[key]))
      helpers.fail('Retention tasks require --drilldown.', 2);
    await helpers.writeJson(await helpers.request(`/v1/analytics/retention?${params}`, auth));
    return 0;
  }

  if (command === 'analytics breakdown') {
    helpers.ensure(options, ['environment', 'dimension']);
    const params = buildParams(options, [
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
      'environment',
      'dimension',
      'from',
      'to',
      'service',
      'source',
      'kind',
      'event_name',
      'limit',
    ]);
    await helpers.writeJson(await helpers.request(`/v1/analytics/breakdown?${params}`, auth));
    return 0;
  }

  if (command === 'analytics sql') {
    helpers.ensure(options, ['environment', 'sql']);
    const format = options.format ?? 'json';
    if (format !== 'json' && format !== 'csv') helpers.fail('Invalid --format (json|csv).', 2);
    const body: Record<string, unknown> = {
      environment: options.environment,
      sql: options.sql,
      format,
    };
    if (options.limit) body.limit = Number(options.limit);
    if (format === 'csv') {
      const csv = await helpers.requestText('/v1/analytics/sql', auth, { method: 'POST', body });
      if (options.out) {
        const outPath = resolve(options.out);
        const handle = await open(outPath, 'wx', 0o600);
        try {
          await handle.writeFile(csv);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await helpers.writeJson({
          output: outPath,
          format: 'csv',
          bytes: Buffer.byteLength(csv, 'utf8'),
        });
      } else {
        await helpers.writeRaw(csv);
      }
      return 0;
    }
    const result = await helpers.request('/v1/analytics/sql', auth, { method: 'POST', body });
    if (options.out) {
      const outPath = resolve(options.out);
      const serialized = `${JSON.stringify(result, null, 2)}\n`;
      const handle = await open(outPath, 'wx', 0o600);
      try {
        await handle.writeFile(serialized);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await helpers.writeJson({
        output: outPath,
        format: 'json',
        bytes: Buffer.byteLength(serialized, 'utf8'),
      });
    } else {
      await helpers.writeJson(result);
    }
    return 0;
  }

  if (command === 'analytics path') {
    helpers.ensure(options, ['environment', 'anchor_event']);
    const body: Record<string, unknown> = {
      environment: options.environment,
      anchor_event: options.anchor_event,
    };
    if (options.drilldown) {
      try {
        body.drilldown = JSON.parse(options.drilldown);
      } catch {
        helpers.fail('Invalid --drilldown JSON.', 2);
      }
    }
    if (options.direction) body.direction = options.direction;
    if (options.mode) body.mode = options.mode;
    if (options.anchor_route) body.anchor_route = options.anchor_route;
    if (options.max_steps) body.max_steps = Number(options.max_steps);
    if (options.session_gap_seconds) body.session_gap_seconds = Number(options.session_gap_seconds);
    if (options.service) body.service = options.service;
    if (options.tag) body.tag = options.tag;
    if (options.segment) body.segment = options.segment;
    if (options.snapshot_id) body.snapshot_id = options.snapshot_id;
    if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
    if (options.from) body.from = options.from;
    if (options.to) body.to = options.to;
    if (options.limit) body.limit = Number(options.limit);
    if (options.filters) {
      try {
        body.filters = JSON.parse(options.filters);
      } catch {
        helpers.fail('Invalid --filters JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request(taskPath('/v1/analytics/path'), auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'analytics sessions') {
    helpers.ensure(options, ['environment']);
    const params = buildParams(options, [
      'tag',
      'segment',
      'snapshot_id',
      'snapshot_version',
      'environment',
      'service',
      'source',
      'group_by',
      'from',
      'to',
      'limit',
    ]);
    await helpers.writeJson(await helpers.request(`/v1/analytics/sessions?${params}`, auth));
    return 0;
  }

  if (command === 'analytics distribution') {
    helpers.ensure(options, ['environment', 'event_name']);
    const body: Record<string, unknown> = {
      environment: options.environment,
      event_name: options.event_name,
      mode: options.mode ?? 'frequency',
    };
    if (options.property) body.property = options.property;
    if (options.service) body.service = options.service;
    if (options.kind) body.kind = options.kind;
    if (options.tag) body.tag = options.tag;
    if (options.segment) body.segment = options.segment;
    if (options.snapshot_id) body.snapshot_id = options.snapshot_id;
    if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
    if (options.from) body.from = options.from;
    if (options.to) body.to = options.to;
    if (options.buckets) {
      const nums = splitCsv(options.buckets).map(Number);
      if (nums.length < 2 || nums.some((n) => !Number.isFinite(n)))
        helpers.fail('Invalid --buckets numbers.', 2);
      body.buckets = nums;
    }
    if (options.filters) {
      try {
        body.filters = JSON.parse(options.filters);
      } catch {
        helpers.fail('Invalid --filters JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request('/v1/analytics/distribution', auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'analytics interval') {
    helpers.ensure(options, ['environment', 'start_event', 'end_event']);
    const body: Record<string, unknown> = {
      environment: options.environment,
      start_event: options.start_event,
      end_event: options.end_event,
    };
    if (options.join_property) body.join_property = options.join_property;
    if (options.window) body.window_seconds = Number(options.window);
    if (options.service) body.service = options.service;
    if (options.tag) body.tag = options.tag;
    if (options.segment) body.segment = options.segment;
    if (options.snapshot_id) body.snapshot_id = options.snapshot_id;
    if (options.snapshot_version) body.snapshot_version = Number(options.snapshot_version);
    if (options.from) body.from = options.from;
    if (options.to) body.to = options.to;
    if (options.start_filters) {
      try {
        body.start_filters = JSON.parse(options.start_filters);
      } catch {
        helpers.fail('Invalid --start_filters JSON.', 2);
      }
    }
    if (options.end_filters) {
      try {
        body.end_filters = JSON.parse(options.end_filters);
      } catch {
        helpers.fail('Invalid --end_filters JSON.', 2);
      }
    }
    if (options.buckets_ms) {
      const nums = splitCsv(options.buckets_ms).map(Number);
      if (nums.length < 2 || nums.some((n) => !Number.isFinite(n) || n < 0))
        helpers.fail('Invalid --buckets_ms numbers.', 2);
      body.buckets_ms = nums;
    }
    await helpers.writeJson(
      await helpers.request('/v1/analytics/interval', auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'sourcemaps upload-dir') {
    helpers.ensure(options, ['service', 'release', 'build_id', 'dir']);
    const rootDir = resolve(options.dir!);
    const rawPrefix = options.url_prefix ?? '/';
    const prefix = `/${rawPrefix.replace(/^\/+|\/+$/g, '')}`;
    const deleteAfter = options.delete_after_upload === 'true';
    const collected: string[] = [];
    async function walk(current: string): Promise<void> {
      const entries = await readdir(current, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.map')) {
          collected.push(full);
        }
      }
    }
    await walk(rootDir);
    const files: { file_path: string; byte_size: number; deleted: boolean }[] = [];
    let totalBytes = 0;
    let deletedCount = 0;
    for (const mapPath of collected) {
      const relPosix = relative(rootDir, mapPath).split(sep).join('/');
      const withoutExt = relPosix.slice(0, -4);
      const filePath = prefix === '/' ? `/${withoutExt}` : `${prefix}/${withoutExt}`;
      const handle = await open(mapPath, safeReadFlags);
      let rawMap: string;
      let byteSize: number;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size === 0 || info.size > 16 * 1024 * 1024)
          helpers.fail(`Invalid source map file: ${mapPath}`, 2);
        byteSize = info.size;
        rawMap = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
      await helpers.request('/v1/sourcemaps', auth, {
        method: 'POST',
        body: {
          service: options.service,
          release: options.release,
          build_id: options.build_id,
          file_path: filePath,
          map: rawMap,
        },
      });
      let wasDeleted = false;
      if (deleteAfter) {
        await unlink(mapPath);
        wasDeleted = true;
        deletedCount += 1;
      }
      totalBytes += byteSize;
      files.push({ file_path: filePath, byte_size: byteSize, deleted: wasDeleted });
    }
    await helpers.writeJson({
      service: options.service,
      release: options.release,
      build_id: options.build_id,
      uploaded: files.length,
      deleted: deletedCount,
      total_bytes: totalBytes,
      files,
    });
    return 0;
  }

  if (command === 'sourcemaps upload') {
    helpers.ensure(options, ['service', 'release', 'build_id', 'file_path', 'map']);
    const handle = await open(options.map!, safeReadFlags);
    let rawMap: string;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 16 * 1024 * 1024)
        helpers.fail('Invalid source map file.', 2);
      rawMap = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    await helpers.writeJson(
      await helpers.request('/v1/sourcemaps', auth, {
        method: 'POST',
        body: {
          service: options.service,
          release: options.release,
          build_id: options.build_id,
          file_path: options.file_path,
          map: rawMap,
        },
      }),
    );
    return 0;
  }

  if (command === 'sourcemaps list') {
    const params = buildParams(options, ['service', 'release', 'build_id', 'limit']);
    await helpers.writeJson(await helpers.request(`/v1/sourcemaps?${params}`, auth));
    return 0;
  }

  if (command === 'sourcemaps delete') {
    helpers.ensure(options, ['service', 'release', 'build_id', 'file_path']);
    const params = buildParams(options, ['service', 'release', 'build_id', 'file_path']);
    await helpers.writeJson(
      await helpers.request(`/v1/sourcemaps?${params}`, auth, { method: 'DELETE' }),
    );
    return 0;
  }

  if (command === 'projects list') {
    await helpers.writeJson(await helpers.request('/v1/admin/projects', auth));
    return 0;
  }

  if (command === 'projects create') {
    helpers.ensure(options, ['name']);
    const body = await jsonOptions(options, helpers, projectJsonFields);
    body.name = options.name;
    if (options.policy_mode) body.policy_mode = options.policy_mode;
    if (options.environments) body.environments = splitCsv(options.environments);
    if (options.services) body.services = splitCsv(options.services);
    if (options.browser_ip_quota) {
      try {
        body.browser_ip_quota = JSON.parse(options.browser_ip_quota);
      } catch {
        helpers.fail('Invalid --browser_ip_quota JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request('/v1/admin/projects', auth, { method: 'POST', body }),
    );
    return 0;
  }

  if (command === 'projects get' || command === 'projects delete') {
    helpers.ensure(options, ['id']);
    if (!projectIdSchema.safeParse(options.id).success) helpers.fail('Invalid project ID.', 2);
    await helpers.writeJson(
      await helpers.request(`/v1/admin/projects/${options.id}`, auth, {
        method: command === 'projects delete' ? 'DELETE' : 'GET',
      }),
    );
    return 0;
  }

  if (command === 'projects update') {
    helpers.ensure(options, ['id']);
    if (!projectIdSchema.safeParse(options.id).success) helpers.fail('Invalid project ID.', 2);
    const body = await jsonOptions(options, helpers, projectJsonFields);
    if (options.name) body.name = options.name;
    if (options.policy_mode) body.policy_mode = options.policy_mode;
    if (options.environments) body.environments = splitCsv(options.environments);
    if (options.services) body.services = splitCsv(options.services);
    if (options.redact_keys) body.redact_keys = splitCsv(options.redact_keys);
    if (options.browser_ip_quota) {
      try {
        body.browser_ip_quota = JSON.parse(options.browser_ip_quota);
      } catch {
        helpers.fail('Invalid --browser_ip_quota JSON.', 2);
      }
    }
    if (options.error_policy) {
      try {
        body.error_policy = JSON.parse(options.error_policy);
      } catch {
        helpers.fail('Invalid --error_policy JSON.', 2);
      }
    }
    await helpers.writeJson(
      await helpers.request(`/v1/admin/projects/${options.id}`, auth, { method: 'PATCH', body }),
    );
    return 0;
  }

  if (command === 'keys create-browser') {
    helpers.ensure(options, ['project', 'environment', 'service', 'origins']);
    if (!projectIdSchema.safeParse(options.project).success) helpers.fail('Invalid project ID.', 2);
    if (options.allow_replay !== undefined && !['true', 'false'].includes(options.allow_replay))
      helpers.fail('Invalid --allow_replay (true or false).', 2);
    if (
      options.allow_visual_replay !== undefined &&
      (!['true', 'false'].includes(options.allow_visual_replay) ||
        (options.allow_visual_replay === 'true' && options.allow_replay !== 'true'))
    )
      helpers.fail('Visual replay requires --allow_replay true and a boolean value.', 2);
    const body: Record<string, unknown> = {
      environment: options.environment,
      service: options.service,
      origins: splitCsv(options.origins!),
      ...(options.allow_visual_replay !== undefined
        ? { allow_visual_replay: options.allow_visual_replay === 'true' }
        : {}),
      ...(options.allow_replay !== undefined
        ? { allow_replay: options.allow_replay === 'true' }
        : {}),
      ...(options.key ? { key: options.key } : {}),
    };
    await helpers.writeJson(
      await helpers.request(`/v1/admin/projects/${options.project}/browser-keys`, auth, {
        method: 'POST',
        body,
      }),
    );
    return 0;
  }

  if (command === 'keys revoke-browser') {
    helpers.ensure(options, ['project', 'key']);
    if (!projectIdSchema.safeParse(options.project).success) helpers.fail('Invalid project ID.', 2);
    await helpers.writeJson(
      await helpers.request(
        `/v1/admin/projects/${options.project}/browser-keys/${encodeURIComponent(options.key!)}`,
        auth,
        { method: 'DELETE' },
      ),
    );
    return 0;
  }

  if (command === 'keys create-account') {
    helpers.ensure(options, ['project', 'environments', 'services', 'permissions']);
    if (!projectIdSchema.safeParse(options.project).success) helpers.fail('Invalid project ID.', 2);
    const body: Record<string, unknown> = {
      environments: splitCsv(options.environments!),
      services: splitCsv(options.services!),
      permissions: splitCsv(options.permissions!),
      ...(options.key_id ? { key_id: options.key_id } : {}),
    };
    await helpers.writeJson(
      await helpers.request(`/v1/admin/projects/${options.project}/service-accounts`, auth, {
        method: 'POST',
        body,
      }),
    );
    return 0;
  }

  if (command === 'keys revoke-account') {
    helpers.ensure(options, ['project', 'key_id']);
    if (!projectIdSchema.safeParse(options.project).success) helpers.fail('Invalid project ID.', 2);
    await helpers.writeJson(
      await helpers.request(
        `/v1/admin/projects/${options.project}/service-accounts/${encodeURIComponent(options.key_id!)}`,
        auth,
        { method: 'DELETE' },
      ),
    );
    return 0;
  }

  helpers.fail('Unsupported command.', 2);
}
