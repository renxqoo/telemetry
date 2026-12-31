import { replayLimits, validReplayImage } from '../../../protocol/src/replay.js';
import { redactText } from '../../../protocol/src/redact.js';

type Paint = CanvasRenderingContext2D;
const publicArea = '[data-telemetry-replay="public"]';
const maskColor = '#a4acb8';
const maxCapturePixels = 1024 * 768;
const maxTextLength = 640;
const maxLines = 20;

function mask(ctx: Paint, rect: DOMRect) {
  ctx.fillStyle = maskColor;
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
}

function gradient(ctx: Paint, value: string, rect: DOMRect) {
  const { x, y, width: w, height: h } = rect;
  const linear = /^linear-gradient\(([-.\d]+)deg,/.exec(value);
  const radial = /^radial-gradient\(circle at ([.\d]+)% ([.\d]+)%,/.exec(value);
  let fill: CanvasGradient;
  if (linear) {
    const a = (Number(linear[1]) * Math.PI) / 180;
    const dx = Math.sin(a),
      dy = -Math.cos(a);
    const half = (Math.abs(dx) * w + Math.abs(dy) * h) / 2;
    fill = ctx.createLinearGradient(
      x + w / 2 - dx * half,
      y + h / 2 - dy * half,
      x + w / 2 + dx * half,
      y + h / 2 + dy * half,
    );
  } else if (radial) {
    const cx = (w * Number(radial[1])) / 100,
      cy = (h * Number(radial[2])) / 100;
    fill = ctx.createRadialGradient(
      x + cx,
      y + cy,
      0,
      x + cx,
      y + cy,
      Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)),
    );
  } else return;
  const stops = Array.from(value.matchAll(/(rgba?\([\d., ]+\))(?: ([.\d]+)(%)?)?/g));
  if (stops.length < 2) return;
  for (const [i, stop] of stops.entries()) {
    const n = stop[2] && stop[3] ? Number(stop[2]) / 100 : i / (stops.length - 1);
    fill.addColorStop(Math.min(1, n), stop[1]!);
  }
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
}

function background(ctx: Paint, style: CSSStyleDeclaration, r: DOMRect) {
  const { x, y, width: w, height: h } = r;
  ctx.fillStyle = style.backgroundColor;
  ctx.fillRect(x, y, w, h);
  const layers = style.backgroundImage;
  if (layers.length < 1500 && !layers.includes('url(')) {
    for (const layer of layers.split(/, (?=(?:linear|radial)-gradient)/).reverse())
      gradient(ctx, layer, r);
  }
  const edges = [
    [style.borderTopWidth, style.borderTopColor, 0, 0, w, 0],
    [style.borderRightWidth, style.borderRightColor, w, 0, 0, h],
    [style.borderBottomWidth, style.borderBottomColor, 0, h, w, 0],
    [style.borderLeftWidth, style.borderLeftColor, 0, 0, 0, h],
  ] as const;
  for (const [size, color, left, top, width, height] of edges) {
    const n = parseFloat(size);
    if (n > 0) {
      ctx.fillStyle = color;
      ctx.fillRect(x + left - (left ? n : 0), y + top - (top ? n : 0), width || n, height || n);
    }
  }
}

function drawText(ctx: Paint, text: Text, style: CSSStyleDeclaration, allowed: boolean) {
  const range = document.createRange();
  range.selectNodeContents(text);
  const rects = range.getClientRects();
  if (!rects.length) return;
  const security = style.getPropertyValue('-webkit-text-security');
  const raw =
    allowed && (!security || security === 'none') && text.length <= maxTextLength ? text.data : '';
  if (
    !raw ||
    rects.length > maxLines ||
    redactText(raw).redacted ||
    /@|\d{6}|(?:password|token|secret|bearer|cookie|api[_-]?key)/i.test(raw)
  ) {
    for (let i = 0; i < Math.min(maxLines, rects.length); i++) mask(ctx, rects[i]!);
    return;
  }
  ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
  ctx.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
  ctx.fillStyle = style.color;
  ctx.textBaseline = 'middle';
  let start = 0;
  for (const rect of rects) {
    let end = raw.length;
    if (rects.length > 1) {
      let low = start;
      while (low < end) {
        const mid = Math.ceil((low + end) / 2);
        range.setStart(text, start);
        range.setEnd(text, mid);
        if (range.getClientRects().length > 1) end = mid - 1;
        else low = mid;
      }
    }
    const line = raw.slice(start, end).replace(/\s+/g, ' ').trim();
    if (line && rect.width > 0) {
      ctx.fillText(line, rect.x, rect.y + rect.height / 2, rect.width);
    }
    start = end;
  }
}

