import { afterEach, expect, it, vi } from 'vitest';
import { samples, arb } from '../../../../../tests/support/property.js';
import { navigation } from '../navigation.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function newTabs(userId?: string, nonce = false) {
  const policy = nonce
    ? { destination: (url: URL) => url.pathname, useNonce: () => true }
    : undefined;
  const data = new Map<string, string>();
  const home = 'https://shop.example/';
  const identity = { deviceId: 'desktop', userId };
  vi.stubGlobal('window', {
    location: new URL(home),
    history: { replaceState() {} },
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    },
    sessionStorage: {
      getItem: (key: string) => data.get('session.' + key) ?? null,
      setItem: (key: string, value: string) => data.set('session.' + key, value),
      removeItem: (key: string) => data.delete('session.' + key),
    },
  });
  vi.stubGlobal('document', { referrer: home });
  function origin() {
    const nav = navigation('shop', policy);
    const source = { id: crypto.randomUUID(), page: { pageUrl: home }, identity };
    function open(path: string, newTab = true, anchor?: HTMLAnchorElement) {
      const id = crypto.randomUUID();
      const intent = {
        id,
        nav: crypto.randomUUID(),
        control: 'link',
        target: home + path,
      };
      nav.click(new Event('click') as MouseEvent, source, intent, newTab, anchor);
      if (!newTab) nav.hide(source, crypto.randomUUID(), 1);
      return id;
    }
    return { open, release: nav.release, clear: () => nav.clear() };
  }
  function arrive(path: string) {
    return navigation('shop', policy).initial(identity, home + path)?.properties;
  }
  return { origin, arrive };
}

it.each([15000, 15001])(
  'intervening clicks cannot hide an ambiguous destination at %i ms',
  (elapsed) => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const { origin, arrive } = newTabs();
    const tab = origin();
    tab.open('pricing');
    clock.mockReturnValue(1);
    const models = tab.open('models');
    clock.mockReturnValue(elapsed);
    const pricing = tab.open('pricing');
    if (elapsed === 15000) expect(arrive('pricing')).toBeUndefined();
    else expect(arrive('pricing')).toMatchObject({ trigger_event_id: pricing });
    expect(arrive('models')).toMatchObject({ trigger_event_id: models });
  },
);

it('clearing an old source cannot erase a different tab’s pending destination', () => {
  const { origin, arrive } = newTabs();
  const first = origin();
  const second = origin();
  const models = second.open('models');
  first.open('pricing');
  first.clear();
  expect(arrive('pricing')).toBeUndefined();
  expect(arrive('models')).toMatchObject({ trigger_event_id: models });
});

it.each([false, true])(
  'property: a cross-document trigger cannot follow an account change in a new tab=%s',
  (newTab) => {
    for (const buyer of samples(148, 4, arb.string('abcdef', 1, 10))) {
      for (const [from, to] of [
        [buyer, buyer],
        [undefined, undefined],
        [buyer, undefined],
        [undefined, buyer],
        [buyer, 'other'],
      ]) {
        const { origin } = newTabs(from);
        const id = origin().open('pricing', newTab);
        const result = navigation('shop').initial(
          { deviceId: 'desktop', userId: to },
          'https://shop.example/pricing',
        );
        if (from === to) expect(result?.properties).toMatchObject({ trigger_event_id: id });
        else expect(result).toBeUndefined();
      }
    }
  },
);

it.each([false, true])(
  'property: revocation clears only the issuing tab’s links, blocked session storage=%s',
  (blocked) => {
    for (const path of samples(9227, 3, arb.string('abcdef', 1, 10))) {
      const { origin, arrive } = newTabs('buyer', true);
      const previous = origin();
      const active = origin();
      const mark = (tab: ReturnType<typeof origin>) => {
        let href = path;
        const id = tab.open(path, true, {
          getAttribute: () => href,
          setAttribute: (_key: string, value: string) => {
            href = value;
          },
          relList: { contains: (key: string) => key === 'noreferrer' },
        } as unknown as HTMLAnchorElement);
        const hash = new URL(href, window.location.href).hash;
        expect(hash).toMatch(/^#oa-open=/);
        tab.release();
        expect(href).toBe(path);
        return { id, hash };
      };
      previous.open('pricing');
      const ordinary = active.open('home');
      const first = mark(previous);
      const second = mark(active);
      if (blocked)
        vi.spyOn(window.sessionStorage, 'removeItem').mockImplementation(() => {
          throw Error('blocked');
        });
      previous.clear();
      window.location.hash = first.hash;
      expect(arrive(path)).toBeUndefined();
      window.location.hash = second.hash;
      expect(arrive(path)).toMatchObject({ trigger_event_id: second.id });
      window.location.hash = '';
      expect(arrive('pricing')).toBeUndefined();
      expect(arrive('home')).toMatchObject({ trigger_event_id: ordinary });
    }
  },
);

it.each([-3600000, 3600000])(
  'property: changing the system clock by %i ms cannot distort navigation latency or expiration',
  (jump) => {
    const now = vi.spyOn(Date, 'now');
    const elapsed = vi.spyOn(performance, 'now');
    for (const ms of [15000, 15001, ...samples(380, 3, arb.int(1, 14999))]) {
      now.mockReturnValue(10000000);
      elapsed.mockReturnValue(0);
      const { origin, arrive } = newTabs();
      const id = origin().open('pricing');
      elapsed.mockReturnValue(ms);
      now.mockReturnValue(10000000 + jump);
      const observed = arrive('pricing');
      if (ms > 15000) expect(observed).toBeUndefined();
      else expect(observed).toMatchObject({ trigger_event_id: id, navigation_duration_ms: ms });
    }
  },
);
