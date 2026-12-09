import { gunzipSync } from 'node:zlib';

export function decodeWireBody(init: RequestInit | undefined): string {
  const headers = new Headers(init?.headers);
  const body = init?.body;
  if (headers.get('content-encoding') === 'gzip') {
    if (!(body instanceof Uint8Array)) throw new Error('Expected gzipped Uint8Array body');
    return gunzipSync(body).toString('utf8');
  }
  if (typeof body !== 'string') throw new Error('Expected JSON string');
  return body;
}
