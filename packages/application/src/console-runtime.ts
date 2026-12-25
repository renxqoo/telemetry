import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import { z } from 'zod';

const probe = z.strictObject({
  name: z.string().min(1).max(64),
  role: z.enum(['collector', 'query', 'worker']),
  url: z.url({ protocol: /^https?$/ }).refine((v) => new URL(v).origin === v),
});
export interface OidcProviderOptions {
  provider: string;
  authorizationUrl: string;
  clientId: string;
  redirectUri: string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<{ subject: string; nonce: string }>;
}
export interface ConsoleOptions {
  origin: string;
  source: 'database' | 'file';
  probes?: z.infer<typeof probe>[];
  bundle?: string;
  oidc?: OidcProviderOptions;
}
export function consoleOptions(
  env: Record<string, string | undefined>,
  source: ConsoleOptions['source'],
): ConsoleOptions | undefined {
  const origin = env.TELEMETRY_CONSOLE_ORIGIN;
  if (!origin) return;
  const probes = z
    .array(probe)
    .max(24)
    .parse(JSON.parse(env.TELEMETRY_CONSOLE_PROBES ?? '[]'));
  return {
    origin,
    source,
    probes,
    bundle: import.meta.url.endsWith('/apps/query-api/src/main.js')
      ? fileURLToPath(new URL('../../admin/bundle.json', import.meta.url))
      : 'dist/apps/admin/bundle.json',
  };
}
export function registerAssets(app: Hono, options: ConsoleOptions) {
  const url = new URL(options.origin);
  if (
    url.origin !== options.origin ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('Expected HTTPS console origin or local HTTP origin');
  if (!options.bundle) return;
  const resources = new Map(
    Object.entries(JSON.parse(readFileSync(options.bundle, 'utf8')) as Record<string, string>).map(
      ([key, body]) => [key, Buffer.from(body, 'base64')] as const,
    ),
  );
  if (!resources.has('index.html')) throw new Error('Missing admin build');
  app.get('/admin', (c) => c.redirect('/admin/'));
  app.get('/admin/*', (c) => {
    const path = c.req.path.slice(7) || 'index.html';
    const file = resources.get(path);
    if (!file) return c.notFound();
    const type = path.endsWith('.js')
      ? 'text/javascript'
      : path.endsWith('.css')
        ? 'text/css'
        : path === 'index.html'
          ? 'text/html'
          : 'text/plain';
    return new Response(new Uint8Array(file), {
      headers: {
        'content-type': type + '; charset=utf-8',
        'content-security-policy':
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      },
    });
  });
}
export async function health(options: ConsoleOptions, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(1800);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return {
    checked_at: new Date().toISOString(),
    instances: await Promise.all(
      (options.probes ?? []).map(async ({ name, role, url }) => {
        async function check(path: string) {
          try {
            const response = await fetch(url + '/' + path, { signal: stop, redirect: 'error' });
            if (!response.ok || path !== 'metrics') {
              await response.body?.cancel();
              return response.ok;
            }
            const reader = response.body?.getReader();
            if (!reader) return false;
            const decoder = new TextDecoder();
            let raw = '';
            while (raw.length <= 262144) {
              const chunk = await reader.read();
              if (chunk.done) break;
              raw += decoder.decode(chunk.value, { stream: true });
            }
            await reader.cancel();
            return raw
              .split('\n')
              .flatMap((line) => {
                const match = /^(telemetry_[a-zA-Z0-9_:]+)(\{[^}]*\})?\s+([-0-9.eE+]+)$/.exec(line);
                return match &&
                  Number.isFinite(Number(match[3])) &&
                  match[1] !== 'telemetry_config_info'
                  ? [{ metric: match[1], labels: match[2] ?? '', value: Number(match[3]) }]
                  : [];
              })
              .slice(0, 250);
          } catch {
            return false;
          }
        }
        const [live, ready, metrics] = await Promise.all(['live', 'ready', 'metrics'].map(check));
        const revision = Array.isArray(metrics)
          ? metrics.find((row) => row.metric === 'telemetry_config_revision')?.value
          : null;
        return { name, role, live, ready, metrics, revision };
      }),
    ),
  };
}
