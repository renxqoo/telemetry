import { createHash } from 'node:crypto';
import type { ReplayFrame } from '../../protocol/src/replay.js';
import { playerScript } from './replay-script.js';

const style = `
* { box-sizing: border-box }
:root { color-scheme:light; --ink:#14273d; --muted:#586b82; --line:#e1e7ee; --accent:#00675f; --soft:#e2f5ef }
body { margin:0; background:#eff3f6; color:var(--ink); font:14px/1.5 system-ui,"PingFang SC","Microsoft Yahei",sans-serif; font-variant-numeric:tabular-nums }
h1,h2,p { margin:0 }
main { width:min(95%,1380px); margin:auto; padding:clamp(16px,3.8vh,44px) 0 }
header,.row,.brand,.tools,.meta,.legend,.event,.mark,#play-toggle { display:flex; align-items:center }
header,.row,.tools { justify-content:space-between }
header { gap:14px; margin:0 0 20px; flex-wrap:wrap }
.brand { gap:12px }
.mark { width:42px; height:42px; border-radius:13px; background:var(--accent); justify-content:center; color:#fff; box-shadow:0 3px 8px #09354420 }
.triangle { display:inline-block; border:7px solid transparent; border-left:11px solid; border-right:0; margin-left:3px }
.mark .triangle { padding:0; filter:drop-shadow(-5px 0 #49baa8); margin-left:7px }
h1 { font-size:22px; line-height:1.3; letter-spacing:.04em }
.sub { font-size:12px; color:var(--muted) }
.meta,.legend { flex-wrap:wrap; gap:14px; color:var(--muted); font-size:13px }
.meta strong { color:var(--ink); font-size:16px; font-weight:650; margin-right:4px }
#fault { border-radius:8px; font-weight:600; color:#983723; background:#ffede8; padding:8px 12px; margin:0 8px 12px 0 }
#fault:hover { background:#ffdfd6 }
#unfinished { padding:8px 14px; margin:0 0 16px; border:1px solid #edd7ab; background:#fff6e1; color:#8c530a; border-radius:10px; font-size:13px }
.workspace { display:grid; grid-template-columns:minmax(0,1fr) clamp(280px,24%,340px); gap:18px }
.panel { border:1px solid #dce4eb; background:white; box-shadow:0 4px 18px #112b4810; border-radius:18px; overflow:hidden }
.row { padding:0 20px; gap:12px; min-height:56px; flex-wrap:wrap }
#status { color:var(--accent); background:var(--soft); border-radius:16px; padding:4px 10px; font-weight:600; font-size:12px }
#status[data-hidden="true"] { background:#edf0f6; color:#526179 }
#status:before,.dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:7px; background:currentColor; content:"" }
#viewport,#scroll { font-size:12px; color:var(--muted) }
#stage { position:relative; height:clamp(300px,calc(100vh - 332px),750px); display:grid; place-items:center; background-color:#192a3e; background-image:radial-gradient(#ffffff19 1px,transparent 1px); background-size:17px 17px; overflow:hidden }
canvas { display:block; border-radius:3px; box-shadow:0 6px 30px #08101b66; background:white }
#shade { position:absolute; inset:0; display:grid; place-content:center; background:#142538dd; color:white; letter-spacing:.08em }
#shade[hidden] { display:none }
.controls { padding:16px 21px 20px }
button,select,input { font:inherit; color:inherit; cursor:pointer; accent-color:var(--accent) }
button { border:0; background:transparent }
button:focus-visible,select:focus-visible,input:focus-visible { outline:3px solid #2a90dc; outline-offset:-3px }
button:disabled { cursor:default; opacity:.55 }
#seek { width:100%; height:20px; margin:0 0 13px; display:block }
.tools { gap:14px }
#play-toggle { gap:10px; justify-content:center; height:40px; min-width:96px; border-radius:10px; background:var(--accent); color:white; font-weight:600 }
#play-toggle:hover { background:#00504b }
#play-toggle[aria-pressed="true"] .triangle { width:11px; height:14px; border:solid; border-width:0 4px; margin-left:0 }
.clock { flex:1; white-space:nowrap; font:14px/1.5 ui-monospace,monospace; color:var(--muted) }
#current-time { font-weight:bold; color:var(--ink) }
select { appearance:auto; background:#f5f8fa; padding:7px 9px; border:1px solid var(--line); border-radius:8px }
h2 { font-size:16px }
aside { display:flex; flex-direction:column; min-width:0 }
aside .row { border-bottom:1px solid var(--line) }
#events { flex:1; min-height:0; overflow:auto; position:relative; scrollbar-width:thin; scrollbar-color:#bccbd6 transparent }
#rows { position:absolute; width:100%; top:0; left:0 }
.event { width:100%; gap:12px; text-align:left; padding:0 18px; border-bottom:1px solid #f0f3f6; font-size:13px; white-space:nowrap }
.event:hover { background:#f3f7f8 }
.event[aria-current="true"] { background:var(--soft); box-shadow:inset 3px 0 var(--accent); color:var(--accent); font-weight:600 }
.event time { font:12px ui-monospace,monospace; color:var(--muted) }
.event .dot { color:#7d92ab; margin:0 }
.event[data-type="click"] .dot { color:#e76632; box-shadow:0 0 0 4px #e7663220 }
.event[data-type="navigate"] .dot,.event[data-type="layout"] .dot { color:#06998f }
.event small { color:var(--muted); margin-left:auto; font-weight:400; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.legend { margin-top:16px; font-size:12px; gap:8px 18px }
.legend span { display:inline-flex; align-items:center; gap:6px }
.legend i { width:12px; height:9px; border-radius:3px; background:#99b3c9 }
.legend .action { background:#239e93 }
.legend .mask { background:repeating-linear-gradient(130deg,#9eabb9 0 2px,#d5dee7 2px 5px) }
.legend .click { width:10px; height:10px; border-radius:50%; border:2px solid #e76632; background:none }
@media(max-width:850px) {
  main { width:94%; max-width:730px }
  .workspace { grid-template-columns:1fr; gap:14px }
  #stage { height:clamp(240px,48vh,550px) }
  aside { height:320px }
  header { margin-bottom:14px }
}
@media(max-width:510px) {
  .row { padding:10px 14px; gap:7px; min-height:48px }
  .row .meta,.meta { gap:8px }
  .tools { gap:6px }
  .clock { font-size:12px; text-align:center }
  .controls { padding:10px 12px 14px }
  #play-toggle { min-width:70px; gap:6px; font-size:13px }
  select { padding:7px 3px }
  #seek { margin-bottom:8px }
  .legend { gap:6px 12px }
}
`;

