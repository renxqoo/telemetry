import { pageDirectory } from './visits.js';
import type { Definitions } from './definitions.js';
import { z } from 'zod';
import { redactText, isSensitiveKey, isValidInstant } from '../../protocol/src/index.js';
import type { OperationalFact, ProductAccess } from '../../storage-contract/src/index.js';
import type { ProjectConfiguration } from './config.js';
import { cursorCodec } from './cursor.js';
import { HttpError } from './errors.js';
import type { ProductRoutesRuntime } from './product-routes.js';
import { hash } from './security.js';

export function byteLimit(project: ProjectConfiguration) {
  return project.analytics_bytes ?? 32 * 1024 * 1024;
}
export const operationWindow = {
  environment: z.string().min(1).max(32),
  service: z.string().min(1).max(64).optional(),
  from: z.string().refine(isValidInstant),
  to: z.string().refine(isValidInstant),
  limit: z.int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(8192).optional(),
};
export function boundedWindow(input: { from: string; to: string }) {
  const duration = Date.parse(input.to) - Date.parse(input.from);
  return duration > 0 && duration <= 30 * 86400000;
}
export const inventoryQuery = z
  .strictObject({
    ...operationWindow,
    sheet: z.enum(['events', 'metrics', 'differences']).default('events'),
    time_field: z.enum(['occurred_at', 'received_at']).default('received_at'),
  })
  .refine(boundedWindow);

export function operationalPage(
  runtime: ProductRoutesRuntime,
  access: ProductAccess,
  input: { limit: number; cursor?: string; from: string; to: string },
  revision: number,
  report: string,
) {
  const codec = cursorCodec<{ offset: number; digest: string }>(runtime.cursorKeys, runtime.now);
  const { cursor, ...filters } = input;
  const binding = hash(JSON.stringify([report, access.jobScope, revision, filters]));
  const token = cursor ? codec.decode(cursor) : null;
  if (token && token.binding !== binding) throw new HttpError('invalid_cursor');
  const asOf = token?.from ?? new Date(runtime.now()).toISOString();
  const start = token?.after.offset ?? 0;
  access.queryDigest = hash({ binding, start, asOf });
  return {
    asOf,
    wrap<T>(rows: T[]) {
      const end = start + input.limit;
      const digest = hash(JSON.stringify(rows));
      if (token && token.after.digest !== digest) throw new HttpError('invalid_cursor');
      return {
        as_of: asOf,
        total: rows.length,
        rows: rows.slice(start, end),
        next_cursor:
          end < rows.length
            ? codec.encode({ binding, after: { offset: end, digest }, from: asOf, to: input.to })
            : null,
      };
    },
  };
}

