import type { BrowserClient } from '../types.js';
import type { SessionReplay } from './replay.js';

export function createRecording(
  load: (current: () => boolean) => BrowserClient | null | Promise<BrowserClient | null>,
  allowed: () => boolean,
  device: () => string | undefined,
) {
  let stop: (() => void) | undefined;
  function start(consent: () => boolean) {
    stop?.();
    let recording: SessionReplay | undefined;
    let cancelled = false;
    let generation = 0;
    function current() {
      if (!cancelled && allowed() && consent()) return true;
      cancel();
      return false;
    }
    function cancel() {
      if (cancelled) return;
      cancelled = true;
      window.removeEventListener('pageshow', resume);
      recording?.revoke();
    }
    async function begin() {
      const id = ++generation;
      if (!current()) return;
      if (recording) await recording.stop();
      if (id !== generation || !current()) return;
      const [client, sdk] = await Promise.all([
        load(current),
        import('@oneaster/telemetry/browser/replay'),
      ]);
      if (!client || id !== generation || !current()) return;
      recording = sdk.startSessionReplay(client, {
        consent: current,
        visual: true,
        deviceId: device(),
      });
      await recording.flush();
    }
    function resume(event: PageTransitionEvent) {
      if (event.persisted) void begin().catch(cancel);
    }
    stop = cancel;
    window.addEventListener('pageshow', resume);
    void begin().catch(cancel);
  }
  return { start, cancel: () => stop?.() };
}
