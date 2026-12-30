import { analysisAlert, isAnalysisKind } from '../../protocol/src/analysis-alert.js';
import { readBoundedBytes } from '../../protocol/src/schema.js';
import { createHash, createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono } from 'hono';
import { createBunHttpServer, withOperationDeadline, type HttpApplication } from './http.js';
import type { AlertChannel, AlertRule } from '../../protocol/src/types.js';
import {
  requireCapabilities,
  type AlertDeliveryRecordInput,
  type ClaimedAlertOutboxItem,
  type OperationOptions,
  type TelemetryStore,
} from '../../storage-contract/src/index.js';
import type { ConfigManager } from './config.js';
import { isPrivateOrReservedIp, isPrivateTargetHost } from './ip.js';
import { parseSmtpChannelUrl, sendSmtpAlert } from './smtp.js';

export interface AlertWorkerOptions {
  store: TelemetryStore;
  config: ConfigManager;
  fetch?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<readonly string[]>;
  allowPrivateWebhooks?: boolean;
  pollIntervalMs?: number;
  thresholdIntervalMs?: number;
  now?: () => number;
}

export interface AlertWorkerRunSummary {
  outboxClaimed: number;
  thresholdEvaluated: number;
  thresholdFailed: number;
  sent: number;
  suppressed: number;
  failed: number;
}

type WorkerOperation = (ms?: number) => OperationOptions;
interface WorkerLease {
  op: WorkerOperation;
  renew(): Promise<void>;
  assertActive(): void;
}

function createRunSummary(): AlertWorkerRunSummary {
  return {
    outboxClaimed: 0,
    thresholdEvaluated: 0,
    thresholdFailed: 0,
    sent: 0,
    suppressed: 0,
    failed: 0,
  };
}

export function validateAlertChannelUrl(
  raw: string,
  allowPrivate = false,
  type?: AlertChannel['type'],
): string {
  if (type === 'email' || /^smtps?:\/\//i.test(raw)) {
    const parsed = parseSmtpChannelUrl(raw);
    if (parsed.protocol !== 'smtps:' && !allowPrivate)
      throw new Error('Alert email channel requires SMTPS');
    if (!allowPrivate && isPrivateTargetHost(parsed.host))
      throw new Error('Private alert webhook targets are forbidden');
    return new URL(raw).href;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid alert channel URL');
  }
  if (parsed.username || parsed.password || parsed.hash)
    throw new Error('Invalid alert channel URL');
  if (parsed.protocol !== 'https:') {
    if (!allowPrivate || parsed.protocol !== 'http:')
      throw new Error('Alert channel URL requires HTTPS');
  }
  if (!allowPrivate && isPrivateTargetHost(parsed.hostname))
    throw new Error('Private alert webhook targets are forbidden');
  return parsed.href;
}

export function formatAlertPayload(
  channel: AlertChannel,
  rule: AlertRule,
  title: string,
  summary: string,
  details: Record<string, unknown>,
  nowMs: number,
): { url: string; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  let url = channel.url;
  const timestampSec = String(Math.floor(nowMs / 1000));

  if (channel.type === 'feishu') {
    const bodyObj: Record<string, unknown> = {
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: title },
          template: 'red',
        },
        elements: [
          {
            tag: 'markdown',
            content: `${summary}\n**Project**: \`${rule.project_id}\`\n**Env**: \`${rule.environment}\`\n**Rule**: ${rule.name}`,
          },
        ],
      },
    };
    if (channel.secret) {
      const sign = createHmac('sha256', `${timestampSec}\n${channel.secret}`).digest('base64');
      bodyObj.timestamp = timestampSec;
      bodyObj.sign = sign;
    }
    return { url, headers, body: JSON.stringify(bodyObj) };
  }

  if (channel.type === 'dingtalk') {
    if (channel.secret) {
      const tsMs = String(nowMs);
      const sign = encodeURIComponent(
        createHmac('sha256', channel.secret).update(`${tsMs}\n${channel.secret}`).digest('base64'),
      );
      const sep = url.includes('?') ? '&' : '?';
      url = `${url}${sep}timestamp=${tsMs}&sign=${sign}`;
    }
    const bodyObj = {
      msgtype: 'markdown',
      markdown: {
        title,
        text: `### ${title}\n\n${summary}\n\n- Project: \`${rule.project_id}\`\n- Environment: \`${rule.environment}\`\n- Rule: ${rule.name}`,
      },
    };
    return { url, headers, body: JSON.stringify(bodyObj) };
  }

  if (channel.type === 'slack') {
    const bodyObj = {
      text: `${title}: ${summary}`,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150) } },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `${summary}\n*Project:* \`${rule.project_id}\`  *Env:* \`${rule.environment}\`  *Rule:* ${rule.name}`,
          },
        },
      ],
    };
    return { url, headers, body: JSON.stringify(bodyObj) };
  }

  const body = JSON.stringify({
    event: rule.kind,
    rule_id: rule.id,
    rule_name: rule.name,
    project_id: rule.project_id,
    environment: rule.environment,
    title,
    summary,
    details,
    triggered_at: new Date(nowMs).toISOString(),
  });
  if (channel.secret) {
    const sig = createHmac('sha256', channel.secret).update(body).digest('hex');
    headers['x-telemetry-signature-256'] = `sha256=${sig}`;
  }
  return { url, headers, body };
}