function events(facts: OperationalFact[], project: ProjectConfiguration, d: Definitions) {
  const { rules } = d;
  const lookup = pageDirectory(d);
  const suppressed = new Set(project.redact_keys?.map((k) => k.toLowerCase()));
  const groups = new Map<string, OperationalFact[]>();
  const unseen = new Set(Object.keys(project.events));
  for (const fact of facts) {
    const key = JSON.stringify([
      fact.kind,
      fact.name,
      fact.service,
      fact.source,
      fact.release,
      fact.policy_version,
    ]);
    const group = groups.get(key);
    if (group) group.push(fact);
    else groups.set(key, [fact]);
    if (fact.kind === 'event') unseen.delete(fact.name);
  }
  function summarize(name: string, group: OperationalFact[]) {
    const pages = group.map(lookup);
    const first = group[0],
      kind = first?.kind ?? 'event';
    const isEvent = kind === 'event';
    const schema =
      isEvent && Object.hasOwn(project.events, name) ? project.events[name] : undefined;
    const meta =
      isEvent && Object.hasOwn(project.event_metadata ?? {}, name)
        ? project.event_metadata?.[name]
        : undefined;
    const fields = new Map<string, { present: number; types: Set<string> }>();
    for (const key of Object.keys(schema ?? {})) fields.set(key, { present: 0, types: new Set() });
    let earliest = first?.received_at,
      latest = earliest;
    for (const row of group) {
      if (!earliest || row.received_at < earliest) earliest = row.received_at;
      if (!latest || row.received_at > latest) latest = row.received_at;
      for (const [key, value] of Object.entries(row.properties)) {
        const field = fields.get(key) ?? { present: 0, types: new Set<string>() };
        field.present++;
        field.types.add(value === null ? 'null' : typeof value);
        fields.set(key, field);
      }
    }
    return {
      name,
      kind,
      label: meta?.display_name ?? name,
      owner: meta?.owner,
      service: first?.service,
      source: first?.source,
      release: first?.release,
      late_60s: group.filter((f) => f.clock_skew_ms > 60000).length,
      with_route: group.filter(
        (f) =>
          f.context?.route ||
          (d.route_property &&
            typeof f.properties[d.route_property] === 'string' &&
            f.properties[d.route_property]),
      ).length,
      resolved_pages: pages.filter((p) => p.page_key).length,
      resolved_content: pages.filter((p) => p.content_id).length,
      with_page: group.filter((f) => f.context?.page_key).length,
      with_tab: group.filter((f) => f.context?.tab_id).length,
      with_device: group.filter((f) => f.context?.device_id).length,
      policy_version: first?.policy_version,
      page_role:
        isEvent && first?.source === 'browser'
          ? rules.view.includes(name)
            ? '浏览'
            : rules.leave.includes(name)
              ? '离页'
              : null
          : null,
      with_view: group.filter((r) => r.context?.page_view_id).length,
      with_content: group.filter((r) => r.context?.content_id).length,
      with_duration: group.filter(
        (r) =>
          typeof r.properties.duration_ms === 'number' &&
          Number.isSafeInteger(r.properties.duration_ms) &&
          r.properties.duration_ms >= 0,
      ).length,
      registered: isEvent ? !!schema : undefined,
      count: group.length,
      first_received_at: earliest,
      last_received_at: latest,
      with_account: group.filter((row) => row.actor?.startsWith('u:')).length,
      with_session: group.filter((row) => row.context?.session_id).length,
      sampled: group.filter((row) => (row.sample_rate ?? 1) < 1).length,
      fields: [...fields]
        .filter(
          ([key]) =>
            !redactText(key).redacted && !isSensitiveKey(key) && !suppressed.has(key.toLowerCase()),
        )
        .map(([key, field]) => ({
          name: key,
          present: field.present,
          missing: group.length - field.present,
          types: [...field.types].sort(),
        })),
    };
  }
  return [
    ...Array.from(groups.values(), (rows) => summarize(rows[0]!.name, rows)),
    ...Array.from(unseen, (name) => summarize(name, [])),
  ].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

type InventoryRow = ReturnType<typeof events>[number];

function differences(rows: InventoryRow[]) {
  return rows.flatMap((r) => {
    const issues: { issue: string; affected: number; verify: string }[] = [];
    function check(issue: string, affected: number, verify: string) {
      if (affected > 0) issues.push({ issue, affected, verify });
    }
    if (r.registered === false) check('实收未登记', r.count, '核对发送名称及事件定义');
    if (r.registered && !r.count) check('范围内未收到', 1, '核对发送端、授权服务和拒收记录');
    if (r.kind === 'event' && !r.owner) check('无负责人', 1, '在事件治理中补全负责人');
    if (r.page_role) {
      check('缺浏览标识', r.count - r.with_view, '核对浏览和离页的 page_view_id');
      check('缺会话', r.count - r.with_session, '核对 session_id');
      check('缺标签页', r.count - r.with_tab, '核对 tab_id');
      if (r.page_role === '离页')
        check('缺有效时长', r.count - r.with_duration, '核对前台累计毫秒数');
    }
    check('已采样', r.sampled, '核对采样率和评估范围');
    check('延迟超过 60 秒', r.late_60s, '排查客户端时钟、离线队列和重试');
    return issues.map((issue) => ({
      name: r.name,
      kind: r.kind,
      service: r.service,
      source: r.source,
      release: r.release,
      owner: r.owner,
      ...issue,
    }));
  });
}

function metrics(rows: InventoryRow[], definition: Definitions, services: string[]) {
  const views = rows.filter((r) => r.page_role === '浏览');
  const leaves = rows.filter((r) => r.page_role === '离页');
  const count = (list: InventoryRow[]) => list.reduce((n, r) => n + r.count, 0);
  const sources = [...definition.rules.view, ...definition.rules.leave].join(' / ');
  const common = {
    source: sources,
    owner: null,
    service: null,
    inputs: count(views) + count(leaves),
    report: '页面分析',
  };
  const result = [
    {
      ...common,
      key: 'views',
      label: '浏览次数',
      formula: '按真实进入计数，排除技术续段',
      source: definition.rules.view.join(' / '),
      inputs: count(views),
    },
    {
      ...common,
      key: 'visitors',
      label: '去重主体',
      formula: '按可识别账号、匿名设备或会话去重',
      source: definition.rules.view.join(' / '),
      inputs: count(views),
    },
    {
      ...common,
      key: 'anonymous_visitor_estimate',
      label: '匿名访客估算',
      formula: '按未归属账号的浏览器进入事件中的有效指纹去重，无样本时留空',
      source: definition.rules.view.join(' / '),
      inputs: count(views),
    },
    { ...common, key: 'coverage', label: '时长覆盖率', formula: '完整配对数 / 真实浏览次数' },
    {
      ...common,
      key: 'visible_p50_ms',
      label: '可见时长 P50',
      formula: '仅完整配对，按进入归窗，连续中位数（毫秒）',
    },
    {
      ...common,
      key: 'visible_p95_ms',
      label: '可见时长 P95',
      formula: '仅完整配对，按进入归窗，连续第 95 百分位（毫秒）',
    },
    {
      ...common,
      key: 'bounce_rate',
      label: '运营跳出率',
      formula: '单页且无主动操作的合格会话 / 全部合格会话',
    },
  ];
  const goals = definition.goals
    .filter((g) => services.includes(g.service))
    .map((g) => {
      const names = [g.entry, g.success, g.failure, g.refund].filter((v): v is string => !!v);
      const inputs = count(
        rows.filter(
          (r) =>
            r.kind === 'event' &&
            (r.name === g.entry ||
              (r.service === g.service && r.source === 'server' && names.includes(r.name))),
        ),
      );
      return {
        key: 'goal.' + g.key,
        label: g.label,
        owner: g.owner,
        source: names.join(' / '),
        service: g.service,
        report: '经营目标',
        inputs,
        formula:
          '按 ' +
          g.join_property +
          ' 去重，成功键 / 已决及到期缺结果键，观察 ' +
          g.window_seconds +
          ' 秒',
      };
    });
  const financial = definition.goals
    .filter((g) => g.amount_property && services.includes(g.service))
    .flatMap((g) => {
      function metric(key: string, label: string, formula: string, names: (string | undefined)[]) {
        const inputs = count(
          rows.filter(
            (r) =>
              r.kind === 'event' &&
              r.source === 'server' &&
              r.service === g.service &&
              names.includes(r.name),
          ),
        );
        return {
          key: key + '.' + g.key,
          label: g.label + ' · ' + label,
          formula,
          inputs,
          owner: g.owner,
          service: g.service,
          report: '经营目标',
          source: names.filter(Boolean).join(' / '),
        };
      }
      const names = [g.success, g.refund];
      const rowsForGoal = [
        metric(
          'net',
          '期间净额',
          '按确认日、币种和业务键计算成交减退款，单位为最小货币单位',
          names,
        ),
        metric('orders', '订单均额', '同币种成交额 / 去重订单数', [g.success]),
        metric('repeat', '复购率', '同币种多次成交活跃账号数 / 付费活跃账号数', [g.success]),
      ];
      if (g.ltv_days)
        rowsForGoal.push(
          metric(
            'ltv',
            '注册队列价值',
            '注册后 ' + g.ltv_days + ' 天同币种订单净额 / 全部初始注册账号数',
            [g.registration, ...names],
          ),
        );
      return rowsForGoal;
    });
  return [...result, ...goals, ...financial];
}
export function inventory(
  facts: OperationalFact[],
  project: ProjectConfiguration,
  definition: Definitions,
  sheet: z.infer<typeof inventoryQuery>['sheet'],
  services: string[],
) {
  const rows = events(facts, project, definition);
  if (sheet === 'metrics') return metrics(rows, definition, services);
  if (sheet === 'differences') return differences(rows);
  return rows;
}
