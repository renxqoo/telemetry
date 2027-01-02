import { expect, it } from 'vitest';
import { arb, forAll, forAllAsync } from '../../../../../tests/support/property.js';
import { browserFamily, detectOS, detectOSVersion, readVersionHints } from '../versions.js';

it('embedded browsers preserve their app version independently of the engine version', () => {
  forAll(arb.int(1, 999), (major, rng) => {
    const version = [major, rng.int(0, 99), rng.int(0, 65535), rng.int(0, 255)].join('.');
    const engine = 'Android 13; wv) Chrome/120.0.0.0 Mobile Safari/537.36 ';
    for (const [token, name] of [
      ['AlipayClient/', 'Alipay'],
      ['MicroMessenger/', 'WeChat'],
      ['MicroMessenger/8.0.10 wxwork/', 'WeCom'],
    ]) {
      expect(browserFamily(engine + token + version + ' NetType/4G')).toMatchObject({
        browser: name + ' ' + major,
        platform: 'in_app',
        version,
      });
    }
    expect(browserFamily('Version/' + version + ' Mobile/15E148 Safari/604.1')).toMatchObject({
      browser: 'Safari ' + major,
      version,
    });
  });
});

it('system versions use observed components and never infer an iPad OS release from desktop Safari', () => {
  forAll(arb.int(11, 30), (major, rng) => {
    const version = [major, rng.int(0, 5), rng.int(0, 9)].join('.');
    const apple = version.replaceAll('.', '_');
    const desktop = 'Macintosh; Intel Mac OS X ' + apple;
    expect(detectOSVersion('iPhone; CPU iPhone OS ' + apple + ' like Mac OS X')).toBe(version);
    expect(detectOSVersion('Linux; Android ' + version + '; Pixel')).toBe(version);
    expect(detectOSVersion(desktop, 0)).toBe(version);
    expect(detectOS(desktop, 0)).toBe('macOS ' + major);
    expect(detectOS(desktop, 5)).toBe('iPadOS');
    expect(detectOSVersion(desktop, 5)).toBeUndefined();
  });
  expect(detectOSVersion('Windows NT 10.0; Win64; x64')).toBe('10.0');
  expect(detectOSVersion('Linux x86_64')).toBeUndefined();
});

function withHints(platform: string, read: () => Promise<unknown>) {
  return { userAgentData: { platform, getHighEntropyValues: read } } as unknown as Navigator;
}

it('client hint brand order cannot substitute Chromium or Chrome for a different client', async () => {
  await forAllAsync(arb.int(100, 200), async (major, rng) => {
    const edge = major + '.0.2019.77';
    const chrome = major + '.0.4250.123';
    const nav = withHints('Android', async () => ({
      platformVersion: '14.0.0',
      fullVersionList: rng.shuffle([
        { brand: 'Chromium', version: major + '.0.4250.11' },
        { brand: 'Microsoft Edge', version: edge },
        { brand: 'Google Chrome', version: chrome },
        { brand: 'Not A;Brand', version: '99.0.0.0' },
      ]),
    }));
    expect(await readVersionHints(nav, 'Edge ' + major)).toEqual({
      browserVersion: edge,
      osVersion: '14.0.0',
    });
    expect((await readVersionHints(nav, 'Chrome ' + major)).browserVersion).toBe(chrome);
    for (const other of ['WeChat 8', 'Chrome ' + (major + 1), 'Android WebView ' + major]) {
      expect((await readVersionHints(nav, other)).browserVersion).toBeUndefined();
    }
  });
});

it('unsupported, denied or invalid hints cannot replace valid UA data', async () => {
  const denied = withHints('macOS', async () => {
    throw new Error('denied');
  });
  expect(await readVersionHints(denied, 'Chrome 128')).toEqual({});
  expect(await readVersionHints({} as Navigator, 'Chrome 128')).toEqual({});
  const windows = withHints('Windows', async () => ({
    platformVersion: '15.0.0',
    fullVersionList: [{ brand: 'Google Chrome', version: '128.0.1 private' }],
  }));
  expect(await readVersionHints(windows, 'Chrome 128')).toEqual({});
});

it('HarmonyOS with an Android compatibility token keeps its own version', () => {
  forAll(arb.int(2, 9), (major) => {
    const ua = 'Linux; Android 12; HarmonyOS ' + major + '.2.0';
    expect(detectOS(ua)).toBe('HarmonyOS');
    expect(detectOSVersion(ua)).toBe(major + '.2.0');
  });
});
