import { eligible, selectorPattern } from './visual-support.js';

function uniqueSelector(target: EventTarget | null): string | undefined {
  if (!eligible(target) || target === document.body || target === document.documentElement) return;
  const candidates = ['#' + target.id];
  for (let i = 0; i < Math.min(target.classList.length, 32); i++)
    candidates.push('.' + target.classList.item(i));
  candidates.push(target.tagName.toLowerCase());
  return candidates.find(
    (value) =>
      value.length <= 128 &&
      selectorPattern.test(value) &&
      !/(?:password|secret|token|auth|email|phone|private|[0-9]{4}|[-_][a-f0-9]{6,})/i.test(
        value,
      ) &&
      document.querySelectorAll(value).length === 1,
  );
}

const pickerKey = Symbol.for('oneaster.telemetry.visual-picker.v1');
export function startVisualPicker(options: { onSelect: (selector: string) => void }): {
  stop: () => void;
} {
  if (typeof document === 'undefined' || !document.body || typeof options?.onSelect !== 'function')
    throw new Error('A browser document and selection handler are required');
  const active = globalThis as typeof globalThis & { [pickerKey]?: boolean };
  if (active[pickerKey]) throw new Error('Visual picker already active');
  const overlay = document.createElement('div');
  overlay.setAttribute('data-telemetry-ignore', '');
  overlay.setAttribute('role', 'status');
  overlay.style.cssText =
    'position:fixed;left:8px;top:8px;z-index:2147483647;background:#16473d;color:white;font:14px system-ui;padding:8px;pointer-events:none';
  const box = document.createElement('div');
  box.setAttribute('data-telemetry-ignore', '');
  box.style.cssText =
    'position:fixed;outline:2px solid #0da77f;background:#0da77f1a;pointer-events:none;z-index:2147483646';
  box.hidden = true;
  const hint = '点击选择唯一目标 · Esc 退出';
  overlay.textContent = hint;
  document.body.append(overlay, box);
  active[pickerKey] = true;
  const controller = new AbortController();
  const listen = { capture: true, signal: controller.signal };
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    delete active[pickerKey];
    overlay.remove();
    box.remove();
  }
  window.addEventListener(
    'pointerover',
    (event) => {
      const selector = uniqueSelector(event.target);
      box.hidden = !selector;
      overlay.textContent = selector
        ? selector + ' · ' + hint
        : '请选取唯一且非敏感的目标 · Esc 退出';
      if (!selector || !(event.target instanceof Element)) return;
      const { x, y, width, height } = event.target.getBoundingClientRect();
      Object.assign(box.style, {
        left: x + 'px',
        top: y + 'px',
        width: width + 'px',
        height: height + 'px',
      });
    },
    listen,
  );
  window.addEventListener(
    'click',
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const selector = uniqueSelector(event.target);
      if (!selector) return;
      stop();
      options.onSelect(selector);
    },
    listen,
  );
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') stop();
    },
    listen,
  );
  window.addEventListener('pagehide', stop, listen);
  return { stop };
}
