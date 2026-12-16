/** A tab opened before a deploy still asks for the old hashed files, which no longer exist, so
 *  opening a page that has not loaded yet fails. The fix is a reload, once. */

const KEY = 'atlas.chunkReload';

export const isChunkError = (e: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    e instanceof Error ? e.message : String(e),
  );

/** Reload, unless we already did in the last minute (then the files really are missing). A file also fails
 *  when the home that serves this page does not answer (a local core stopped or still starting, a server
 *  away): a reload then lands on the browser's own error page, which never comes back by itself. So the
 *  reload waits until this page's address answers again, and happens at once after a deploy. */
export function reloadForUpdate(): boolean {
  if (waiting) return true;
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0);
    if (Date.now() - last < 60_000) return false;
  } catch {
    return false;
  }
  waiting = true;
  void served().then(() => {
    try {
      sessionStorage.setItem(KEY, String(Date.now()));
    } catch {
      // It was readable a moment ago; reload all the same.
    }
    showUpdating();
    window.location.reload();
  });
  return true;
}

let waiting = false;

/** Settles once this page's address answers at all, asking again with pauses that grow to ten seconds. */
async function served(): Promise<void> {
  for (let pause = 1_000; ; pause = Math.min(pause * 2, 10_000)) {
    try {
      await fetch(window.location.href, { method: 'HEAD', cache: 'no-store' });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

function showUpdating() {
  if (document.getElementById('atlas-updating')) return;
  const el = document.createElement('div');
  el.id = 'atlas-updating';
  el.setAttribute('role', 'status');
  el.textContent = 'KRNL OS was updated. Reloading…';
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--background,#ffffff);color:var(--foreground,#1c1c1b);font:500 15px system-ui,sans-serif';
  document.body.appendChild(el);
}

/** Catch every failed chunk, wherever it was asked for: Vite's preload helper, React.lazy, a bare import(). */
export function installChunkReload() {
  window.addEventListener('vite:preloadError', (e) => {
    e.preventDefault();
    reloadForUpdate();
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkError(e.reason) && reloadForUpdate()) e.preventDefault();
  });
}
