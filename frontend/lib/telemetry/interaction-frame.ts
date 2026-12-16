import type { InteractionHandle } from './interaction';

export function isTimingElementVisible(element: HTMLElement) {
  if (!element.isConnected || !element.getClientRects().length) return false;
  const { visibility, opacity } = window.getComputedStyle(element);
  return visibility === 'visible' && opacity !== '0';
}

export function observeTimingFrame(handle: InteractionHandle, callback: () => void) {
  let frame: number | undefined;
  let closed = false;
  function stop() {
    closed = true;
    const pending = frame;
    frame = undefined;
    try {
      if (pending !== undefined) cancelAnimationFrame(pending);
    } catch {
      // Ignore callbacks from frames the platform failed to cancel.
    }
  }
  const release = handle.addCleanup(stop);
  if (!closed) {
    try {
      frame = requestAnimationFrame(() => {
        if (closed) return;
        closed = true;
        frame = undefined;
        release();
        try {
          callback();
        } catch {
          // Platform observation failures cannot affect the editor.
        }
      });
    } catch {
      stop();
      release();
    }
  }
  return () => {
    stop();
    release();
  };
}