function paint(ctx: Paint, width: number, height: number, excluded: string, limit: number) {
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  const root = document.documentElement;
  for (const el of [root, document.body]) {
    if (!el) continue;
    ctx.fillStyle = window.getComputedStyle(el).backgroundColor;
    ctx.fillRect(0, 0, width, height);
  }
  let remaining = limit;
  function visit(node: Element, approved: boolean, depth: number) {
    if (depth > 64) return;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return;
    const r = node.getBoundingClientRect();
    const visible =
      r.right > 0 &&
      r.bottom > 0 &&
      r.left < width &&
      r.top < height &&
      r.width > 0 &&
      r.height > 0;
    const container = node === root || node === document.body;
    if (node.matches(excluded) || node.shadowRoot || node.tagName.includes('-')) {
      if (visible) mask(ctx, r);
      return;
    }
    const allowed = approved || node.matches(publicArea);
    ctx.save();
    ctx.globalAlpha *= Number(style.opacity);
    if (visible && !container) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(
        r.x,
        r.y,
        r.width,
        r.height,
        Math.max(0, parseFloat(style.borderTopLeftRadius) || 0),
      );
      ctx.clip();
      background(ctx, style, r);
      if (node instanceof HTMLImageElement) {
        if (
          allowed &&
          node.complete &&
          node.naturalWidth &&
          URL.parse(node.currentSrc)?.origin === location.origin
        ) {
          ctx.drawImage(node, r.x, r.y, r.width, r.height);
        } else mask(ctx, r);
      }
      if (node.matches('canvas,svg,video,audio')) mask(ctx, r);
      ctx.restore();
    }
    if (!container && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) {
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.width, r.height);
      ctx.clip();
    }
    if (!node.matches('canvas,svg,video,audio')) {
      for (let child = node.firstChild; child && remaining > 0; child = child.nextSibling) {
        remaining--;
        if (child instanceof Element) visit(child, allowed, depth + 1);
        else if (child instanceof Text && (visible || container || style.display === 'contents'))
          drawText(ctx, child, style, allowed);
      }
    }
    ctx.restore();
  }
  visit(root, false, 0);
}

function imagePayload(data: string) {
  if (data.length > replayLimits.visualChars + 4096) return;
  const binary = atob(data);
  if (binary.slice(12, 16) === 'VP8 ') return data;
  if (binary.slice(12, 16) !== 'VP8X' || binary.slice(30, 34) !== 'ICCP') return;
  const view = new DataView(Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer);
  const profile = view.getUint32(34, true);
  const offset = 38 + profile + (profile % 2);
  if (binary.slice(offset, offset + 4) !== 'VP8 ') return;
  const length = binary.length - offset + 4;
  return btoa(
    'RIFF' + String.fromCharCode(length & 255, length >> 8, 0, 0) + 'WEBP' + binary.slice(offset),
  );
}

export function captureVisual(width: number, height: number, excluded: string, limit: number) {
  try {
    const scale = Math.min(
      1,
      replayLimits.visualEdge / Math.max(width, height),
      Math.sqrt(maxCapturePixels / (width * height)),
    );
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor(height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.scale(canvas.width / width, canvas.height / height);
    paint(ctx, width, height, excluded, limit);
    for (const [factor, quality] of [
      [1, 0.8],
      [0.5, 0.68],
      [0.25, 0.45],
    ] as const) {
      const image = factor === 1 ? canvas : document.createElement('canvas');
      if (factor !== 1) {
        image.width = Math.max(1, Math.round(canvas.width * factor));
        image.height = Math.max(1, Math.round(canvas.height * factor));
        image
          .getContext('2d', { alpha: false })
          ?.drawImage(canvas, 0, 0, image.width, image.height);
      }
      const url = image.toDataURL('image/webp', quality);
      if (!url.startsWith('data:image/webp;base64,')) return;
      const value = imagePayload(url.slice(url.indexOf(',') + 1));
      if (value && validReplayImage(value)) return value;
    }
  } catch {
    return;
  }
}
