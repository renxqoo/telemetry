import { expect, it, vi } from 'vitest';
import {
  sharedView,
  type Session,
  duration,
  interval,
  params,
  period,
  percent,
  signals,
  display,
} from '../model.js';
import { requester } from '../common.js';
it('selects bounded dashboard buckets at the six and twenty-four hour boundaries', () => {
  const end = Date.UTC(2026, 11, 13, 0, 10);
  expect(period(15, end)).toEqual({
    from: '2026-12-12T23:55:00.000Z',
    to: '2026-12-13T00:10:00.000Z',
  });
  expect([360, 361, 1440, 1441].map((v) => interval(period(v, end)))).toEqual([
    '1m',
    '5m',
    '5m',
    '1h',
  ]);
});
it('keeps zero filters, encodes identifiers and excludes signals a member cannot read', () => {
  expect(params({ v: 'a+b', is_test: false, offset: 0, filter: '', name: undefined })).toBe(
    '?v=a%2Bb&is_test=false&offset=0',
  );
  expect(
    signals({
      id: 'id',
      name: 'test',
      services: ['api'],
      environments: ['test'],
      permissions: ['read:events', 'read:traces', 'manage:issues'],
    }),
  ).toBe('event,span');
});
it('does not substitute zero for missing telemetry or a missing comparison baseline', () => {
  expect(display(0, 'error_rate')).toBe('0.00%');
  expect(display(null, 'p95_ms')).toBe('—');
  expect(percent(110, 0)).toBe('—');
  expect(percent(75, 100)).toBe('-25.0%');
  expect(duration({ duration_ns: '5250000' })).toBe(5.25);
});
it.each(['W/"7"', undefined, '"6"'])(
  'keeps configuration editable when a proxy changes the ETag to %s',
  async (etag) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ name: 'current', revision: 7 }, { headers: etag ? { etag } : {} }),
      )
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', transport);
    try {
      const issue = requester();
      const project = await issue('admin/projects/id');
      await issue('admin/projects/id', {}, 'PATCH', { name: 'next' }, project.revision);
      expect(transport.mock.calls[1]![1].headers['if-match']).toBe('"7"');
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
it.each([undefined, null, 0, -1, 1.5, '7', Number.MAX_SAFE_INTEGER + 1])(
  'refuses edits when the JSON configuration revision is %s even with a valid ETag',
  async (revision) => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ revision }, { headers: { etag: '"7"' } }));
    vi.stubGlobal('fetch', transport);
    try {
      const issue = requester();
      await expect(issue('admin/projects/id')).rejects.toThrow('配置版本');
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
it('refuses to expand a shared link when the recipient lacks its service', () => {
  const allowed = {
    id: 'a',
    name: 'store',
    services: ['api'],
    environments: ['test'],
    permissions: ['read:events'],
  };
  const context = { projects: [allowed] } as Session;
  const link =
    '#overview?project=a&environment=test&from=2026-12-13T00:00Z&to=2026-12-13T01:00Z&service=';
  expect(sharedView(context, link + 'web').valid).toBe(false);
  expect(sharedView(context, link + 'api')).toMatchObject({
    valid: true,
    service: 'api',
    page: 'overview',
  });
});
it('opens a 30-day analysis link while keeping the 7-day limit for monitoring links', () => {
  const viewer = { projects: [{ id: 'a', services: ['api'], environments: ['test'] }] } as Session;
  const query = '?project=a&environment=test&from=2026-11-01T00:00Z&to=2026-12-01T00:00Z';
  expect(sharedView(viewer, '#insights' + query).valid).toBe(true);
  expect(sharedView(viewer, '#people' + query).valid).toBe(true);
  expect(sharedView(viewer, '#analytics' + query).valid).toBe(true);
  expect(sharedView(viewer, '#overview' + query).valid).toBe(false);
  expect(sharedView(viewer, '#analytics' + query.replace('12-01', '12-02')).valid).toBe(false);
});
it('reopens a permitted report by board ID and rejects an invalid link before requesting a board', () => {
  const viewer = { projects: [{ id: 'p', environments: ['test'], services: ['web'] }] } as Session;
  const id = '5560d800-fbd4-4ffd-937e-fb99be782228';
  const link = '#boards?environment=test&project=p&from=2026-11-01T00:00Z&to=2026-11-25T00:00Z&id=';
  expect(sharedView(viewer, link + id)).toMatchObject({ valid: true, filters: { id } });
  expect(sharedView(viewer, link + 'invalid')).toMatchObject({ valid: false, filters: {} });
});

it('微秒级延迟不能舍入为零毫秒', () => {
  expect(display(0.001, 'p95_ms')).toBe('0.001');
  expect(display(0, 'p95_ms')).toBe('0');
});
