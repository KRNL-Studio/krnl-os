import type { vi } from 'vitest';

/** happy-dom never calls a ResizeObserver. A browser calls it once for whatever it starts to watch, when the page has been laid out. */
export const stubSizes = (on: typeof vi) =>
  on.stubGlobal(
    'ResizeObserver',
    class {
      live = true;
      constructor(readonly tell: () => void) {}
      observe() {
        queueMicrotask(() => this.live && this.tell());
      }
      unobserve() {}
      disconnect() {
        this.live = false;
      }
    },
  );
