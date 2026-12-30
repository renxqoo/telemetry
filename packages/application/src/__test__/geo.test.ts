import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createMmdbGeoResolver,
  extractGeoFromHeaders,
  isTrustedProxyPeer,
  loadMmdbGeoResolver,
  resolveClientIp,
  resolveRequestGeo,
  sanitizeCountry,
  sanitizeGeoLabel,
} from '../geo.js';
import type { Configuration } from '../config.js';

function encodeMmdbSize(type: number, size: number): Buffer {
  const bytes: number[] = [];
  let baseType = type;
  let extType: number | undefined;
  if (type >= 8) {
    baseType = 0;
    extType = type - 7;
  }
  if (size < 29) {
    bytes.push((baseType << 5) | size);
    if (extType !== undefined) bytes.push(extType);
  } else if (size < 285) {
    bytes.push((baseType << 5) | 29);
    if (extType !== undefined) bytes.push(extType);
    bytes.push(size - 29);
  } else {
    bytes.push((baseType << 5) | 30);
    if (extType !== undefined) bytes.push(extType);
    const v = size - 285;
    bytes.push((v >> 8) & 0xff, v & 0xff);
  }
  return Buffer.from(bytes);
}

function encodeMmdbValue(value: unknown): Buffer {
  if (typeof value === 'string') {
    const raw = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeMmdbSize(2, raw.length), raw]);
  }
  if (typeof value === 'number') {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value >>> 0, 0);
    let start = 0;
    while (start < 4 && buf[start] === 0) start += 1;
    const payload = buf.subarray(start);
    return Buffer.concat([encodeMmdbSize(6, payload.length), payload]);
  }
  if (typeof value === 'boolean') {
    return encodeMmdbSize(14, value ? 1 : 0);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      encodeMmdbSize(11, value.length),
      ...value.map((item) => encodeMmdbValue(item)),
    ]);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const parts: Buffer[] = [encodeMmdbSize(7, entries.length)];
    for (const [k, v] of entries) {
      parts.push(encodeMmdbValue(k), encodeMmdbValue(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error('Unsupported test MMDB type');
}

function buildSyntheticMmdb(
  entries: Array<{ ip: number[]; prefixLen: number; record: Record<string, unknown> }>,
  options: { ipVersion: 4 | 6; recordSize: 24 | 28 | 32 },
): Buffer {
  interface TreeNode {
    left?: TreeNode | number;
    right?: TreeNode | number;
  }
  const root: TreeNode = {};
  const dataChunks: Buffer[] = [];
  const dataOffsets: number[] = [];
  let cursor = 0;
  for (const entry of entries) {
    dataOffsets.push(cursor);
    const encoded = encodeMmdbValue(entry.record);
    dataChunks.push(encoded);
    cursor += encoded.length;
  }

  const allNodes: TreeNode[] = [root];
  const nodeIndex = new Map<TreeNode, number>([[root, 0]]);

  for (let eIdx = 0; eIdx < entries.length; eIdx += 1) {
    const entry = entries[eIdx]!;
    let current = root;
    for (let bitPos = 0; bitPos < entry.prefixLen; bitPos += 1) {
      const byteVal = entry.ip[Math.floor(bitPos / 8)]!;
      const bit = (byteVal >> (7 - (bitPos % 8))) & 1;
      const isLast = bitPos === entry.prefixLen - 1;
      if (isLast) {
        if (bit === 0) current.left = eIdx;
        else current.right = eIdx;
      } else {
        const existing = bit === 0 ? current.left : current.right;
        if (existing && typeof existing === 'object') {
          current = existing;
        } else {
          const nextNode: TreeNode = {};
          nodeIndex.set(nextNode, allNodes.length);
          allNodes.push(nextNode);
          if (bit === 0) current.left = nextNode;
          else current.right = nextNode;
          current = nextNode;
        }
      }
    }
  }

  const nodeCount = allNodes.length;
  const nodeByteSize = (options.recordSize * 2) / 8;
  const treeBuf = Buffer.alloc(nodeCount * nodeByteSize);

  const encodePtr = (ref: TreeNode | number | undefined): number => {
    if (ref === undefined) return nodeCount;
    if (typeof ref === 'number') return nodeCount + 16 + dataOffsets[ref]!;
    return nodeIndex.get(ref)!;
  };

  for (let i = 0; i < nodeCount; i += 1) {
    const node = allNodes[i]!;
    const left = encodePtr(node.left);
    const right = encodePtr(node.right);
    const off = i * nodeByteSize;
    if (options.recordSize === 24) {
      treeBuf[off] = (left >> 16) & 0xff;
      treeBuf[off + 1] = (left >> 8) & 0xff;
      treeBuf[off + 2] = left & 0xff;
      treeBuf[off + 3] = (right >> 16) & 0xff;
      treeBuf[off + 4] = (right >> 8) & 0xff;
      treeBuf[off + 5] = right & 0xff;
    } else if (options.recordSize === 28) {
      treeBuf[off] = (left >> 16) & 0xff;
      treeBuf[off + 1] = (left >> 8) & 0xff;
      treeBuf[off + 2] = left & 0xff;
      treeBuf[off + 3] = (((left >> 24) & 0x0f) << 4) | ((right >> 24) & 0x0f);
      treeBuf[off + 4] = (right >> 16) & 0xff;
      treeBuf[off + 5] = (right >> 8) & 0xff;
      treeBuf[off + 6] = right & 0xff;
    } else {
      treeBuf.writeUInt32BE(left >>> 0, off);
      treeBuf.writeUInt32BE(right >>> 0, off + 4);
    }
  }

  const separator = Buffer.alloc(16);
  const dataSection = Buffer.concat(dataChunks);
  const marker = Buffer.from([
    0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d,
  ]);
  const metadata = encodeMmdbValue({
    node_count: nodeCount,
    record_size: options.recordSize,
    ip_version: options.ipVersion,
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    database_type: 'GeoLite2-City',
  });
  return Buffer.concat([treeBuf, separator, dataSection, marker, metadata]);
}

describe('geo enrichment and MMDB reader', () => {
  it('sanitizes edge headers across Cloudflare, Vercel, CloudFront, and Nginx while blocking pseudo-codes and control chars', () => {
    expect(sanitizeCountry('cn')).toBe('CN');
    expect(sanitizeCountry('XX')).toBeUndefined();
    expect(sanitizeCountry('T1')).toBeUndefined();
    expect(sanitizeCountry('USA')).toBeUndefined();
    expect(sanitizeGeoLabel('San%20Francisco\u0007')).toBe('San Francisco');

    expect(
      extractGeoFromHeaders({
        'cf-ipcountry': 'us',
        'x-vercel-ip-country-region': 'CA',
        'x-vercel-ip-city': 'San%20Francisco',
      }),
    ).toEqual({
      country: 'US',
      region: 'CA',
      city: 'San Francisco',
    });

    expect(
      extractGeoFromHeaders({
        'cf-ipcountry': 'XX',
        'x-geo-country': 'jp',
        'x-geo-region': 'Tokyo',
        'x-geo-city': 'Shibuya',
      }),
    ).toEqual({
      region: 'Tokyo',
      city: 'Shibuya',
    });

    expect(
      extractGeoFromHeaders({
        'cloudfront-viewer-country': 'CN',
        'cloudfront-viewer-country-region': 'GD',
        'cloudfront-viewer-city': 'Shenzhen',
      }),
    ).toEqual({
      country: 'CN',
      region: 'GD',
      city: 'Shenzhen',
    });
  });

  it('validates trusted proxy peers across keywords, IPv4/IPv6 exact matches, CIDRs, and IPv4-mapped IPv6', () => {
    expect(isTrustedProxyPeer('127.0.0.1', [])).toBe(false);
    expect(isTrustedProxyPeer('127.0.0.1', ['loopback'])).toBe(true);
    expect(isTrustedProxyPeer('::ffff:127.0.0.1', ['loopback'])).toBe(true);
    expect(isTrustedProxyPeer('::1', ['loopback'])).toBe(true);
    expect(isTrustedProxyPeer('10.24.0.5', ['uniquelocal'])).toBe(true);
    expect(isTrustedProxyPeer('169.254.1.2', ['linklocal'])).toBe(true);
    expect(isTrustedProxyPeer('198.51.100.42', ['198.51.100.0/24'])).toBe(true);
    expect(isTrustedProxyPeer('198.51.101.42', ['198.51.100.0/24'])).toBe(false);
    expect(isTrustedProxyPeer('2001:db8::5', ['2001:db8::/32'])).toBe(true);
    expect(isTrustedProxyPeer('2001:db9::5', ['2001:db8::/32'])).toBe(false);
  });

  it('reads real MMDB v2 binary search trees for IPv4, IPv4-in-IPv6, and IPv6 across 24-bit and 28-bit records', async () => {
    const v6Mmdb = buildSyntheticMmdb(
      [
        {
          ip: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 203, 0, 113, 0],
          prefixLen: 120,
          record: {
            country: { iso_code: 'CN' },
            subdivisions: [{ iso_code: 'GD', names: { en: 'Guangdong' } }],
            city: { names: { en: 'Shenzhen' } },
          },
        },
        {
          ip: [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          prefixLen: 32,
          record: {
            registered_country: { iso_code: 'DE' },
            subdivisions: [{ names: { en: 'Berlin' } }],
            city: { names: { en: 'Berlin' } },
          },
        },
      ],
      { ipVersion: 6, recordSize: 28 },
    );

    const resolveV6 = createMmdbGeoResolver(v6Mmdb);
    expect(resolveV6('203.0.113.42')).toEqual({
      country: 'CN',
      region: 'GD',
      city: 'Shenzhen',
    });
    expect(resolveV6('::ffff:203.0.113.99')).toEqual({
      country: 'CN',
      region: 'GD',
      city: 'Shenzhen',
    });
    expect(resolveV6('2001:db8::1234')).toEqual({
      country: 'DE',
      region: 'Berlin',
      city: 'Berlin',
    });
    expect(resolveV6('8.8.8.8')).toBeUndefined();

    const v4Mmdb = buildSyntheticMmdb(
      [
        {
          ip: [198, 51, 100, 0],
          prefixLen: 24,
          record: {
            country: { iso_code: 'SG' },
            city: { names: { en: 'Singapore' } },
          },
        },
      ],
      { ipVersion: 4, recordSize: 24 },
    );

    const dir = await mkdtemp(join(tmpdir(), 'telemetry-mmdb-'));
    try {
      const dbPath = join(dir, 'geo.mmdb');
      const linkPath = join(dir, 'geo-link.mmdb');
      await writeFile(dbPath, v4Mmdb);
      await symlink(dbPath, linkPath);

      const loaded = await loadMmdbGeoResolver(dbPath);
      expect(loaded('198.51.100.7')).toEqual({ country: 'SG', city: 'Singapore' });
      expect(loaded('2001:db8::1')).toBeUndefined();
      await expect(loadMmdbGeoResolver(linkPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    expect(() => createMmdbGeoResolver(Buffer.from('not-an-mmdb'))).toThrow();
  });

  it('ignores spoofed geo headers from untrusted peers and merges trusted headers with geoResolver fallback', () => {
    const trustedCfg = { trusted_proxies: ['loopback'] } as unknown as Configuration;
    const untrustedCfg = { trusted_proxies: [] } as unknown as Configuration;
    const fakeResolver = (ip: string) =>
      ip === '203.0.113.10' ? { country: 'CN', region: 'SH', city: 'Shanghai' } : undefined;

    expect(
      resolveRequestGeo(
        {
          headers: { 'cf-ipcountry': 'US', 'cf-ipcity': 'SpoofCity' },
          remoteAddress: '198.51.100.1',
        },
        untrustedCfg,
      ),
    ).toEqual({ resolution: 'not_configured' });

    expect(
      resolveRequestGeo(
        {
          headers: { 'cf-ipcountry': 'CN' },
          remoteAddress: '127.0.0.1',
        },
        trustedCfg,
        fakeResolver,
      ),
    ).toEqual({
      resolution: 'proxy',
      geo: {
        country: 'CN',
      },
    });

    expect(
      resolveRequestGeo(
        {
          headers: new Headers({ 'cf-ipcountry': 'CN', 'x-forwarded-for': '203.0.113.10' }),
          remoteAddress: '127.0.0.1',
        },
        trustedCfg,
        fakeResolver,
      ),
    ).toEqual({
      resolution: 'proxy',
      geo: {
        country: 'CN',
        region: 'SH',
        city: 'Shanghai',
      },
    });

    expect(
      resolveClientIp(
        {
          headers: {
            'x-forwarded-for': '198.51.100.99',
            'cf-connecting-ip': '198.51.100.88',
            'x-real-ip': '198.51.100.77',
          },
          remoteAddress: '203.0.113.5',
        },
        untrustedCfg,
      ),
    ).toBe('203.0.113.5');

    const proxyChainCfg = {
      trusted_proxies: ['loopback', '10.0.0.0/8'],
    } as unknown as Configuration;
    expect(
      resolveClientIp(
        {
          headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.10, 10.1.2.3' },
          remoteAddress: '127.0.0.1',
        },
        proxyChainCfg,
      ),
    ).toBe('203.0.113.10');

    expect(
      resolveClientIp(
        {
          headers: { 'cf-connecting-ip': '203.0.113.44' },
          remoteAddress: '127.0.0.1',
        },
        trustedCfg,
      ),
    ).toBe('203.0.113.44');
  });
});

it('does not assign the proxy location when the client IP is missing or the forwarded chain is malformed', () => {
  const config = { trusted_proxies: ['loopback'] } as unknown as Configuration;
  for (const forwarded of ['', '127.0.0.1', '203.0.113.50, bad-hop, 127.0.0.1']) {
    expect(
      resolveRequestGeo(
        { remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': forwarded } },
        config,
        () => ({ country: 'CN' }),
      ),
    ).toEqual({ resolution: 'missing_ip' });
  }
});
it('does not combine conflicting countries or store IP addresses in location labels', () => {
  expect(
    extractGeoFromHeaders({
      'cf-ipcountry': 'CN',
      'cf-ipcity': '203.0.113.9',
      'cf-region': '2001%3Adb8%3A%3A2',
    }),
  ).toEqual({ country: 'CN' });
  const config = { trusted_proxies: ['loopback'] } as unknown as Configuration;
  expect(
    resolveRequestGeo(
      {
        remoteAddress: '127.0.0.1',
        headers: { 'cf-ipcountry': 'CN', 'x-forwarded-for': '203.0.113.4' },
      },
      config,
      () => ({ country: 'SG', city: 'Singapore' }),
    ),
  ).toEqual({ resolution: 'proxy', geo: { country: 'CN' } });
});

it('distinguishes an unmatched address from a failed resolver without echoing IPs or errors', () => {
  const config = { trusted_proxies: [] } as unknown as Configuration;
  const peer = { remoteAddress: '203.0.113.4', headers: { 'x-forwarded-for': '198.51.100.1' } };
  expect(resolveRequestGeo(peer, config, () => undefined)).toEqual({ resolution: 'no_match' });
  expect(
    resolveRequestGeo(peer, config, (ip) => {
      throw new Error(ip);
    }),
  ).toEqual({ resolution: 'resolver_error' });
  expect(
    resolveRequestGeo(peer, config, (ip) => (ip === '203.0.113.4' ? { country: 'JP' } : undefined)),
  ).toEqual({ resolution: 'mmdb', geo: { country: 'JP' } });
});
