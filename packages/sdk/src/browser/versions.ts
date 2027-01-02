import { crawlerAgentPattern, validVersion } from '../../../protocol/src/browser-info.js';

function observed(value?: string) {
  const version = value?.replaceAll('_', '.');
  return validVersion(version) ? version : undefined;
}

function system(ua: string, maxTouchPoints: number): { os: string; version?: string } | undefined {
  if (!ua) return undefined;
  const ios = observed(/(?:iPhone|iPad|iPod).*?\bOS ([\d._]+)/i.exec(ua)?.[1]);
  if (ios) return { os: 'iOS ' + ios.split('.')[0], version: ios };
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return { os: 'iPadOS' };
  if (/HarmonyOS/i.test(ua))
    return { os: 'HarmonyOS', version: observed(/HarmonyOS[ /]([\d.]+)/i.exec(ua)?.[1]) };
  const android = observed(/Android ([\d.]+)/i.exec(ua)?.[1]);
  if (android) return { os: 'Android ' + android.split('.')[0], version: android };
  const mac = observed(/Mac OS X ([\d._]+)/i.exec(ua)?.[1]);
  if (mac) {
    const [major, minor] = mac.split('.');
    const release = Number(major) < 11 && minor ? major + '.' + minor : major;
    return { os: 'macOS ' + release, version: mac };
  }
  const win = observed(/Windows NT ([\d.]+)/i.exec(ua)?.[1]);
  if (win) {
    const releases: Record<string, string> = { '10.0': '10', '6.3': '8.1', '6.2': '8', '6.1': '7' };
    return { os: 'Windows ' + (releases[win] ?? win), version: win };
  }
  if (/CrOS/i.test(ua))
    return { os: 'ChromeOS', version: observed(/CrOS \S+ ([\d.]+)/i.exec(ua)?.[1]) };
  if (/Android/i.test(ua)) return { os: 'Android' };
  if (/iPad/i.test(ua)) return { os: 'iPadOS' };
  if (/iPhone|iPod/i.test(ua)) return { os: 'iOS' };
  if (/Macintosh|Mac OS X/i.test(ua)) return { os: 'macOS' };
  if (/Windows/i.test(ua)) return { os: 'Windows' };
  if (/Linux/i.test(ua)) return { os: 'Linux' };
}

export function detectOS(ua: string, maxTouchPoints = 0) {
  return system(ua, maxTouchPoints)?.os;
}

export function detectOSVersion(ua: string, maxTouchPoints = 0) {
  return system(ua, maxTouchPoints)?.version;
}

const clients: readonly [RegExp, string, string?][] = [
  [/wxwork\/([\d.]+)/i, 'WeCom', 'in_app'],
  [/MicroMessenger\/([\d.]+)/i, 'WeChat', 'in_app'],
  [/AlipayClient\/([\d.]+)/i, 'Alipay', 'in_app'],
  [/\bQQ\/([\d.]+)/i, 'QQ', 'in_app'],
  [/Instagram ([\d.]+)/i, 'Instagram', 'in_app'],
  [/\bFBAV\/([\d.]+)/i, 'Facebook', 'in_app'],
  [/\bFBAN\//i, 'Facebook', 'in_app'],
  [/\bLine\/([\d.]+)/i, 'LINE', 'in_app'],
  [/\bGSA\/([\d.]+)/i, 'Google App', 'in_app'],
  [/Electron\/([\d.]+)/i, 'Electron', 'desktop_app'],
  [/;\s*wv\).*?Chrome\/([\d.]+)/i, 'Android WebView', 'in_app'],
  [/Edg(?:e|A|iOS)?\/([\d.]+)/i, 'Edge'],
  [/SamsungBrowser\/([\d.]+)/i, 'Samsung Internet'],
  [/(?:OPR|OPiOS)\/([\d.]+)/i, 'Opera'],
  [/(?:Firefox|FxiOS)\/([\d.]+)/i, 'Firefox'],
  [/UCBrowser\/([\d.]+)/i, 'UC Browser'],
  [/QQBrowser\/([\d.]+)/i, 'QQ Browser'],
  [/(?:Chrome|CriOS|Chromium)\/([\d.]+)/i, 'Chrome'],
  [/Version\/([\d.]+).*Safari\//i, 'Safari'],
  [/(?:iPhone|iPad|iPod).*AppleWebKit.*Mobile\//i, 'iOS WebView', 'in_app'],
];

export function browserFamily(ua: string) {
  if (crawlerAgentPattern.test(ua)) return;
  for (const [pattern, name, platform] of clients) {
    const match = pattern.exec(ua);
    if (!match) continue;
    const version = observed(match[1]);
    const major = version?.split('.')[0];
    return { browser: major ? name + ' ' + major : name, platform, version };
  }
}

interface VersionData {
  platform?: string;
  getHighEntropyValues(hints: string[]): Promise<{
    platformVersion?: string;
    fullVersionList?: { brand: string; version: string }[];
  }>;
}

const brands: Record<string, string> = {
  'Google Chrome': 'Chrome',
  'Microsoft Edge': 'Edge',
  Opera: 'Opera',
  'Samsung Internet': 'Samsung Internet',
  'Android WebView': 'Android WebView',
};

export async function readVersionHints(nav: Navigator, browser?: string, os?: string) {
  const result: { browserVersion?: string; osVersion?: string } = {};
  try {
    const data = (nav as Navigator & { userAgentData?: VersionData }).userAgentData;
    if (!data?.getHighEntropyValues) return result;
    const { fullVersionList, platformVersion } = await data.getHighEntropyValues([
      'fullVersionList',
      'platformVersion',
    ]);
    if (
      ['Android', 'macOS', 'Chrome OS', 'iOS'].includes(data.platform ?? '') &&
      (!os || data.platform?.replace(' ', '') === os) &&
      validVersion(platformVersion) &&
      /[1-9]/.test(platformVersion)
    )
      result.osVersion = platformVersion;
    for (const { brand, version } of fullVersionList ?? []) {
      if (!validVersion(version) || !version.includes('.')) continue;
      const name = brands[brand];
      if (name && browser === name + ' ' + version.split('.')[0]) {
        result.browserVersion = version;
        break;
      }
    }
  } catch {}
  return result;
}