function digest(source: string): string {
  return createHash('sha256').update(source).digest('base64');
}

export function renderReplay(frames: ReplayFrame[], ended: boolean, errorOffset?: number): string {
  const data = JSON.stringify(frames)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; base-uri 'none'; form-action 'none'; script-src 'sha256-${digest(playerScript)}'; style-src 'sha256-${digest(style)}'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>行为回放 · 离线查看</title>
<style>${style}</style>
</head>
<body>
<main>
<header>
  <div class="brand"><div class="mark" aria-hidden="true"><i class="triangle"></i></div>
    <div><h1>行为回放</h1><p class="sub">离线查看 · ${frames.some((f) => f.type === 'layout' && f.webp) ? '脱敏界面与操作' : '布局轮廓与操作'}</p></div>
  </div>
  <div class="meta"><span><strong id="pages"></strong>个页面</span><span><strong id="clicks"></strong>次点击</span><span>时长 <strong id="length"></strong></span></div>
</header>
${ended ? '' : '<p id="unfinished">录制未结束。当前快照仅包含导出时已收到的操作。</p>'}
${errorOffset !== undefined ? `<p class="sub"><button id="fault" data-offset="${errorOffset}">跳至错误发生位置 · ${errorOffset} 毫秒</button> 依据浏览器时间定位，设备时钟变化可能造成偏差。</p>` : ''}
<div class="workspace">
  <section class="panel" aria-label="回放画面">
    <div class="row">
      <div class="meta"><span id="status"></span><span id="page"></span></div>
      <div class="meta"><span id="viewport"></span><span id="scroll"></span></div>
    </div>
    <div id="stage"><canvas id="canvas" aria-label="页面布局与指针位置"></canvas><div id="shade" hidden></div></div>
    <div class="controls">
      <input type="range" id="seek" aria-label="播放进度" min="0" step="1" value="0">
      <div class="tools">
        <button id="play-toggle" aria-pressed="false"><i class="triangle" aria-hidden="true"></i><span id="action">播放</span></button>
        <div class="clock"><span id="current-time"></span> / <span id="total-time"></span></div>
        <select id="speed" aria-label="播放速度"><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option><option value="4">4×</option></select>
      </div>
    </div>
  </section>
  <aside class="panel" aria-label="操作时间线">
    <div class="row"><h2>操作时间线</h2><span class="sub">点击事件跳转</span></div>
    <div id="events" tabindex="0"><div id="rows"></div></div>
  </aside>
</div>
<footer class="legend"><span><i></i>页面元素</span><span><i class="action"></i>可交互区域</span><span><i class="mask"></i>已遮挡</span><span><i class="click"></i>点击位置</span></footer>
<noscript>此回放需要在浏览器中启用 JavaScript。</noscript>
</main>
<script id="frames" type="application/json">${data}</script>
<script>${playerScript}</script>
</body>
</html>
`;
}
