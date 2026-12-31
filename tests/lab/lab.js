import { createBrowserTelemetry } from '/browser.js';
import { startSessionReplay } from '/replay.js';
import { installVisualRules, installClickHeatmap, installClickDiagnostics } from '/visual.js';
const el = (id) => document.getElementById(id);
const lane = new URLSearchParams(location.search).get('window') === 'B' ? 'B' : 'A';
const actor = lane === 'A' ? 'lab_alpha' : 'lab_beta';
const other = lane === 'A' ? 'B' : 'A';
const models = { wave: '星河', ember: '落日', jade: '青岚' };
const types = { event: '事件', error: '错误', log: '日志', trace: 'Span' };
const clock = (t) =>
  new Date(t).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Singapore' });
const client = createBrowserTelemetry({
  endpoint: document.documentElement.dataset.collector,
  projectKey: document.documentElement.dataset.project,
  environment: 'test',
  service: 'web',
  release: 'lab-1',
  buildId: 'browser-1',
  persistence: 'localStorage',
  offlineQueue: false,
  autoPageView: true,
  autoPageLeave: true,
  limits: { flushIntervalMs: 700 },
});
client.identify(actor);
const rules = installVisualRules(client, { refreshIntervalMs: 60000 });
installClickDiagnostics(client, { unresponsive: false });
let heat;
document.title = '窗口 ' + lane + ' · 埋点实验室';
el('actor').textContent = '窗口 ' + lane + ' · ' + actor;
el('avatar').textContent = lane;
el('other').textContent = '打开窗口 ' + other + ' ↗';
el('other').href = '/studio?window=' + other;
let recording,
  recordingId,
  filter = '',
  data = { signals: [], replays: [] },
  timer,
  pending = 0,
  model = 'wave',
  busy = false;
