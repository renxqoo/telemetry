import { redactText } from './redact.js';
import { utf8Bytes } from './bytes.js';
import type { BrowserInfo } from './types.js';

const crawlerTokens = [
  'crawler|spider|bot|googlebot(-image|-video|-news)?|adsbot-google|bingbot|bingpreview',
  'baiduspider|yandexbot|duckduckbot|applebot(-extended)?|bytespider|ccbot|amazonbot',
  'gptbot|oai-searchbot|chatgpt-user|claudebot|claude-searchbot|claude-web|anthropic-ai',
  'perplexitybot|perplexity-user|mistralai-user|youbot|meta-externalagent|meta-externalfetcher',
  'facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|redditbot|bitlybot',
  'ia_archiver|skypeuripreview',
].join('|');

function agentPattern(tokens: string) {
  return new RegExp('(^|[ (;])(' + tokens + ')([ ;)/]|$)', 'i');
}

export const crawlerAgentPattern = agentPattern(crawlerTokens);
export const automatedAgentPattern = agentPattern(
  'headlesschrome|(chrome-)?lighthouse|' + crawlerTokens,
);
export const localePattern = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
export const viewportPattern = /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/;

export function validVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && /^\d+(?:\.\d+){0,5}$/.test(value);
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

const checks = {
  browser_version: validVersion,
  os_version: validVersion,
  screen: (v) => typeof v === 'string' && viewportPattern.test(v),
  pixel_ratio: (v) => positive(v) && v <= 128,
  browser_language: (v) => typeof v === 'string' && v.length <= 32 && localePattern.test(v),
  time_zone: (v) =>
    typeof v === 'string' && v.length <= 64 && /^[A-Za-z][A-Za-z0-9_+./-]*$/.test(v),
  network_type: (v) =>
    typeof v === 'string' &&
    /^(?:bluetooth|cellular|ethernet|none|wifi|wimax|other|unknown)$/.test(v),
  effective_connection: (v) => typeof v === 'string' && /^(?:slow-2g|2g|3g|4g)$/.test(v),
  cpu_cores: (v) => positive(v) && Number.isSafeInteger(v) && v <= 65536,
  device_memory_gb: (v) => positive(v) && v <= 65536,
  user_agent: (v) =>
    typeof v === 'string' &&
    v.trim().length > 0 &&
    utf8Bytes(v) <= 1024 &&
    !hasControlChar(v) &&
    !redactText(v, 1024).redacted,
  browser_fingerprint: (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
} satisfies Record<keyof BrowserInfo, (value: unknown) => boolean>;

export const browserDetailFields = Object.freeze(Object.keys(checks) as (keyof BrowserInfo)[]);

export function setBrowserField(target: BrowserInfo, key: string, value: unknown) {
  if (!Object.hasOwn(checks, key) || !checks[key as keyof BrowserInfo](value)) return false;
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    writable: true,
    value,
  });
  return true;
}
