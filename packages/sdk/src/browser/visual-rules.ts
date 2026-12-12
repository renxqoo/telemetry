import * as z from 'zod/mini';
import { readBoundedBytes } from '../../../protocol/src/schema.js';
import type { BrowserClient } from '../types.js';
import { limit, pluginSession, selectorPattern } from './visual-support.js';
import { executeRules } from './visual-execute.js';

const base = {
  id: z.string().check(z.regex(/^[a-z][a-z0-9_.-]{0,63}$/)),
  selector: z.string().check(z.maxLength(128), z.regex(selectorPattern)),
};
const min_duration_ms = z.int().check(z.positive());
const rule = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('click') }),
  z.strictObject({ ...base, kind: z.literal('form_result') }),
  z.strictObject({ ...base, kind: z.literal('visibility'), min_duration_ms }),
  z.strictObject({
    ...base,
    kind: z.literal('exposure'),
    min_duration_ms,
    threshold: z.number().check(z.positive(), z.lte(1)),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('scroll_depth'),
    threshold: z.number().check(z.positive(), z.lte(100)),
  }),
]);
const versionNumber = z.int().check(z.gte(0));
const release = z.discriminatedUnion('changed', [
  z.strictObject({ version: versionNumber, changed: z.literal(false) }),
  z.strictObject({
    version: versionNumber,
    changed: z.literal(true),
    rules: z.array(rule).check(z.maxLength(128)),
  }),
]);

export type VisualRule = z.infer<typeof rule>;
export interface VisualRulesOptions {
  refreshIntervalMs?: number;
  missingAfterMs?: number;
}
export interface VisualDiagnostics {
  state: 'loading' | 'active' | 'inactive' | 'failed' | 'stopped';
  reason?: 'network' | 'http' | 'invalid_release' | 'observation' | 'timeout';
  version?: number;
  ruleCount: number;
  queued: number;
  dropped: number;
}

export function installVisualRules(client: BrowserClient, options: VisualRulesOptions = {}) {
  const interval = limit(options.refreshIntervalMs ?? 60000, 1000, 86400000);
  const grace = limit(options.missingAfterMs ?? 3000, 0, 3600000);
  const { session, signal, stop } = pluginSession(client, 'visual');
  const { config } = session;
  const { deviceId } = client.getIdentity();
  const suffix = '/v1/ingest/browser';
  if (
    config.debug === 'dry_run' ||
    !deviceId ||
    !config.endpoints.every((url) => url.endsWith(suffix))
  ) {
    stop();
    throw new Error('Visual rules require a live browser endpoint and device ID');
  }
  const endpoints = config.endpoints.map(
    (url) => url.slice(0, -suffix.length) + '/v1/browser/rules',
  );
  const status: VisualDiagnostics = { state: 'loading', ruleCount: 0, queued: 0, dropped: 0 };
  let endpoint = 0;
  let installed: ReturnType<typeof executeRules> | undefined;
  let polling: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<VisualDiagnostics> | undefined;
  let request: AbortController | undefined;
  const getDiagnostics = (): VisualDiagnostics => ({ ...status });
  function clear() {
    installed?.stop();
    installed = undefined;
    delete status.version;
    status.ruleCount = 0;
  }
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(polling);
      request?.abort();
      clear();
      delete status.reason;
      status.state = 'stopped';
    },
    { once: true },
  );
  function apply(data: z.infer<typeof release>) {
    if (!data.changed) {
      if (data.version !== status.version) throw new Error('Unexpected visual revision');
      return;
    }
    const { version, rules } = data;
    if ((version === 0 && rules.length) || new Set(rules.map((r) => r.id)).size !== rules.length)
      throw new Error('Invalid visual revision');
    clear();
    status.state = rules.length ? 'active' : 'inactive';
    status.version = version;
    status.ruleCount = rules.length;
    if (!rules.length) return;
    const next = executeRules(rules, grace, (id, props) => {
      if (signal.aborted || status.version !== version) return false;
      const accepted = !!session.track('visual_signal', {
        rule_id: id,
        rule_version: version,
        ...props,
      });
      if (accepted) status.queued++;
      else status.dropped++;
      return accepted;
    });
    if (signal.aborted) next.stop();
    else installed = next;
  }
  async function poll(): Promise<VisualDiagnostics> {
    if (signal.aborted) return getDiagnostics();
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(
      () => controller.abort(),
      Math.min(60000, config.limits.requestTimeoutMs),
    );
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('Visual poll aborted')), {
        once: true,
      });
    });
    let reason: VisualDiagnostics['reason'] = 'network';
    try {
      const { transport } = config;
      const response = await Promise.race([
        transport(endpoints[endpoint]!, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            project_key: config.envelope.project_key,
            device_id: deviceId,
            version: status.version,
          }),
          signal: controller.signal,
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
        }),
        interrupted,
      ]);
      if (response.status !== 200) {
        reason = 'http';
        void response.body?.cancel().catch(() => undefined);
        throw new Error('Visual rules unavailable');
      }
      reason = 'invalid_release';
      const bytes = await Promise.race([
        readBoundedBytes(response, 65536, controller.signal),
        interrupted,
      ]);
      const data = release.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      );
      if (!controller.signal.aborted) {
        if (data.changed && data.rules.length) reason = 'observation';
        apply(data);
        delete status.reason;
      }
    } catch {
      if (!signal.aborted) {
        clear();
        status.state = 'failed';
        status.reason = controller.signal.aborted ? 'timeout' : reason;
        endpoint = (endpoint + 1) % endpoints.length;
      }
    } finally {
      clearTimeout(timeout);
      request = undefined;
      running = undefined;
      if (!signal.aborted) polling = setTimeout(() => void refresh(), interval);
    }
    return getDiagnostics();
  }
  function refresh() {
    if (signal.aborted) return Promise.resolve(getDiagnostics());
    clearTimeout(polling);
    running ??= Promise.resolve().then(poll);
    return running;
  }
  return {
    ready: refresh(),
    refresh,
    getDiagnostics,
    stop,
    reportFormResult(form: Element, success: boolean) {
      return installed?.reportFormResult(form, success) ?? 0;
    },
  };
}
