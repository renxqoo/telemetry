import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { Hono } from 'hono';
import { createBunHttpServer, type HttpApplication } from './http.js';
import type { AlertChannel, AlertRule } from '../../protocol/src/types.js';
import type {
  AlertOutboxItem,
  OperationOptions,
  TelemetryStore,
} from '../../storage-contract/src/index.js';
import type { ConfigManager } from './config.js';

export interface AlertWorkerOptions {
  store: TelemetryStore;
  config: ConfigManager;
  fetch?: typeof fetch;
  allowPrivateWebhooks?: boolean;
  pollIntervalMs?: number;
  thresholdIntervalMs?: number;
  now?: () => number;
}

export interface AlertWorkerRunSummary {
  outboxClaimed: number;
  thresholdEvaluated: number;
  sent: number;
  suppressed: number;
  failed: number;
}

function isPrivateIp(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const lower = bare.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) return true;
  const ver = isIP(bare);
  if (ver === 4) {
    const parts = bare.split('.').map(Number);
    const a = parts[0]!;
    const b = parts[1]!;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ver === 6) {
    if (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('::ffff:127.') ||
      lower.startsWith('::ffff:10.') ||
      lower.startsWith('::ffff:169.254.') ||
      lower.startsWith('::ffff:192.168.')
    )
      return true;
  }
  return false;
}

