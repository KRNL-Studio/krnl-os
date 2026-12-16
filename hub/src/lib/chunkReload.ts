/** A tab opened before a deploy still asks for the old hashed files, which no longer exist, so
 *  opening a page that has not loaded yet fails. The fix is a reload, once. */

const KEY = 'atlas.chunkReload';

export const isChunkError = (e: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    e instanceof Error ? e.message : String(e),
  );

/** Whether the browser says it has no connection. Offline, a page whose code has not loaded fails the same way as
 *  after a deploy. The reload below then waits, because `served()` cannot reach the address until the connection
 *  is back; the panel uses this to say why nothing has happened yet. */
export const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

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
  void served().then((waited) => {
    try {
      sessionStorage.setItem(KEY, String(Date.now()));
    } catch {
      // It was readable a moment ago; reload all the same.
    }
    // After a wait the home was away, not updated: the reload says nothing.
    if (!waited) showUpdating();
    window.location.reload();
  });
  return true;
}

let waiting = false;

/** Settles once this page's address answers, asking again with pauses that grow to ten seconds; true when it had
 *  to wait. A 5xx is a proxy or a server still starting, so it is not an answer yet: a reload would show its page. */
async function served(): Promise<boolean> {
  for (let pause = 1_000, waited = false; ; pause = Math.min(pause * 2, 10_000), waited = true) {
    try {
      const res = await fetch(window.location.href, { method: 'HEAD', cache: 'no-store' });
      if (res.status < 500) return waited;
    } catch {
      // Not answering: ask again after the pause.
    }
    await new Promise((r) => setTimeout(r, pause));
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
  // The error is left to go on to whatever asked for the file. Vite swallows it when this event is cancelled, and the
  // import then gives nothing: React.lazy failed on that instead, so the page's panel said "This page could not load"
  // with Try again, not that it opens once the home answers. A bare import() reaches the handler below.
  window.addEventListener('vite:preloadError', () => {
    reloadForUpdate();
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkError(e.reason) && reloadForUpdate()) e.preventDefault();
  });
}
