import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { clipUtf8 } from '../../protocol/src/index.js';
import type { Configuration } from './config.js';

export interface GeoInfo {
  country?: string;
  region?: string;
  city?: string;
}

export type GeoResolver = (ip: string) => GeoInfo | null | undefined;

const countryPattern = /^[A-Z]{2}$/;
const invalidCountries = new Set(['XX', 'T1']);
const mmdbMetadataMarker = Buffer.from([
  0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d,
]);
const maxMmdbBytes = 256 * 1024 * 1024;
const safeReadFlags =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += value[i]!;
  }
  return out;
}

export function sanitizeCountry(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toUpperCase();
  if (!countryPattern.test(normalized) || invalidCountries.has(normalized)) return undefined;
  return normalized;
}

export function sanitizeGeoLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let text = raw.trim();
  if (!text) return undefined;
  if (text.includes('%')) {
    try {
      text = decodeURIComponent(text);
    } catch {
      void 0;
    }
  }
  const clean = stripControlChars(text).replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  const clipped = clipUtf8(clean, 64).value;
  return clipped || undefined;
}

export function sanitizeGeoInfo(raw: GeoInfo | null | undefined): GeoInfo | undefined {
  if (!raw) return undefined;
  const country = sanitizeCountry(raw.country);
  const region = sanitizeGeoLabel(raw.region);
  const city = sanitizeGeoLabel(raw.city);
  if (!country && !region && !city) return undefined;
  return {
    ...(country ? { country } : {}),
    ...(region ? { region } : {}),
    ...(city ? { city } : {}),
  };
}

function readHeader(headers: IncomingHttpHeaders, names: readonly string[]): string | undefined {
  for (const name of names) {
    const raw = headers[name];
    if (typeof raw === 'string' && raw.trim()) return raw;
    if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) return raw[0];
  }
  return undefined;
}

export function extractGeoFromHeaders(headers: IncomingHttpHeaders): GeoInfo | undefined {
  const country = readHeader(headers, [
    'cf-ipcountry',
    'x-vercel-ip-country',
    'cloudfront-viewer-country',
    'x-geo-country',
  ]);
  const region = readHeader(headers, [
    'x-vercel-ip-country-region',
    'cloudfront-viewer-country-region',
    'cf-region-code',
    'cf-region',
    'x-geo-region',
  ]);
  const city = readHeader(headers, [
    'x-vercel-ip-city',
    'cloudfront-viewer-city',
    'cf-ipcity',
    'x-geo-city',
  ]);
  return sanitizeGeoInfo({ country, region, city });
}

function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zoneIdx = text.indexOf('%');
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(text)) text = text.slice(7);
  return isIP(text) !== 0 ? text : undefined;
}

