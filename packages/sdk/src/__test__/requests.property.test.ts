import { afterEach, expect, it, vi } from 'vitest';
import { arb, forAll } from '../../../../tests/support/property.js';
import { createRequestErrorObserver } from '../requests.js';
import type { BrowserDiagnostic } from '../browser/errors.js';

afterEach(() => vi.unstubAllGlobals());

it('property: every reported code is registered and route parameters, query strings and unknown paths stay private', () => {
  vi.stubGlobal('window', { location: new URL('https://app.example/') });
  forAll(
    arb.record({
      secret: arb.string('abcdef0921# %?&/ü', 1, 32),
      status: arb.int(500, 599),
      failure: arb.constantFrom('timeout', 'network', 'server'),
    }),
    ({ secret, status, failure }, random) => {
      const observer = createRequestErrorObserver({
        prefix: '/api/v1/',
        codePrefix: 'web',
        routes: random.shuffle(['files.v2/[user_id]/[photo2]', 'files.v2/me/avatar']),
      });
      const id = 'private-' + encodeURIComponent(secret);
      const received: BrowserDiagnostic[] = [];
      const stop = observer.subscribe((item) => received.push(item));
      try {
        const emit = (input: string) => {
          const report = observer.begin(input + '?token=' + id + '#' + id, 'post');
          if (failure === 'server') report?.(id, status);
          else report?.(failure);
        };
        emit('https://app.example.invalid/api/v1/files.v2/me/avatar');
        emit('/api/v10/files.v2/me/avatar');
        emit('/api/v1/files.v2/' + id + '/' + id);
        emit('/api/v1/files.v2/me/avatar');
        emit('/api/v1/filesXv2/' + id + '/' + id);
        emit('/api/v1/files.v2/' + id + '/');
        emit('/api/v1/files.v2/' + id + '/extra/path');
        const code = 'web_' + failure;
        const unknown = [code, 'POST /api/v1/[unknown]'];
        expect(received.map((item) => [item.code, item.message.split(' failed.')[0]])).toEqual([
          [code + '.files.v2.item.item', 'POST /api/v1/files.v2/[user_id]/[photo2]'],
          [code + '.files.v2.me.avatar', 'POST /api/v1/files.v2/me/avatar'],
          unknown,
          unknown,
          unknown,
        ]);
        expect(JSON.stringify(received)).not.toContain('private-');
        for (const item of received) expect(observer.errorCodes).toContain(item.code);
      } finally {
        stop();
      }
    },
    { seed: 6948, runs: 30 },
  );
});

it.each([
  'accounts/[id]?token=private',
  '/accounts/private',
  'accounts/../private',
  'accounts/[...id]',
  'accounts//details',
])('rejects an invalid route template %s before subscribing', (route) => {
  expect(() =>
    createRequestErrorObserver({ prefix: '/api/', codePrefix: 'api', routes: [route] }),
  ).toThrow(/route/i);
});

it.each(['api/', '/api', '/api//', '/api/../', '/api/./', '/api/?secret/'])(
  'rejects a noncanonical prefix %s',
  (prefix) => {
    expect(() =>
      createRequestErrorObserver({ prefix, codePrefix: 'api', routes: ['list'] }),
    ).toThrow(/prefix/i);
  },
);
