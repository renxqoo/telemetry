import { utf8Bytes, validateEndpointUrl, type EndpointValidationOptions } from './schema.js';

export interface ParsedDsn {
  endpoint: string;
  credential: string;
  environment: string;
  service: string;
}

export function parseDsn(raw: string, options: { allowLoopbackHttp?: boolean } = {}): ParsedDsn {
  if (typeof raw !== 'string' || utf8Bytes(raw) > 2048 || raw.includes('?') || raw.includes('#'))
    throw new Error('Invalid DSN');
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 32 || code === 92 || code === 127 || (code >= 0x80 && /\s/.test(raw[i]!)))
      throw new Error('Invalid DSN');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid DSN');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.password || !parsed.username)
    throw new Error('Invalid DSN');
  let credential: string;
  try {
    credential = decodeURIComponent(parsed.username);
  } catch {
    throw new Error('Invalid DSN');
  }
  if (
    !credential ||
    credential.includes('\0') ||
    /\s/.test(credential) ||
    utf8Bytes(credential) > 512
  )
    throw new Error('Invalid DSN');
  const origin = `${parsed.protocol}//${parsed.host}`;
  validateEndpointUrl(origin, {
    allowLoopbackHttp: options.allowLoopbackHttp ?? true,
    requireRootPath: true,
  });
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  if (segments.length !== 2) throw new Error('Invalid DSN');
  let environment: string;
  let service: string;
  try {
    environment = decodeURIComponent(segments[0]!);
    service = decodeURIComponent(segments[1]!);
  } catch {
    throw new Error('Invalid DSN');
  }
  if (
    !environment ||
    environment.includes('\0') ||
    utf8Bytes(environment) > 32 ||
    !service ||
    service.includes('\0') ||
    utf8Bytes(service) > 64
  )
    throw new Error('Invalid DSN');
  return {
    endpoint: origin,
    credential,
    environment,
    service,
  };
}

export function resolveIngestEndpoint(
  raw: string,
  suffix: '/v1/ingest/browser' | '/v1/ingest/server',
  options: EndpointValidationOptions = {},
): string {
  const validated = validateEndpointUrl(raw, options);
  if (options.allowRelativeOrigin !== undefined && raw.startsWith('/')) {
    if (raw === '/') return new URL(suffix, options.allowRelativeOrigin).href;
    return validated;
  }
  const parsed = new URL(validated);
  if (parsed.pathname === '' || parsed.pathname === '/') {
    return `${parsed.origin}${suffix}`;
  }
  return validated;
}

export function resolveTracesEndpoint(
  raw: string,
  options: EndpointValidationOptions = {},
): string {
  const validated = validateEndpointUrl(raw, {
    allowLoopbackHttp: options.allowLoopbackHttp ?? true,
  });
  const parsed = new URL(validated);
  if (parsed.pathname === '' || parsed.pathname === '/') {
    return `${parsed.origin}/v1/traces`;
  }
  if (parsed.pathname === '/v1/traces') {
    return `${parsed.origin}/v1/traces`;
  }
  throw new Error('Invalid trace endpoint');
}

export function resolveProfileEndpoint(
  ingestEndpoint: string,
  source: 'browser' | 'server',
): string | undefined {
  try {
    const parsed = new URL(ingestEndpoint);
    const ingestSuffix = `/v1/ingest/${source}`;
    const profileSuffix = `/v1/profiles/${source}`;
    if (parsed.pathname === ingestSuffix) {
      return `${parsed.origin}${profileSuffix}`;
    }
    if (parsed.pathname.endsWith(ingestSuffix)) {
      return `${parsed.origin}${parsed.pathname.slice(0, -ingestSuffix.length)}${profileSuffix}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