export function validateAlertChannelUrl(raw: string, allowPrivate = false): string {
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
  if (!allowPrivate && isPrivateIp(parsed.hostname))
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
      msg_type: 'markdown',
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

export function createAlertWorker(options: AlertWorkerOptions) {
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const allowPrivate =
    options.allowPrivateWebhooks ?? options.config.current().value.profile === 'development';
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const thresholdIntervalMs = options.thresholdIntervalMs ?? 15000;

  let running = false;
  let polling = false;
  let evaluating = false;
  let outboxTimer: ReturnType<typeof setInterval> | undefined;
  let thresholdTimer: ReturnType<typeof setInterval> | undefined;
  const metrics = { sent: 0, suppressed: 0, failed: 0, outboxProcessed: 0, thresholdEvaluated: 0 };

  function op(ms = 5000): OperationOptions {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    timer.unref?.();
    return { signal: controller.signal, deadlineAtMs: now() + ms };
  }

  async function dispatchToRule(
    rule: AlertRule,
    dedupeKey: string,
    title: string,
    summary: string,
    details: Record<string, unknown>,
    skipCooldown: boolean,
    stats: AlertWorkerRunSummary,
  ): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    const retentionDays = options.config.current().value.retention.audit_days;
    if (!skipCooldown && rule.cooldown_seconds > 0) {
      const cooling = await alerts.isInCooldown(rule.id, dedupeKey, op());
      if (cooling) {
        for (const channel of rule.channels) {
          await alerts.recordDelivery(
            {
              rule_id: rule.id,
              project_id: rule.project_id,
              environment: rule.environment,
              dedupe_key: dedupeKey,
              channel_type: channel.type,
              status: 'suppressed',
              attempts: 0,
              payload: details,
              cooldown_seconds: rule.cooldown_seconds,
              retention_days: retentionDays,
            },
            op(),
          );
          stats.suppressed += 1;
          metrics.suppressed += 1;
        }
        return;
      }
    }

    for (const channel of rule.channels) {
      let status: 'sent' | 'failed' = 'failed';
      let attempts = 0;
      let lastStatus: number | undefined;
      let lastError: string | undefined;
      try {
        validateAlertChannelUrl(channel.url, allowPrivate);
        const formatted = formatAlertPayload(channel, rule, title, summary, details, now());
        for (let attempt = 1; attempt <= 3; attempt++) {
          attempts = attempt;
          try {
            const response = await fetcher(formatted.url, {
              method: 'POST',
              headers: formatted.headers,
              body: formatted.body,
              signal: AbortSignal.timeout(5000),
              redirect: 'error',
            });
            lastStatus = response.status;
            await response.body?.cancel().catch(() => undefined);
            if (response.ok) {
              status = 'sent';
              lastError = undefined;
              break;
            }
            lastError = `HTTP ${response.status}`;
            if (response.status < 500 && response.status !== 429) break;
          } catch (error) {
            lastError = error instanceof Error ? error.message : 'delivery_failed';
          }
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 150));
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'invalid_channel';
      }
      await alerts.recordDelivery(
        {
          rule_id: rule.id,
          project_id: rule.project_id,
          environment: rule.environment,
          dedupe_key: dedupeKey,
          channel_type: channel.type,
          status,
          attempts,
          last_http_status: lastStatus,
          last_error: lastError,
          payload: details,
          cooldown_seconds: rule.cooldown_seconds,
          retention_days: retentionDays,
        },
        op(),
      );
      if (status === 'sent') {
        stats.sent += 1;
        metrics.sent += 1;
      } else {
        stats.failed += 1;
        metrics.failed += 1;
      }
    }
  }

  async function processOutboxItem(
    item: AlertOutboxItem,
    stats: AlertWorkerRunSummary,
  ): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    if (item.kind === 'test') {
      if (!item.rule_id) return;
      const rules = await alerts.listEnabledThresholdRules(op());
      const allKindRules = [
        ...rules,
        ...(await alerts.listMatchingRulesForWorker(
          item.project_id,
          item.environment,
          item.service,
          'new_issue',
          op(),
        )),
        ...(await alerts.listMatchingRulesForWorker(
          item.project_id,
          item.environment,
          item.service,
          'issue_regression',
          op(),
        )),
      ];
      const matched = allKindRules.find((r) => r.id === item.rule_id);
      if (!matched) return;
      await dispatchToRule(
        matched,
        `test:${item.id}`,
        `[Test Alert] ${matched.name}`,
        `Manual test trigger for rule ${matched.name}`,
        item.payload,
        true,
        stats,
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
      );
    }
  }

  async function processOutbox(stats: AlertWorkerRunSummary): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    const items = await alerts.claimOutbox(50, op());
    stats.outboxClaimed += items.length;
    metrics.outboxProcessed += items.length;
    for (const item of items) {
      await processOutboxItem(item, stats);
    }
  }

  async function evaluateThresholds(stats: AlertWorkerRunSummary): Promise<void> {
    const alerts = options.store.alerts;
    if (!alerts) return;
    await alerts.withLeaderLock(
      'telemetry:worker:thresholds:v1',
      async () => {
        const rules = await alerts.listEnabledThresholdRules(op());
        for (const rule of rules) {
          const result = await alerts.evaluateThresholdRule(rule, op());
          stats.thresholdEvaluated += 1;
          metrics.thresholdEvaluated += 1;
          if (!result.breached) continue;
          const windowBucket = Math.floor(now() / (Math.max(60, rule.window_seconds) * 1000));
          const title =
            rule.kind === 'error_threshold'
              ? `[Error Spike] ${rule.name}`
              : rule.kind === 'event_threshold'
                ? `[Event Spike] ${rule.name}`
                : rule.kind === 'event_drop'
                  ? `[Event Drop] ${rule.name}`
                  : `[High Latency] ${rule.name}`;
          const unit =
            rule.kind === 'error_threshold'
              ? 'errors'
              : rule.kind === 'event_threshold'
                ? 'events'
                : rule.kind === 'event_drop'
                  ? '% drop'
                  : 'ms p95';
          const summary = `Observed ${result.observed_value} ${unit} >= threshold ${rule.threshold_value} ${unit} over ${rule.window_seconds}s`;
          await dispatchToRule(
            rule,
            `${rule.kind}:${rule.id}:${windowBucket}`,
            title,
            summary,
            {
              rule_id: rule.id,
              observed_value: result.observed_value,
              threshold_value: rule.threshold_value,
              window_seconds: rule.window_seconds,
              service: rule.service ?? 'all',
              ...(rule.event_name ? { event_name: rule.event_name } : {}),
            },
            false,
            stats,
          );
        }
      },
      op(10000),
    );
  }

  async function runOnce(): Promise<AlertWorkerRunSummary> {
    const stats: AlertWorkerRunSummary = {
      outboxClaimed: 0,
      thresholdEvaluated: 0,
      sent: 0,
      suppressed: 0,
      failed: 0,
    };
    await processOutbox(stats);
    await evaluateThresholds(stats);
    return stats;
  }

  function createHealthApp(): HttpApplication {
    const app = new Hono();
    app.get('/live', (c) => c.json({ live: true, role: 'worker' }));
    app.get('/ready', async (c) => {
      const readiness = await options.store.readiness(op(2000));
      if (!readiness.ready) return c.json({ ready: false, reason: readiness.reason }, 503);
      return c.json({ ready: true, role: 'worker', ...options.config.status() });
    });
    app.get('/metrics', () => {
      const lines = [
        `telemetry_worker_outbox_processed_total ${metrics.outboxProcessed}`,
        `telemetry_worker_threshold_evaluated_total ${metrics.thresholdEvaluated}`,
        `telemetry_worker_alerts_sent_total ${metrics.sent}`,
        `telemetry_worker_alerts_suppressed_total ${metrics.suppressed}`,
        `telemetry_worker_alerts_failed_total ${metrics.failed}`,
      ];
      return new Response(`${lines.join('\n')}\n`, {
        status: 200,
        headers: { 'content-type': 'text/plain; version=0.0.4' },
      });
    });
    return createBunHttpServer(app, (request) => app.fetch(request), {
      maxRequestBodySize: 32 * 1024,
      keepAliveMs: 5000,
    }).httpApp;
  }

  return {
    runOnce,
    createHealthApp,
    start() {
      if (running) return;
      running = true;
      outboxTimer = setInterval(() => {
        if (!running || polling) return;
        polling = true;
        const stats: AlertWorkerRunSummary = {
          outboxClaimed: 0,
          thresholdEvaluated: 0,
          sent: 0,
          suppressed: 0,
          failed: 0,
        };
        void processOutbox(stats)
          .catch(() => undefined)
          .finally(() => {
            polling = false;
          });
      }, pollIntervalMs);
      outboxTimer.unref?.();
      thresholdTimer = setInterval(() => {
        if (!running || evaluating) return;
        evaluating = true;
        const stats: AlertWorkerRunSummary = {
          outboxClaimed: 0,
          thresholdEvaluated: 0,
          sent: 0,
          suppressed: 0,
          failed: 0,
        };
        void evaluateThresholds(stats)
          .catch(() => undefined)
          .finally(() => {
            evaluating = false;
          });
      }, thresholdIntervalMs);
      thresholdTimer.unref?.();
    },
    stop() {
      running = false;
      if (outboxTimer) clearInterval(outboxTimer);
      if (thresholdTimer) clearInterval(thresholdTimer);
      outboxTimer = undefined;
      thresholdTimer = undefined;
    },
  };
}
