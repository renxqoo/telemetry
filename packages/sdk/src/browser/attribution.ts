import type { CaptureContext } from '../types.js';

const tags = [
  ['utm_source', 'utmSource'],
  ['utm_medium', 'utmMedium'],
  ['utm_campaign', 'utmCampaign'],
  ['utm_term', 'utmTerm'],
  ['utm_content', 'utmContent'],
] as const;

export const campaignParameters: readonly string[] = tags.map(([name]) => name);
type Tags = Pick<CaptureContext, (typeof tags)[number][1]>;
export const channels = ['campaign', 'search', 'social', 'referral', 'direct', 'internal'] as const;
interface Attribution {
  channel: (typeof channels)[number];
  tags: Tags;
}

function safeTag(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(value) &&
    !/\d{7}|[a-z0-9]{24}|^(?:sk|pk|pub|ghp|eyJ)[_-]/i.test(value)
  );
}

function channel(referrer: string) {
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return 'direct';
  }
  if (url.origin === window.location.origin) return 'internal';
  if (
    /(^|\.)(google\.(?:com|(?:com\.|co\.)?[a-z]{2})|bing\.com|baidu\.com|duckduckgo\.com|yahoo\.com)$/.test(
      url.hostname,
    )
  )
    return 'search';
  if (
    /(^|\.)(x\.com|t\.co|twitter\.com|github\.com|linkedin\.com|reddit\.com|youtube\.com|facebook\.com)$/.test(
      url.hostname,
    )
  )
    return 'social';
  return 'referral';
}

function restored(attributionKey: string, session: string): Attribution | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(attributionKey) ?? 'null');
    if (saved?.session !== session || !channels.includes(saved.channel)) return null;
    const values: Tags = {};
    for (const [, key] of tags) if (safeTag(saved.tags?.[key])) values[key] = saved.tags[key];
    return { channel: saved.channel, tags: values };
  } catch {
    return null;
  }
}

export function captureSource(): Attribution {
  try {
    const values: Tags = {};
    const params = new URLSearchParams(window.location.search);
    for (const [param, key] of tags) {
      const raw = params.get(param);
      if (safeTag(raw)) values[key] = raw;
    }
    return {
      channel: Object.keys(values).length > 0 ? 'campaign' : channel(document.referrer),
      tags: values,
    };
  } catch {
    return { channel: 'direct', tags: {} };
  }
}

function persistSource(attributionKey: string, session: string, source: Attribution) {
  try {
    window.sessionStorage.setItem(attributionKey, JSON.stringify({ ...source, session }));
  } catch {
    return;
  }
}

export function createAttribution(attributionKey?: string) {
  let cached: { session: string; source: Attribution } | undefined;
  return (session: string, candidate: Attribution) => {
    if (cached?.session === session) return cached.source;
    const source = (attributionKey ? restored(attributionKey, session) : null) ?? candidate;
    cached = { session, source };
    if (attributionKey) persistSource(attributionKey, session, source);
    return source;
  };
}
