import type { HttpApplication } from '../http.js';

export interface InjectRequest {
  method?: string;
  url: string;
  headers?: Record<string, string | string[] | undefined>;
  payload?: unknown;
  remoteAddress?: string;
}

export interface InjectResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  rawPayload: Buffer;
  json<T = any>(): T;
}

export async function inject(app: HttpApplication, options: InjectRequest): Promise<InjectResult> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers();
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
  }
  let body: BodyInit | undefined;
  if (options.payload !== undefined && method !== 'GET' && method !== 'HEAD') {
    if (typeof options.payload === 'string') {
      body = options.payload;
    } else if (options.payload instanceof Uint8Array) {
      body = new Uint8Array(options.payload);
    } else {
      body = JSON.stringify(options.payload);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
  }
  const url = options.url.startsWith('http')
    ? options.url
    : `http://localhost${options.url.startsWith('/') ? options.url : `/${options.url}`}`;
  const request = new Request(url, { method, headers, body });
  const response = await app.fetch(request, {
    remoteAddress: options.remoteAddress ?? '127.0.0.1',
  });
  const rawPayload = Buffer.from(await response.arrayBuffer());
  const text = rawPayload.toString('utf8');
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    outHeaders[key.toLowerCase()] = value;
  });
  return {
    statusCode: response.status,
    headers: outHeaders,
    body: text,
    rawPayload,
    json<T = any>() {
      return JSON.parse(text) as T;
    },
  };
}
