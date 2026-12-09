import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { Hono } from 'hono';
import { utf8Bytes } from '../../protocol/src/index.js';
import type { OperationOptions } from '../../storage-contract/src/index.js';
import { HttpError } from './errors.js';

export interface ListenOptions {
  host?: string;
  port: number;
}

export interface HttpApplication {
  readonly app: Hono;
  readonly fetch: (request: Request, env?: unknown) => Response | Promise<Response>;
  request(
    input: RequestInfo | URL,
    requestInit?: RequestInit,
    env?: unknown,
  ): Response | Promise<Response>;
  listen(options: ListenOptions): Promise<string>;
  close(): Promise<void>;
  forceClose(): void;
}

export interface BunSocketAddress {
  address: string;
  family: string;
  port: number;
}

export interface BunServerInstance {
  readonly port: number;
  readonly url: URL;
  stop(closeActiveConnections?: boolean): Promise<void>;
  closeIdleConnections(): void;
  requestIP(request: Request): BunSocketAddress | null;
  timeout(request: Request, seconds: number): void;
}

interface BunGlobal {
  serve(options: {
    hostname?: string;
    port: number;
    development?: boolean;
    maxRequestBodySize?: number;
    idleTimeout?: number;
    fetch(request: Request, server: BunServerInstance): Response | Promise<Response>;
  }): BunServerInstance;
}

const unzip = promisify(gunzip);
const jsonContentTypePattern = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const requestMetadata = new WeakMap<Request, { id: string; address?: string }>();

export function prepareRequest(input: Request, env: unknown): Request {
  const request = requestMetadata.has(input) ? new Request(input) : input;
  requestMetadata.set(request, { id: randomUUID(), address: extractRemoteAddress(input, env) });
  return request;
}

export function getRequestRemoteAddress(request: Request): string | undefined {
  return requestMetadata.get(request)?.address;
}

export function getRequestId(request: Request): string {
  return requestMetadata.get(request)!.id;
}

function extractRemoteAddress(request: Request, env: unknown): string | undefined {
  if (env && typeof env === 'object') {
    if ('requestIP' in env && typeof (env as { requestIP?: unknown }).requestIP === 'function') {
      return (env as BunServerInstance).requestIP(request)?.address;
    }
    if (
      'remoteAddress' in env &&
      typeof (env as { remoteAddress?: unknown }).remoteAddress === 'string'
    ) {
      return (env as { remoteAddress: string }).remoteAddress;
    }
  }
  return undefined;
}

export function requestPathWithQuery(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) return url.startsWith('/') ? url : `/${url}`;
  const pathStart = url.indexOf('/', schemeEnd + 3);
  return pathStart === -1 ? '/' : url.slice(pathStart);
}

export function parseQueryStrings(url: string, allowed: Set<string>): Record<string, string> {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return {};
  const result: Record<string, string> = {};
  const params = new URLSearchParams(url.slice(queryStart + 1));
  for (const [key, value] of params) {
    if (
      Object.hasOwn(result, key) ||
      !allowed.has(key) ||
      !value ||
      value.includes('\0') ||
      utf8Bytes(value) > (key === 'cursor' ? 8192 : 256)
    )
      throw new HttpError('invalid_request');
    result[key] = value;
  }
  return result;
}

