import { it, expect, vi, afterEach } from 'vitest';
import { createBrowserTelemetry, type CaptureEvent } from '../browser.js';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function browser() {
  const location = { pathname: '/models/private-raw' };
  const win = Object.assign(new EventTarget(), {
    location,
    history: { pushState() {}, replaceState() {} },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  const events: CaptureEvent[] = [];
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  const options = {
    dsn: 'https://pub_identity@collector.example/production/web',
    persistence: 'memory' as const,
    autoPageLeave: true,
    eventFilter(e: CaptureEvent) {
      events.push(e);
      return false;
    },
  };
  return { win, doc, events, now, options };
}
it('repeated renders and hidden time cannot inflate a single page view or leak the raw pathname', async () => {
  const { win, doc, events, now, options } = browser();
  let contentId = 'a';
  const client = createBrowserTelemetry({
    ...options,
    autoPageView: true,
    resolvePage: () => ({ pageKey: 'model', route: '/models/[id]', contentId }),
  });
  try {
    now.mockReturnValue(10000);
    win.history.replaceState();
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    now.mockReturnValue(40000);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    client.track('clicked');
    now.mockReturnValue(50000);
    contentId = 'b';
    win.history.pushState();
    expect(events.map((e) => e.name)).toEqual(['page_view', 'clicked', 'page_leave', 'page_view']);
    expect(events[2]?.properties.duration_ms).toBe(20000);
    expect(events[2]?.context).toMatchObject({ page_key: 'model', content_id: 'a', tab_seq: 3 });
    expect(new Set(events.slice(0, 3).map((e) => e.context?.page_view_id)).size).toBe(1);
    expect(events[3]?.context?.page_view_id).not.toBe(events[0]?.context?.page_view_id);
    expect(JSON.stringify(events)).not.toContain('private-raw');
  } finally {
    await client.close();
  }
});
it('manual views preserve the outgoing identity, restart on BFCache, and stop with consent', async () => {
  const { win, doc, events, now, options } = browser();
  const client = createBrowserTelemetry({ ...options, manualPages: true, checkpointOnHide: true });
  const p = { pageKey: 'model', contentId: 'a', route: '/models/[id]' };
  try {
    client.viewPage(p);
    client.viewPage(p);
    now.mockReturnValue(3000);
    client.identify('next-user');
    expect(events.map((e) => e.name)).toEqual(['page_view', 'page_leave', 'page_segment']);
    expect(events[1]?.context?.user_id).toBeUndefined();
    expect(events[1]?.properties.duration_ms).toBe(3000);
    expect(events[2]?.context?.user_id).toBe('next-user');
    expect(events[2]?.context?.page_view_id).not.toBe(events[1]?.context?.page_view_id);
    now.mockReturnValue(5000);
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('pagehide'));
    expect(events.slice(3).map((e) => e.properties.duration_ms)).toEqual([2000, 2000]);
    doc.visibilityState = 'visible';
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(events[5]?.name).toBe('page_view');
    expect(events[5]?.context?.page_view_id).not.toBe(events[2]?.context?.page_view_id);
    client.setEnabled(false);
    client.viewPage(p);
    win.dispatchEvent(new Event('pagehide'));
    expect(events).toHaveLength(6);
  } finally {
    await client.close();
  }
});
it('strict page_leave keeps recorded samples when the schema omits optional metadata', async () => {
  const { events, win, options, now } = browser();
  const client = createBrowserTelemetry({
    ...options,
    mode: 'strict',
    autoPageView: true,
    events: { page_view: {}, page_leave: { duration_ms: { type: 'number' } } },
  });
  try {
    now.mockReturnValue(5000);
    win.dispatchEvent(new Event('pagehide'));
    expect(events.map((e) => e.name)).toEqual(['page_view', 'page_leave']);
    expect(events[1]?.properties).toEqual({ duration_ms: 5000 });
  } finally {
    await client.close();
  }
});
