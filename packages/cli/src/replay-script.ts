export const playerScript = `
'use strict';
const el = id => document.getElementById(id);
const frames = JSON.parse(el('frames').textContent);
const duration = frames.at(-1).t;
const stage = el('stage');
const canvas = el('canvas');
const ctx = canvas.getContext('2d');
const seek = el('seek');
const toggle = el('play-toggle');
const speed = el('speed');
const events = el('events');
const rows = el('rows');
const rowHeight = 48;
const labels = {layout:'页面布局', click:'点击', move:'移动指针', scroll:'滚动', hidden:'页面隐藏', visible:'页面可见', navigate:'页面切换', end:'录制结束'};
const colors = {block:'#eef2f6', text:'#b9c8d8', button:'#239e93', link:'#60bfb3', media:'#c3d4e5', field:'#fafcfc', nav:'#dce6ee', heading:'#7b96af', masked:'#dae2ea'};
let position = 0;
let playing = false;
let active = -1;
let lastTick = 0;
let animation;
let image;
let imageLayout;

function format(ms) {
  const whole = Math.floor(ms / 1000);
  const pad = n => String(n).padStart(2, '0');
  return pad(Math.floor(whole / 60)) + ':' + pad(whole % 60) + '.' + Math.floor(ms % 1000 / 100);
}

function indexFrames() {
  let state = {page:1, hidden:false};
  return frames.map(frame => {
    state = {...state};
    switch (frame.type) {
      case 'layout':
        state.layout = frame;
        state.x = frame.scroll_x;
        state.y = frame.scroll_y;
        state.navigating = false;
        break;
      case 'click':
        state.click = frame;
        state.pointer = frame;
        break;
      case 'move':
        state.pointer = frame;
        break;
      case 'scroll':
        state.x = frame.x;
        state.y = frame.y;
        break;
      case 'navigate':
        state.page++;
        state.navigating = true;
        state.pointer = state.click = null;
        state.x = state.y = 0;
        break;
      case 'hidden':
      case 'visible':
        state.hidden = frame.type === 'hidden';
        break;
    }
    return state;
  });
}

const states = indexFrames();

function drawBox(box, offsetX, offsetY) {
  const {kind, w, h} = box;
  const x = box.x + (box.fixed?0:offsetX);
  const y = box.y + (box.fixed?0:offsetY);
  ctx.fillStyle = box.tone==null||kind==='masked'?colors[kind]:'rgb('+[16,4,1].map(k=>(Math.floor(box.tone/k)%4)*85).join(',')+')';
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, box.radius??Math.min(6, w / 4, h / 4));
  ctx.fill();
  if (kind === 'field' || kind === 'block') {
    ctx.lineWidth = kind === 'field' ? 2 : 1;
    ctx.strokeStyle = kind === 'field' ? '#41aa9e' : '#d9e0ea';
    ctx.stroke();
  } else if (kind === 'masked') {
    ctx.save();
    ctx.clip();
    ctx.strokeStyle = '#acbaca';
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (let i = -h; i < w; i += Math.max(10, (w+h)/160)) {
      ctx.moveTo(x+i, y+h);
      ctx.lineTo(x+i+h, y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawPointer(state, scale) {
  if (!state.pointer) return;
  let {x, y, t} = state.pointer;
  const next = frames[active+1];
  if (next && next.type === 'move' && next.t > t && next.t - t <= 250) {
    const p = (position - t) / (next.t - t);
    x += (next.x - x) * p;
    y += (next.y - y) * p;
  }
  ctx.save();
  const click = state.click;
  if (click && position - click.t < 600) {
    const p = (position - click.t) / 600;
    ctx.globalAlpha = 1 - p;
    ctx.lineWidth = 2.5 / scale;
    ctx.fillStyle = '#ef6d3538';
    ctx.strokeStyle = '#ef6d35';
    ctx.beginPath();
    ctx.arc(click.x, click.y, (11 + p * 24) / scale, 0, Math.PI*2);
    ctx.fill();
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.translate(x, y);
  ctx.scale(1/scale, 1/scale);
  ctx.fillStyle = '#112238';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(3, 20);
  ctx.lineTo(7, 14);
  ctx.lineTo(12, 22);
  ctx.lineTo(16, 20);
  ctx.lineTo(11, 12);
  ctx.lineTo(18, 11);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function draw() {
  const state = states[active];
  const layout = state.layout;
  const scale = Math.min((stage.clientWidth - 32) / layout.width, (stage.clientHeight - 32) / layout.height);
  if (scale <= 0) return;
  const width = Math.max(1, Math.round(layout.width * scale));
  const height = Math.max(1, Math.round(layout.height * scale));
  const density = Math.min(devicePixelRatio, 2, 2560 / Math.max(width, height));
  const w = Math.max(1, Math.round(width*density));
  const h = Math.max(1, Math.round(height*density));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
  }
  ctx.setTransform(w/layout.width,0,0,h/layout.height,0,0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0,0,layout.width,layout.height);
  if (state.navigating || state.hidden) return;
  if(layout.webp) {
    if(imageLayout !== layout) {
      if(image) image.onload = null;
      imageLayout = layout;
      image = new Image();
      image.onload = () => { if(states[active].layout===layout) draw() };
      image.src = 'data:image/webp;base64,' + layout.webp;
    }
    if(image.complete && image.naturalWidth) ctx.drawImage(image,0,0,layout.width,layout.height);
  }
  for (const box of layout.boxes) drawBox(box, layout.scroll_x - state.x, layout.scroll_y - state.y);
  drawPointer(state, scale);
}

function makeRow(index) {
  const frame = frames[index];
  const button = document.createElement('button');
  button.className = 'event';
  button.dataset.index = index;
  button.dataset.type = frame.type;
  button.style.height = rowHeight + 'px';
  const at = document.createElement('time');
  at.textContent = format(frame.t);
  const dot = document.createElement('i');
  dot.className = 'dot';
  const details = document.createElement('small');
  if ('x' in frame) details.textContent = frame.x + ', ' + frame.y;
  if (frame.type === 'layout') details.textContent = frame.width + ' × ' + frame.height;
  if (frame.type === 'navigate') details.textContent = '第 ' + states[index].page + ' 页';
  button.append(at, dot, labels[frame.type], details);
  button.onclick = () => {
    setPlaying(false);
    if (frame.type === 'navigate') {
      const next = frames.findIndex((item, i) =>
        i > index && ['layout', 'navigate', 'hidden'].includes(item.type));
      if (frames[next]?.type === 'layout') return update(frames[next].t, next);
    }
    update(frame.t, index);
  };
  return button;
}

let firstRow = -1;
let lastRow = -1;
function displayRows() {
  const first = Math.max(0, Math.floor(events.scrollTop / rowHeight) - 5);
  const last = Math.min(frames.length, Math.ceil((events.scrollTop + events.clientHeight) / rowHeight) + 5);
  if (first !== firstRow || last !== lastRow) {
    const items = [];
    for (let i = first; i < last; i++) items.push(makeRow(i));
    rows.replaceChildren(...items);
    rows.style.paddingTop = first * rowHeight + 'px';
    firstRow = first;
    lastRow = last;
  }
  for (const row of rows.children) row.setAttribute('aria-current', String(Number(row.dataset.index) === active));
}

function frameAt(ms) {
  let low = 0, high = frames.length;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (frames[mid].t <= ms) low = mid;
    else high = mid;
  }
  return low;
}

function selectFrame(index) {
  active = index;
  const state = states[index];
  const {width, height} = state.layout;
  el('status').textContent = state.hidden ? '页面隐藏' : state.navigating ? '页面切换' : '页面可见';
  el('status').dataset.hidden = String(state.hidden);
  el('page').textContent = '第 ' + state.page + ' 页';
  el('viewport').textContent = width + ' × ' + height;
  el('scroll').textContent = '滚动 ' + state.x + ', ' + state.y;
  el('shade').hidden = !(state.hidden || state.navigating);
  el('shade').textContent = state.hidden ? '页面已隐藏' : '等待新页面布局';
  const top = index * rowHeight;
  if (top < events.scrollTop || top + rowHeight > events.scrollTop + events.clientHeight)
    events.scrollTop = Math.max(0, top - 2 * rowHeight);
  displayRows();
}

function update(ms, index = frameAt(ms)) {
  const oldTime = position;
  position = ms;
  seek.value = Math.floor(ms);
  const current = format(ms);
  if (el('current-time').textContent !== current) {
    el('current-time').textContent = current;
    seek.setAttribute('aria-valuetext', current);
  }
  const changed = index !== active;
  if (changed) selectFrame(index);
  const click = states[index].click;
  if (changed || (click && Math.min(ms, oldTime) - click.t < 600) || frames[index+1]?.type === 'move') draw();
  if (position === duration && playing) setPlaying(false);
  if (!playing) el('action').textContent = position === duration && duration > 0 ? '重播' : '播放';
}

function tick(now) {
  const elapsed = Math.max(0, now - lastTick);
  lastTick = now;
  update(Math.min(duration, position + elapsed * Number(speed.value)));
  if (playing) animation = requestAnimationFrame(tick);
}

function setPlaying(on) {
  cancelAnimationFrame(animation);
  if (on && position === duration) update(0);
  playing = on;
  toggle.setAttribute('aria-pressed', String(on));
  el('action').textContent = on ? '暂停' : '播放';
  if (on) {
    lastTick = performance.now();
    animation = requestAnimationFrame(tick);
  }
}

toggle.onclick = () => setPlaying(!playing);
seek.max = duration;
seek.disabled = toggle.disabled = duration === 0;
seek.oninput = () => {
  lastTick = performance.now();
  update(Number(seek.value));
};
el('pages').textContent = states.at(-1).page;
el('clicks').textContent = frames.filter(frame => frame.type === 'click').length;
el('length').textContent = el('total-time').textContent = format(duration);
rows.style.height = frames.length * rowHeight + 'px';
events.addEventListener('scroll', displayRows, { passive:true });
const fault = el('fault');
if (fault) fault.onclick = () => {
  setPlaying(false);
  update(Number(fault.dataset.offset));
};
update(fault ? Number(fault.dataset.offset) : 0);
new ResizeObserver(() => { draw(); displayRows(); }).observe(stage);
`;
