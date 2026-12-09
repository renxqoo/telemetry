import { isIP } from 'node:net';

export function ipv4ToBytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i]!;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

export function ipv6ToBytes(ip: string): Uint8Array | null {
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
    const g = groups[i]!;
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = Number.parseInt(g, 16);
    out[i * 2] = (n >> 8) & 0xff;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

function isIpv4MappedV6Bytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function bytesToIpv4(bytes: Uint8Array, offset = 0): string {
  return `${bytes[offset]!}.${bytes[offset + 1]!}.${bytes[offset + 2]!}.${bytes[offset + 3]!}`;
}

export function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zoneIdx = text.indexOf('%');
  if (zoneIdx >= 0) text = text.slice(0, zoneIdx);
  const ver = isIP(text);
  if (ver === 4) return text;
  if (ver === 6) {
    const bytes = ipv6ToBytes(text);
    if (!bytes) return undefined;
    if (isIpv4MappedV6Bytes(bytes)) return bytesToIpv4(bytes, 12);
    return text.toLowerCase();
  }
  return undefined;
}

export function ipToBigInt(ip: string): { version: 4 | 6; value: bigint } | null {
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

export function matchesCidr(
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

function isPrivateOrReservedIpv4Bytes(bytes: Uint8Array, offset = 0): boolean {
  const a = bytes[offset]!;
  const b = bytes[offset + 1]!;
  const c = bytes[offset + 2]!;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6Bytes(bytes: Uint8Array): boolean {
  let first12Zero = true;
  for (let i = 0; i < 12; i += 1) {
    if (bytes[i] !== 0) {
      first12Zero = false;
      break;
    }
  }
  if (first12Zero) return true;
  if (isIpv4MappedV6Bytes(bytes)) return isPrivateOrReservedIpv4Bytes(bytes, 12);
  let first8Zero = true;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== 0) {
      first8Zero = false;
      break;
    }
  }
  if (first8Zero && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
    return isPrivateOrReservedIpv4Bytes(bytes, 12);
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    if (bytes[4] === 0x00 && bytes[5] === 0x01) return true;
    let midZero = true;
    for (let i = 4; i < 12; i += 1) {
      if (bytes[i] !== 0) {
        midZero = false;
        break;
      }
    }
    if (midZero) return true;
  }
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes[2] === 0 && bytes[3] === 0) {
    if (bytes[4] === 0 && bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 0) return true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x01) {
    if (bytes[2] === 0x00 && bytes[3] === 0x00) return true;
    if (bytes[2] === 0x0d && bytes[3] === 0xb8) return true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    if (isPrivateOrReservedIpv4Bytes(bytes, 2)) return true;
  }
  if ((bytes[0]! & 0xfe) === 0xfc) return true;
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true;
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return true;
  if (bytes[0] === 0xff) return true;
  return false;
}

export function isPrivateOrReservedIp(raw: string): boolean {
  let bare = raw.trim();
  if (bare.startsWith('[') && bare.endsWith(']')) bare = bare.slice(1, -1);
  const zoneIdx = bare.indexOf('%');
  if (zoneIdx >= 0) bare = bare.slice(0, zoneIdx);
  const ver = isIP(bare);
  if (ver === 4) {
    const bytes = ipv4ToBytes(bare);
    return !bytes || isPrivateOrReservedIpv4Bytes(bytes);
  }
  if (ver === 6) {
    const bytes = ipv6ToBytes(bare);
    return !bytes || isPrivateOrReservedIpv6Bytes(bytes);
  }
  return false;
}

export function isPrivateTargetHost(host: string): boolean {
  let bare = host.trim();
  if (bare.startsWith('[') && bare.endsWith(']')) bare = bare.slice(1, -1);
  const zoneIdx = bare.indexOf('%');
  if (zoneIdx >= 0) bare = bare.slice(0, zoneIdx);
  const normalizedHost = bare.replace(/\.+$/, '').toLowerCase();
  if (!normalizedHost) return true;
  if (
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost === 'ip6-localhost' ||
    normalizedHost === 'ip6-loopback' ||
    normalizedHost === 'metadata' ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    normalizedHost.endsWith('.home.arpa')
  ) {
    return true;
  }
  return isPrivateOrReservedIp(normalizedHost);
}
