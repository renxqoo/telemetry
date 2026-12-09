import { clipUtf8 } from './redact.js';
import type { ErrorFrame } from './types.js';

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const schemePattern = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const nodeSchemePattern = /^node:[A-Za-z0-9_./-]+(?:[?#].*)?$/;
const webpackSchemePattern = /^webpack(?:-internal)?:\/\//;
const allowedFrameSchemes = new Set([
  'http',
  'https',
  'file',
  'node',
  'webpack',
  'webpack-internal',
]);

const v8WithFnPattern = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const v8BarePattern = /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;
const geckoPattern = /^\s*(.*?)@(.+):(\d+):(\d+)\s*$/;

export function sanitizeFrameFile(value: string): string | undefined {
  const file = value.trim();
  if (!file || file.includes('eval at')) return undefined;
  for (let i = 0; i < file.length; i += 1) {
    const code = file.charCodeAt(i);
    if (code < 32 || code === 127) return undefined;
  }
  let normalized: string | undefined;
  if (windowsDrivePattern.test(file)) {
    normalized = file.split(/[?#]/, 1)[0];
  } else {
    const scheme = schemePattern.exec(file)?.[1]?.toLowerCase();
    if (scheme) {
      if (!allowedFrameSchemes.has(scheme)) return undefined;
      if (scheme === 'node' && !nodeSchemePattern.test(file)) return undefined;
      if (scheme.startsWith('webpack') && !webpackSchemePattern.test(file)) return undefined;
      try {
        const url = new URL(file);
        if (url.username || url.password) return undefined;
        normalized =
          scheme === 'http' || scheme === 'https' || scheme === 'file'
            ? url.pathname || undefined
            : file.split(/[?#]/, 1)[0];
      } catch {
        return undefined;
      }
    } else if (file === 'native' || file.startsWith('//') || file.includes('://')) {
      return undefined;
    } else {
      normalized = file.split(/[?#]/, 1)[0] || undefined;
    }
  }
  if (!normalized) return undefined;
  return clipUtf8(normalized, 512).value || undefined;
}

function sanitizeFunctionName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^new\s+/, '');
  if (!trimmed || trimmed === '<anonymous>' || trimmed === 'eval') return undefined;
  let clean = '';
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code >= 32 && code !== 127) clean += trimmed[i]!;
  }
  if (!clean) return undefined;
  return clipUtf8(clean, 128).value || undefined;
}

export function parseErrorStack(stack: string | undefined, maxFrames = 30): ErrorFrame[] {
  if (typeof stack !== 'string' || !stack) return [];
  const cap = Math.max(0, Math.min(30, maxFrames));
  if (cap === 0) return [];
  const lines = stack.split(/\r?\n/);
  const frames: ErrorFrame[] = [];
  for (let i = 0; i < lines.length && frames.length < cap; i++) {
    const line = lines[i]!;
    if (!line || line.length > 2048) continue;
    let rawFn: string | undefined;
    let rawFile: string | undefined;
    let rawLine: string | undefined;
    let rawCol: string | undefined;

    const v8Fn = v8WithFnPattern.exec(line);
    if (v8Fn) {
      rawFn = v8Fn[1];
      rawFile = v8Fn[2];
      rawLine = v8Fn[3];
      rawCol = v8Fn[4];
    } else {
      const v8Bare = v8BarePattern.exec(line);
      if (v8Bare) {
        rawFile = v8Bare[1];
        rawLine = v8Bare[2];
        rawCol = v8Bare[3];
      } else {
        const gecko = geckoPattern.exec(line);
        if (gecko) {
          rawFn = gecko[1];
          rawFile = gecko[2];
          rawLine = gecko[3];
          rawCol = gecko[4];
        }
      }
    }

    if (!rawFile || !rawLine || !rawCol) continue;
    const file = sanitizeFrameFile(rawFile);
    if (!file) continue;
    const lineNum = Number(rawLine);
    const colNum = Number(rawCol);
    if (
      !Number.isSafeInteger(lineNum) ||
      lineNum < 1 ||
      !Number.isSafeInteger(colNum) ||
      colNum < 0
    )
      continue;
    const fn = sanitizeFunctionName(rawFn);
    const frame: ErrorFrame = {
      file,
      line: lineNum,
      column: colNum > 0 ? colNum - 1 : 0,
    };
    if (fn) frame.function = fn;
    frames.push(frame);
  }
  return frames;
}
