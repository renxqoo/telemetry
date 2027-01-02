import { describe, expect, it } from 'vitest';
import {
  isSensitiveKey,
  parseDsn,
  parseErrorStack,
  parseProfileMutation,
  redactProperties,
  redactText,
  redactTraceAttributes,
  resolveIngestEndpoint,
  resolveProfileEndpoint,
  resolveTracesEndpoint,
  sanitizeFrameFile,
  validateEvent,
} from '../index.js';
import { projectSpan } from '../traces/policy.js';
import { emptyTracePolicy, type SpanData } from '../traces/types.js';

describe('protocol redaction, DSN, stack parsing, and standard trace projection', () => {
  it('redacts PII patterns without corrupting safe values', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789';
    const res = redactText(
      `Bearer secret_token_12345 ${jwt} sk-live1234567890abcdef alice@example.com https://u:p@api.example.com/v1/pay?key=1#top`,
      512,
    );
    expect(res.redacted).toBe(true);
    expect(res.value).toContain('Bearer [REDACTED]');
    expect(res.value).toContain('[REDACTED_JWT]');
    expect(res.value).toContain('[REDACTED_KEY]');
    expect(res.value).toContain('[REDACTED_EMAIL]');
    expect(res.value).toContain('https://api.example.com/v1/pay');
    expect(res.value).not.toContain('u:p');
    expect(res.value).not.toContain('key=1');

    const card = redactText('card 4532-0151-1283-0366 order 1234567890123');
    expect(card.value).toContain('[REDACTED_CARD]');
    expect(card.value).toContain('1234567890123');

    expect(isSensitiveKey('user_password')).toBe(true);
    expect(isSensitiveKey('custom_secret_col', new Set(['custom_secret_col']))).toBe(true);
    expect(isSensitiveKey('plan_tier')).toBe(false);
    expect(isSensitiveKey('api_key_id')).toBe(false);
    expect(isSensitiveKey('api_key_id', new Set(['api_key_id']))).toBe(true);
    expect(isSensitiveKey('api_key')).toBe(true);
    expect(isSensitiveKey('password_id')).toBe(true);

    const props = redactProperties({
      password: 'plain',
      email_text: 'bob@example.com',
      tier: 'pro',
      retries: 2,
      empty: null,
      api_key_id: 'kid_01hxyz',
      leaked_api_key_id: 'sk-live1234567890abcdef',
      api_key: 'raw-key',
      access_token: 'raw-token',
      input_tokens: 1520,
      output_tokens: 340,
      cvv: 123,
    });
    expect(props.redacted).toBe(true);
    expect(props.properties).toEqual({
      password: '[REDACTED]',
      email_text: '[REDACTED_EMAIL]',
      tier: 'pro',
      retries: 2,
      empty: null,
      api_key_id: 'kid_01hxyz',
      leaked_api_key_id: '[REDACTED_KEY]',
      api_key: '[REDACTED]',
      access_token: '[REDACTED]',
      input_tokens: 1520,
      output_tokens: 340,
      cvv: '[REDACTED]',
    });

    const traceAttrs = redactTraceAttributes([
      { key: 'auth_token', value: { type: 'string', value: 'raw' } },
      { key: 'user.note', value: { type: 'string', value: 'contact dev@example.com' } },
      { key: 'llm.input_tokens', value: { type: 'int', value: '1024' } },
      { key: 'api_key_id', value: { type: 'string', value: 'kid_trace_1' } },
      {
        key: 'nested',
        value: {
          type: 'kvlist',
          value: [{ key: 'api_key', value: { type: 'string', value: 'secret' } }],
        },
      },
    ]);
    expect(traceAttrs.redacted).toBe(3);
    expect(traceAttrs.attributes[0]?.value).toEqual({ type: 'string', value: '[REDACTED]' });
    expect(traceAttrs.attributes[1]?.value).toEqual({
      type: 'string',
      value: 'contact [REDACTED_EMAIL]',
    });
    expect(traceAttrs.attributes[2]?.value).toEqual({ type: 'int', value: '1024' });
    expect(traceAttrs.attributes[3]?.value).toEqual({ type: 'string', value: 'kid_trace_1' });
  });

  it('parses DSN and resolves unified root endpoints safely', () => {
    const browserDsn = parseDsn('https://pub_web_key@telemetry.example.com/production/web');
    expect(browserDsn).toEqual({
      endpoint: 'https://telemetry.example.com',
      credential: 'pub_web_key',
      environment: 'production',
      service: 'web',
    });

    const serverDsn = parseDsn(
      'http://writer.0123456789abcdef0123456789abcdef@127.0.0.1:4320/staging/core-api',
    );
    expect(serverDsn.endpoint).toBe('http://127.0.0.1:4320');
    expect(serverDsn.credential).toBe('writer.0123456789abcdef0123456789abcdef');
    expect(serverDsn.environment).toBe('staging');
    expect(serverDsn.service).toBe('core-api');

    expect(() => parseDsn('http://pub@telemetry.example.com/prod/web')).toThrow();
    expect(() => parseDsn('https://user:pass@telemetry.example.com/prod/web')).toThrow();
    expect(() => parseDsn('https://pub@telemetry.example.com/prod')).toThrow();

    expect(resolveIngestEndpoint('https://telemetry.example.com', '/v1/ingest/browser')).toBe(
      'https://telemetry.example.com/v1/ingest/browser',
    );
    expect(
      resolveIngestEndpoint('https://telemetry.example.com/v1/ingest/server', '/v1/ingest/server'),
    ).toBe('https://telemetry.example.com/v1/ingest/server');
    expect(
      resolveIngestEndpoint('/api/ingest', '/v1/ingest/browser', {
        allowRelativeOrigin: 'https://app.example.com',
      }),
    ).toBe('https://app.example.com/api/ingest');
    expect(resolveTracesEndpoint('https://telemetry.example.com')).toBe(
      'https://telemetry.example.com/v1/traces',
    );
    expect(resolveTracesEndpoint('https://telemetry.example.com/v1/traces')).toBe(
      'https://telemetry.example.com/v1/traces',
    );
    expect(() => resolveTracesEndpoint('https://telemetry.example.com/other')).toThrow();
  });

  it('parses V8 and Safari/Firefox stacks into sanitized frames', () => {
    const v8 = [
      'TypeError: Boom',
      '    at async submitOrder (https://app.example.com/assets/app.js?token=123#hash:42:15)',
      '    at https://user:secret@app.example.com/leak.js:10:5',
      '    at eval (eval at foo (/app.js:1:1), <anonymous>:1:1)',
      '    at Object.run (webpack-internal:///./src/page.tsx:12:4)',
    ].join('\n');
    const parsedV8 = parseErrorStack(v8);
    expect(parsedV8).toEqual([
      { file: '/assets/app.js', function: 'submitOrder', line: 42, column: 14 },
      { file: 'webpack-internal:///./src/page.tsx', function: 'Object.run', line: 12, column: 3 },
    ]);

    const gecko = [
      'handleClick@https://app.example.com/static/bundle.js?v=1:88:9',
      '@https://app.example.com/static/init.js:3:1',
    ].join('\n');
    const parsedGecko = parseErrorStack(gecko);
    expect(parsedGecko).toEqual([
      { file: '/static/bundle.js', function: 'handleClick', line: 88, column: 8 },
      { file: '/static/init.js', line: 3, column: 0 },
    ]);

    expect(sanitizeFrameFile('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeFrameFile('file:///srv/app/index.js?x=1')).toBe('/srv/app/index.js');
  });

  it('projects traces permissively with PII redaction in standard mode', () => {
    const span: SpanData = {
      trace_id: '11111111111111111111111111111111',
      span_id: '2222222222222222',
      parent_span_id: null,
      trace_state: '',
      name: 'POST /orders',
      kind: 2,
      flags: 1,
      status: { code: 2, message: 'failed for alice@example.com' },
      start_time_unix_nano: '1000',
      end_time_unix_nano: '2000',
      duration_ns: '1000',
      attributes: [
        { key: 'http.route', value: { type: 'string', value: '/orders' } },
        { key: 'secret_key', value: { type: 'string', value: 'top-secret' } },
      ],
      events: [
        {
          time_unix_nano: '1500',
          name: 'cache.miss',
          attributes: [{ key: 'cache.key', value: { type: 'string', value: 'orders:1' } }],
          dropped_attributes_count: 0,
        },
      ],
      links: [],
      dropped_attributes_count: 0,
      dropped_events_count: 0,
      dropped_links_count: 0,
      resource: {
        attributes: [
          { key: 'service.name', value: { type: 'string', value: 'api' } },
          { key: 'deployment.environment.name', value: { type: 'string', value: 'production' } },
          { key: 'service.version', value: { type: 'string', value: '1.2.3' } },
        ],
        dropped_attributes_count: 0,
        schema_url: '',
      },
      scope: {
        name: 'custom-scope',
        version: '1.0.0',
        attributes: [],
        dropped_attributes_count: 0,
        schema_url: '',
      },
    };
    const strict = projectSpan(span, emptyTracePolicy, 'strict');
    expect(strict.name).toBe('span');
    expect(strict.attributes).toEqual([]);

    const standard = projectSpan(span, emptyTracePolicy, 'standard');
    expect(standard.name).toBe('POST /orders');
    expect(standard.status.message).toBe('failed for [REDACTED_EMAIL]');
    expect(standard.attributes).toEqual([
      { key: 'http.route', value: { type: 'string', value: '/orders' } },
      { key: 'secret_key', value: { type: 'string', value: '[REDACTED]' } },
    ]);
    expect(standard.events[0]?.name).toBe('cache.miss');
    expect(standard.scope.name).toBe('custom-scope');
  });

  it('validates structured browser and device EventContext fields and rejects unsafe values', () => {
    const valid = validateEvent({
      id: '00000000-0000-4000-8000-000000000010',
      occurred_at: '2026-12-09T01:00:00.000Z',
      kind: 'event',
      name: 'page_view',
      properties: {},
      context: {
        device_id: 'dev-uuid-123',
        session_id: 'sess-123',
        user_id: 'user-42',
        route: '/checkout',
        platform: 'mobile_web',
        device_type: 'mobile',
        os: 'iOS 18',
        browser: 'Safari 18',
        referrer_host: 'Google.com',
        locale: 'zh-CN',
        viewport: '390x844',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'spring_sale',
        utm_term: 'telemetry',
        utm_content: 'banner_a',
      },
    });
    expect(valid.context).toEqual({
      device_id: 'dev-uuid-123',
      session_id: 'sess-123',
      user_id: 'user-42',
      route: '/checkout',
      platform: 'mobile_web',
      device_type: 'mobile',
      os: 'iOS 18',
      browser: 'Safari 18',
      referrer_host: 'google.com',
      locale: 'zh-CN',
      viewport: '390x844',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'spring_sale',
      utm_term: 'telemetry',
      utm_content: 'banner_a',
    });

    for (const badContext of [
      { device_type: 'watch' },
      { platform: 'BAD SPACE!' },
      { referrer_host: 'https://evil.com/path?token=1' },
      { viewport: '0x900' },
      { locale: 'en_US_bad!' },
    ]) {
      expect(() =>
        validateEvent({
          id: '00000000-0000-4000-8000-000000000011',
          occurred_at: '2026-12-09T01:00:00.000Z',
          kind: 'event',
          name: 'page_view',
          properties: {},
          context: badContext,
        }),
      ).toThrow();
    }

    const parsedProfile = parseProfileMutation({
      schema_version: '1',
      environment: 'production',
      service: 'web',
      user_id: 'u-1',
      device_id: 'd-1',
      set: { plan: 'pro' },
      set_once: { first_utm_source: 'google' },
      increment: { logins: 1 },
      unset: ['legacy'],
    });
    expect(parsedProfile.user_id).toBe('u-1');
    expect(parsedProfile.increment).toEqual({ logins: 1 });
    expect(() => parseProfileMutation({ environment: 'production', user_id: 'u-1' })).toThrow();
    expect(() => parseProfileMutation({ ...parsedProfile, project_key: 'pub_1' })).toThrow();
    expect(
      resolveProfileEndpoint('https://telemetry.example.com/v1/ingest/browser'),
    ).toBeUndefined();
    expect(resolveProfileEndpoint('https://app.example.com/proxy/v1/ingest/server')).toBe(
      'https://app.example.com/proxy/v1/profiles/server',
    );
  });
});

it('refuses malformed browser fields, sensitive user agents and signed-in or automated fingerprints', () => {
  const event = {
    id: crypto.randomUUID(),
    kind: 'event',
    name: 'page_viewed',
    occurred_at: new Date().toISOString(),
    properties: {},
  };
  const browser_fingerprint = 'b'.repeat(64);
  for (const context of [
    { browser_fingerprint, user_id: 'customer' },
    { browser_fingerprint, device_type: 'bot' },
    { browser_fingerprint: 'b'.repeat(63) },
    { user_agent: 'a'.repeat(1025) },
    { user_agent: 'Client test@example.org' },
    { user_agent: 'Browser\nfailed' },
    { browser_version: 'Unknown' },
    { pixel_ratio: 0 },
    { time_zone: 'not a time zone' },
    { screen: '1920x0' },
    { device_memory_gb: -1 },
    { cpu_cores: 0.1 },
    { network_type: '10g' },
    { effective_connection: 'wifi' },
    { browser_language: 'xx?' },
    { os_version: 'x64' },
  ])
    expect(() => validateEvent({ ...event, context })).toThrow('invalid_event');
});
