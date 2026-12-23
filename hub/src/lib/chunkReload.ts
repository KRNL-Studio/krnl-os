/** A tab opened before a deploy still asks for the old hashed files, which no longer exist, so
 *  opening a page that has not loaded yet fails. The fix is a reload, once. */

const KEY = 'atlas.chunkReload';
const MAX_ATTEMPTS = 12;

export const isChunkError = (e: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    e instanceof Error ? e.message : String(e),
  );

export const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

function canReload() {
  try {
    const last = sessionStorage.getItem(KEY);
    return !last || Date.now() - Number(last) >= 60_000;
  } catch {
    return false;
  }
}

let waiting: { path: string; cancel: () => void } | undefined;

/** Only a mounted failure asks for a reload. Leaving it cancels both the HEAD and the next retry.
 *  A bare import has no component, so check the path too, including after the request returns. */
export function reloadForUpdate(onRefused?: () => void): (() => void) | undefined {
  const { pathname: path, href } = window.location;
  if (waiting && waiting.path !== path) waiting.cancel();
  if (waiting || !canReload()) {
    onRefused?.();
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    if (waiting?.cancel === cancel) waiting = undefined;
    clearTimeout(timer);
    controller.abort();
  }
  waiting = { path, cancel };

  function waitUntilVisible() {
    if (document.visibilityState !== 'hidden') return false;
    document.addEventListener('visibilitychange', () => void check(1_000), { once: true, signal });
    return true;
  }

  async function check(pause: number) {
    if (signal.aborted || window.location.pathname !== path) return cancel();
    if (waitUntilVisible()) return;
    attempts++;
    let answered = false;
    if (!offline()) {
      // Give each probe its own deadline. Leaving the page still cancels the whole retry loop.
      const probe = new AbortController();
      const abort = () => probe.abort();
      signal.addEventListener('abort', abort);
      const deadline = setTimeout(abort, 5_000);
      try {
        const res = await fetch(href, { method: 'HEAD', cache: 'no-store', signal: probe.signal });
        answered = res.status < 500;
      } catch {
        // The home may still be starting.
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
      }
    }
    if (signal.aborted || window.location.pathname !== path) return cancel();
    if (attempts >= MAX_ATTEMPTS && (!answered || offline() || document.visibilityState === 'hidden')) {
      cancel();
      return onRefused?.();
    }
    if (waitUntilVisible()) return;
    if (!answered || offline()) {
      timer = setTimeout(() => void check(Math.min(pause * 2, 10_000)), pause);
      return;
    }

    cancel();
    // A dialog may live outside the failed panel. Leave the choice with the person editing it.
    if (
      document.querySelector(
        ':is(dialog[open], [role="dialog"], [role="alertdialog"]):not([data-closed], [data-ending-style], [hidden], [aria-hidden="true"])',
      ) ||
      document.activeElement?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
    ) {
      return onRefused?.();
    }
    try {
      // Without this stamp a missing file can send the tab into a reload loop.
      const stamp = String(Date.now());
      sessionStorage.setItem(KEY, stamp);
      if (sessionStorage.getItem(KEY) !== stamp) return onRefused?.();
    } catch {
      onRefused?.();
      return;
    }
    if (offline()) return onRefused?.();
    window.location.reload();
  }
  void check(1_000);
  return cancel;
}

/**
 * Catch a failed chunk that a page really asked for: React.lazy reaches the page's boundary, and a bare import() that
 * nobody caught reaches the handler below. Vite's `vite:preloadError` is not heard: it fires for a prefetch too (a
 * pointer passing over a sidebar link), and a reload armed by that could throw away what someone was typing. Nor is
 * it cancelled, or Vite swallows the error and the import gives nothing, so the page's panel could not say why.
 */
export function installChunkReload() {
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkError(e.reason)) {
      if (reloadForUpdate()) e.preventDefault();
      return;
    }
    // The entry must still start if a dependency of the reporter is missing.
    const path = window.location.pathname;
    void import('./reportError')
      .then(({ reportClientError }) => reportClientError(e.reason, path))
      .catch(() => {});
  });
}