export function queryParam(url: string, key: string): string | undefined {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return undefined;
  const params = new URLSearchParams(url.slice(queryStart + 1));
  const values = params.getAll(key);
  if (values.length === 0) return undefined;
  if (values.length > 1) throw new HttpError('invalid_request');
  const val = values[0]!;
  if (!val || val.includes('\0') || utf8Bytes(val) > 8192) throw new HttpError('invalid_request');
  return val;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

export async function readBoundedBody(
  request: Request,
  maxBytes: number,
  bodyTimeoutMs: number,
  signal: AbortSignal,
  onBodyTimeout?: () => void,
): Promise<Buffer> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      void request.body?.cancel().catch(() => undefined);
      throw new HttpError('payload_too_large');
    }
  }
  if (!request.body) return Buffer.alloc(0);
  if (signal.aborted) {
    void request.body.cancel().catch(() => undefined);
    throw new HttpError('storage_unavailable');
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  let cancelled = false;
  let failed: HttpError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelReader = () => {
    if (cancelled || finished) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    if (!failed) failed = new HttpError('storage_unavailable');
    cancelReader();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (bodyTimeoutMs > 0) {
    timer = setTimeout(() => {
      if (!failed) failed = new HttpError('storage_unavailable');
      onBodyTimeout?.();
      cancelReader();
    }, bodyTimeoutMs);
  }
  try {
    for (;;) {
      const part = await reader.read();
      if (failed) throw failed;
      if (signal.aborted) throw new HttpError('storage_unavailable');
      if (part.done) {
        finished = true;
        break;
      }
      const chunk = part.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        cancelReader();
        throw new HttpError('payload_too_large');
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError('storage_unavailable');
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    cancelReader();
    reader.releaseLock();
  }
  if (chunks.length === 0) return Buffer.alloc(0);
  if (chunks.length === 1) {
    const only = chunks[0]!;
    return Buffer.from(only.buffer, only.byteOffset, only.byteLength);
  }
  return Buffer.concat(chunks, total);
}

export function requireJsonContentType(request: Request): void {
  if (!jsonContentTypePattern.test(request.headers.get('content-type') ?? ''))
    throw new HttpError('invalid_request');
}

export function parseContentEncoding(request: Request): 'gzip' | undefined {
  const encoding = request.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding === undefined || encoding === 'identity') return undefined;
  if (encoding === 'gzip') return encoding;
  throw new HttpError('unsupported_media');
}

export async function inflateGzip(
  body: Buffer,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  let inflated: Buffer;
  try {
    inflated = await unzip(body, { maxOutputLength: maxBytes });
  } catch (error) {
    throw new HttpError(
      (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
        ? 'payload_too_large'
        : 'invalid_request',
    );
  }
  if (signal.aborted) throw new HttpError('storage_unavailable');
  return inflated;
}

export function parseJsonBody(raw: Buffer): unknown {
  try {
    return JSON.parse(utf8Decoder.decode(raw));
  } catch {
    throw new HttpError('invalid_request');
  }
}

export async function withOperationDeadline<T>(
  timeoutMs: number,
  work: (operation: OperationOptions) => Promise<T>,
  parent?: AbortSignal,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const deadlineAtMs = Date.now() + timeoutMs;
  const timer = setTimeout(abort, timeoutMs);
  let onAbort!: () => void;
  const expired = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new HttpError('storage_unavailable'));
  });
  signal.addEventListener('abort', onAbort, { once: true });
  parent?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      expired,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work({ signal, deadlineAtMs });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    parent?.removeEventListener('abort', abort);
  }
}

export function createBunHttpServer(
  app: Hono,
  options: {
    maxRequestBodySize: number;
    keepAliveMs: number;
    onClose?: () => Promise<void> | void;
    isIdle?: () => boolean;
  },
): {
  httpApp: HttpApplication;
  scheduleIdleSweep(): void;
  cancelIdleSweep(): void;
  closeIdleSockets(): void;
} {
  let server: BunServerInstance | undefined;
  let idleSweepTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let closeHookPromise: Promise<void> | undefined;

  function runOnClose(): Promise<void> {
    closeHookPromise ??= Promise.resolve().then(options.onClose);
    return closeHookPromise;
  }

  function cancelIdleSweep(): void {
    if (idleSweepTimer) {
      clearTimeout(idleSweepTimer);
      idleSweepTimer = undefined;
    }
  }

  function scheduleIdleSweep(): void {
    if (closed || !server) return;
    cancelIdleSweep();
    idleSweepTimer = setTimeout(() => {
      idleSweepTimer = undefined;
      if (server && (!options.isIdle || options.isIdle())) {
        server.closeIdleConnections();
      }
    }, options.keepAliveMs);
    idleSweepTimer.unref?.();
  }

  function closeIdleSockets(): void {
    cancelIdleSweep();
    server?.closeIdleConnections();
  }

  const httpApp: HttpApplication = {
    app,
    fetch: app.fetch,
    request: app.request,
    async listen(listenOptions) {
      if (closed) throw new Error('HTTP application is closed');
      if (server) throw new Error('HTTP application is already listening');
      const bun = (globalThis as { Bun?: BunGlobal }).Bun;
      if (!bun?.serve) throw new Error('Bun.serve runtime is required');
      const hostname = listenOptions.host ?? '127.0.0.1';
      const idleTimeout = Math.max(1, Math.min(255, Math.ceil(options.keepAliveMs / 1000)));
      server = bun.serve({
        hostname,
        port: listenOptions.port,
        development: false,
        maxRequestBodySize: options.maxRequestBodySize,
        idleTimeout,
        async fetch(request, srv) {
          srv.timeout(request, 0);
          try {
            return await app.fetch(request, srv);
          } finally {
            if (!request.signal.aborted) srv.timeout(request, idleTimeout);
          }
        },
      });
      const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
      return `http://${host}:${server.port}`;
    },
    close() {
      closed = true;
      cancelIdleSweep();
      closePromise ??= (async () => {
        try {
          await server?.stop();
        } finally {
          server = undefined;
          await runOnClose();
        }
      })();
      return closePromise;
    },
    forceClose() {
      closed = true;
      cancelIdleSweep();
      const activeServer = server;
      server = undefined;
      if (activeServer) {
        void activeServer.stop(true).catch(() => undefined);
      }
      void runOnClose().catch(() => undefined);
    },
  };

  return { httpApp, scheduleIdleSweep, cancelIdleSweep, closeIdleSockets };
}