const maxRobotResponseBytes = 64 * 1024;

async function deliveryConfirmed(
  type: AlertChannel['type'],
  response: Response,
  signal: AbortSignal,
): Promise<boolean> {
  if (!response.ok || type === 'webhook' || type === 'slack') {
    void response.body?.cancel().catch(() => undefined);
    return response.ok;
  }
  try {
    const bytes = await readBoundedBytes(response, maxRobotResponseBytes, signal);
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!body || typeof body !== 'object') return false;
    return type === 'dingtalk'
      ? 'errcode' in body && body.errcode === 0
      : 'code' in body && body.code === 0;
  } catch {
    return false;
  }
}

export function createAlertWorker(options: AlertWorkerOptions) {
  requireCapabilities(options.store.capabilities, options.config.current().value.profile);
  const fetcher = options.fetch ?? fetch;
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) =>
      (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address));
  const now = options.now ?? Date.now;
  const allowPrivate =
    options.allowPrivateWebhooks === true &&
    options.config.current().value.profile === 'development';
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const thresholdIntervalMs = options.thresholdIntervalMs ?? 15000;
  const leaseDurationMs = 30000;

  let running = false;
  let accepting = true;
  let taskController = new AbortController();
  let polling: Promise<void> | undefined;
  let evaluating: Promise<void> | undefined;
  const manualRuns = new Set<Promise<AlertWorkerRunSummary>>();
  let outboxTimer: ReturnType<typeof setInterval> | undefined;
  let thresholdTimer: ReturnType<typeof setInterval> | undefined;
  const metrics = {
    sent: 0,
    suppressed: 0,
    failed: 0,
    outboxProcessed: 0,
    thresholdEvaluated: 0,
    thresholdFailed: 0,
  };

  function assertActive(signal: AbortSignal, deadlineAtMs: number) {
    signal.throwIfAborted();
    if (now() >= deadlineAtMs) throw new Error('Worker lease expired');
  }

  function operations(signal: AbortSignal, deadlineAtMs = Infinity): WorkerOperation {
    return (ms = 5000) => {
      assertActive(signal, deadlineAtMs);
      return {
        signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
        deadlineAtMs: Math.min(now() + ms, deadlineAtMs),
      };
    };
  }

  function renewableLease(
    initial: OperationOptions,
    workerOp: WorkerOperation,
    extend: (next: OperationOptions, active: OperationOptions) => Promise<boolean>,
  ): WorkerLease {
    let current = initial;
    const op: WorkerOperation = (ms) => operations(current.signal, current.deadlineAtMs)(ms);
    return {
      op,
      assertActive: () => assertActive(current.signal, current.deadlineAtMs),
      async renew() {
        const active = op();
        const next = workerOp(leaseDurationMs);
        if (!(await extend(next, active))) throw new Error('Worker lease lost');
        current = next;
      },
    };
  }

  async function dispatchToRule(
    rule: AlertRule,
    dedupeKey: string,
    title: string,
    summary: string,
    details: Record<string, unknown>,
    skipCooldown: boolean,
    stats: AlertWorkerRunSummary,
    lease: WorkerLease,
    claimedItem?: ClaimedAlertOutboxItem,
  ): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    const { op } = lease;
    const retentionDays = options.config.current().value.retention.audit_days;
    const enforceCooldown = !skipCooldown && rule.cooldown_seconds > 0;
    const outboxId = claimedItem?.id;
    const group = claimedItem || skipCooldown ? undefined : rule.correlation;
    const state =
      outboxId || (enforceCooldown && !group)
        ? await alerts.getDeliveryState(rule.id, dedupeKey, outboxId, op())
        : undefined;
    const completed = new Set(state?.completedChannels);

    const recipientCounts = new Map<string, number>();
    for (const channel of rule.channels) {
      let outbox: AlertDeliveryRecordInput['outbox'];
      if (claimedItem) {
        const recipient = JSON.stringify([channel.type, channel.url]);
        const occurrence = (recipientCounts.get(recipient) ?? 0) + 1;
        recipientCounts.set(recipient, occurrence);
        outbox = {
          id: claimedItem.id,
          token: claimedItem.claim_token,
          channel: createHash('sha256').update(`${recipient}:${occurrence}`).digest('hex'),
        };
      }
      if (outbox && completed.has(outbox.channel)) continue;
      await lease.renew();
      const correlation = group
        ? {
            digest: createHash('sha256')
              .update(
                JSON.stringify([
                  rule.service ?? null,
                  rule.source,
                  group.group,
                  channel.type,
                  channel.url,
                  channel.secret ?? null,
                ]),
              )
              .digest('hex'),
            seconds: group.seconds,
            projectId: rule.project_id,
            environment: rule.environment,
          }
        : undefined;
      const current = correlation
        ? await alerts.getDeliveryState(rule.id, dedupeKey, undefined, op(), correlation)
        : state;
      const cooling = enforceCooldown && current?.cooling;
      const related = cooling ? undefined : current?.relatedDeliveryId;
      let status: 'sent' | 'failed' | 'suppressed' = cooling || related ? 'suppressed' : 'failed';
      let attempts = 0;
      let lastStatus: number | undefined;
      let lastError: string | undefined;
      if (status !== 'suppressed') {
        try {
          const validatedUrl = new URL(
            validateAlertChannelUrl(channel.url, allowPrivate, channel.type),
          );
          const hostname = validatedUrl.hostname.replace(/^\[|\]$|\.+$/g, '');
          const pin = !allowPrivate && !isIP(hostname);
          let addresses: readonly string[] = [hostname];
          if (pin) {
            const resolution = op();
            addresses = await withOperationDeadline(
              Math.max(0, resolution.deadlineAtMs - now()),
              () => resolveHost(hostname),
              resolution.signal,
            );
          }
          if (
            !allowPrivate &&
            (!addresses.length ||
              addresses.some(
                (address) =>
                  !isIP(address) || address.includes('%') || isPrivateOrReservedIp(address),
              ))
          ) {
            throw new Error('Private alert webhook targets are forbidden');
          }
          if (channel.type === 'email') {
            const smtp = parseSmtpChannelUrl(validatedUrl.href);
            const emailBody = `${summary}\n\nProject: ${rule.project_id}\nEnvironment: ${rule.environment}\nRule: ${rule.name}\nDetails: ${JSON.stringify(details)}\nTriggered At: ${new Date(now()).toISOString()}`;
            for (let attempt = 1; attempt <= 3; attempt++) {
              attempts = attempt;
              const { signal } = op();
              const res = await sendSmtpAlert({
                host: smtp.host,
                connectHost: pin ? addresses[(attempt - 1) % addresses.length] : undefined,
                port: smtp.port,
                secure: smtp.protocol === 'smtps:',
                from: smtp.from,
                to: smtp.to,
                subject: title,
                body: emailBody,
                authSecret: channel.secret,
                signal,
              });
              if (res.code > 0) lastStatus = res.code;
              if (res.ok) {
                status = 'sent';
                lastError = undefined;
                break;
              }
              lastError = res.error ?? 'delivery_failed';
              if (!res.retryable) break;
              if (attempt < 3) await sleep(attempt * 150, undefined, { signal: op().signal });
            }
          } else {
            const formatted = formatAlertPayload(channel, rule, title, summary, details, now());
            for (let attempt = 1; attempt <= 3; attempt++) {
              attempts = attempt;
              const { signal } = op();
              try {
                const destination = new URL(formatted.url);
                const request: RequestInit & {
                  proxy: false;
                  tls?: { serverName?: string; rejectUnauthorized: true };
                } = {
                  method: 'POST',
                  headers: formatted.headers,
                  body: formatted.body,
                  signal,
                  proxy: false,
                  redirect: 'error',
                };
                if (destination.protocol === 'https:') {
                  request.tls = { rejectUnauthorized: true };
                }
                if (pin) {
                  const address = addresses[(attempt - 1) % addresses.length]!;
                  destination.hostname = isIP(address) === 6 ? '[' + address + ']' : address;
                  request.headers = { ...formatted.headers, host: validatedUrl.host };
                  request.tls = { serverName: hostname, rejectUnauthorized: true };
                }
                const response = await fetcher(destination.href, request);
                lastStatus = response.status;
                if (await deliveryConfirmed(channel.type, response, signal)) {
                  status = 'sent';
                  lastError = undefined;
                  break;
                }
                lastError = response.ok ? 'delivery_failed' : `HTTP ${response.status}`;
                if (response.status < 500 && response.status !== 429) break;
              } catch {
                lastError = 'delivery_failed';
              }
              if (attempt < 3) await sleep(attempt * 150, undefined, { signal: op().signal });
            }
          }
        } catch {
          lastError = 'invalid_destination';
        }
      }
      await alerts.recordDelivery(
        {
          rule_id: rule.id,
          project_id: rule.project_id,
          environment: rule.environment,
          service: rule.service ?? null,
          dedupe_key: dedupeKey,
          channel_type: channel.type,
          status,
          attempts,
          last_http_status: lastStatus,
          last_error: lastError,
          payload: related
            ? { ...details, reason: 'correlated', related_delivery_id: related }
            : cooling
              ? { ...details, reason: 'cooldown' }
              : details,
          ...(correlation ? { correlation_digest: correlation.digest } : {}),
          cooldown_seconds: rule.cooldown_seconds,
          retention_days: retentionDays,
          outbox,
        },
        op(),
      );
      stats[status] += 1;
      metrics[status] += 1;
    }
  }

  async function processOutboxItem(
    item: ClaimedAlertOutboxItem,
    stats: AlertWorkerRunSummary,
    lease: WorkerLease,
  ): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    const { op } = lease;
    if (isAnalysisKind(item.kind)) {
      if (!item.rule_id || item.service !== '') return;
      const parsed = analysisAlert.safeParse(item.payload);
      if (!parsed.success || parsed.data.kind !== item.kind) return;
      const signal = parsed.data;
      const rule = await alerts.getRuleByIdForWorker(item.rule_id, op());
      if (
        !rule?.enabled ||
        rule.project_id !== item.project_id ||
        rule.environment !== item.environment ||
        rule.kind !== signal.kind ||
        rule.service ||
        rule.source !== 'all'
      )
        return;
      const membership = signal.kind === 'audience_change';
      const recovered = !membership && signal.recovered;
      const label = membership
        ? 'Audience Change'
        : recovered
          ? 'Data Quality Recovered'
          : 'Data Quality';
      const counts = membership
        ? `${signal.joined} joined, ${signal.departed} departed`
        : `${signal.alerts} quality alerts`;
      await dispatchToRule(
        rule,
        `${signal.kind}:${signal.job_id}` + (recovered ? `:recovered:${signal.version}` : ''),
        `[${label}] ${rule.name}`,
        `Job ${signal.job_id} v${signal.version}, ${counts}`,
        signal,
        false,
        stats,
        lease,
        item,
      );
      return;
    }
    if (item.kind === 'test') {
      if (!item.rule_id) return;
      const matched = await alerts.getRuleByIdForWorker(item.rule_id, op());
      if (
        !matched ||
        matched.project_id !== item.project_id ||
        matched.environment !== item.environment
      ) {
        return;
      }
      await dispatchToRule(
        matched,
        `test:${item.id}`,
        `[Test Alert] ${matched.name}`,
        `Manual test trigger for rule ${matched.name}`,
        item.payload,
        true,
        stats,
        lease,
        item,
      );
      return;
    }

    const rules = await alerts.listMatchingRulesForWorker(
      item.project_id,
      item.environment,
      item.service,
      item.kind,
      op(),
    );
    for (const rule of rules) {
      if (rule.source !== 'all' && (!item.source || rule.source !== item.source)) continue;
      const label = item.kind === 'new_issue' ? 'New Error Issue' : 'Error Issue Regression';
      const errType =
        typeof item.payload.error_type === 'string' ? item.payload.error_type : 'Error';
      const errCode =
        typeof item.payload.error_code === 'string' && item.payload.error_code
          ? ` (${item.payload.error_code})`
          : '';
      const release = typeof item.payload.release === 'string' ? item.payload.release : 'unknown';
      const summary =
        typeof item.payload.safe_message === 'string' && item.payload.safe_message
          ? item.payload.safe_message
          : `${errType} detected on release ${release}`;
      await dispatchToRule(
        rule,
        `${item.kind}:${item.fingerprint ?? item.id}`,
        `[${label}] ${errType}${errCode} in ${item.service}`,
        summary,
        item.payload,
        false,
        stats,
        lease,
        item,
      );
    }
  }

  function admits(owner: AbortController): boolean {
    return accepting && taskController === owner;
  }

  async function processOutbox(
    stats: AlertWorkerRunSummary,
    owner: AbortController,
  ): Promise<void> {
    const alerts = options.store.alerts;
    const op = operations(owner.signal);
    for (let index = 0; admits(owner) && index < 50; index++) {
      options.config.current();
      if (!alerts) return;
      const initial = op(leaseDurationMs);
      const [item] = await alerts.claimOutbox(1, initial);
      if (!item) return;
      stats.outboxClaimed += 1;
      const lease = renewableLease(initial, op, (next, active) =>
        alerts.renewOutbox(item, next.deadlineAtMs, active),
      );
      await processOutboxItem(item, stats, lease);
      if (await alerts.completeOutbox(item, lease.op())) metrics.outboxProcessed += 1;
    }
  }

  async function evaluateThresholds(
    stats: AlertWorkerRunSummary,
    owner: AbortController,
  ): Promise<void> {
    if (!admits(owner)) return;
    options.config.current();
    const alerts = options.store.alerts;
    if (!alerts) return;
    const op = operations(owner.signal);
    const initial = op(leaseDurationMs);
    await alerts.withLeaderLease(
      'telemetry:worker:thresholds:v1',
      async (renew) => {
        const lease = renewableLease(initial, op, renew);
        const rules = await alerts.listEnabledThresholdRules(lease.op());
        for (const candidate of rules) {
          if (!admits(owner)) return;
          await lease.renew();
          if (!admits(owner)) return;
          const operation = lease.op();
          let result;
          try {
            result = await alerts.evaluateThresholdRule(candidate, operation);
          } catch (error) {
            if (!admits(owner)) throw error;
            lease.assertActive();
            stats.thresholdFailed += 1;
            metrics.thresholdFailed += 1;
            continue;
          }
          stats.thresholdEvaluated += 1;
          metrics.thresholdEvaluated += 1;
          if (!result.breached) continue;
          const rule = result.rule;
          const personal = rule.kind === 'behavior_anomaly';
          const below = !personal && rule.baseline?.direction === 'below';
          const [label, unit] = (
            {
              error_threshold: ['Error Spike', 'errors'],
              event_threshold: ['Event Spike', 'events'],
              event_drop: ['Event Drop', '% drop'],
              trace_latency: ['High Latency', 'ms p95'],
              log_threshold: ['Log Threshold', 'logs'],
              behavior_anomaly: ['Behavior Anomaly', 'users'],
            } as Partial<Record<AlertRule['kind'], [string, string]>>
          )[rule.kind] ?? ['Alert', ''];
          const threshold = result.effective_threshold ?? rule.threshold_value;
          const title = `[${rule.baseline && !personal ? 'Dynamic Threshold' : label}] ${rule.name}`;
          const summary = `Observed ${result.observed_value} ${unit} ${below ? '<=' : '>='} threshold ${threshold} ${unit} over ${rule.window_seconds}s`;
          await dispatchToRule(
            rule,
            `${rule.kind}:${rule.id}`,
            title,
            summary,
            {
              rule_id: rule.id,
              observed_value: result.observed_value,
              threshold_value: threshold,
              ...(rule.baseline
                ? {
                    baseline: rule.baseline,
                    sample_count: result.sample_count,
                    baseline_mean: result.baseline_mean,
                  }
                : {}),
              ...(rule.log_level ? { log_level: rule.log_level } : {}),
              ...(personal || rule.kind === 'log_threshold' ? { kind: rule.kind } : {}),
              window_seconds: rule.window_seconds,
              service: rule.service ?? 'all',
              ...(rule.event_name ? { event_name: rule.event_name } : {}),
            },
            false,
            stats,
            lease,
          );
        }
      },
      initial,
    );
  }

  async function runOnce(): Promise<AlertWorkerRunSummary> {
    if (!accepting) throw new Error('Worker is stopped');
    const owner = taskController;
    const work = (async () => {
      const stats = createRunSummary();
      await processOutbox(stats, owner);
      await evaluateThresholds(stats, owner);
      return stats;
    })();
    manualRuns.add(work);
    try {
      return await work;
    } finally {
      manualRuns.delete(work);
    }
  }

  function createHealthApp(): HttpApplication {
    const app = new Hono();
    app.get('/live', (c) => c.json({ live: true, role: 'worker' }));
    app.get('/ready', async (c) => {
      if (!accepting || !options.config.status().valid)
        return c.json({ ready: false, role: 'worker', ...options.config.status() }, 503);
      try {
        const readiness = await withOperationDeadline(
          2000,
          (op) => options.store.readiness(op),
          c.req.raw.signal,
        );
        if (!readiness.ready) return c.json({ ready: false, reason: readiness.reason }, 503);
        const status = options.config.status();
        const ready = accepting && status.valid;
        return c.json({ ready, role: 'worker', ...status }, ready ? 200 : 503);
      } catch {
        return c.json({ ready: false, role: 'worker', ...options.config.status() }, 503);
      }
    });
    app.get('/metrics', () => {
      const lines = [
        `telemetry_worker_outbox_processed_total ${metrics.outboxProcessed}`,
        `telemetry_worker_threshold_evaluated_total ${metrics.thresholdEvaluated}`,
        `telemetry_worker_threshold_failed_total ${metrics.thresholdFailed}`,
        `telemetry_worker_alerts_sent_total ${metrics.sent}`,
        `telemetry_worker_alerts_suppressed_total ${metrics.suppressed}`,
        `telemetry_worker_alerts_failed_total ${metrics.failed}`,
      ];
      return new Response(`${lines.join('\n')}\n`, {
        status: 200,
        headers: { 'content-type': 'text/plain; version=0.0.4' },
      });
    });
    return createBunHttpServer(app, {
      maxRequestBodySize: 32 * 1024,
      keepAliveMs: 5000,
    }).httpApp;
  }

  return {
    runOnce,
    createHealthApp,
    start() {
      if (running) return;
      if (!accepting) {
        taskController = new AbortController();
        accepting = true;
      }
      running = true;
      const owner = taskController;
      outboxTimer = setInterval(() => {
        if (!running || polling) return;
        polling = processOutbox(createRunSummary(), owner)
          .catch(() => undefined)
          .finally(() => {
            polling = undefined;
          });
      }, pollIntervalMs);
      outboxTimer.unref?.();
      thresholdTimer = setInterval(() => {
        if (!running || evaluating) return;
        evaluating = evaluateThresholds(createRunSummary(), owner)
          .catch(() => undefined)
          .finally(() => {
            evaluating = undefined;
          });
      }, thresholdIntervalMs);
      thresholdTimer.unref?.();
    },
    async stop(signal?: AbortSignal) {
      accepting = false;
      running = false;
      if (outboxTimer) clearInterval(outboxTimer);
      if (thresholdTimer) clearInterval(thresholdTimer);
      outboxTimer = undefined;
      thresholdTimer = undefined;
      const controller = taskController;
      const abort = () => controller.abort();
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      try {
        await Promise.allSettled([polling, evaluating, ...manualRuns]);
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    },
  };
}