const session = () => client.getIdentity().sessionId;
const msg = (s, bad = false) => {
  el('message').textContent = s;
  el('message').classList.toggle('bad', bad);
};
const node = (tag, cls, content) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (content !== undefined) n.textContent = content;
  return n;
};
const failed = (e) => {
  msg('请求未完成，请查看右侧记录或刷新。', true);
  console.warn(e.message);
};
function historyList() {
  const works = el('works');
  works.replaceChildren();
  const current = data.signals.filter((x) => x.user === actor && x.name === 'generation_succeeded');
  for (const row of current) {
    const { model, seed } = row.properties;
    const tile = node('div'),
      img = node('img');
    img.src = '/art.svg?model=' + encodeURIComponent(model) + '&seed=' + Number(seed);
    img.alt = models[model];
    tile.append(img, node('small', '', models[model] + ' · #' + seed + ' · ' + clock(row.at)));
    works.append(tile);
  }
  if (!current.length) works.append(node('div', 'empty', '当前用户还没有作品，先生成一张吧。'));
}
function view() {
  const sid = session();
  el('sid').textContent = '会话 ' + sid.slice(0, 8);
  el('sid').title = sid;
  const all = el('scope').value === 'all';
  const signals = data.signals.filter((x) => all || x.session === sid);
  const links = new Map(signals.filter((x) => x.trace && x.user).map((x) => [x.trace, x.user]));
  const shown = signals.filter((x) => !filter || x.kind === filter);
  document.querySelectorAll('[data-kind]').forEach((b) => {
    b.setAttribute('aria-pressed', b.dataset.kind === filter);
    b.querySelector('b').textContent = signals.filter((x) => x.kind === b.dataset.kind).length;
  });
  el('results').textContent =
    (data.partial ? '仅部分记录 · ' : '') +
    (filter ? types[filter] + ' · ' : '最新 · ') +
    shown.length +
    ' 条';
  const open = new Set(Array.from(document.querySelectorAll('details[open]'), (d) => d.dataset.id));
  const feed = el('feed'),
    frag = document.createDocumentFragment();
  for (const row of shown) {
    const detail = node('details'),
      summary = node('summary'),
      name = node('div', 'event', row.name);
    const user = row.user || links.get(row.trace) || '匿名';
    name.append(
      node(
        'small',
        '',
        (row.source === 'browser' ? '浏览器' : '服务端') +
          ' · ' +
          user +
          ' · ' +
          (row.session || '').slice(0, 8),
      ),
    );
    summary.append(
      node('span', 'badge ' + row.kind, types[row.kind]),
      name,
      node('span', 'clock', clock(row.at)),
    );
    detail.dataset.id = row.id;
    detail.open = open.has(row.id);
    detail.append(summary, node('pre', '', JSON.stringify(row, null, 2)));
    if (
      row.kind === 'error' &&
      row.source === 'browser' &&
      data.replays.some(
        (r) =>
          r.session_id === row.session &&
          r.started_at &&
          Date.parse(row.time) >= Date.parse(r.started_at) &&
          Date.parse(row.time) <= Date.parse(r.started_at) + r.duration_ms,
      )
    ) {
      const a = node('a', '', '定位到错误发生时刻 ↗');
      a.href = '/locate/' + row.id;
      a.target = '_blank';
      a.rel = 'noopener';
      detail.append(a);
    }
    frag.append(detail);
  }
  if (!shown.length)
    frag.append(
      node(
        'p',
        'empty',
        filter ? '暂无此类记录，再点一次上方分类可取消筛选。' : '等待本次会话的首条记录',
      ),
    );
  feed.replaceChildren(frag);
  el('sync').textContent = clock(data.now) + ' 更新';
  const state = rules.getDiagnostics();
  el('rule').textContent =
    state.state === 'active'
      ? '远程规则 v' + state.version + ' · ' + state.ruleCount + ' 条已生效'
      : '规则 ' + state.state;
  if (!recording) {
    const last = data.replays.find(
      (r) =>
        r.session_id === sid &&
        r.ended &&
        (recordingId === undefined || r.replay_id === recordingId),
    );
    el('play').hidden = !last;
    if (last) {
      el('play').href = '/play/' + last.replay_id;
      el('recordstate').textContent =
        '已入库 · ' + (last.duration_ms / 1000).toFixed(1) + ' 秒 · ' + last.frame_count + ' 帧';
    }
  }
  if (!el('gallery').hidden) historyList();
}
async function refresh() {
  const turn = ++pending;
  try {
    const result = await client.flush({ timeoutMs: 4500 });
    if (result.droppedCount || result.pendingIds.length) msg('存在未确认事件，请稍后刷新。', true);
    const res = await fetch('/records', { cache: 'no-store' });
    if (!res.ok) throw Error('read failed');
    const next = await res.json();
    if (turn !== pending) return;
    data = next;
    view();
    el('health').textContent = '本地服务在线';
    el('health').dataset.ok = 'yes';
  } catch (e) {
    if (turn === pending) {
      el('sync').textContent = '读取失败';
      el('health').textContent = '服务异常';
      el('health').dataset.ok = 'no';
      failed(e);
    }
  }
}
function queue(ms = 280) {
  clearTimeout(timer);
  timer = setTimeout(refresh, ms);
}
function setRoute(path, push) {
  if (push && location.pathname !== path) history.pushState({}, '', path + '?window=' + lane);
  const gallery = path === '/history';
  el('gallery').hidden = !gallery;
  el('workspace').hidden = gallery;
  el('studio').setAttribute('aria-pressed', !gallery);
  el('history').setAttribute('aria-pressed', gallery);
  if (heat) heat();
  heat = installClickHeatmap(client, { pageId: gallery ? 'history' : 'studio' });
  if (gallery) historyList();
  queue(620);
}
function setPicture(src) {
  const img = el('picture');
  const old = img.src;
  img.src = src;
  if (old.startsWith('blob:')) URL.revokeObjectURL(old);
}
function showPreview() {
  setPicture('/art.svg?model=' + model + '&seed=57');
  el('arttag').textContent = '样式预览';
  el('arttitle').textContent = models[model];
  el('seed').textContent = model.toUpperCase();
}
async function generate(fail) {
  if (busy) return;
  busy = true;
  const requestId = crypto.randomUUID();
  const buttons = [...document.querySelectorAll('.preset,#fault,#generate')];
  try {
    buttons.forEach((b) => (b.disabled = true));
    msg('请求已发出，等待本地服务处理…');
    client.track(
      'generation_submitted',
      { model, scenario: fail ? 'failure' : 'success' },
      { requestId },
    );
    const r = await fetch('/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, actor, requestId, session: session(), fail }),
    });
    const result = await r.json();
    if (fail && r.status === 422 && result.reason === 'test_rejection') {
      const id = client.captureError(new Error('Local artwork request rejected'), {
        operation: 'render',
        handled: true,
        requestId,
        traceId: result.trace,
      });
      if (!id) throw Error('capture rejected');
      msg(
        '已触发 422 · 浏览器错误 ' + id.slice(0, 8) + ' · Trace ' + result.trace.slice(0, 8),
        true,
      );
    } else if (r.ok && result.artwork) {
      const src = URL.createObjectURL(new Blob([result.artwork], { type: 'image/svg+xml' }));
      setPicture(src);
      el('arttag').textContent = '已生成';
      el('arttitle').textContent = models[model];
      el('seed').textContent = '#' + result.seed;
      msg('生成完成 · Trace ' + result.trace.slice(0, 12) + ' · 可在作品记录中查看');
    } else throw Error('service failed');
    if (recording) await recording.flush();
  } catch (e) {
    failed(e);
  } finally {
    busy = false;
    buttons.forEach((b) => (b.disabled = false));
    queue(160);
  }
}
el('record').onclick = async () => {
  el('record').disabled = true;
  try {
    if (!recording) {
      recordingId = null;
      el('play').hidden = true;
      recording = startSessionReplay(client, {
        consent: true,
        visual: true,
        flushIntervalMs: 1300,
        layoutIntervalMs: 250,
      });
      el('record').textContent = '停止录制';
      el('record').classList.add('recording');
      el('recorddot').classList.add('on');
      el('recordstate').textContent = '录制中 · 试试选择样式、生成或触发错误';
      const result = await recording.flush();
      if (result.state !== 'recording') throw Error('record failed');
    } else {
      const result = await recording.stop();
      if (result.state === 'stopped') recordingId = recording.replayId;
      recording = undefined;
      el('recordstate').textContent =
        result.state === 'stopped' ? '正在核实录制…' : '未完成 · ' + result.state;
      if (result.droppedFrames) msg('丢弃帧数 ' + result.droppedFrames, true);
      await refresh();
    }
  } catch (e) {
    recording?.revoke();
    recording = undefined;
    failed(e);
    el('recordstate').textContent = '录制出现异常';
  } finally {
    if (!recording) {
      el('record').textContent = '同意并开始录制';
      el('record').classList.remove('recording');
      el('recorddot').classList.remove('on');
    }
    el('record').disabled = false;
  }
};
document.querySelectorAll('.preset').forEach(
  (b) =>
    (b.onclick = () => {
      model = b.dataset.model;
      document.querySelectorAll('.preset').forEach((t) => t.setAttribute('aria-pressed', t === b));
      showPreview();
      client.track('model_selected', { model });
      msg('已选择「' + models[model] + '」，点击生成作品。');
      queue();
    }),
);
el('generate').onclick = () => generate(false);
el('fault').onclick = () => generate(true);
el('refresh').onclick = refresh;
el('scope').onchange = () => {
  filter = '';
  void refresh();
};
document.querySelectorAll('[data-kind]').forEach(
  (b) =>
    (b.onclick = () => {
      filter = filter === b.dataset.kind ? '' : b.dataset.kind;
      view();
      el('feed').scrollTop = 0;
    }),
);
el('history').onclick = () => setRoute('/history', true);
el('studio').onclick = el('back').onclick = () => setRoute('/studio', true);
window.addEventListener('popstate', () => setRoute(location.pathname, false));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) queue(550);
});
setRoute(location.pathname, false);
await rules.ready;
queue(650);
