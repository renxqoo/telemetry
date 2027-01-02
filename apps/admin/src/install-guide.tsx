import { useState } from 'react';
import { CheckCircle2, RadioTower } from 'lucide-react';
import { apiPrefix, Button, Choice, CopyValue, Result, useApp, useData } from './common';
import { display, type Row } from './model';
import { activity, platforms, signalNames, type ConnectionKind } from './connection-data';

function Snippet({ title, text }: { title: string; text: string }) {
  return (
    <div className="connect-code">
      <div className="between">
        <b>{title}</b>
        <CopyValue label="复制代码" text={text} />
      </div>
      <pre>{text}</pre>
    </div>
  );
}
function sampleFor(catalog: Row, log: boolean) {
  const rules = log ? (catalog.logs ?? {}) : (catalog.events ?? {});
  const choices = Object.keys(rules).filter(
    (name) =>
      log ||
      (!catalog.event_metadata?.[name]?.retired &&
        name !== 'visual_signal' &&
        !catalog.event_governance?.virtual_events?.some((r: Row) => r.name === name)),
  );
  if (catalog.policy_mode === 'standard' && !Object.hasOwn(rules, 'connection_check'))
    return { name: 'connection_check', properties: {} };
  for (const name of choices) {
    const meta = log ? undefined : catalog.event_metadata?.[name];
    const props: Row = {};
    let valid = true;
    for (const [key, rule] of Object.entries(rules[name] as Record<string, Row>)) {
      if (!rule.required && !(key === 'event_version' && meta?.compatible_versions)) continue;
      const values =
        key === 'event_version' && meta?.compatible_versions
          ? meta.compatible_versions
          : rule.values;
      const value = values
        ? values.find(
            (v: string | number | boolean) =>
              (!rule.values || rule.values.includes(v)) &&
              (typeof v !== 'number' ||
                (v >= (rule.min ?? -Infinity) && v <= (rule.max ?? Infinity))),
          )
        : rule.type === 'string'
          ? 'test'
          : rule.type === 'boolean'
            ? true
            : Math.min(rule.max ?? Infinity, Math.max(rule.min ?? -Infinity, 1));
      if (value === undefined) {
        valid = false;
        break;
      }
      props[key] = value;
    }
    if (valid && (!meta?.compatible_versions || props.event_version !== undefined))
      return { name, properties: props };
  }
}
function example(
  kind: ConnectionKind,
  platform: string,
  r: Row,
  env: string,
  service: string,
  catalog: Row,
  dsn?: string,
) {
  const envId = JSON.stringify(env),
    svc = JSON.stringify(service);
  if (kind === 'query')
    return (
      'const response = await fetch(' +
      JSON.stringify(window.location.origin + apiPrefix + 'doctor') +
      ', {\n  headers: {Authorization: "Bearer " + process.env.TELEMETRY_QUERY_TOKEN}\n})\nif (!response.ok) throw new Error(String(response.status))\nconsole.log(await response.json())'
    );
  const event = kind === 'browser' || r.permissions.includes('write:server'),
    log = !event && r.permissions.includes('write:logs'),
    trace = kind === 'server' && r.permissions.includes('write:traces');
  const sample =
    event || log ? sampleFor(catalog, log) : { name: 'connection_check', properties: {} };
  if (!sample) return;
  const name = JSON.stringify(sample.name),
    properties = JSON.stringify(sample.properties);
  const goProps =
    'map[string]any{' +
    Object.entries(sample.properties)
      .map(([k, v]) => JSON.stringify(k) + ': ' + JSON.stringify(v))
      .join(', ') +
    '}';
  if (kind === 'browser') {
    const key = JSON.stringify(dsn);
    const init =
      platform === 'Next.js'
        ? `import { initNextTelemetry, telemetry } from '@oneaster/telemetry/next/client'
initNextTelemetry({ dsn: ${key} })`
        : `import { telemetry } from '@oneaster/telemetry/browser'
telemetry.init({ dsn: ${key} })`;
    return init + `\ntelemetry.track(${name}, ${properties})`;
  }

  const endpoint = JSON.stringify(r.collector_origin);
  const single = r.environments.length === 1 && r.services.length === 1;
  if (platform === 'Go') {
    const opts = single
      ? 'DSN: os.Getenv("TELEMETRY_SERVER_DSN")'
      : `Endpoint: ${endpoint}, WriteToken: os.Getenv("TELEMETRY_WRITE_TOKEN"), Environment: ${envId}, Service: ${svc}`;
    return `package main

import (
  "context"
  "os"
  "github.com/renxqoo/telemetry/sdk/go"
)

func main() {
  ctx := context.Background()
  tel, err := telemetry.New(telemetry.Options{${opts}, DisableTracing: ${!trace}})
  if err != nil { panic(err) }
  defer tel.Close(ctx)
  ${event ? `tel.Track(ctx, ${name}, ${goProps}, nil)` : log ? `tel.Log(ctx, telemetry.LogLevelInfo, ${name}, ${goProps}, nil)` : 'if err := tel.WithSpan(ctx, telemetry.StartSpanOptions{Name: "connection_check", Kind: 2}, func(context.Context, *telemetry.Span) error { return nil }); err != nil { panic(err) }'}
}`;
  }
  if (platform === 'Python') {
    const pyOpts = single
      ? 'dsn=os.environ["TELEMETRY_SERVER_DSN"]'
      : `endpoint=${endpoint}, write_token=os.environ["TELEMETRY_WRITE_TOKEN"], environment=${envId}, service=${svc}`;
    return `import os
from oneaster_telemetry import Telemetry, TelemetryOptions

tel = Telemetry(TelemetryOptions(${pyOpts}))
${event ? `tel.track(${name}, ${properties})` : log ? `tel.log("INFO", ${name}, ${properties})` : 'with tel.with_span("connection_check", kind=2):\n    pass'}
tel.close()`;
  }
  if (platform === 'HTTP API') {
    if (!event && !log)
      return (
        'OTLP/HTTP · Protobuf\nPOST ' +
        r.collector_origin +
        apiPrefix +
        'traces\nX-Oneaster-Environment: ' +
        env +
        '\nAuthorization: Bearer <服务令牌>'
      );
    return `const response = await fetch(${JSON.stringify(r.collector_origin + apiPrefix + 'ingest/server')}, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + process.env.TELEMETRY_WRITE_TOKEN
  },
  body: JSON.stringify({
    schema_version: '1', environment: ${envId}, service: ${svc},
    release: '1', build_id: '1',
    events: [{
      kind: '${event ? 'event' : 'log'}', ${event ? '' : "level: 'INFO', "}id: crypto.randomUUID(),
      name: ${name}, occurred_at: new Date().toISOString(),
      properties: ${properties}, context: {}
    }]
  })
})
if (!response.ok) throw new Error(String(response.status))`;
  }
  const opts = single
    ? 'dsn: process.env.TELEMETRY_SERVER_DSN'
    : `endpoint: ${endpoint}, writeToken: process.env.TELEMETRY_WRITE_TOKEN,
  environment: ${envId}, service: ${svc}`;
  return `import { createTelemetry } from '@oneaster/telemetry/server'
const telemetry = createTelemetry({
  ${opts},
  enableTracing: ${trace}
})
${event ? `telemetry.track(${name}, ${properties})` : log ? `telemetry.info(${name}, ${properties})` : "await telemetry.withSpan({name: 'connection_check', kind: 2}, async () => {})"}
await telemetry.flush()`;
}

