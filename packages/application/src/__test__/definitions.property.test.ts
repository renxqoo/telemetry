import { expect, it } from 'vitest';
import { forAll } from '../../../../tests/support/property.js';
import { definitionDraft, definitionHistory } from '../definitions.js';
import { operationsQuery } from '../operations.js';

it('a draft cannot publish a URL that cannot be used for a visit lookup', () => {
  forAll(
    (rng) => ({
      id: rng.pick(['alpha', '猫', '123456789', 'abc-45']),
      path: rng.pick(['blogs', 'orders', 'a//b', 'courses', 'users']),
      dynamic: rng.bool(),
    }),
    ({ id, path, dynamic }) => {
      const base = 'https://docs.example/' + path + '/';
      const page = {
        key: 'detail',
        label: 'Detail',
        route: '/detail',
        dynamic,
        url_template: base + (dynamic ? '{content_id}' : 'intro'),
        contents: dynamic ? { [id]: 'Item' } : {},
      };
      const allowed = ['blogs', 'courses'].includes(path) && (!dynamic || id !== '123456789');
      const draft = definitionDraft.safeParse({
        expected_revision: 1,
        environment: 'test',
        pages: [page],
      });
      expect(draft.success).toBe(allowed);
      if (allowed)
        expect(
          operationsQuery.safeParse({
            environment: 'test',
            from: '2026-01-01T00:00:00.000Z',
            to: '2026-01-02T00:00:00.000Z',
            page_url: base + (dynamic ? encodeURIComponent(id) : 'intro'),
          }).success,
        ).toBe(true);
    },
  );
});

it('saved page roles cannot turn checkpoints into views or pair leave events with themselves', () => {
  const entry = {
    version: 1,
    environment: 'test',
    author: 'owner',
    created_at: '2026-01-01T00:00:00.000Z',
  };
  forAll(
    (rng) => ({
      view: rng.pick(['page_view', 'page_segment', 'page_checkpoint', 'open']),
      leave: rng.pick(['page_leave', 'page_view', 'open', 'page_checkpoint', 'page_segment']),
    }),
    ({ view, leave }) => {
      const allowed =
        view !== leave &&
        ![view, leave].some((name) => ['page_segment', 'page_checkpoint'].includes(name));
      expect(
        definitionHistory.safeParse([{ ...entry, rules: { view: [view], leave: [leave] } }])
          .success,
      ).toBe(allowed);
    },
  );
});
