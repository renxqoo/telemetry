import { afterEach, expect, it, vi } from 'vitest';
import { samples, arb } from '../../../../../tests/support/property.js';
import { navigation } from '../navigation.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function newTabs(userId?: string) {
  const data = new Map<string, string>();
  const home = 'https://shop.example/';
  const identity = { deviceId: 'desktop', userId };
  vi.stubGlobal('window', {
    location: new URL(home),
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
    const nav = navigation('shop');
    const source = { id: crypto.randomUUID(), page: { pageUrl: home }, identity };
    function open(path: string, newTab = true) {
      const id = crypto.randomUUID();
      const intent = {
        id,
        nav: crypto.randomUUID(),
        control: 'link',
        at: Date.now(),
        target: home + path,
      };
      nav.click(new Event('click') as MouseEvent, source, intent, newTab);
      if (!newTab) nav.hide(source, crypto.randomUUID(), 1);
      return id;
    }
    return { open, clear: () => nav.clear() };
  }
  function arrive(path: string) {
    return navigation('shop').initial(identity, home + path)?.properties;
  }
  return { origin, arrive };
}

it.each([15000, 15001])(
  'intervening clicks cannot hide an ambiguous destination at %i ms',
  (elapsed) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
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
