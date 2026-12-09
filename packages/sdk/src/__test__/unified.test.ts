import { describe, expect, it } from 'vitest';
import { createBrowserTelemetry } from '../browser.js';
import { createTelemetry } from '../server.js';
import { initNextTelemetry } from '../next/client.js';

function ackTransport() {
  const requests: { url: string; body: Record<string, any>; headers: Headers }[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
      string,
      any
    >;
    const headers = new Headers(init?.headers);
    requests.push({ url, body, headers });
    if (url.endsWith('/v1/traces')) {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const now = new Date().toISOString();
    const retain = new Date(Date.now() + 86400000).toISOString();
    return new Response(
      JSON.stringify({
        request_id: '00000000-0000-4000-8000-000000000001',
        project_id: '0fcff045-b764-4f86-a82d-5b999b4b8a4f',
        environment: body.environment,
        source: url.includes('/browser') ? 'browser' : 'server',
        service: body.service,
        acknowledged: (body.events as { id: string }[]).map((e) => ({
          id: e.id,
          status: 'stored',
          received_at: now,
          retain_until: retain,
        })),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { requests, transport };
}

describe('unified ergonomic SDKs', () => {
  it('supports single DSN init, automatic PII redaction, sanitized frontend stack frames, and runtime consent toggle', async () => {
    const { requests, transport } = ackTransport();
    const client = createBrowserTelemetry({
      dsn: 'https://pub_web_123@telemetry.example.com/production/web',
      transport,
    });

    const id1 = client.track('checkout_clicked', {
      plan: 'pro',
      password: 'secret-value',
      email: 'alice@example.com',
    });
    expect(id1).toBeTruthy();

    const err = new TypeError('Failed for bob@example.com with sk-1234567890abcdef');
    err.stack = [
      'TypeError: Failed',
      '    at submitOrder (https://app.example.com/assets/app.js?token=abc:15:8)',
    ].join('\n');
    const id2 = client.captureError(err);
    expect(id2).toBeTruthy();

    const flushed = await client.flush({ timeoutMs: 2000 });
    expect(flushed.acknowledgedIds).toContain(id1);
    expect(flushed.acknowledgedIds).toContain(id2);
    expect(requests[0]?.url).toBe('https://telemetry.example.com/v1/ingest/browser');
    const sentEvents = requests.flatMap((r) => r.body.events as Record<string, any>[]);
    const tracked = sentEvents.find((e) => e.id === id1)!;
    expect(tracked.properties).toEqual({
      plan: 'pro',
      password: '[REDACTED]',
      email: '[REDACTED_EMAIL]',
    });
    const captured = sentEvents.find((e) => e.id === id2)!;
    expect(captured.error.safe_message).toBe('Failed for [REDACTED_EMAIL] with [REDACTED_KEY]');
    expect(captured.error.frames).toEqual([
      { file: '/assets/app.js', function: 'submitOrder', line: 15, column: 7 },
    ]);

    client.setEnabled(false);
    expect(client.isEnabled()).toBe(false);
    expect(client.track('ignored_while_disabled')).toBeNull();
    client.setEnabled(true);
    expect(client.isEnabled()).toBe(true);
    expect(client.track('resumed_event')).toBeTruthy();

    await client.close({ timeoutMs: 2000 });
  });

  it('unifies server events, errors, and tracing with automatic AsyncLocalStorage trace correlation', async () => {
    const { requests, transport } = ackTransport();
    const telemetry = createTelemetry({
      dsn: 'https://writer.0123456789abcdef0123456789abcdef@telemetry.example.com/production/core-api',
      transport,
    });

    let capturedSpanId = '';
    let capturedTraceId = '';
    let trackedId: string | null = null;
    await telemetry.withSpan({ name: 'orders.create', kind: 2 }, async (span) => {
      capturedTraceId = span.context.traceId;
      capturedSpanId = span.context.spanId;
      trackedId = telemetry.track('order.created', {
        tier: 'pro',
        api_key: 'sk-1234567890abcdef',
      });
    });

    const res = await telemetry.flush({ timeoutMs: 2000 });
    expect(res.events.acknowledgedIds).toContain(trackedId);
    expect(res.traces?.confirmedSpans).toBe(1);

    const eventReq = requests.find((r) => r.url.endsWith('/v1/ingest/server'))!;
    const traceReq = requests.find((r) => r.url.endsWith('/v1/traces'))!;
    expect(eventReq.headers.get('authorization')).toBe(
      'Bearer writer.0123456789abcdef0123456789abcdef',
    );
    expect(traceReq.headers.get('x-oneaster-environment')).toBe('production');
    const ev = (eventReq.body.events as Record<string, any>[])[0]!;
    expect(ev.context.trace_id).toBe(capturedTraceId);
    expect(ev.context.span_id).toBe(capturedSpanId);
    expect(ev.properties.api_key).toBe('[REDACTED]');

    await telemetry.close({ timeoutMs: 2000 });
  });

  it('initializes Next client telemetry with single DSN', async () => {
    const { transport } = ackTransport();
    const client = initNextTelemetry({
      dsn: 'https://pub_next@telemetry.example.com/production/web',
      transport,
    });
    expect(client.track('page_viewed', { path: '/pricing' })).toBeTruthy();
    await client.close({ timeoutMs: 2000 });
  });
});
