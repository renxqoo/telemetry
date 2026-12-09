import type { Hono } from 'hono';
import { utf8Bytes } from '../../protocol/src/index.js';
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

export const jsonContentTypePattern = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const peerIpMap = new WeakMap<Request, string>();
const requestIdMap = new WeakMap<Request, string>();

export function setRequestRemoteAddress(request: Request, address: string | undefined): void {
  if (address) peerIpMap.set(request, address);
}

export function getRequestRemoteAddress(request: Request): string | undefined {
  return peerIpMap.get(request);
}

export function setRequestId(request: Request, id: string): void {
  requestIdMap.set(request, id);
}

export function getRequestId(request: Request): string {
  return requestIdMap.get(request) ?? '';
}

export function extractRemoteAddress(request: Request, env: unknown): string | undefined {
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
  let rejectRace!: (error: Error) => void;
  const abortRace = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });
  abortRace.catch(() => undefined);
  const cancelReader = () => {
    if (cancelled || finished) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    if (!failed) failed = new HttpError('storage_unavailable');
    rejectRace(failed);
    cancelReader();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (bodyTimeoutMs > 0) {
    timer = setTimeout(() => {
      if (!failed) failed = new HttpError('storage_unavailable');
      onBodyTimeout?.();
      rejectRace(failed);
      cancelReader();
    }, bodyTimeoutMs);
  }
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), abortRace]);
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

export async function readJsonBody(
  request: Request,
  maxBytes: number,
  bodyTimeoutMs: number,
  signal: AbortSignal,
  onBodyTimeout?: () => void,
): Promise<unknown> {
  if (!jsonContentTypePattern.test(request.headers.get('content-type') ?? ''))
    throw new HttpError('invalid_request');
  const raw = await readBoundedBody(request, maxBytes, bodyTimeoutMs, signal, onBodyTimeout);
  try {
    return JSON.parse(utf8Decoder.decode(raw));
  } catch {
    throw new HttpError('invalid_request');
  }
}

export function createBunHttpServer(
  app: Hono,
  fetchHandler: (request: Request, env?: unknown) => Response | Promise<Response>,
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
  let closeHookPromise: Promise<void> | undefined;

  function runOnClose(): Promise<void> {
    closeHookPromise ??= Promise.resolve(options.onClose?.());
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
    fetch: fetchHandler,
    request(input, requestInit, env) {
      const req =
        input instanceof Request
          ? requestInit
            ? new Request(input, requestInit)
            : input
          : new Request(
              typeof input === 'string' && input.startsWith('/')
                ? `http://localhost${input}`
                : input,
              requestInit,
            );
      return fetchHandler(req, env);
    },
    async listen(listenOptions) {
      const bun = (globalThis as { Bun?: BunGlobal }).Bun;
      if (!bun?.serve) throw new Error('Bun.serve runtime is required');
      closed = false;
      closeHookPromise = undefined;
      const hostname = listenOptions.host ?? '127.0.0.1';
      server = bun.serve({
        hostname,
        port: listenOptions.port,
        development: false,
        maxRequestBodySize: options.maxRequestBodySize,
        idleTimeout: Math.max(1, Math.min(255, Math.ceil(options.keepAliveMs / 1000))),
        fetch: (request, srv) => fetchHandler(request, srv),
      });
      const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
      return `http://${host}:${server.port}`;
    },
    async close() {
      closed = true;
      cancelIdleSweep();
      const activeServer = server;
      if (activeServer) {
        activeServer.closeIdleConnections();
        try {
          await activeServer.stop(false);
        } finally {
          if (server === activeServer) server = undefined;
        }
      }
      await runOnClose();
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