function Verification({
  kind,
  r,
  env,
  service,
}: {
  kind: ConnectionKind;
  r: Row;
  env: string;
  service: string;
}) {
  const { project, go } = useApp();
  const allowed = project.environments.includes(env) && project.services.includes(service);
  const info = useData('console/connections', { environment: env }, allowed);
  const last = activity(kind, r, info.data, service)[0];
  return (
    <section className="stack verify-scope">
      <div className="between">
        <h3>验证上报</h3>
        {allowed && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={info.isFetching}
            onClick={() => void info.refetch()}
          >
            {info.isFetching ? '检查中' : '检查上报'}
          </Button>
        )}
      </div>
      {!allowed ? (
        <p className="warn">当前成员尚未获得该范围的数据权限，请先在成员授权中添加环境和服务。</p>
      ) : (
        <Result value={info}>
          {(data) =>
            last ? (
              <div className="status-line" role="status">
                <CheckCircle2 />
                已收到{signalNames[last.kind]} · {display(last.last_at, 'received_at')}
              </div>
            ) : (
              <div>
                {data.kinds.length
                  ? '暂未查到近 24 小时内此凭证的有效回执。请先运行代码并完成发送，再点击检查。'
                  : '当前成员没有信号读取权限。'}
              </div>
            )
          }
        </Result>
      )}
      <small>
        仅核对 {env} / {service} 中有权读取的事件、异常、日志与链路。仅有预检或重复上报不会通过。
      </small>
      {allowed && project.permissions.includes('read:events') && (
        <Button
          variant="outline"
          type="button"
          onClick={() => go('debug', { environment: env, service })}
        >
          <RadioTower />
          打开实时调试
        </Button>
      )}
    </section>
  );
}
export function InstallGuide({
  kind,
  credential: r,
  catalog,
  initial,
  fresh = false,
}: {
  kind: ConnectionKind;
  credential: Row;
  catalog: Row;
  initial?: string;
  fresh?: boolean;
}) {
  const { environment, service } = useApp();
  const browser = kind === 'browser',
    query = kind === 'query';
  const envs: string[] = browser ? [r.environment] : r.environments;
  const apps: string[] = browser ? [r.service] : r.services;
  const [platform, pick] = useState(initial ?? platforms[kind][0]!);
  const [env, setEnv] = useState(envs.includes(environment) ? environment : envs[0]!);
  const [app, setApp] = useState(apps.includes(service) ? service : apps[0]!);
  const dsn =
    r.dsn ??
    (browser
      ? r.collector_origin.replace('://', '://' + encodeURIComponent(r.key) + '@') +
        '/' +
        encodeURIComponent(env) +
        '/' +
        encodeURIComponent(app)
      : undefined);
  const code = example(kind, platform, r, env, app, catalog, dsn);
  const variable = query
    ? 'TELEMETRY_QUERY_TOKEN'
    : platform === 'HTTP API' || envs.length > 1 || apps.length > 1
      ? 'TELEMETRY_WRITE_TOKEN'
      : 'TELEMETRY_SERVER_DSN';
  return (
    <div className="stack guide">
      <div className="between">
        <h3>{query ? '验证 API 访问' : '安装与配置'}</h3>
        {!query && (
          <Choice label="接入平台" value={platform} options={platforms[kind]} onChange={pick} />
        )}
      </div>
      {!query && (
        <div className="row">
          {envs.length > 1 ? (
            <Choice label="示例环境" value={env} options={envs} onChange={setEnv} />
          ) : (
            <span className="chip">{env}</span>
          )}
          {apps.length > 1 ? (
            <Choice label="示例服务" value={app} options={apps} onChange={setApp} />
          ) : (
            <span className="chip">{app}</span>
          )}
        </div>
      )}
      {browser ? (
        <p>
          放在
          {platform === 'Next.js'
            ? ' instrumentation-client.ts '
            : platform === 'React'
              ? ' React 应用入口 '
              : '网页入口'}
          中，只初始化一次。允许来源为 {r.origins.join('、')}。
        </p>
      ) : (
        <p>
          将{variable.endsWith('DSN') ? '私密 DSN' : '服务令牌'}保存为服务端环境变量{' '}
          <code>{variable}</code>，不要放入前端代码。
          {!fresh && '已有私密凭证无法再次查看，遗失后请轮换。'}
        </p>
      )}
      {(r.token || dsn) && (
        <div className="scope-preview">
          {dsn && (
            <div className="between">
              <b>{browser ? '浏览器' : '服务端'} DSN</b>
              <CopyValue text={dsn} label="复制接入 DSN" />
            </div>
          )}
          {r.token && (
            <div className="between">
              <b>Token</b>
              <CopyValue text={r.token} label="复制服务令牌" />
            </div>
          )}
          {r.token && (
            <details>
              <summary>手动查看一次性凭证</summary>
              <code>{r.token}</code>
              {dsn && (
                <p>
                  <code>{dsn}</code>
                </p>
              )}
            </details>
          )}
        </div>
      )}
      {platform !== 'HTTP API' && (
        <small>
          {platform === 'Go'
            ? '引入项目 Go SDK 模块 github.com/renxqoo/telemetry/sdk/go。'
            : '先将项目内的 @oneaster/telemetry SDK 加入应用依赖。'}
        </small>
      )}
      {code ? (
        <Snippet
          title={query ? 'Node.js / Bun · 读取当前权限' : platform + ' · 接入示例'}
          text={code}
        />
      ) : (
        <p className="warn">
          当前采集策略下没有可用的示例，请先登记允许上报的事件或日志及其必填属性。
        </p>
      )}
      {query ? (
        <small>
          请在服务端执行。返回的项目、环境、服务和权限应与凭证授权一致。此检查不会写入事件。
        </small>
      ) : (
        <>
          <small>示例会写入真实数据。请先核对事件与属性，优先在测试环境验证。</small>
          <Verification kind={kind} r={r} env={env} service={app} />
        </>
      )}
    </div>
  );
}