function ipv4ToBytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function ipv6ToBytes(ip: string): Uint8Array | null {
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToBytes(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const n = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null;
    out[i * 2] = (n >> 8) & 0xff;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

function ipToBigInt(ip: string): { version: 4 | 6; value: bigint } | null {
  const version = isIP(ip);
  if (version === 4) {
    const bytes = ipv4ToBytes(ip);
    if (!bytes) return null;
    let v = 0n;
    for (let i = 0; i < 4; i += 1) v = (v << 8n) | BigInt(bytes[i]!);
    return { version: 4, value: v };
  }
  if (version === 6) {
    const bytes = ipv6ToBytes(ip);
    if (!bytes) return null;
    let v = 0n;
    for (let i = 0; i < 16; i += 1) v = (v << 8n) | BigInt(bytes[i]!);
    return { version: 6, value: v };
  }
  return null;
}

function matchesCidr(
  peer: { version: 4 | 6; value: bigint },
  networkIp: string,
  prefix: number,
): boolean {
  const net = ipToBigInt(networkIp);
  if (!net || net.version !== peer.version) return false;
  const bits = peer.version === 4 ? 32 : 128;
  if (prefix < 0 || prefix > bits) return false;
  if (prefix === 0) return true;
  const shift = BigInt(bits - prefix);
  return peer.value >> shift === net.value >> shift;
}

export function isTrustedProxyPeer(
  remoteAddress: string | undefined,
  trustedProxies: readonly string[],
): boolean {
  if (!trustedProxies.length) return false;
  const normalized = normalizeIp(remoteAddress);
  if (!normalized) return false;
  const peer = ipToBigInt(normalized);
  if (!peer) return false;
  for (const rule of trustedProxies) {
    if (rule === 'loopback') {
      if (matchesCidr(peer, '127.0.0.0', 8) || matchesCidr(peer, '::1', 128)) return true;
      continue;
    }
    if (rule === 'linklocal') {
      if (matchesCidr(peer, '169.254.0.0', 16) || matchesCidr(peer, 'fe80::', 10)) return true;
      continue;
    }
    if (rule === 'uniquelocal') {
      if (
        matchesCidr(peer, '10.0.0.0', 8) ||
        matchesCidr(peer, '172.16.0.0', 12) ||
        matchesCidr(peer, '192.168.0.0', 16) ||
        matchesCidr(peer, 'fc00::', 7)
      )
        return true;
      continue;
    }
    const slash = rule.indexOf('/');
    if (slash > 0) {
      const addr = normalizeIp(rule.slice(0, slash));
      const prefix = Number(rule.slice(slash + 1));
      if (addr && Number.isInteger(prefix) && matchesCidr(peer, addr, prefix)) return true;
    } else {
      const addr = normalizeIp(rule);
      if (addr) {
        const bits = isIP(addr) === 4 ? 32 : 128;
        if (matchesCidr(peer, addr, bits)) return true;
      }
    }
  }
  return false;
}

function findLastMarker(buf: Buffer, marker: Buffer): number {
  const minOffset = Math.max(0, buf.length - 128 * 1024);
  for (let i = buf.length - marker.length; i >= minOffset; i -= 1) {
    let matched = true;
    for (let j = 0; j < marker.length; j += 1) {
      if (buf[i + j] !== marker[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function decodeMmdbValue(
  buf: Buffer,
  offset: number,
  baseOffset: number,
  depth: number,
): { value: unknown; next: number } {
  if (depth > 32 || offset < 0 || offset >= buf.length) throw new Error('Invalid MMDB offset');
  const ctrl = buf[offset]!;
  let type = ctrl >> 5;
  if (type === 1) {
    const size = (ctrl >> 3) & 0x03;
    const v = ctrl & 0x07;
    let ptr = 0;
    let next = offset + 1;
    if (size === 0) {
      ptr = (v << 8) | buf[offset + 1]!;
      next = offset + 2;
    } else if (size === 1) {
      ptr = ((v << 16) | (buf[offset + 1]! << 8) | buf[offset + 2]!) + 2048;
      next = offset + 3;
    } else if (size === 2) {
      ptr =
        (((v << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>>
          0) +
        526336;
      next = offset + 4;
    } else {
      ptr = buf.readUInt32BE(offset + 1);
      next = offset + 5;
    }
    const target = decodeMmdbValue(buf, baseOffset + ptr, baseOffset, depth + 1);
    return { value: target.value, next };
  }

  let cursor = offset + 1;
  if (type === 0) {
    type = buf[cursor]! + 7;
    cursor += 1;
  }

  let size = ctrl & 0x1f;
  if (size === 29) {
    size = 29 + buf[cursor]!;
    cursor += 1;
  } else if (size === 30) {
    size = 285 + ((buf[cursor]! << 8) | buf[cursor + 1]!);
    cursor += 2;
  } else if (size === 31) {
    size = 65821 + ((buf[cursor]! << 16) | (buf[cursor + 1]! << 8) | buf[cursor + 2]!);
    cursor += 3;
  }

  if (type === 2) {
    return {
      value: buf.subarray(cursor, cursor + size).toString('utf8'),
      next: cursor + size,
    };
  }
  if (type === 3) {
    return { value: buf.readDoubleBE(cursor), next: cursor + size };
  }
  if (type === 4) {
    return { value: buf.subarray(cursor, cursor + size), next: cursor + size };
  }
  if (type === 5 || type === 6 || type === 9 || type === 10) {
    let val = 0n;
    for (let i = 0; i < size; i += 1) val = (val << 8n) | BigInt(buf[cursor + i]!);
    return {
      value: size <= 6 ? Number(val) : val,
      next: cursor + size,
    };
  }
  if (type === 8) {
    if (size === 0) return { value: 0, next: cursor };
    let val = 0;
    for (let i = 0; i < size; i += 1) val = (val << 8) | buf[cursor + i]!;
    return { value: val | 0, next: cursor + size };
  }
  if (type === 7) {
    const obj: Record<string, unknown> = {};
    let pos = cursor;
    for (let i = 0; i < size; i += 1) {
      const k = decodeMmdbValue(buf, pos, baseOffset, depth + 1);
      pos = k.next;
      const v = decodeMmdbValue(buf, pos, baseOffset, depth + 1);
      pos = v.next;
      if (typeof k.value === 'string') obj[k.value] = v.value;
    }
    return { value: obj, next: pos };
  }
  if (type === 11) {
    const arr: unknown[] = [];
    let pos = cursor;
    for (let i = 0; i < size; i += 1) {
      const item = decodeMmdbValue(buf, pos, baseOffset, depth + 1);
      arr.push(item.value);
      pos = item.next;
    }
    return { value: arr, next: pos };
  }
  if (type === 14) {
    return { value: size !== 0, next: cursor };
  }
  if (type === 15) {
    return { value: buf.readFloatBE(cursor), next: cursor + size };
  }
  throw new Error(`Unsupported MMDB data type ${type}`);
}

function readEnglishName(node: unknown): string | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const names = (node as Record<string, unknown>).names;
  if (!names || typeof names !== 'object') return undefined;
  const en = (names as Record<string, unknown>).en;
  return typeof en === 'string' ? en : undefined;
}

function extractMmdbGeo(record: unknown): GeoInfo | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const rec = record as Record<string, unknown>;
  const countryObj =
    (rec.country as Record<string, unknown> | undefined) ??
    (rec.registered_country as Record<string, unknown> | undefined);
  const country = typeof countryObj?.iso_code === 'string' ? countryObj.iso_code : undefined;

  let region: string | undefined;
  if (Array.isArray(rec.subdivisions) && rec.subdivisions.length > 0) {
    const first = rec.subdivisions[0] as Record<string, unknown> | undefined;
    if (typeof first?.iso_code === 'string' && first.iso_code.trim()) {
      region = first.iso_code;
    } else {
      region = readEnglishName(first);
    }
  }
  const city = readEnglishName(rec.city);
  return sanitizeGeoInfo({ country, region, city });
}

export function createMmdbGeoResolver(input: Uint8Array): GeoResolver {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const markerIndex = findLastMarker(buf, mmdbMetadataMarker);
  if (markerIndex < 0) throw new Error('Invalid MMDB file: missing metadata marker');
  const metaStart = markerIndex + mmdbMetadataMarker.length;
  const metaRaw = decodeMmdbValue(buf, metaStart, metaStart, 0).value;
  if (!metaRaw || typeof metaRaw !== 'object') throw new Error('Invalid MMDB metadata');
  const meta = metaRaw as Record<string, unknown>;
  const nodeCount = Number(meta.node_count);
  const recordSize = Number(meta.record_size);
  const ipVersion = Number(meta.ip_version);
  if (
    !Number.isInteger(nodeCount) ||
    nodeCount < 1 ||
    (recordSize !== 24 && recordSize !== 28 && recordSize !== 32) ||
    (ipVersion !== 4 && ipVersion !== 6)
  ) {
    throw new Error('Invalid MMDB metadata values');
  }
  const nodeByteSize = (recordSize * 2) / 8;
  const searchTreeSize = nodeCount * nodeByteSize;
  const dataSectionStart = searchTreeSize + 16;
  if (dataSectionStart > markerIndex) throw new Error('Truncated MMDB file');

  function readNode(nodeNumber: number, bit: number): number {
    const base = nodeNumber * nodeByteSize;
    if (recordSize === 24) {
      const off = base + (bit === 0 ? 0 : 3);
      return (buf[off]! << 16) | (buf[off + 1]! << 8) | buf[off + 2]!;
    }
    if (recordSize === 28) {
      const mid = buf[base + 3]!;
      if (bit === 0) {
        return (
          (((mid >> 4) << 24) | (buf[base]! << 16) | (buf[base + 1]! << 8) | buf[base + 2]!) >>> 0
        );
      }
      return (
        (((mid & 0x0f) << 24) | (buf[base + 4]! << 16) | (buf[base + 5]! << 8) | buf[base + 6]!) >>>
        0
      );
    }
    return buf.readUInt32BE(base + (bit === 0 ? 0 : 4));
  }

  let ipv4StartNode = 0;
  if (ipVersion === 6) {
    for (let i = 0; i < 96 && ipv4StartNode < nodeCount; i += 1) {
      ipv4StartNode = readNode(ipv4StartNode, 0);
    }
  }

  return function resolveIp(rawIp: string): GeoInfo | undefined {
    const ip = normalizeIp(rawIp);
    if (!ip) return undefined;
    const version = isIP(ip);
    let bytes: Uint8Array | null;
    let node = 0;
    if (version === 4) {
      bytes = ipv4ToBytes(ip);
      node = ipv4StartNode;
    } else if (version === 6) {
      if (ipVersion === 4) return undefined;
      bytes = ipv6ToBytes(ip);
      node = 0;
    } else {
      return undefined;
    }
    if (!bytes) return undefined;

    for (let byteIdx = 0; byteIdx < bytes.length; byteIdx += 1) {
      const b = bytes[byteIdx]!;
      for (let bitIdx = 7; bitIdx >= 0; bitIdx -= 1) {
        if (node >= nodeCount) break;
        const bit = (b >> bitIdx) & 1;
        node = readNode(node, bit);
      }
      if (node >= nodeCount) break;
    }
    if (node <= nodeCount) return undefined;
    const dataOffset = node - nodeCount - 16;
    if (dataOffset < 0 || dataSectionStart + dataOffset >= markerIndex) return undefined;
    try {
      const decoded = decodeMmdbValue(
        buf,
        dataSectionStart + dataOffset,
        dataSectionStart,
        0,
      ).value;
      return extractMmdbGeo(decoded);
    } catch {
      return undefined;
    }
  };
}

export async function loadMmdbGeoResolver(filePath: string): Promise<GeoResolver> {
  const handle = await open(filePath, safeReadFlags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 32 || info.size > maxMmdbBytes) {
      throw new Error('GeoIP MMDB file must be a regular file up to 256 MiB');
    }
    const content = await handle.readFile();
    return createMmdbGeoResolver(content);
  } finally {
    await handle.close();
  }
}

export function resolveClientIp(
  request: {
    headers: IncomingHttpHeaders;
    ip?: string;
    raw?: { socket?: { remoteAddress?: string } | null };
  },
  configuration: Configuration,
): string | undefined {
  const remoteAddress = normalizeIp(request.raw?.socket?.remoteAddress);
  const trustedProxy = isTrustedProxyPeer(remoteAddress, configuration.trusted_proxies);
  if (trustedProxy) {
    const forwarded = readHeader(request.headers, ['x-forwarded-for']);
    if (forwarded) {
      const hops: string[] = [];
      for (const part of forwarded.split(',')) {
        const parsed = normalizeIp(part);
        if (parsed) hops.push(parsed);
      }
      if (hops.length > 0) {
        for (let i = hops.length - 1; i >= 0; i -= 1) {
          const hop = hops[i]!;
          if (!isTrustedProxyPeer(hop, configuration.trusted_proxies)) return hop;
        }
        return hops[0];
      }
    }
    const edgeIp = normalizeIp(readHeader(request.headers, ['cf-connecting-ip', 'x-real-ip']));
    if (edgeIp) return edgeIp;
    return normalizeIp(request.ip) ?? remoteAddress;
  }
  return remoteAddress ?? normalizeIp(request.ip);
}

export function resolveRequestGeo(
  request: {
    headers: IncomingHttpHeaders;
    ip?: string;
    raw?: { socket?: { remoteAddress?: string } | null };
  },
  configuration: Configuration,
  geoResolver?: GeoResolver,
): GeoInfo | undefined {
  const remoteAddress = request.raw?.socket?.remoteAddress;
  const trustedProxy = isTrustedProxyPeer(remoteAddress, configuration.trusted_proxies);
  const fromHeaders = trustedProxy ? extractGeoFromHeaders(request.headers) : undefined;
  let fromResolver: GeoInfo | undefined;
  if (geoResolver && (!fromHeaders?.country || !fromHeaders.region || !fromHeaders.city)) {
    const clientIp = resolveClientIp(request, configuration);
    if (clientIp) {
      try {
        fromResolver = sanitizeGeoInfo(geoResolver(clientIp));
      } catch {
        fromResolver = undefined;
      }
    }
  }
  const country = fromHeaders?.country ?? fromResolver?.country;
  const region = fromHeaders?.region ?? fromResolver?.region;
  const city = fromHeaders?.city ?? fromResolver?.city;
  if (!country && !region && !city) return undefined;
  return {
    ...(country ? { country } : {}),
    ...(region ? { region } : {}),
    ...(city ? { city } : {}),
  };
}
